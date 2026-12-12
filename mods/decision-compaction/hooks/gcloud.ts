/**
 * What `gcloud` gives the `vertex` provider: an OAuth access token, when it
 * stops being valid, and the project of the active configuration, when one
 * is set.
 */
export type GcloudCredential = {
  token: string
  expiresAt: number
  project?: string
}

/**
 * How a command is run on the host, as `$.process.run` runs it: by its
 * argument vector, with no shell, resolving whatever it exits with.
 */
export type RunCommand = (
  argv: readonly string[],
  init: { timeoutMs: number; stdin: string },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>

/**
 * How long before its stated expiry a held token is given up: a request
 * sent with it must still be answered while it is valid.
 */
export const EXPIRY_MARGIN_MS = 5 * 60 * 1000

/**
 * The part of the command both forms share. `config-helper` is the form
 * gcloud offers tools that need a token: one call gives the token, its
 * expiry and the configuration's project. The projection keeps every other
 * field out of the output, the ID token among them, so it never reaches this
 * process; `--quiet` makes a login that needs the person fail at once rather
 * than wait on a prompt.
 */
const GCLOUD_BASE = [
  'gcloud',
  'config',
  'config-helper',
  '--quiet',
  '--format=json(credential.access_token,credential.token_expiry,' +
    'configuration.properties.core.project)',
] as const

/**
 * The command that prints the credential. `--min-expiry` makes gcloud
 * refresh a token that would run out within twice the margin, so the one
 * it prints is never one this module would give up at once.
 */
export const GCLOUD_ARGV = [
  ...GCLOUD_BASE,
  `--min-expiry=${(2 * EXPIRY_MARGIN_MS) / 1000}s`,
] as const

/**
 * The command after a provider refused a held token. gcloud hands back its
 * own stored token while that has time left, revoked or not, so it is told
 * to refresh; gcloud takes `--force-auth-refresh` or `--min-expiry`, never
 * both.
 */
export const GCLOUD_REFRESH_ARGV = [
  ...GCLOUD_BASE,
  '--force-auth-refresh',
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== ''
    ? value.trim()
    : undefined
}

/**
 * Reads what `GCLOUD_ARGV` printed. The output is never quoted in an error,
 * since it holds the token; each message names the field that was wrong.
 *
 * @param stdout the command's standard output
 * @returns the credential; throws when the output does not hold one
 */
export function gcloudCredentialOf(stdout: string): GcloudCredential {
  let payload: unknown

  try {
    payload = JSON.parse(stdout)
  } catch {
    throw new Error('gcloud printed no JSON')
  }

  const credential = isRecord(payload) ? payload.credential : undefined
  const token = isRecord(credential)
    ? textOf(credential.access_token)
    : undefined
  const expiry = isRecord(credential)
    ? textOf(credential.token_expiry)
    : undefined
  const expiresAt = expiry === undefined ? Number.NaN : Date.parse(expiry)

  if (token === undefined) {
    throw new Error('gcloud printed no access token; run `gcloud auth login`')
  }

  if (!Number.isFinite(expiresAt)) {
    throw new Error(
      'gcloud printed no token expiry; set GOOGLE_OAUTH_ACCESS_TOKEN instead',
    )
  }

  const configuration = isRecord(payload) ? payload.configuration : undefined
  const properties = isRecord(configuration)
    ? configuration.properties
    : undefined
  const core = isRecord(properties) ? properties.core : undefined
  const project = isRecord(core) ? textOf(core.project) : undefined

  return project === undefined
    ? { token, expiresAt }
    : { token, expiresAt, project }
}

/**
 * One holder of the gcloud credential, kept in memory for the life of the
 * module and never written anywhere: gcloud keeps its own copy on disk, so a
 * second one would save one start of gcloud per process and add one more
 * plaintext token. A reload of the module starts it empty. The project of
 * gcloud's configuration is held with the token, so a project changed in
 * gcloud is used once the token is next asked for.
 */
export type GcloudCache = {
  /**
   * The held credential while it is valid for `EXPIRY_MARGIN_MS` more,
   * else a new one from gcloud, which is then held.
   *
   * @param run how the command is run
   * @param now the time, in milliseconds since the epoch
   * @param timeoutMs how long gcloud may take
   * @returns the credential; throws with gcloud's own reason when it fails
   */
  get: (
    run: RunCommand,
    now: number,
    timeoutMs: number,
  ) => Promise<GcloudCredential>
  /**
   * Gives up the held credential, as after a provider refused it; the next
   * `get` makes gcloud refresh its own token too.
   */
  drop: () => void
}

/**
 * Makes an empty holder.
 *
 * @param quote how a text gcloud wrote is made fit to show
 * @returns the holder
 */
export function gcloudCacheOf(quote: (text: string) => string): GcloudCache {
  let held: GcloudCredential | undefined
  let isRefused = false

  return {
    get: async (run, now, timeoutMs) => {
      if (held !== undefined && held.expiresAt - EXPIRY_MARGIN_MS > now) {
        return held
      }

      held = undefined

      let ran: Awaited<ReturnType<RunCommand>>

      try {
        ran = await run(isRefused ? GCLOUD_REFRESH_ARGV : GCLOUD_ARGV, {
          timeoutMs,
          stdin: '',
        })
      } catch (error) {
        throw new Error(
          'gcloud could not be run: ' +
            quote(error instanceof Error ? error.message : String(error)),
        )
      }

      if (ran.exitCode !== 0) {
        throw new Error(
          `gcloud exited with ${ran.exitCode}: ${quote(ran.stderr)}`,
        )
      }

      const credential = gcloudCredentialOf(ran.stdout)

      if (credential.expiresAt - EXPIRY_MARGIN_MS <= now) {
        throw new Error('gcloud printed a token that is about to expire')
      }

      held = credential
      isRefused = false

      return credential
    },
    drop: () => {
      held = undefined
      isRefused = true
    },
  }
}
