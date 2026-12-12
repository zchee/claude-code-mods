import type {
  Args,
  HookFor,
  HttpResponse,
  On,
  Pattern,
  SessionCompactInput,
  SessionMessage,
} from 'claude-code'
import { mock } from 'claude-code/testing'
import type { MockClock, Plugin } from 'claude-code/testing'

import { answering, calling, said, withOutcomes } from '../bench/corpus'
import type { ProviderName } from '../hooks/providers'
import type { Call } from '../hooks/state'

export { answering, calling, said, withOutcomes } from '../bench/corpus'

/**
 * Obvious fakes: nothing here is, or looks like, a real credential.
 */
export const ENV = {
  TYPESAFE_API_KEY: 'test-typesafe-key',
  OPENROUTER_API_KEY: 'test-openrouter-key',
  CLOUDFLARE_API_TOKEN: 'test-cloudflare-token',
  CLOUDFLARE_ACCOUNT_ID: 'test-account',
} as const

/**
 * The keys of the six providers added after the first three, as obvious
 * fakes as the others. Google's key is set under `GEMINI_API_KEY`, the
 * name its documentation uses; `GOOGLE_KEY` is the other name's value.
 */
export const ADDED_ENV = {
  CODIV_API_KEY: 'test-codiv-key',
  PERPLEXITY_API_KEY: 'test-perplexity-key',
  DECISIONS_API_KEY: 'test-decisions-key',
  DECISIONAPI_API_KEY: 'test-decisionapi-key',
  OPENAI_API_KEY: 'test-openai-key',
  GEMINI_API_KEY: 'test-gemini-key',
} as const

/**
 * A Gemini key set under `GOOGLE_API_KEY`, different from the one under
 * `GEMINI_API_KEY`, so a test can tell which of the two was sent.
 */
export const GOOGLE_KEY = 'test-google-key'

/**
 * Every key variable the mod reads, each with a value; Vertex AI's token and
 * project are left out, so that no test reaches it by accident.
 */
export const ALL_ENV = { ...ENV, ...ADDED_ENV } as const

export const TYPESAFE_URL = 'https://api.typesafe.ai/v1/systemone'
export const OPENROUTER_URL = 'https://openrouter.ai/api/v1/systemone'
export const CLOUDFLARE_URL =
  'https://api.cloudflare.com/client/v4/accounts/test-account/ai/run/@cf/cloudflare/'
export const CODIV_URL = 'https://api.codiv.ai/v1/systemone'
export const PERPLEXITY_URL = 'https://api.perplexity.ai/v1/decisions'
export const DECISIONS_URL = 'https://decisions-api.dev/v1/systemone'
export const DECISIONAPI_URL = 'https://decisionapi.net/v1/systemone'
export const OPENAI_URL = 'https://api.openai.com/v1/decisions'
export const GOOGLE_URL =
  'https://generativelanguage.googleapis.com/v1beta/decisions'

/**
 * A Google Cloud access token and project, as obvious fakes as the keys.
 * The token is what gcloud prints in `gcloudOutputOf` unless a test names
 * another; `VERTEX_ENV_TOKEN` is the one set under
 * `GOOGLE_OAUTH_ACCESS_TOKEN`, so a test can tell which was sent.
 */
export const VERTEX_TOKEN = 'test-vertex-token'
export const VERTEX_ENV_TOKEN = 'test-vertex-env-token'
export const VERTEX_PROJECT = 'test-project'
export const VERTEX_URL =
  'https://aiplatform.googleapis.com/v1beta1/projects/test-project/' +
  'locations/global/decisions'

/**
 * What `gcloud config config-helper` prints with the mod's projection: the
 * token, its expiry, and the configuration's project when one is given.
 *
 * @param expiresAt when the token expires, in milliseconds on the mock clock
 * @param project the project of the active configuration
 * @param token the token
 * @returns the JSON text
 */
export function gcloudOutputOf(
  expiresAt: number,
  project?: string,
  token: string = VERTEX_TOKEN,
): string {
  return JSON.stringify({
    ...(project === undefined
      ? {}
      : { configuration: { properties: { core: { project } } } }),
    credential: {
      access_token: token,
      token_expiry: new Date(expiresAt).toISOString(),
    },
  })
}

/**
 * Where each provider other than Cloudflare is called, and the keys it
 * accepts. Cloudflare's URL carries the account and the model, so it is
 * matched by its prefix instead.
 */
const ENDPOINTS: readonly [string, ProviderName, ...string[]][] = [
  [TYPESAFE_URL, 'typesafe', ENV.TYPESAFE_API_KEY],
  [OPENROUTER_URL, 'openrouter', ENV.OPENROUTER_API_KEY],
  [CODIV_URL, 'codiv', ADDED_ENV.CODIV_API_KEY],
  [PERPLEXITY_URL, 'perplexity', ADDED_ENV.PERPLEXITY_API_KEY],
  [DECISIONS_URL, 'decisions-api-dev', ADDED_ENV.DECISIONS_API_KEY],
  [DECISIONAPI_URL, 'decisionapi-net', ADDED_ENV.DECISIONAPI_API_KEY],
  [OPENAI_URL, 'openai', ADDED_ENV.OPENAI_API_KEY],
  [GOOGLE_URL, 'google', ADDED_ENV.GEMINI_API_KEY, GOOGLE_KEY],
  [VERTEX_URL, 'vertex', VERTEX_TOKEN, VERTEX_ENV_TOKEN],
]

/**
 * The header each provider takes its key in, where it is not
 * `authorization: Bearer`; the key then stands in it as it is.
 */
const KEY_HEADERS: Partial<Record<ProviderName, string>> = {
  google: 'x-goog-api-key',
}

/**
 * What the stub standing for the engine's own compaction answers with.
 */
export const SUMMARY: SessionMessage = {
  role: 'user',
  text: 'BUILT-IN SUMMARY',
  toolUses: [],
}

/**
 * One question as a request body carries it.
 */
type AskedQuestion = {
  type: string
  instructions: string
  criteria?: Record<string, unknown>
}

/**
 * One request the fake provider received, decoded. A request in OpenAI's or
 * Google's form is read back into the System One shape, so that a test asks
 * the same of every provider; `body` keeps it as it was sent, and `key` is
 * the credential it carried.
 */
type Seen = {
  url: string
  provider: ProviderName
  key: string
  model: string
  state: unknown
  questions: Record<string, AskedQuestion>
  body: Record<string, unknown>
}

/**
 * Answers one question: a probability for a `noul`, an option name for a
 * `choice`.
 */
export type Answerer = (
  id: string,
  question: AskedQuestion,
  seen: Seen,
) => number | string

export type Setup = {
  env?: Readonly<Record<string, string>>
  /**
   * Makes every read of the environment fail with this reason.
   */
  envFails?: string
  settingsEnv?: Readonly<Record<string, string>>
  /**
   * Makes reading the settings fail with this reason.
   */
  settingsFails?: string
  answer?: Answerer
  /**
   * Makes the host reject every request with this reason, before it reaches
   * the fake provider.
   */
  fetchFails?: string
  /**
   * Makes the fake provider accept every request and never answer it.
   */
  isProviderSilent?: boolean
  /**
   * Replaces the fake provider's response to a request it found valid; the
   * count starts at 1. Answering undefined lets the normal response through.
   */
  intercept?: (seen: Seen, count: number) => HttpResponse | undefined
  /**
   * What `$.session.usage()` reads as `context.percent`, one per call; the
   * last value repeats.
   */
  percents?: readonly (number | undefined)[]
  /**
   * Makes reading the usage fail with this reason.
   */
  usageFails?: string
  /**
   * Makes the engine's own compaction fail, as a compaction requested while
   * it cannot run does.
   */
  builtInFails?: boolean
  /**
   * Makes the engine's own compaction take this long on the mock clock.
   */
  builtInDelayMs?: number
  /**
   * How `$.process.run` answers each command, the count starting at 1: what
   * the command exits with and prints, or a reason to reject the call as a
   * command that cannot start. Unset, every command cannot start.
   */
  run?: (
    argv: readonly string[],
    count: number,
  ) => { exitCode: number; stdout: string; stderr: string } | string
}

export type World = {
  requests: Seen[]
  /**
   * Everything the fake provider found wrong with a request. A test of a
   * working path asserts this is empty.
   */
  problems: string[]
  toasts: string[]
  lines: string[]
  /**
   * The compactions that reached the engine's own, beneath the plugin.
   */
  builtIn: SessionCompactInput[]
  /**
   * How many times the settings were read.
   */
  settingsReads: number
  /**
   * The name of every variable `$.env.get` was asked for, in order.
   */
  envReads: string[]
  /**
   * How many requests were handed to the host, answered or not.
   */
  fetches: number
  /**
   * Every `$.clock.sleep` the plugin started, in order.
   */
  waits: Wait[]
  clock: MockClock
  /**
   * Every command `$.process.run` was asked to run, with its timeout.
   */
  runs: { argv: readonly string[]; timeoutMs?: number }[]
}

/**
 * One `$.clock.sleep` as the clock saw it: how long it was for, and whether
 * it ran to its end. A wait whose dispatch is aborted is dropped by the
 * clock and never ends.
 */
type Wait = { ms: number; hasEnded: boolean }

/**
 * The test's `on` as `mock.clock` is handed it: the same registrar, but the
 * clock's `clock.sleep` hook is wrapped so that every wait it holds is
 * recorded in `waits`.
 */
function recordingWaits(on: On, waits: Wait[]): On {
  const register = on as (pattern: Pattern, hook: unknown) => unknown

  return ((pattern: Pattern, hook: HookFor<'clock.sleep'>) => {
    if (pattern !== 'clock.sleep') {
      return register(pattern, hook)
    }

    return on('clock.sleep', async ($, e, next) => {
      const wait: Wait = { ms: e.ms, hasEnded: false }

      waits.push(wait)

      const answer = await hook($, e, next)

      wait.hasEnded = true

      return answer
    })
  }) as On
}

const QUESTION_ID = /^[A-Za-z0-9_.-]{1,100}$/

/**
 * The question ids decisions-api.dev accepts, as it answered HTTP 400 for a
 * dotted and a 100-character id.
 */
const DECISIONS_QUESTION_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

/**
 * What the two Decisions resellers refuse a request over, as each documents
 * and answered HTTP 400 for.
 */
const RESELLER_QUESTIONS = 8
const RESELLER_BYTES = 32_768

/**
 * A response with a JSON body, for a test's `intercept`.
 */
export function responseOf(status: number, payload: unknown): HttpResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { 'content-type': 'application/json' },
    text: JSON.stringify(payload),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Reads the questions of an OpenAI body back into the System One map by id,
 * or says what is wrong with them. The checks are the ones OpenAI answered
 * HTTP 400 for when it was probed: `input` must be text and `questions` a
 * list.
 */
function openAIQuestionsOf(
  body: Record<string, unknown>,
): { state: unknown; questions: Record<string, AskedQuestion> } | string {
  if (typeof body.input !== 'string') {
    return "openai: Invalid type for 'input': expected a string"
  }

  if (!Array.isArray(body.questions)) {
    return "openai: Invalid type for 'questions': expected an array"
  }

  const questions: Record<string, AskedQuestion> = {}

  for (const question of body.questions as unknown[]) {
    if (
      !isRecord(question) ||
      typeof question.name !== 'string' ||
      typeof question.instructions !== 'string'
    ) {
      return 'openai: a question without a name or instructions'
    }

    if (question.name in questions) {
      return `openai: the question name ${question.name} is repeated`
    }

    if (question.type === 'predicate') {
      questions[question.name] = {
        type: 'noul',
        instructions: question.instructions,
      }
    } else if (question.type === 'choice' && Array.isArray(question.choices)) {
      const criteria: Record<string, unknown> = {}

      for (const choice of question.choices as unknown[]) {
        if (!isRecord(choice) || typeof choice.value !== 'string') {
          return `openai: a choice of ${question.name} has no value`
        }

        criteria[choice.value] = choice.description ?? null
      }

      questions[question.name] = {
        type: 'choice',
        instructions: question.instructions,
        criteria,
      }
    } else {
      return `openai: the question ${question.name} is of no known type`
    }
  }

  let state: unknown

  try {
    state = JSON.parse(body.input)
  } catch {
    return 'openai: the input is not the JSON of a state'
  }

  return { state, questions }
}

/**
 * The question keys Google's Decisions API accepts: "1 to 64 ASCII
 * characters matching `[A-Za-z0-9_-]+`".
 */
const GOOGLE_QUESTION_ID = /^[A-Za-z0-9_-]{1,64}$/

/**
 * Reads the questions of a Google body back into the System One map by id,
 * or says what is wrong with them, by the rules Google documents: `input`
 * text, at most 1,000 questions, a `noul` question's criteria named
 * `true_description` and `false_description`, and every `choice` option
 * described by a string.
 */
function googleQuestionsOf(
  body: Record<string, unknown>,
): { state: unknown; questions: Record<string, AskedQuestion> } | string {
  if ('state' in body) {
    return 'google: the body has a state field, which Google does not take'
  }

  if (typeof body.input !== 'string' || body.input === '') {
    return 'google: input must be a non-empty string here'
  }

  if (!isRecord(body.questions)) {
    return 'google: no questions'
  }

  const entries = Object.entries(body.questions)

  if (entries.length > 1000) {
    return `google: ${entries.length} questions, more than 1000`
  }

  const questions: Record<string, AskedQuestion> = {}

  for (const [id, question] of entries) {
    if (!GOOGLE_QUESTION_ID.test(id)) {
      return `google: question key ${id} is not valid`
    }

    if (!isRecord(question) || typeof question.instructions !== 'string') {
      return `google: the question ${id} has no instructions`
    }

    if (question.type === 'noul') {
      const criteria = question.criteria
      const asked: AskedQuestion = {
        type: 'noul',
        instructions: question.instructions,
      }

      if (criteria !== undefined) {
        if (
          !isRecord(criteria) ||
          Object.keys(criteria).some(
            name => name !== 'true_description' && name !== 'false_description',
          ) ||
          Object.values(criteria).some(value => typeof value !== 'string')
        ) {
          return (
            `google: the criteria of ${id} are not ` +
            'true_description and false_description'
          )
        }

        asked.criteria = {
          ...(criteria.true_description === undefined
            ? {}
            : { true: criteria.true_description }),
          ...(criteria.false_description === undefined
            ? {}
            : { false: criteria.false_description }),
        }
      }

      questions[id] = asked
    } else if (question.type === 'choice' && isRecord(question.criteria)) {
      if (
        Object.values(question.criteria).some(value => typeof value !== 'string')
      ) {
        return `google: an option of ${id} is not described by a string`
      }

      questions[id] = {
        type: 'choice',
        instructions: question.instructions,
        criteria: question.criteria,
      }
    } else {
      return `google: the question ${id} is of no known type`
    }
  }

  let state: unknown

  try {
    state = JSON.parse(body.input)
  } catch {
    return 'google: the input is not the JSON of a state'
  }

  return { state, questions }
}

/**
 * Checks a request the way the real endpoints would and decodes it, or says
 * what is wrong with it.
 */
function decode(e: Args<'http.fetch'>): Seen | string {
  const headers = e.init?.headers ?? {}
  let provider: Seen['provider']
  let keys: readonly string[]
  let urlModel: string | undefined
  const endpoint = ENDPOINTS.find(([url]) => url === e.url)

  if (endpoint !== undefined) {
    const [, named, ...accepted] = endpoint

    provider = named
    keys = accepted
  } else if (e.url.startsWith(CLOUDFLARE_URL)) {
    provider = 'cloudflare'
    keys = [ENV.CLOUDFLARE_API_TOKEN]
    urlModel = e.url.slice(CLOUDFLARE_URL.length)
  } else {
    return `unknown URL ${e.url}`
  }

  if (e.init?.method !== 'POST') {
    return `method is ${String(e.init?.method)}, not POST`
  }

  const keyHeader = KEY_HEADERS[provider]
  let key: string | undefined

  if (keyHeader === undefined) {
    key = keys.find(known => headers.authorization === `Bearer ${known}`)

    if (key === undefined) {
      return `${provider}: the authorization header is not the expected bearer`
    }
  } else {
    key = keys.find(known => headers[keyHeader] === known)

    if (key === undefined) {
      return `${provider}: the ${keyHeader} header is not the expected key`
    }

    if ('authorization' in headers) {
      return `${provider}: the key is sent in ${keyHeader}, not authorization`
    }
  }

  if (headers['content-type'] !== 'application/json') {
    return `${provider}: content-type is ${String(headers['content-type'])}`
  }

  let body: Record<string, unknown>

  try {
    body = JSON.parse(e.init.body ?? '')
  } catch {
    return `${provider}: the body is not JSON`
  }

  if (typeof body.model !== 'string' || body.model === '') {
    return `${provider}: no model`
  }

  let state = body.state
  let questions: Record<string, AskedQuestion>

  if (provider === 'openai') {
    if ('state' in body) {
      return 'openai: the body has a state field, which OpenAI does not take'
    }

    const read = openAIQuestionsOf(body)

    if (typeof read === 'string') {
      return read
    }

    state = read.state
    questions = read.questions
  } else if (provider === 'google' || provider === 'vertex') {
    const read = googleQuestionsOf(body)

    if (typeof read === 'string') {
      return read
    }

    state = read.state
    questions = read.questions
  } else {
    if (body.state === undefined) {
      return `${provider}: no state`
    }

    if (!isRecord(body.questions)) {
      return `${provider}: no questions`
    }

    questions = body.questions as Record<string, AskedQuestion>
  }

  const ids = Object.keys(questions)

  if (ids.length === 0) {
    return `${provider}: an empty questions map`
  }

  if (provider === 'cloudflare') {
    if (urlModel !== 'clef' && urlModel !== 'clef-flash') {
      return `cloudflare: the URL names the model ${String(urlModel)}`
    }

    if (body.model !== urlModel) {
      return `cloudflare: body model ${body.model} under URL model ${urlModel}`
    }

    if (ids.length > 64) {
      return `cloudflare: ${ids.length} questions, more than 64`
    }
  }

  if (provider === 'decisions-api-dev' || provider === 'decisionapi-net') {
    if (ids.length > RESELLER_QUESTIONS) {
      return `${provider}: ${ids.length} questions, more than 8`
    }

    const bytes = new TextEncoder().encode(e.init.body ?? '').length

    if (bytes > RESELLER_BYTES) {
      return `${provider}: a body of ${bytes} bytes, more than 32 KiB`
    }
  }

  if (provider === 'perplexity' && ids.length > 128) {
    return `perplexity: ${ids.length} questions, more than 128`
  }

  if (provider === 'decisions-api-dev') {
    const refused = ids.find(id => !DECISIONS_QUESTION_ID.test(id))

    if (refused !== undefined) {
      return `decisions-api-dev: question id ${refused} is not valid there`
    }
  }

  const badId = ids.find(id => !QUESTION_ID.test(id))

  if (badId !== undefined) {
    return `${provider}: question id ${badId} is not valid`
  }

  return {
    url: e.url,
    provider,
    key,
    model: body.model,
    state,
    questions,
    body,
  }
}

/**
 * The response the provider would send: the answers under the same ids, in
 * that provider's envelope.
 */
function answerOf(seen: Seen, answer: Answerer): HttpResponse {
  const answers: Record<string, unknown> = {}

  for (const [id, question] of Object.entries(seen.questions)) {
    const said = answer(id, question, seen)

    answers[id] =
      question.type === 'choice'
        ? {
            type: 'choice',
            choice: said,
            probabilities: { [String(said)]: 1 },
            confidence: 0.75,
          }
        : { type: 'noul', noul: said }
  }

  const usage = { input_tokens: 1234, output_tokens: 20 }

  // The shapes below follow what each provider answered when it was probed.
  if (seen.provider === 'openai') {
    return responseOf(200, {
      model: seen.model,
      answers: Object.entries(seen.questions).map(([name, question]) => {
        const said = answer(name, question, seen)

        return question.type === 'choice'
          ? {
              type: 'choice',
              name,
              choice: said,
              probabilities: [{ value: String(said), probability: 1 }],
              confidence: 0.75,
            }
          : { type: 'predicate', name, probability: said }
      }),
      usage: {
        ...usage,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: usage.input_tokens + usage.output_tokens,
      },
    })
  }

  // Google, on either of its APIs, names no model and no cost, counts its
  // input once a request, gives each answer its type and a confidence, and
  // answered in the reverse of the order asked when it was measured.
  if (seen.provider === 'google' || seen.provider === 'vertex') {
    return responseOf(200, {
      answers: Object.fromEntries(
        Object.entries(seen.questions).reverse().map(([id, question]) => {
          const said = answer(id, question, seen)

          return [
            id,
            question.type === 'choice'
              ? {
                  type: 'choice',
                  choice: said,
                  confidence: 0.75,
                  probabilities: { [String(said)]: 0.75 },
                }
              : {
                  type: 'noul',
                  noul: said,
                  confidence:
                    typeof said === 'number' ? Math.max(said, 1 - said) : said,
                },
          ]
        }),
      ),
      usage: {
        total_tokens: usage.input_tokens,
        total_input_tokens: usage.input_tokens,
        input_tokens_by_modality: [
          { modality: 'text', tokens: usage.input_tokens },
        ],
        total_output_tokens: 0,
      },
    })
  }

  if (seen.provider === 'decisions-api-dev') {
    return responseOf(200, {
      code: 0,
      message: 'ok',
      data: {
        result: { model: 'typesafe/jev-1.13-20260917', answers, usage },
      },
    })
  }

  if (seen.provider === 'decisionapi-net') {
    return responseOf(200, {
      code: 0,
      message: 'ok',
      data: { result: { answers, usage, elapsedMs: 1448 }, creditsUsed: 1 },
    })
  }

  if (seen.provider === 'codiv') {
    return responseOf(200, { model: 'openjev-0.1', answers, usage })
  }

  if (seen.provider === 'perplexity') {
    return responseOf(200, { model: seen.model, answers, usage })
  }

  if (seen.provider === 'cloudflare') {
    return responseOf(200, {
      result: { model: seen.model, answers, usage },
      success: true,
      errors: [],
      messages: [],
    })
  }

  if (seen.provider === 'openrouter') {
    return responseOf(200, {
      id: 'gen-dec-test',
      model: 'typesafe/jev-1.13',
      provider: 'TypeSafe',
      answers,
      usage: { ...usage, cost: 0.00005 },
    })
  }

  return responseOf(200, { model: 'jev-1.13.0', answers, usage })
}

/**
 * Stands the engine up beneath the plugin: the environment, the settings,
 * the clock, the log and toast sinks, the usage reading, the engine's own
 * compaction, and a fake System One provider at `http.fetch`. Nothing here
 * reaches a network.
 *
 * @param on the test's registrar
 * @param setup what this test's world holds
 * @returns what the plugin did to the world
 */
export function worldOf(on: On, setup: Setup = {}): World {
  const waits: Wait[] = []
  const world: World = {
    requests: [],
    problems: [],
    toasts: [],
    lines: [],
    builtIn: [],
    settingsReads: 0,
    envReads: [],
    fetches: 0,
    waits,
    clock: mock.clock(recordingWaits(on, waits)),
    runs: [],
  }
  const answer = setup.answer ?? (() => 0.9)
  let usageReads = 0

  on('env.get', ($, e) => {
    world.envReads.push(e.name)

    if (setup.envFails !== undefined) {
      return { deny: setup.envFails }
    }

    const env: Readonly<Record<string, string>> = setup.env ?? {}

    return { value: Object.hasOwn(env, e.name) ? env[e.name] : undefined }
  })

  on('process.run', ($, e) => {
    world.runs.push({ argv: e.argv, timeoutMs: e.init?.timeoutMs })

    const ran = setup.run?.(e.argv, world.runs.length) ?? 'command not found'

    return typeof ran === 'string'
      ? { deny: ran }
      : {
          value: {
            ...ran,
            isStdoutTruncated: false,
            isStderrTruncated: false,
          },
        }
  })

  on('settings.read', () => {
    world.settingsReads++

    return setup.settingsFails === undefined
      ? { value: { env: setup.settingsEnv ?? {} } }
      : { deny: setup.settingsFails }
  })

  on('ui.log', ($, e) => {
    world.lines.push(e.text)

    return { value: undefined }
  })

  on('ui.toast', ($, e) => {
    world.toasts.push(e.text)

    return { value: undefined }
  })

  on('session.usage', () => {
    if (setup.usageFails !== undefined) {
      return { deny: setup.usageFails }
    }

    const percents = setup.percents ?? []
    const percent = percents[Math.min(usageReads, percents.length - 1)]

    usageReads++

    return {
      value: {
        startedAt: 0,
        context:
          percent === undefined
            ? { window: 200_000 }
            : { window: 200_000, percent },
        rateLimits: [],
      },
    }
  })

  on('http.fetch', ($, e) => {
    world.fetches++

    if (setup.fetchFails !== undefined) {
      return { deny: setup.fetchFails }
    }

    if (setup.isProviderSilent === true) {
      return new Promise<never>(() => {})
    }

    const seen = decode(e)

    if (typeof seen === 'string') {
      world.problems.push(seen)

      return { value: responseOf(422, { error: { message: seen } }) }
    }

    world.requests.push(seen)

    return {
      value:
        setup.intercept?.(seen, world.requests.length) ??
        answerOf(seen, answer),
    }
  })

  on('session.compact', async ($, e) => {
    world.builtIn.push(e)

    if (setup.builtInFails === true) {
      throw new Error('the engine cannot compact now')
    }

    if (setup.builtInDelayMs !== undefined) {
      await world.clock.sleep(setup.builtInDelayMs)
    }

    return { messages: [SUMMARY] }
  })

  on('turn.complete', () => ({ text: '' }))

  return world
}

/**
 * The `abort` listeners put on a signal, tracked by identity: `added` counts
 * every one put on, `live` holds those not taken off again since. Only an
 * explicit removal takes a listener out of `live`, so one added with `once`
 * that has since fired is still there.
 *
 * @param signal a real signal, whose own methods go on doing the work
 * @returns the count and the set, kept up to date as the signal is used
 */
export function listenersOf(signal: AbortSignal): {
  added: () => number
  live: Set<() => void>
} {
  const live = new Set<() => void>()
  const add = signal.addEventListener.bind(signal)
  const remove = signal.removeEventListener.bind(signal)
  let added = 0

  signal.addEventListener = (type, listener, options) => {
    added++
    live.add(listener)
    add(type, listener, options)
  }
  signal.removeEventListener = (type, listener) => {
    live.delete(listener)
    remove(type, listener)
  }

  return { added: () => added, live }
}

/**
 * Does what the engine does for a compaction a plugin requests: supplies
 * the transcript. The kit passes a plugin's `$.session.compact()` on with no
 * messages, which no hook in a session ever sees.
 *
 * Self-contained, as an inline plugin has to be: it closes over nothing.
 */
export const ENGINE_MESSAGES: Plugin = {
  name: 'engine-messages',
  tier: 'prepend',
  register(on) {
    on('session.compact', ($, e, next) =>
      next(
        Array.isArray(e.messages)
          ? e
          : {
              ...e,
              messages: [
                { role: 'user', text: 'hello', toolUses: [], handle: 'h0' },
                { role: 'assistant', text: 'hi', toolUses: [], handle: 'h1' },
              ],
            },
      ),
    )
  },
}

/**
 * ENGINE_MESSAGES, and then what Claude Code's cc-plugin-sec-default does
 * with every compaction while it is seated: it sends the event past the
 * person's plugins, straight to the tier beneath them.
 *
 * Self-contained, as an inline plugin has to be: it closes over nothing.
 */
export const PASSING_OVER: Plugin = {
  name: 'passing-over',
  tier: 'prepend',
  register(on) {
    on('session.compact', ($, e, next) =>
      next.to(
        Array.isArray(e.messages)
          ? e
          : {
              ...e,
              messages: [
                { role: 'user', text: 'hello', toolUses: [], handle: 'h0' },
                { role: 'assistant', text: 'hi', toolUses: [], handle: 'h1' },
              ],
            },
        'append',
      ),
    )
  },
}

/**
 * A session of eleven messages with four answered calls. With the newest
 * two messages pinned, `t1` (Read), `t2` (Bash, an error) and `t3` (Grep)
 * are candidates and `t4` (Edit) is pinned.
 */
export function sessionOf(): SessionMessage[] {
  return withOutcomes([
    said('Fix the failing test in src/a.ts', 'h0'),
    calling(
      'Reading the file.',
      [['u1', 'Read', { file_path: 'src/a.ts' }]],
      'h1',
    ),
    answering([['u1', 'r'.repeat(5000)]], 'h2'),
    calling('', [['u2', 'Bash', { command: 'npm test' }]], 'h3'),
    answering([['u2', 'e'.repeat(4000), true]], 'h4'),
    calling('Searching.', [['u3', 'Grep', { pattern: 'expect' }]], 'h5'),
    answering([['u3', 'g'.repeat(3000)]], 'h6'),
    calling('Exploration is done.', [], 'h7'),
    said('Now fix it', 'h8'),
    calling('Fixing.', [['u4', 'Edit', { file_path: 'src/a.ts' }]], 'h9'),
    answering([['u4', 'ok']], 'h10'),
  ])
}

/**
 * A session of `count` answered Read calls between a first and a last
 * prompt, every result 600 characters long.
 */
export function readsOf(count: number): SessionMessage[] {
  const messages = [said('Read everything', 'first')]

  for (let n = 1; n <= count; n++) {
    messages.push(
      calling(
        '',
        [[`u${n}`, 'Read', { file_path: `src/f${n}.ts` }]],
        `call${n}`,
      ),
      answering([[`u${n}`, 'x'.repeat(600)]], `result${n}`),
    )
  }

  messages.push(said('Done reading', 'last'))

  return withOutcomes(messages)
}

/**
 * Answers by call: `{ t1: [keepCall, keepResult] }`; a call not listed gets
 * 0.9 for both, so it is kept.
 */
export function scoring(
  scores: Readonly<Record<string, readonly [number, number]>>,
): Answerer {
  return id => {
    const [kind, call] = id.split('_')
    const pair = scores[call ?? '']

    if (pair === undefined) {
      return 0.9
    }

    return kind === 'call' ? pair[0] : pair[1]
  }
}

/**
 * A paired call for a test that needs calls without a transcript.
 */
export function callOf(n: number, over: Partial<Call> = {}): Call {
  return {
    id: `t${n}`,
    toolUseId: `u${n}`,
    tool: 'Read',
    input: { file_path: `src/file${n}.ts` },
    callIndex: n * 2 - 1,
    resultIndex: n * 2,
    resultChars: 1000,
    isError: false,
    isPinned: false,
    ...over,
  }
}
