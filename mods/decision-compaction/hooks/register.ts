import type { EngineInterface, PluginOptions, Register } from 'claude-code'

import { reductionOf } from './compact'
import { configOf, eligibleOf } from './config'
import { gcloudCacheOf } from './gcloud'
import type { GcloudCache } from './gcloud'
import {
  briefOf,
  credentialsFor,
  credentialsOf,
  cutOf,
  environmentOf,
  messageOf,
  PROVIDERS,
  redacted,
  unresolvedOf,
  VERTEX_ORIGIN,
} from './providers'
import type { Credentials, Environment, ProviderName } from './providers'
import { decisionLinesOf, percentOf, summaryOf } from './report'
import { run } from './run'
import { armOf, isCompactionDue, settle } from './trigger'

/**
 * How long an outcome toast stays: long enough to read one full line.
 */
const TOAST_MS = 15_000

/**
 * The hook time that must remain after a retry's wait for the work that
 * follows it: reading the answers and rebuilding the messages.
 */
const PAUSE_RESERVE_MS = 1500

/**
 * How long gcloud may take to print a token. It answers in about a second
 * from its own cache, and a refresh goes over the network. The wait is not
 * charged to the hook's own budget, which stands still while a `$` call is
 * in flight, and the 30-second deadline of the requests starts after it; it
 * is time the session stays paused, so it is kept short.
 */
const GCLOUD_TIMEOUT_MS = 10_000

/**
 * Says which names of the `decisionProviders` option are no provider. Each
 * is quoted, and quoted only in part when long, as the `provider` option
 * is: the field may hold anything that was pasted into it.
 */
function unknownLineOf(names: readonly string[]): string {
  const quoted = names.map(name => cutOf(JSON.stringify(name)))

  return (
    `the decisionProviders option names ${quoted.join(', ')}, ` +
    `${names.length === 1 ? 'which is' : 'which are'} none of ` +
    `${PROVIDERS.join(', ')}; ignored`
  )
}

/**
 * Reads the credential variables from the process environment, and from the
 * `env` block of the settings only while a credential one of the providers
 * needs is still without a value: the settings are a second source, not a
 * part of every compaction. Each name is spelled out because `$.env.get`
 * takes a string literal only.
 *
 * Settings that cannot be read are no settings. The compaction goes on with
 * what the options and the environment gave, and `problem` says what went
 * wrong so that it can be logged.
 */
async function readEnvironment(
  $: EngineInterface,
  options: PluginOptions,
  providers: readonly ProviderName[],
): Promise<{ environment: Environment; problem?: string }> {
  const read: Environment = {
    TYPESAFE_API_KEY: await $.env.get('TYPESAFE_API_KEY'),
    OPENROUTER_API_KEY: await $.env.get('OPENROUTER_API_KEY'),
    CLOUDFLARE_API_TOKEN: await $.env.get('CLOUDFLARE_API_TOKEN'),
    CLOUDFLARE_ACCOUNT_ID: await $.env.get('CLOUDFLARE_ACCOUNT_ID'),
    CODIV_API_KEY: await $.env.get('CODIV_API_KEY'),
    PERPLEXITY_API_KEY: await $.env.get('PERPLEXITY_API_KEY'),
    DECISIONS_API_KEY: await $.env.get('DECISIONS_API_KEY'),
    DECISIONAPI_API_KEY: await $.env.get('DECISIONAPI_API_KEY'),
    OPENAI_API_KEY: await $.env.get('OPENAI_API_KEY'),
    GOOGLE_API_KEY: await $.env.get('GOOGLE_API_KEY'),
    GEMINI_API_KEY: await $.env.get('GEMINI_API_KEY'),
    GOOGLE_OAUTH_ACCESS_TOKEN: await $.env.get('GOOGLE_OAUTH_ACCESS_TOKEN'),
    GOOGLE_CLOUD_PROJECT: await $.env.get('GOOGLE_CLOUD_PROJECT'),
  }

  if (unresolvedOf(providers, options, read).length === 0) {
    return { environment: environmentOf(read, undefined) }
  }

  try {
    const settings = await $.settings.read()

    return { environment: environmentOf(read, settings.env) }
  } catch (error) {
    return {
      environment: environmentOf(read, undefined),
      problem: messageOf(error),
    }
  }
}

/**
 * Fills the `vertex` credentials the options and the environment left
 * unset from gcloud's active login and configuration: the access token, and
 * the project. gcloud is run only for a compaction that may call `vertex`
 * and only while one of the two is missing, and a token it printed is held
 * in `cache` until shortly before it expires.
 *
 * When gcloud cannot give them and `vertex` is the one provider a
 * compaction may use, it has nothing to send the job to, so this throws with
 * gcloud's reason; where a provider decision is made `vertex` is only one
 * candidate, configured or not, so the reason is logged and the decision
 * goes on without it, as it does for any route that cannot take the job.
 */
async function withGcloud(
  $: EngineInterface,
  credentials: Credentials,
  isOnlyProvider: boolean,
  cache: GcloudCache,
): Promise<Credentials> {
  if (
    credentials.vertexAccessToken !== undefined &&
    credentials.vertexProject !== undefined
  ) {
    return credentials
  }

  try {
    const found = await cache.get(
      (argv, init) => $.process.run(argv, init),
      await $.clock.now(),
      GCLOUD_TIMEOUT_MS,
    )
    const project = credentials.vertexProject ?? found.project

    return {
      ...credentials,
      vertexAccessToken: credentials.vertexAccessToken ?? found.token,
      ...(project === undefined ? {} : { vertexProject: project }),
    }
  } catch (error) {
    const reason =
      'gcloud gave no Vertex AI credential, and GOOGLE_OAUTH_ACCESS_TOKEN ' +
      `and GOOGLE_CLOUD_PROJECT are not both set: ${messageOf(error)}`

    if (isOnlyProvider) {
      throw new Error(reason)
    }

    log(
      $,
      `${reason}; vertex is left out of the provider decision`,
      credentials,
    )

    return credentials
  }
}

/**
 * Writes one line to the transcript. Every line this module shows goes
 * through here or through `tell`, and so through `redacted`: whatever a
 * line was built from, no credential leaves in it.
 */
function log($: EngineInterface, text: string, credentials: Credentials): void {
  $.ui.log(redacted(text, credentials))
}

/**
 * Says one line both where it stays (the transcript) and where it is seen
 * at once (a toast), redacted like every other line.
 */
function tell(
  $: EngineInterface,
  text: string,
  credentials: Credentials,
): void {
  const shown = redacted(text, credentials)

  $.ui.log(shown)
  $.ui.toast(shown, { timeoutMs: TOAST_MS })
}

/**
 * Registers the two hooks.
 *
 * `session.compact` hands back the conversation itself in place of a
 * summary, less the tool calls and results a decision model judged no
 * longer needed. It
 * fails open: on any error, and when too little would be removed, it says
 * why in one line and hands the compaction on to the built-in summary.
 *
 * `turn.complete` requests a compaction once the main conversation's
 * context reaches `compactAtPercent`, one request at a time, and not again
 * while usage stays near what a compaction that could not get under the
 * threshold left.
 *
 * @param on the engine's registrar
 * @param options the plugin's options
 */
export const register: Register = (on, options) => {
  const config = configOf(options)
  const providers: readonly ProviderName[] = eligibleOf(config)
  const gcloud = gcloudCacheOf(text => briefOf(text, {}))

  // Whether the hook below ran while `turn.complete` waited on the
  // compaction it requested; undefined while it waits on none. Any
  // compaction that reaches the hook will do: a plugin that sends
  // `session.compact` past this one sends every trigger past it.
  let isReached: boolean | undefined

  on('session.compact', async ($, e, next) => {
    if (isReached === false) {
      isReached = true
    }

    // A precompute installs nothing and its result is used only if the
    // conversation is still the same when a real compaction comes. Deciding
    // then would send the conversation to a third party, and pay for it,
    // for a result that may be thrown away; the engine's own precompute is
    // left to stand as the fallback this hook fails open to.
    if (e.trigger === 'precompute') {
      return next(e)
    }

    // Held outside the `try` so that the line written when it fails is
    // redacted with whatever had been resolved by then.
    let credentials: Credentials = {}
    let result

    try {
      // Options that name no provider the person chose are acted on in no
      // way: not even a credential is read for them.
      if (config.refusal !== undefined) {
        throw new Error(config.refusal)
      }

      // Credentials are read here, for this compaction, so a key set or
      // rotated after the module loaded is the one that is used. What the
      // host says when it refuses a read is its own text, so it is quoted
      // short like a provider's.
      const { environment, problem } = await readEnvironment(
        $,
        options,
        providers,
      ).catch(error => {
        throw new Error(
          `the environment could not be read: ${briefOf(messageOf(error), {})}`,
        )
      })

      credentials = credentialsOf(options, environment)

      if (providers.includes('vertex')) {
        credentials = await withGcloud(
          $,
          credentials,
          config.provider === 'vertex' && !config.providerDecision,
          gcloud,
        )
      }

      if (config.unknownProviders !== undefined) {
        log($, unknownLineOf(config.unknownProviders), credentials)
      }

      if (problem !== undefined) {
        log(
          $,
          `the settings could not be read (${briefOf(problem, credentials)}); ` +
            'credentials are taken from the options and the environment alone',
          credentials,
        )
      }

      result = await run({
        messages: e.messages,
        instructions: e.instructions,
        config,
        // Only the providers the person allows may be sent anything, so
        // only their credentials go on. Every line shown is still redacted
        // with all that was resolved: a key of another provider is no less
        // a secret.
        credentials: credentialsFor(providers, credentials),
        ports: {
          fetch: async (url, init) => {
            const response = await $.http.fetch(url, init)

            // A token gcloud printed may have been revoked before its
            // stated expiry; the next compaction then asks gcloud again.
            if (response.status === 401 && url.startsWith(VERTEX_ORIGIN)) {
              gcloud.drop()
            }

            return response
          },
          pause: async (ms, signal) => {
            if (next.budget.remainingMs < ms + PAUSE_RESERVE_MS) {
              return false
            }

            await $.clock.sleep(ms, {
              signal: AbortSignal.any([next.signal, signal]),
            })

            return true
          },
          after: (ms, fn) => $.clock.after(ms, fn),
          signal: next.signal,
        },
      })
    } catch (error) {
      tell($, `built-in summary used instead: ${messageOf(error)}`, credentials)

      return next(e)
    }

    if (result.routing !== undefined) {
      log($, `provider decision: ${result.routing}`, credentials)
    }

    for (const line of decisionLinesOf(result.outcome.decisions)) {
      log($, line, credentials)
    }

    const reduction = reductionOf(result.outcome)

    if (reduction <= 0 || reduction < config.minReductionRatio) {
      tell(
        $,
        'built-in summary used instead: the reduction is below the ' +
          `${percentOf(config.minReductionRatio)} minimum (${summaryOf(result)})`,
        credentials,
      )

      return next(e)
    }

    tell(
      $,
      `compacted without a summary: ${result.outcome.messages.length} of ` +
        `${e.messages.length} messages remain (${summaryOf(result)})`,
      credentials,
    )

    return { messages: result.outcome.messages }
  })

  const arm = armOf()
  let isCompacting = false
  // A plugin seated before this one (Claude Code's cc-plugin-sec-default,
  // outermost for Team and Enterprise plans, on a machine with managed
  // settings, and by default while Claude Code cannot tell that neither
  // applies) can send `session.compact` past this module. A requested
  // compaction is then only the built-in summary, earlier than Claude Code's
  // own threshold, and a seat holds until the process ends.
  let isPassedOver = false

  on('turn.complete', async ($, e, next) => {
    // A turn the person interrupted is not a moment to compact: they stopped
    // the session to say something, and a compaction would hold it paused.
    const isDue =
      config.compactAtPercent > 0 &&
      e.agentId === undefined &&
      !e.isAborted &&
      !isCompacting &&
      !isPassedOver

    if (isDue) {
      isCompacting = true

      try {
        const { context } = await $.session.usage()

        if (isCompactionDue(arm, context.percent, config.compactAtPercent)) {
          let wasReached = false

          isReached = false

          const out = await $.session.compact().finally(() => {
            wasReached = isReached === true
            isReached = undefined
          })

          // A skip is a veto from above: nothing compacted, and nothing says
          // the hook below would not have run.
          if (out.skip === undefined && !wasReached) {
            isPassedOver = true
            tell(
              $,
              'Claude Code compacted with its built-in summary without asking ' +
                'this mod: a plugin that runs first (such as ' +
                'cc-plugin-sec-default) sends session.compact past it. No ' +
                `compaction is requested at ${config.compactAtPercent}% until this ` +
                "process ends; Claude Code's own threshold applies",
              {},
            )
          }

          settle(
            arm,
            (await $.session.usage()).context.percent,
            config.compactAtPercent,
          )
        }
      } catch (error) {
        // No credential is resolved on this path; the reason is the host's
        // own text, so it is still quoted short and held to the rule that
        // nothing after the word `Bearer` is shown.
        log(
          $,
          `compaction at ${config.compactAtPercent}% of the context was ` +
            `not run: ${briefOf(messageOf(error), {})}`,
          {},
        )
      } finally {
        isCompacting = false
      }
    }

    return next(e)
  })
}
