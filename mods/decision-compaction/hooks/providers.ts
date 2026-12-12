import type { HttpResponse, PluginOptions } from 'claude-code'

import { decodeGoogle, GOOGLE, GOOGLE_QUESTIONS } from './google'
import { decodeOpenAI, OPENAI } from './openai'
import { headOf } from './state'
import {
  aliasedOf,
  aliasOf,
  BARE,
  bodyOf,
  bytesOf,
  isRecord,
  replyOf,
} from './systemone'
import type { Question, Questions, Reply, Wire } from './systemone'

/**
 * The providers that serve the System One protocol, in the order the
 * manifest lists them. Of two gateways to the same model the one listed
 * first is the one the provider decision offers.
 */
export const PROVIDERS = [
  'typesafe',
  'cloudflare',
  'openrouter',
  'codiv',
  'perplexity',
  'decisions-api-dev',
  'decisionapi-net',
  'openai',
  'google',
  'vertex',
] as const

export type ProviderName = (typeof PROVIDERS)[number]

/**
 * One way to reach one model: the provider that is called and the model name
 * as that provider's request body spells it.
 */
export type Route = {
  provider: ProviderName
  model: string
}

/**
 * What a provider's documentation says a request may hold, in tokens as the
 * provider counts them, or the count a state cut short reports where that
 * is lower.
 *
 * `maxStateTokens` bounds the state together with the longest single
 * question, which is how TypeSafe states its limit; `maxQuestions` is absent
 * where no cap is documented. `maxRequestBytes` is a cap on the UTF-8 bytes
 * of the whole request body, for a provider that states its limit in bytes.
 */
export type Limits = {
  maxStateTokens: number
  maxRequestTokens: number
  maxQuestions?: number
  maxRequestBytes?: number
}

/**
 * The budgets a compaction asks for when the person set none: what a route
 * reads quickly enough, as measured on 2026-10-11, for every request of a
 * compaction to be answered before its deadline. Sixteen requests go out
 * three at a time under thirty seconds, so each one is held to about four
 * and a half seconds with 32 questions in it. Where the state is read once
 * a request, the request takes the provider's whole window, so that a
 * compaction needs fewer of them; where it is read once a question or once
 * a chunk of questions, the request is held to the state and the questions
 * of sixteen calls beside it, since a fuller one is only slower. The
 * budget then holds both to the limits as it does any value the person
 * sets.
 *
 * `maxRequestBytes` is a cap on the UTF-8 bytes of the request body that a
 * route asks for but does not require: past it the provider still answers,
 * only in a mode it documents as slower and less accurate. It is held to
 * the same share as a cap in `Limits`, and lifted when the person sets a
 * request budget of their own, and when the conversation cannot be fitted
 * under it or its calls would then not go in the requests a compaction may
 * send: that mode is for the requests that need it, and the built-in
 * summary is a worse outcome than a slower decision.
 */
export type Wanted = {
  maxStateTokens: number
  maxRequestTokens: number
  maxRequestBytes?: number
}

/**
 * The secrets and the account id the providers need, each present only when
 * one was configured.
 */
export type Credentials = {
  typesafeApiKey?: string
  openrouterApiKey?: string
  cloudflareApiToken?: string
  cloudflareAccountId?: string
  codivApiKey?: string
  perplexityApiKey?: string
  decisionsApiKey?: string
  decisionapiApiKey?: string
  openaiApiKey?: string
  geminiApiKey?: string
  vertexAccessToken?: string
  vertexProject?: string
}

/**
 * The environment variables each credential falls back to when its plugin
 * option is unset, the one read first first. Google's SDKs take its key as
 * `GOOGLE_API_KEY` or `GEMINI_API_KEY` and document that `GOOGLE_API_KEY`
 * "takes precedence" when both are set, so the same order holds here.
 * Vertex AI takes an OAuth access token, the name Google's Terraform
 * provider reads one from, and a project, the name Google's client libraries
 * read one from; with either unset, `register` asks gcloud for it.
 */
const ENV_NAMES = {
  typesafeApiKey: ['TYPESAFE_API_KEY'],
  openrouterApiKey: ['OPENROUTER_API_KEY'],
  cloudflareApiToken: ['CLOUDFLARE_API_TOKEN'],
  cloudflareAccountId: ['CLOUDFLARE_ACCOUNT_ID'],
  codivApiKey: ['CODIV_API_KEY'],
  perplexityApiKey: ['PERPLEXITY_API_KEY'],
  decisionsApiKey: ['DECISIONS_API_KEY'],
  decisionapiApiKey: ['DECISIONAPI_API_KEY'],
  openaiApiKey: ['OPENAI_API_KEY'],
  geminiApiKey: ['GOOGLE_API_KEY', 'GEMINI_API_KEY'],
  vertexAccessToken: ['GOOGLE_OAUTH_ACCESS_TOKEN'],
  vertexProject: ['GOOGLE_CLOUD_PROJECT'],
} as const satisfies Record<keyof Credentials, readonly [string, ...string[]]>

type EnvName = (typeof ENV_NAMES)[keyof Credentials][number]

/**
 * The values of the credential variables as one source holds them.
 */
export type Environment = Partial<Record<EnvName, string | undefined>>

/**
 * One request as `$.http.fetch` takes it.
 */
type Exchange = {
  url: string
  init: { method: 'POST'; headers: Record<string, string>; body: string }
}

/**
 * Everything that differs between providers. The call path and the answer
 * validation are shared, so a provider is this record and nothing else.
 */
type Descriptor = {
  /**
   * The provider's name as a sentence about it spells it.
   */
  title: string
  defaultModel: string
  /**
   * The models the provider is offered with in the routing decision.
   */
  models: readonly string[]
  /**
   * The model family a model of this provider is, which is what two routes
   * are compared by: the same Jev is served directly and through gateways.
   */
  family: (model: string) => string
  /**
   * True for a provider that forwards to a model another provider hosts.
   */
  isGateway: boolean
  limits: Limits
  /**
   * The limits of a model that holds less or more than `limits`, for a
   * provider whose models differ; `limits` stands for any other model.
   */
  modelLimitsOf?: (model: string) => Limits | undefined
  /**
   * The budgets asked for when the person set none.
   */
  wanted: Wanted
  /**
   * The budgets of a model that reads faster or slower than `wanted`
   * assumes; `wanted` stands for any other model.
   */
  modelWantedOf?: (model: string) => Wanted | undefined
  /**
   * True for a provider whose `usage.input_tokens` counts the state once
   * for every question of the request, so that what one reading of the
   * state took is the count divided by the questions asked.
   */
  countsStatePerQuestion?: true
  /**
   * Whether a model counts the state once for every question, for a
   * provider whose models differ in this; `countsStatePerQuestion` stands
   * for every model when it is set.
   */
  modelCountsStatePerQuestionOf?: (model: string) => true | undefined
  /**
   * True for a provider that refuses a request too long for its window
   * rather than cutting the state, so that its count of input tokens is
   * never read as a cut.
   */
  refusesOverlong?: true
  needs: readonly (keyof Credentials)[]
  bodyModelOf: (model: string) => string
  urlOf: (model: string, credentials: Credentials) => string
  tokenOf: (credentials: Credentials) => string | undefined
  /**
   * The header the credential is sent in as it is, for a provider that
   * takes its key in a header of its own; any other provider is sent
   * `authorization: Bearer` and the credential.
   */
  keyHeader?: string
  wire: Wire
  /**
   * Takes the response out of whatever the provider wraps it in and into
   * the System One shape the readers of a reply take, given the questions
   * the request asked.
   */
  unwrap: (
    payload: unknown,
    credentials: Credentials,
    asked: Questions,
  ) => unknown
}

/**
 * What each Clef model holds, as measured on 2026-10-11. A text state too
 * long for the window is cut without a word, and the reply then counts
 * exactly the figures below: 64,000 on `clef` and `clef-omni`, 24,000 on
 * `clef-flash`. Those are the limits, not the 65,536 and 24,576 the
 * catalogue states for `clef` and `clef-flash`, since a cut is only seen
 * at the count it reports. Every model takes 1 to 64 questions (HTTP 422
 * above that).
 */
const CLOUDFLARE_LIMITS = {
  clef: { maxStateTokens: 64_000, maxRequestTokens: 64_000, maxQuestions: 64 },
  'clef-flash': {
    maxStateTokens: 24_000,
    maxRequestTokens: 24_000,
    maxQuestions: 64,
  },
  'clef-omni': {
    maxStateTokens: 64_000,
    maxRequestTokens: 64_000,
    maxQuestions: 64,
  },
} as const satisfies Record<string, Limits>

/**
 * What each Clef model is asked for. With 32 questions, `clef` answered a
 * 30,000-token state in 4.1 seconds and a 49,000-token one in 7.4,
 * `clef-flash` a 10,000-token one in 3.1 and a 19,000-token one in 5.3,
 * and `clef-omni` a 49,000-token one in 3.4.
 */
const CLOUDFLARE_WANTED = {
  clef: { maxStateTokens: 30_000, maxRequestTokens: 54_400 },
  'clef-flash': { maxStateTokens: 14_000, maxRequestTokens: 20_400 },
  'clef-omni': { maxStateTokens: 45_000, maxRequestTokens: 54_400 },
} as const satisfies Record<keyof typeof CLOUDFLARE_LIMITS, Wanted>

const CLOUDFLARE_MODELS = Object.keys(CLOUDFLARE_LIMITS) as readonly (
  keyof typeof CLOUDFLARE_LIMITS
)[]

/**
 * How many questions one request to either Decisions reseller may hold.
 */
const RESELLER_QUESTIONS = 8

/**
 * The two Decisions resellers state their cap in bytes: the state and the
 * questions of a request within 32 KiB, and at most eight questions. Both
 * serve TypeSafe's Jev 1.13 and 1.14, which TypeSafe documents with the
 * same window, so the token figures are that window. They do not bind:
 * 32 KiB of English is far fewer tokens, and the state is fitted to the
 * byte cap as well. They stand against what the provider counts, so a
 * reply that counts the whole window is still read as a state that was cut
 * short.
 */
const RESELLER: Limits = {
  maxStateTokens: 32_000,
  maxRequestTokens: 64_000,
  maxQuestions: RESELLER_QUESTIONS,
  maxRequestBytes: 32_768,
}

/**
 * The longest alias a request to decisions-api.dev can carry: the one of
 * the last place the question cap allows. A question is measured under it,
 * whatever its own id, since the alias is what is sent.
 */
const LONGEST_ALIAS = aliasOf(RESELLER_QUESTIONS - 1)

/**
 * The System One body with every question id replaced by its place in the
 * request, `q0`, `q1`, …. decisions-api.dev accepts a question id of a
 * letter first, then letters, digits, `_` or `-`, 64 characters at most;
 * the mod's ids may hold `.` and run to 100 characters.
 */
const ALIASED: Wire = {
  encode: (model, state, questions) =>
    bodyOf(model, state, aliasedOf(questions)),
  questionJsonOf: (_id, question) =>
    BARE.questionJsonOf(LONGEST_ALIAS, question),
  stateJsonOf: BARE.stateJsonOf,
  tokensPerQuestion: 0,
}

/**
 * A Jev id as TypeSafe or a gateway to it names it: bare (`jev-latest`,
 * `jev-1.14.0`), which OpenRouter maps onto TypeSafe's namespace before
 * routing, or under that namespace (`typesafe/jev-1.14`) or its alias
 * (`~typesafe/jev-latest`). The namespace alone does not make a model Jev:
 * any other model TypeSafe publishes there is a model of its own.
 */
const JEV = /^(?:~?typesafe\/)?jev(?:-|$)/

/**
 * A Jev id that pins a release, captured as major and minor version: the
 * `jev-1.14.0` TypeSafe takes, the `typesafe/jev-1.14` of the gateways, and
 * the `typesafe/jev-1.14-20261014` a gateway's reply names.
 */
const JEV_RELEASE = /^(?:~?typesafe\/)?jev-(\d+\.\d+)(?:[.-]|$)/

/**
 * The release each provider's Jev aliases named on 2026-10-16. An alias
 * moves when a release ships, and not at every provider at once: TypeSafe's
 * own `jev-latest` was still Jev 1.13, its `jev-preview` Jev 1.14, while
 * OpenRouter's `~typesafe/jev-latest`, which "tracks the newest release",
 * already answered as Jev 1.14. decisions-api.dev's `jev-latest` answered
 * as Jev 1.13.
 * decisionapi.net documents Jev 1.14 as its default and its
 * `~typesafe/jev-latest` as 1.14; its reply names no model, so that is
 * documented, not measured.
 */
const JEV_ALIASES: Partial<
  Record<ProviderName, Readonly<Record<string, string>>>
> = {
  typesafe: { 'jev-latest': '1.13', 'jev-preview': '1.14' },
  openrouter: { 'jev-latest': '1.14', '~typesafe/jev-latest': '1.14' },
  'decisions-api-dev': { 'jev-latest': '1.13' },
  'decisionapi-net': { 'jev-latest': '1.14', '~typesafe/jev-latest': '1.14' },
}

/**
 * The family of a model at a provider that serves TypeSafe's Jev: one
 * family for each Jev release, since two releases are two models, and the
 * model itself for anything that is not Jev. A Jev alias whose release is
 * not known is the family `jev`, which no pinned release joins.
 */
function jevFamilyOf(provider: ProviderName): (model: string) => string {
  return model => {
    const named = model.trim()

    if (!JEV.test(named)) {
      return named
    }

    const aliases = JEV_ALIASES[provider] ?? {}
    const release =
      JEV_RELEASE.exec(named)?.[1] ??
      (Object.hasOwn(aliases, named) ? aliases[named] : undefined)

    return release === undefined ? 'jev' : `jev-${release}`
  }
}

/**
 * The window of any other model OpenRouter forwards that is not Jev and
 * that `OPENROUTER_MODEL_LIMITS` gives no window: what the mod holds a
 * model to whose limit no one documented.
 */
const OPENROUTER_OTHER_WINDOW = 32_000

/**
 * What some models OpenRouter forwards take, where it differs from 64
 * questions, the state counted once, and `OPENROUTER_OTHER_WINDOW`.
 *
 * The window, as measured on 2026-10-11 where OpenRouter cuts a state,
 * below the window its listing states: its Clef and Clef-flash cut a state
 * at 16,384 tokens, the window of the cheapest host it routes them to, not
 * at the figures Cloudflare's own endpoint cuts it at; its Clef-omni, which
 * only Cloudflare hosts, cut at 64,000.
 *
 * The questions, as measured on 2026-11-03 with requests of 40 and 58
 * questions. Nace's drex-max and drex-v2.0 refused more than 16 questions
 * (HTTP 422, "questions must be an object of 1..16 questions", "too many
 * questions (40); limit is 16") and Together's tev1 more than 32 (HTTP 400,
 * "Tev1 accepts at most 32 questions per request"). Upstage's solar-decide
 * answered 8 to 12 questions in a median of 16 seconds and did not answer
 * 40 within 30 seconds. Upstage's solar-decide-flash and Respan's span-02
 * answered, but their `usage.input_tokens` counted the state once for
 * every question (87,192 and 89,030 tokens on 40 questions, 1,042,485 and
 * 1,173,565 on 58), so what one reading took is the count divided by the
 * questions asked.
 *
 * In the full run of the same day, at 32 questions a request, Together's
 * tev1 refused requests (HTTP 400, "Tev1 sends state once per question;
 * the prompts for 32 questions exceed the 1048576-byte limit") and its
 * counts on others were read as cuts, so it is asked 8 and counted per
 * question; asked so, it answered every scenario probed within the 32,000
 * window, which it keeps. Upstage's solar-decide missed the 30-second
 * deadline at 32 and its counts, too, were of the state once a question,
 * so it is asked 8 and counted per question; asked so, it answered what
 * fits in one or two requests and missed the deadline on every scenario
 * that needs three or more.
 */
const OPENROUTER_MODEL_LIMITS: Readonly<
  Record<
    string,
    { maxQuestions?: number; countsStatePerQuestion?: true; window?: number }
  >
> = {
  'cloudflare/clef': { window: 16_384 },
  'cloudflare/clef-flash': { window: 16_384 },
  'cloudflare/clef-omni': { window: 64_000 },
  'nace-ai/drex-max': { maxQuestions: 16 },
  'nace-ai/drex-v2.0': { maxQuestions: 16 },
  'togethercomputer/tev1-4b-experimental': {
    maxQuestions: 8,
    countsStatePerQuestion: true,
  },
  'upstage/solar-decide': { maxQuestions: 8, countsStatePerQuestion: true },
  'upstage/solar-decide-flash': {
    maxQuestions: 32,
    countsStatePerQuestion: true,
  },
  'respan/span-02': { countsStatePerQuestion: true },
}

/**
 * The entry of `OPENROUTER_MODEL_LIMITS` for a model, by its id as written
 * or with white space around it; none for a model the table does not name,
 * an object key such as `constructor` included.
 */
function openrouterModelLimitsOf(
  model: string,
): (typeof OPENROUTER_MODEL_LIMITS)[string] | undefined {
  const named = model.trim()

  return Object.hasOwn(OPENROUTER_MODEL_LIMITS, named)
    ? OPENROUTER_MODEL_LIMITS[named]
    : undefined
}

/**
 * The text OpenRouter sends to Jev in TypeSafe's default mode: "Requests
 * with more than about 32,000 bytes of text, and every request with an
 * image, run in TypeSafe's long-context mode, which TypeSafe says is slower
 * and less accurate than staying within its default limits."
 */
const OPENROUTER_DEFAULT_MODE_BYTES = 32_000

/**
 * The Workers AI catalogue prefix; a Cloudflare model is `clef` in the body
 * and this prefix plus `clef` in the URL.
 */
const CLOUDFLARE_PREFIX = '@cf/cloudflare/'

/**
 * How much is quoted of a text this mod did not write (an error body, a
 * failure envelope, the host's reason for refusing a call): enough to read
 * the reason, short enough for one toast line.
 */
export const REASON_CHARS = 160

/**
 * The shortest value treated as a secret when a text is redacted. A shorter
 * one is not a key any of the providers issues, and replacing it wherever
 * its few characters occur would garble the ordinary words around it.
 */
const MIN_SECRET_CHARS = 8

/**
 * What stands where a credential was. It holds no part of what it replaces,
 * not even the word that announced it.
 */
const REDACTED = '[redacted]'

/**
 * An `Authorization` value as a response may echo it: the scheme and the
 * token after it, whoever's token that is. The two are separated by white
 * space in a header, and by a colon or an equals sign where the header was
 * written out as a field (`Bearer: ...`, `bearer=...`).
 */
const BEARER = /bearer(?:\s*[:=]\s*|\s+)[^\s"'<>]+/gi

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== ''
    ? value.trim()
    : undefined
}

/**
 * A Cloudflare model's short name, whether it was given so or by its
 * catalogue id.
 */
function cloudflareShortOf(model: string): string {
  const named = model.trim()

  return named.startsWith(CLOUDFLARE_PREFIX)
    ? named.slice(CLOUDFLARE_PREFIX.length)
    : named
}

/**
 * Accepts a Cloudflare model by its short name or its catalogue id, and
 * answers the short name. The body's `model` must name one of the Clef
 * models, so any other name is refused here rather than by a 4xx after the
 * state was sent.
 */
function cloudflareModelOf(model: string): string {
  const short = cloudflareShortOf(model)

  if (!CLOUDFLARE_MODELS.some(known => known === short)) {
    throw new Error(
      `cloudflare serves ${CLOUDFLARE_MODELS.slice(0, -1).join(', ')} and ` +
        `${CLOUDFLARE_MODELS.at(-1)}, not ${JSON.stringify(model.trim())}`,
    )
  }

  return short
}

/**
 * The limits of a Clef model, by its short name or its catalogue id.
 */
function cloudflareLimitsOf(model: string): Limits | undefined {
  const short = cloudflareShortOf(model)

  return Object.hasOwn(CLOUDFLARE_LIMITS, short)
    ? CLOUDFLARE_LIMITS[short as keyof typeof CLOUDFLARE_LIMITS]
    : undefined
}

/**
 * The budgets a Clef model is asked for, by its short name or its
 * catalogue id.
 */
function cloudflareWantedOf(model: string): Wanted | undefined {
  const short = cloudflareShortOf(model)

  return Object.hasOwn(CLOUDFLARE_WANTED, short)
    ? CLOUDFLARE_WANTED[short as keyof typeof CLOUDFLARE_WANTED]
    : undefined
}

/**
 * The first message of a Workers AI envelope's `errors` list.
 */
function envelopeErrorOf(payload: Record<string, unknown>): string | undefined {
  const first = Array.isArray(payload.errors) ? payload.errors[0] : undefined

  return isRecord(first) ? textOf(first.message) : undefined
}

/**
 * The error for a response envelope that reports failure, quoting the
 * reason it gives.
 */
function envelopeFailure(
  reason: string | undefined,
  credentials: Credentials,
): Error {
  return new Error(
    'the response envelope reports failure: ' +
      briefOf(reason ?? '', credentials),
  )
}

/**
 * Takes a Workers AI response out of its `{ result, success, errors }`
 * envelope. A body that is already a bare reply is passed through, because
 * the envelope is documented for the REST API in general and not for Clef.
 * The reason a failed envelope gives is quoted like any other text of a
 * provider's: redacted and held to one short line.
 */
function unwrapCloudflare(payload: unknown, credentials: Credentials): unknown {
  if (!isRecord(payload)) {
    return payload
  }

  if (payload.success === false) {
    throw envelopeFailure(envelopeErrorOf(payload), credentials)
  }

  return isRecord(payload.result) ? payload.result : payload
}

/**
 * Takes a response out of the `{ code, message, data: { result } }` envelope
 * the two Decisions resellers answer with. A `code` other than 0, or no
 * `result`, is a failure, and the envelope's `message` is quoted as its
 * reason like any other text of a provider's: redacted and held to one
 * short line.
 */
function unwrapDataEnvelope(
  payload: unknown,
  credentials: Credentials,
): Record<string, unknown> {
  const data = isRecord(payload) ? payload.data : undefined
  const result = isRecord(data) ? data.result : undefined

  if (!isRecord(payload) || payload.code !== 0 || !isRecord(result)) {
    throw envelopeFailure(
      isRecord(payload) ? textOf(payload.message) : undefined,
      credentials,
    )
  }

  return result
}

/**
 * A reply whose questions were sent by their place (`aliasedOf`), with
 * every answer back under the id of the question asked in that place. An
 * answer under a name that was not sent is refused: it answers nothing that
 * was asked. Both maps have no prototype, so an id or a name such as
 * `__proto__` is an ordinary key.
 */
function unaliased(
  result: Record<string, unknown>,
  credentials: Credentials,
  asked: Questions,
): unknown {
  if (!isRecord(result.answers)) {
    return result
  }

  const idOf: Record<string, string> = Object.create(null)
  const answers: Record<string, unknown> = Object.create(null)

  Object.keys(asked).forEach((id, index) => {
    idOf[aliasOf(index)] = id
  })

  for (const [alias, answer] of Object.entries(result.answers)) {
    const id = Object.hasOwn(idOf, alias) ? idOf[alias] : undefined

    if (id === undefined) {
      throw new Error(
        `answered ${briefOf(alias, credentials)}, which was not asked`,
      )
    }

    answers[id] = answer
  }

  return { ...result, answers }
}

/**
 * A model name as configured, without the white space around it: how most
 * providers' bodies spell it.
 */
const TRIMMED = (model: string) => model.trim()

/**
 * A response that already is a bare System One reply.
 */
const AS_SENT = (payload: unknown) => payload

/**
 * What Jev is asked for in TypeSafe's default mode, which holds a request
 * to 64,000 tokens and the state with any one question to 32,000: both
 * windows, since Jev reads either in well under a second. The two resellers
 * are asked for the same; their byte cap binds long before it does.
 */
const JEV_WANTED: Wanted = { maxStateTokens: 27_000, maxRequestTokens: 54_400 }

/**
 * What OpenRouter's Jev is asked for: a body small enough that OpenRouter
 * keeps it in TypeSafe's default mode, whose windows the token budgets are
 * then those of. Where the cap is lifted (`Wanted`), a request runs in the
 * long-context mode, held to the same token budgets unless the person set
 * larger ones, up to OpenRouter's window.
 */
const OPENROUTER_JEV_WANTED: Wanted = {
  ...JEV_WANTED,
  maxRequestBytes: OPENROUTER_DEFAULT_MODE_BYTES,
}

/**
 * What a model OpenRouter forwards that is not Jev is asked for, before the
 * window it is held to.
 */
const OPENROUTER_OTHER_WANTED: Wanted = {
  maxStateTokens: 27_000,
  maxRequestTokens: 27_200,
}

/**
 * What Gemini Decision 1 is asked for. The deadline does not bind here: on
 * 2026-11-25 a state the mod estimated at 25,001 tokens, with 32
 * questions, was answered in 0.78 and 0.46 seconds; larger states were not
 * measured. What binds is Google's rate limit. These keep the requests of
 * one compaction, at most `MAX_REQUESTS` (16) of them, within the
 * 1,000,000 input tokens a minute Google documents for its first paid
 * tier, 16 requests of 54,400 tokens being 870,400 by the mod's estimate,
 * which runs above Google's own count. Its free tier allows 50,000 a
 * minute, which one compaction of more than one request can exceed
 * (HTTP 429).
 */
const GOOGLE_WANTED: Wanted = {
  maxStateTokens: 27_000,
  maxRequestTokens: 54_400,
}

/**
 * The model Vertex AI serves as Gemini Decision 1. Its guide names the two
 * models of its preview `gemini-decision-exp` (Gemini Decision 1) and
 * `gemini-decision-exp2` (Gemini Decision 2), so the first is the same model
 * the Gemini Developer API serves as `gemini-decision-1`.
 */
const VERTEX_DECISION_1 = 'gemini-decision-exp'

/**
 * Where Vertex AI is called; a response from under it that refuses the
 * token (HTTP 401) is one whose token `register` gives up.
 */
export const VERTEX_ORIGIN = 'https://aiplatform.googleapis.com/'

/**
 * What a model on Vertex AI is asked for: the budgets of `google`, since
 * neither the deadline nor a rate limit binds at them. On 2026-12-12
 * Gemini Decision 2 answered a state the mod estimated at 26,135 tokens with
 * 112 questions in one request (27,065 input tokens counted) in 0.54 to
 * 0.64 seconds, and a compaction of two requests on a 26,852-token state
 * with 368 questions in 0.69 to 1.15; Gemini Decision 1 took 0.56 to 0.82
 * seconds on the same. Larger states were not measured. Vertex AI's guide
 * documents no tokens-a-minute limit, and 300 queries a minute for Gemini
 * Decision 2 against the 17 requests a compaction sends at most.
 */
const VERTEX_WANTED: Wanted = {
  maxStateTokens: 27_000,
  maxRequestTokens: 54_400,
}

const TABLE: Record<ProviderName, Descriptor> = {
  // TypeSafe documents Jev 1.13 and Jev 1.14 alike: a request within 64,000
  // tokens, the state with any one question within 32,000, and no cap on
  // the questions. A request over either is refused with HTTP 400
  // (`max_tokens_exceeded`), never cut; on 2026-10-16 both releases did
  // so. Its `TypeSafe-Danger-Zone-Long-Context` header raises both windows
  // to "262k" tokens in a mode TypeSafe calls slower and less accurate, so
  // it is never sent.
  typesafe: {
    title: 'TypeSafe',
    defaultModel: 'jev-latest',
    models: ['jev-latest', 'jev-1.14.0'],
    family: jevFamilyOf('typesafe'),
    isGateway: false,
    limits: { maxStateTokens: 32_000, maxRequestTokens: 64_000 },
    // With 32 questions, Jev 1.13 answered a 27,000-token state in 0.36
    // seconds at most and Jev 1.14 in 0.36; 1,500 questions on 24,000
    // tokens took Jev 1.14 0.85 seconds (2026-10-16). Time never binds.
    wanted: JEV_WANTED,
    needs: ['typesafeApiKey'],
    bodyModelOf: TRIMMED,
    urlOf: () => 'https://api.typesafe.ai/v1/systemone',
    tokenOf: credentials => credentials.typesafeApiKey,
    wire: BARE,
    unwrap: AS_SENT,
  },
  cloudflare: {
    title: 'Cloudflare',
    defaultModel: 'clef',
    models: CLOUDFLARE_MODELS,
    family: model => model,
    isGateway: false,
    limits: CLOUDFLARE_LIMITS.clef,
    modelLimitsOf: cloudflareLimitsOf,
    wanted: CLOUDFLARE_WANTED.clef,
    modelWantedOf: cloudflareWantedOf,
    needs: ['cloudflareApiToken', 'cloudflareAccountId'],
    bodyModelOf: cloudflareModelOf,
    urlOf: (model, credentials) =>
      'https://api.cloudflare.com/client/v4/accounts/' +
      `${encodeURIComponent(credentials.cloudflareAccountId ?? '')}/ai/run/` +
      `${CLOUDFLARE_PREFIX}${model}`,
    tokenOf: credentials => credentials.cloudflareApiToken,
    wire: BARE,
    unwrap: unwrapCloudflare,
  },
  // OpenRouter documents Jev's window as 262,144 tokens for the state and
  // the questions together, on Jev 1.13 and 1.14 alike, with no question
  // cap. A request of more than about 32,000 bytes of text runs in
  // TypeSafe's long-context mode, so Jev is asked for a body within that
  // (`OPENROUTER_JEV_WANTED`). Its alias for the newest Jev is
  // `~typesafe/jev-latest`. An id that has an author prefix is sent on as
  // written, so the same name without the `~` is an id its documentation
  // does not list. Any other model it forwards has limits of its own
  // (`limitsOf`), and some count the state once a question
  // (`OPENROUTER_MODEL_LIMITS`).
  openrouter: {
    title: 'OpenRouter',
    defaultModel: '~typesafe/jev-latest',
    models: ['~typesafe/jev-latest'],
    family: jevFamilyOf('openrouter'),
    isGateway: true,
    limits: { maxStateTokens: 262_144, maxRequestTokens: 262_144 },
    modelCountsStatePerQuestionOf: model =>
      openrouterModelLimitsOf(model)?.countsStatePerQuestion,
    wanted: OPENROUTER_JEV_WANTED,
    modelWantedOf: model =>
      JEV.test(model.trim()) ? undefined : OPENROUTER_OTHER_WANTED,
    needs: ['openrouterApiKey'],
    bodyModelOf: TRIMMED,
    urlOf: () => 'https://openrouter.ai/api/v1/systemone',
    tokenOf: credentials => credentials.openrouterApiKey,
    wire: BARE,
    unwrap: AS_SENT,
  },
  // Codiv serves its own open Jev, which answers as `openjev-0.1` and is a
  // model of its own, not TypeSafe's Jev; at Codiv `jev-latest` is an alias
  // of it. Its window is 65,536 tokens for the state and the questions
  // together, and it advises about 60,000 for the state. It documents no
  // fixed question cap, but on 2026-10-11 it refused 300 questions with
  // HTTP 400 ("at most 256 questions per request"). It answers questions in
  // chunks of about thirteen and its `usage.input_tokens` counts the state
  // once a chunk: 32 questions on a 30,000-token state counted 90,946. A
  // state too long for the window is refused with HTTP 400, never cut.
  codiv: {
    title: 'Codiv',
    defaultModel: 'openjev-latest',
    models: ['openjev-latest'],
    family: model => (/^(?:open)?jev(?:-|$)/.test(model) ? 'openjev' : model),
    isGateway: false,
    limits: {
      maxStateTokens: 60_000,
      maxRequestTokens: 65_536,
      maxQuestions: 256,
    },
    refusesOverlong: true,
    // 32 questions on a 30,000-token state took 4.8 seconds, and 128 on a
    // 49,000-token one took 24.
    wanted: { maxStateTokens: 25_000, maxRequestTokens: 30_000 },
    needs: ['codivApiKey'],
    bodyModelOf: TRIMMED,
    urlOf: () => 'https://api.codiv.ai/v1/systemone',
    tokenOf: credentials => credentials.codivApiKey,
    wire: BARE,
    unwrap: AS_SENT,
  },
  // Perplexity refuses any model but its own deciders (HTTP 400, "Invalid
  // model"), Jev included. A request must stay under 262,144 input tokens,
  // the state and every question counted, and holds 1 to 128 questions.
  // Its `usage.input_tokens` counts the state again for every question: on
  // 2026-10-11 the same state cost 108, 216 and 864 tokens with 1, 2 and 8
  // questions, and 8 questions reported as 312,744 tokens were answered.
  perplexity: {
    title: 'Perplexity',
    defaultModel: 'pplx-decider-v1.1-27b',
    models: ['pplx-decider-v1.1-27b'],
    family: model =>
      /^pplx-decider(?:-|$)/.test(model) ? 'pplx-decider' : model,
    isGateway: false,
    limits: {
      maxStateTokens: 262_143,
      maxRequestTokens: 262_143,
      maxQuestions: 128,
    },
    countsStatePerQuestion: true,
    // 32 questions on a 15,000-token state took 6.3 seconds, and 8 on a
    // 30,000-token one 3.1: the time goes with the state times the questions.
    // A call's two questions name it and nothing of its input, about 120
    // tokens, so the 4,000 beside the state hold 16 to 32 calls.
    wanted: { maxStateTokens: 10_000, maxRequestTokens: 14_000 },
    needs: ['perplexityApiKey'],
    bodyModelOf: TRIMMED,
    urlOf: () => 'https://api.perplexity.ai/v1/decisions',
    tokenOf: credentials => credentials.perplexityApiKey,
    wire: BARE,
    unwrap: AS_SENT,
  },
  // The two Decisions resellers forward to TypeSafe's Jev and wrap the
  // reply in an envelope of their own. decisions-api.dev alone restricts
  // question ids, so its requests name questions by their place. It names
  // Jev 1.14 `typesafe/jev-1.14` and refuses TypeSafe's own ids for it
  // (`jev-1.14.0`, `jev-preview`); its `jev-latest` answered as Jev 1.13 on
  // 2026-10-16.
  'decisions-api-dev': {
    title: 'decisions-api.dev',
    defaultModel: 'jev-latest',
    models: ['jev-latest', 'typesafe/jev-1.14'],
    family: jevFamilyOf('decisions-api-dev'),
    isGateway: true,
    limits: RESELLER,
    wanted: JEV_WANTED,
    needs: ['decisionsApiKey'],
    bodyModelOf: TRIMMED,
    urlOf: () => 'https://decisions-api.dev/v1/systemone',
    tokenOf: credentials => credentials.decisionsApiKey,
    wire: ALIASED,
    unwrap: (payload, credentials, asked) =>
      unaliased(unwrapDataEnvelope(payload, credentials), credentials, asked),
  },
  // decisionapi.net states "1–8 questions per request and a JSON request
  // body of at most 32 KiB, including state and questions". It documents
  // Jev 1.14 as its default.
  'decisionapi-net': {
    title: 'decisionapi.net',
    defaultModel: 'jev-latest',
    models: ['jev-latest'],
    family: jevFamilyOf('decisionapi-net'),
    isGateway: true,
    limits: RESELLER,
    wanted: JEV_WANTED,
    needs: ['decisionapiApiKey'],
    bodyModelOf: TRIMMED,
    urlOf: () => 'https://decisionapi.net/v1/systemone',
    tokenOf: credentials => credentials.decisionapiApiKey,
    wire: BARE,
    unwrap: unwrapDataEnvelope,
  },
  // OpenAI takes the same questions in a body of its own shape and answers
  // in a list. Its Decisions API documents 1 to 200 questions a request and
  // no token limit of its own. On 2026-10-11 it refused more than 200
  // questions (HTTP 400, "maximum length 200") and answered a state of
  // 300,162 input tokens in under two seconds. A request over "272K" input
  // tokens is billed at twice the rate, so that is the window it is held
  // to. It refuses a request too long rather than
  // cutting it, so a reply counting the whole window is one whose estimate
  // drifted past the price step, and is discarded all the same.
  openai: {
    title: 'OpenAI',
    defaultModel: 'gpt-6-luna',
    models: ['gpt-6-luna'],
    family: model => model,
    isGateway: false,
    limits: {
      maxStateTokens: 272_000,
      maxRequestTokens: 272_000,
      maxQuestions: 200,
    },
    // A 225,000-token state with 32 questions took 1.6 seconds.
    wanted: { maxStateTokens: 200_000, maxRequestTokens: 231_200 },
    needs: ['openaiApiKey'],
    bodyModelOf: TRIMMED,
    urlOf: () => 'https://api.openai.com/v1/decisions',
    tokenOf: credentials => credentials.openaiApiKey,
    wire: OPENAI,
    unwrap: (payload, _credentials, asked) => decodeOpenAI(payload, asked),
  },
  // Google's Decisions API serves Gemini Decision 1 alone, on the Gemini
  // Developer API. It takes the key in `x-goog-api-key`, the state as text
  // in `input`, and question keys of letters, digits, `_` and `-`, so its
  // requests name questions by their place. It documents a window of
  // 262,144 tokens "across shared input and all questions", 1 to 1,000
  // questions a request, the shared input counted once a request whatever
  // the number of questions, and an HTTP 400 for a request over a limit.
  // That a request too long is refused and never cut is documented, not
  // measured, so a reply that counts the whole window is still discarded.
  // On 2026-11-25 it refused a dotted question key with HTTP 400, and the
  // mod's estimate of a state was 1.74 to 1.92 times what it counted
  // (25,001 estimated, 16,741 counted with 32 questions).
  google: {
    title: 'Google',
    defaultModel: 'gemini-decision-1',
    models: ['gemini-decision-1'],
    family: model => model,
    isGateway: false,
    limits: {
      maxStateTokens: 262_144,
      maxRequestTokens: 262_144,
      maxQuestions: GOOGLE_QUESTIONS,
    },
    wanted: GOOGLE_WANTED,
    needs: ['geminiApiKey'],
    bodyModelOf: TRIMMED,
    urlOf: () => 'https://generativelanguage.googleapis.com/v1beta/decisions',
    tokenOf: credentials => credentials.geminiApiKey,
    keyHeader: 'x-goog-api-key',
    wire: GOOGLE,
    unwrap: (payload, credentials, asked) =>
      unaliased(decodeGoogle(payload, asked), credentials, asked),
  },
  // Vertex AI serves the Decisions API as a pre-GA preview to allowlisted
  // projects only: Gemini Decision 2 (`gemini-decision-exp2`) and Gemini
  // Decision 1 (`gemini-decision-exp`), at the `global` location alone. Its
  // guide gives the request and the response the schema of the Gemini
  // Developer API's, which held on 2026-12-12 for both models, so the wire
  // and the reading are Google's. It takes a Google Cloud OAuth access token
  // as a bearer, and documents the same window and question cap. Each model
  // has its own quota, 300 queries a minute for Gemini Decision 2, far above
  // the requests of one compaction.
  vertex: {
    title: 'Vertex AI',
    defaultModel: 'gemini-decision-exp2',
    models: ['gemini-decision-exp2'],
    family: model =>
      model.trim() === VERTEX_DECISION_1 ? 'gemini-decision-1' : model.trim(),
    isGateway: false,
    limits: {
      maxStateTokens: 262_144,
      maxRequestTokens: 262_144,
      maxQuestions: GOOGLE_QUESTIONS,
    },
    wanted: VERTEX_WANTED,
    needs: ['vertexAccessToken', 'vertexProject'],
    bodyModelOf: TRIMMED,
    urlOf: (_model, credentials) =>
      `${VERTEX_ORIGIN}v1beta1/projects/` +
      `${encodeURIComponent(credentials.vertexProject ?? '')}/locations/` +
      'global/decisions',
    tokenOf: credentials => credentials.vertexAccessToken,
    wire: GOOGLE,
    unwrap: (payload, credentials, asked) =>
      unaliased(decodeGoogle(payload, asked), credentials, asked),
  },
}

/**
 * Narrows a configured value to a provider name.
 *
 * @param value the value of the `provider` option
 * @returns the provider, or undefined when the value names none
 */
export function providerOf(value: unknown): ProviderName | undefined {
  return PROVIDERS.find(name => name === value)
}

/**
 * The limits a request over a route must keep to. A provider whose models
 * hold different amounts answers for the model named. OpenRouter is a
 * gateway: a request it forwards is also held to what the model's own host
 * accepts. Its Jev window is documented, and no question cap with it. Any
 * other model it serves is held to Cloudflare's 64 questions as well,
 * because Clef, the one other System One model, is served there and refuses
 * a request with more (HTTP 422, "Dictionary should have at most 64
 * items"), unless `OPENROUTER_MODEL_LIMITS` holds it to fewer. A model
 * that table gives a window, such as a Clef model held to where OpenRouter
 * cuts it, is held to that window, and any other model to the window of a
 * model whose limit no one documented.
 *
 * @param route the provider and the model
 * @returns its limits
 */
export function limitsOf(route: Route): Limits {
  const { limits, modelLimitsOf } = TABLE[route.provider]

  if (route.provider === 'openrouter' && !JEV.test(route.model.trim())) {
    const named = openrouterModelLimitsOf(route.model)
    const window = named?.window ?? OPENROUTER_OTHER_WINDOW

    return {
      maxStateTokens: window,
      maxRequestTokens: window,
      maxQuestions: named?.maxQuestions ?? TABLE.cloudflare.limits.maxQuestions,
    }
  }

  return modelLimitsOf?.(route.model) ?? limits
}

/**
 * The budgets a compaction over a route asks for when the person set none.
 *
 * @param route the provider and the model
 * @returns the state and request budgets, before the limits hold them
 */
export function wantedOf(route: Route): Wanted {
  const { wanted, modelWantedOf } = TABLE[route.provider]

  return modelWantedOf?.(route.model) ?? wanted
}

/**
 * The models a provider is offered with in the routing decision.
 *
 * @param provider the provider
 * @returns the model names as its body spells them
 */
export function modelsOf(provider: ProviderName): readonly string[] {
  return TABLE[provider].models
}

/**
 * The model family a route reaches: a gateway's route to Jev is the same
 * Jev that TypeSafe serves directly.
 *
 * @param route the route
 * @returns the family, the model name itself for a model of its own
 */
export function familyOf(route: Route): string {
  return TABLE[route.provider].family(route.model)
}

/**
 * Names a gateway as a sentence about it spells the name.
 *
 * @param provider the provider
 * @returns the name, or undefined for a provider that hosts its models
 */
export function gatewayOf(provider: ProviderName): string | undefined {
  const described = TABLE[provider]

  return described.isGateway ? described.title : undefined
}

/**
 * The UTF-8 bytes a request over a route takes besides its questions: the
 * body as encoded around one question, less that question as the route's
 * wire format measures it. The model name and the state are counted
 * exactly as they are sent. What is left holds no bracket of the question
 * map or list; each question is measured with brackets of its own and a
 * comma after it, so a body counted this way is over by a few bytes a
 * question, never under.
 *
 * @param route the route
 * @param state what the questions are asked about
 * @returns the byte count
 */
export function bytesBesideOf(route: Route, state: unknown): number {
  const described = TABLE[route.provider]
  const question: Question = { type: 'noul', instructions: '' }
  const body = described.wire.encode(
    described.bodyModelOf(route.model),
    state,
    { q: question },
  )

  return bytesOf(body) - bytesOf(described.wire.questionJsonOf('q', question))
}

/**
 * How a request over a route is written, which is also how its size is
 * estimated.
 *
 * @param route the route
 * @returns the provider's wire format
 */
export function wireOf(route: Route): Wire {
  return TABLE[route.provider].wire
}

/**
 * Builds the route for a provider: the configured model when one is set, the
 * provider's default otherwise, spelled as the provider's body expects it.
 *
 * @param provider the provider
 * @param model the configured model name, when one is set
 * @returns the route; throws when the provider does not serve the model
 */
export function routeOf(provider: ProviderName, model?: string): Route {
  const described = TABLE[provider]

  return {
    provider,
    model: described.bodyModelOf(textOf(model) ?? described.defaultModel),
  }
}

/**
 * Names the environment variables of the credentials a provider needs and
 * does not have, one entry a credential: its variable, or its variables
 * joined by `or` where any one of them would do. The names are safe to
 * show; the values never are.
 *
 * @param provider the provider
 * @param credentials what was resolved
 * @returns the variable names, empty when the provider can be called
 */
export function missingOf(
  provider: ProviderName,
  credentials: Credentials,
): string[] {
  return TABLE[provider].needs
    .filter(need => credentials[need] === undefined)
    .map(need => ENV_NAMES[need].join(' or '))
}

/**
 * Throws when a provider lacks a credential it needs, naming the variable
 * to set. Checked before any work is done for a request that could not be
 * sent.
 *
 * @param provider the provider
 * @param credentials what was resolved
 */
export function assertConfigured(
  provider: ProviderName,
  credentials: Credentials,
): void {
  const missing = missingOf(provider, credentials)

  if (missing.length > 0) {
    throw new Error(
      `${provider} is not configured: ${missing.join(' and ')} is unset`,
    )
  }
}

/**
 * Names the credential variables that still have no value after the plugin
 * options and one source of the environment were read, among those the given
 * providers need. An empty answer means a further source would add nothing,
 * so it need not be read.
 *
 * @param providers the providers a compaction may call
 * @param options the plugin's options
 * @param read the variables as that source holds them
 * @returns the variable names, each once
 */
export function unresolvedOf(
  providers: readonly ProviderName[],
  options: PluginOptions,
  read: Environment,
): string[] {
  const credentials = credentialsOf(options, read)

  return [
    ...new Set(providers.flatMap(provider => missingOf(provider, credentials))),
  ]
}

/**
 * Keeps only the credentials the given providers need. A credential of a
 * provider that may not be called is dropped here, so no later step can
 * send anything with it.
 *
 * @param providers the providers a compaction may call
 * @param credentials what was resolved
 * @returns the credentials of those providers
 */
export function credentialsFor(
  providers: readonly ProviderName[],
  credentials: Credentials,
): Credentials {
  const needed = new Set(providers.flatMap(provider => TABLE[provider].needs))
  const kept: Credentials = {}

  for (const key of needed) {
    const value = credentials[key]

    if (value !== undefined) {
      kept[key] = value
    }
  }

  return kept
}

/**
 * Lays one source of the credential variables under another: a credential
 * the first source holds wins, and the `env` block of the settings fills the
 * rest. A credential is taken whole from one source: where the process
 * holds any of its variables, the settings hold none of them, so a variable
 * read later in the process does not lose to one read earlier in the
 * settings. The block is read as untyped data, since settings are a plain
 * object.
 *
 * @param read the variables as the process environment holds them
 * @param settingsEnv the `env` key of the merged settings
 * @returns the variables with every gap the settings can fill filled
 */
export function environmentOf(
  read: Environment,
  settingsEnv: unknown,
): Environment {
  const fallback = isRecord(settingsEnv) ? settingsEnv : {}
  const merged: Environment = {}

  for (const names of Object.values(ENV_NAMES)) {
    const source: Record<string, unknown> = names.some(
      name => textOf(read[name]) !== undefined,
    )
      ? read
      : fallback

    for (const name of names) {
      merged[name] = textOf(source[name])
    }
  }

  return merged
}

/**
 * Resolves each credential: the plugin option when it is set, the first of
 * its environment variables that has a value otherwise.
 *
 * @param options the plugin's options
 * @param environment the credential variables, already merged over settings
 * @returns the credentials that have a value
 */
export function credentialsOf(
  options: PluginOptions,
  environment: Environment,
): Credentials {
  const credentials: Credentials = {}

  for (const [key, names] of Object.entries(ENV_NAMES)) {
    const value =
      textOf(options[key]) ??
      names.map(name => textOf(environment[name])).find(Boolean)

    if (value !== undefined) {
      credentials[key as keyof Credentials] = value
    }
  }

  return credentials
}

/**
 * Takes every credential out of a text that is about to be shown.
 *
 * A provider's error body is quoted to the person, and a body may repeat
 * what the request carried: the key itself, or the whole `Authorization`
 * header. Each secret that was resolved is replaced wherever it stands, the
 * longest first so that one secret containing another leaves no remainder,
 * and then anything that follows the word `Bearer`, which covers a token
 * this mod never held. A resolved value under `MIN_SECRET_CHARS` is not
 * replaced by value; the `Bearer` rule still covers it where it follows
 * that word. The account id and the project are not secrets and are left
 * alone.
 *
 * @param text the text
 * @param credentials the resolved credentials
 * @returns the text with `REDACTED` where a credential stood
 */
export function redacted(text: string, credentials: Credentials): string {
  const secrets = PROVIDERS.map(provider =>
    TABLE[provider].tokenOf(credentials),
  )
    .filter(
      (secret): secret is string =>
        secret !== undefined && secret.length >= MIN_SECRET_CHARS,
    )
    .sort((a, b) => b.length - a.length)
  let shown = text

  for (const secret of secrets) {
    shown = shown.split(secret).join(REDACTED)
  }

  return shown.replace(BEARER, REDACTED)
}

/**
 * The C0 and C1 control characters: a terminal acts on them rather than
 * showing them, so a quoted text could move the cursor or recolour what
 * follows it.
 */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g

/**
 * A text this mod did not write, made fit to quote in a message: redacted,
 * on one line, with no control character, and no longer than
 * `REASON_CHARS`.
 *
 * The text is redacted before it is shortened: a cut that fell inside a
 * credential would leave a part of it that no longer matches the whole. The
 * cut never falls between the two halves of a surrogate pair.
 *
 * @param text what a provider or the host said
 * @param credentials the resolved credentials
 * @returns the line to quote; `no reason given` for a text that says nothing
 */
export function briefOf(text: string, credentials: Credentials): string {
  const line = redacted(text, credentials)
    .replace(CONTROL, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  return line === '' ? 'no reason given' : cutOf(line)
}

/**
 * A text held to `REASON_CHARS`: cut there, never between the two halves of
 * a surrogate pair, with `…` where it was cut.
 *
 * @param text the text
 * @returns the text, or its first `REASON_CHARS` characters and `…`
 */
export function cutOf(text: string): string {
  return text.length > REASON_CHARS ? `${headOf(text, REASON_CHARS)}…` : text
}

/**
 * The message of a thrown value, which need not be an `Error`.
 *
 * @param error what was thrown
 * @returns its message, or the value as text
 */
export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Builds the request for one batch of questions. The credential goes into
 * one header and nowhere else, so nothing built from the returned URL or
 * body can leak it: `authorization`, or the provider's own key header.
 *
 * @param route which provider and model
 * @param credentials the resolved credentials
 * @param state what the questions are asked about
 * @param questions the questions, by id
 * @returns the URL and the init for `$.http.fetch`; throws when a credential
 * the provider needs is missing, naming its environment variable
 */
export function exchangeOf(
  route: Route,
  credentials: Credentials,
  state: unknown,
  questions: Questions,
): Exchange {
  assertConfigured(route.provider, credentials)

  const described = TABLE[route.provider]
  const token = described.tokenOf(credentials) ?? ''
  const model = described.bodyModelOf(route.model)

  return {
    url: described.urlOf(model, credentials),
    init: {
      method: 'POST',
      headers: {
        ...(described.keyHeader === undefined
          ? { authorization: `Bearer ${token}` }
          : { [described.keyHeader]: token }),
        'content-type': 'application/json',
      },
      body: described.wire.encode(model, state, questions),
    },
  }
}

/**
 * Says whether a status is worth another attempt: rate limiting, an
 * overloaded provider and any server-side failure. A 4xx other than 429 is
 * the request's own fault and would fail the same way again.
 *
 * @param status the HTTP status
 * @returns true when a retry may succeed
 */
export function isRetryable(status: number): boolean {
  return status === 429 || status >= 500
}

/**
 * Finds the sentence an error body gives as its reason, across the shapes
 * the providers use: `error.message`, `errors[0].message`, a bare
 * `error`, `message` or `detail` string.
 */
function reasonIn(payload: unknown): string | undefined {
  if (!isRecord(payload)) {
    return undefined
  }

  const nested = isRecord(payload.error)
    ? textOf(payload.error.message)
    : undefined

  return (
    nested ??
    envelopeErrorOf(payload) ??
    textOf(payload.error) ??
    textOf(payload.message) ??
    textOf(payload.detail)
  )
}

/**
 * The field errors of a validation failure, as `field: message` sentences:
 * the `error.details.fieldErrors` map Workers AI answers a body it refuses
 * with, which names what was wrong where the reason only says that it was.
 */
function fieldErrorsIn(payload: unknown): string | undefined {
  const error = isRecord(payload) ? payload.error : undefined
  const details = isRecord(error) ? error.details : undefined
  const fields = isRecord(details) ? details.fieldErrors : undefined

  if (!isRecord(fields)) {
    return undefined
  }

  const sentences = Object.entries(fields).flatMap(([field, messages]) =>
    Array.isArray(messages)
      ? messages.filter(m => typeof m === 'string').map(m => `${field}: ${m}`)
      : [],
  )

  return sentences.length > 0 ? sentences.join('; ') : undefined
}

/**
 * How deep a reason is followed into the bodies quoted inside it.
 */
const REASON_DEPTH = 4

/**
 * A reason with the bodies it quotes unwrapped. A gateway passes on the
 * failure of the host it forwarded to as text: OpenRouter's reason is
 * `HTTP 422: ` and the host's body, whose own reason is `AiError: AiError: `
 * and another body. Only the innermost sentence says what was refused, and
 * it would not fit a toast line behind the wrappers, so every `HTTP nnn:`
 * and `AiError:` prefix is dropped and a quoted body is read for its own
 * reason and field errors.
 */
function innermostReason(reason: string, depth: number): string {
  const bare = reason.replace(/^(?:\s*(?:HTTP \d{3}|AiError):)+\s*/i, '')
  const start = bare.indexOf('{')
  const end = bare.lastIndexOf('}')

  if (depth >= REASON_DEPTH || start !== 0 || end < start) {
    return bare
  }

  let quoted: unknown

  try {
    quoted = JSON.parse(bare.slice(start, end + 1))
  } catch {
    return bare
  }

  return statedIn(quoted, depth + 1) ?? bare
}

/**
 * What an error body states: its reason with the bodies quoted in it
 * unwrapped, and its field errors after it, or either alone.
 */
function statedIn(payload: unknown, depth: number): string | undefined {
  const reason = reasonIn(payload)
  const fields = fieldErrorsIn(payload)

  return reason === undefined
    ? fields
    : fields === undefined
      ? innermostReason(reason, depth)
      : `${innermostReason(reason, depth)}: ${fields}`
}

/**
 * The reason a failed response gives, as one short line. The response body
 * is the only source: the sentence it names as its reason when it is JSON
 * of a known shape, the body itself otherwise.
 */
function reasonOf(text: string, credentials: Credentials): string {
  let payload: unknown

  try {
    payload = JSON.parse(text)
  } catch {
    payload = undefined
  }

  return briefOf(statedIn(payload, 0) ?? text, credentials)
}

/**
 * Turns a provider's HTTP response into a reply, or throws saying why not: a
 * failed status with the provider's own reason, a body that is not JSON, an
 * envelope reporting failure, a body without answers, or a count
 * of input tokens that shows the request was not read whole.
 *
 * Every message that quotes the response is redacted here, where it is
 * built, so no caller can show one that is not.
 *
 * @param route the route the request went over
 * @param response what `$.http.fetch` resolved with
 * @param credentials the resolved credentials, to keep out of the messages
 * @param asked the questions the request asked, for a provider whose answers
 * name them otherwise
 * @returns the reply
 */
export function replyFrom(
  route: Route,
  response: HttpResponse,
  credentials: Credentials,
  asked: Questions,
): Reply {
  if (!response.ok) {
    throw new Error(
      `${route.provider} answered HTTP ${response.status}: ` +
        reasonOf(response.text, credentials),
    )
  }

  let payload: unknown

  try {
    payload = JSON.parse(response.text)
  } catch {
    throw new Error(`${route.provider} answered a body that is not JSON`)
  }

  let reply: Reply

  try {
    reply = replyOf(TABLE[route.provider].unwrap(payload, credentials, asked))
  } catch (error) {
    throw new Error(
      `${route.provider}: ${briefOf(messageOf(error), credentials)}`,
    )
  }

  // The size of a request is only estimated here, and a provider may cut a
  // state that is too long without saying so. A count that is at the limit
  // is what a request cut to the limit reports, and answers about a state
  // the model saw part of are no ground for removing anything. A provider
  // that counts the state once a question is held to what one reading took;
  // one that refuses a request too long has nothing to be held to.
  const descriptor = TABLE[route.provider]
  const { refusesOverlong } = descriptor
  const countsStatePerQuestion =
    descriptor.countsStatePerQuestion ??
    descriptor.modelCountsStatePerQuestionOf?.(route.model)
  const { maxRequestTokens } = limitsOf(route)
  const counted =
    reply.usage.input_tokens === undefined || !countsStatePerQuestion
      ? reply.usage.input_tokens
      : Math.ceil(
          reply.usage.input_tokens / Math.max(Object.keys(asked).length, 1),
        )

  if (
    !refusesOverlong &&
    counted !== undefined &&
    counted >= maxRequestTokens
  ) {
    throw new Error(
      `${route.provider} counted ${counted} input tokens` +
        `${countsStatePerQuestion ? ' a question' : ''}, all that a ` +
        `request of its may hold (${maxRequestTokens}): the state was ` +
        'probably cut short, so the answers decide nothing',
    )
  }

  return reply
}
