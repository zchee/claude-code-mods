import { describe, expect, test } from 'claude-code/testing'

import {
  EXPIRY_MARGIN_MS,
  GCLOUD_ARGV,
  GCLOUD_REFRESH_ARGV,
  gcloudCacheOf,
  gcloudCredentialOf,
} from '../hooks/gcloud'
import type { RunCommand } from '../hooks/gcloud'
import { gcloudOutputOf, VERTEX_TOKEN } from './fixtures'

/**
 * An hour after the epoch: when the tokens below expire, on a clock that
 * starts at 0.
 */
const EXPIRES_AT = 60 * 60 * 1000

/**
 * A runner that answers each call with the next of `outputs` and counts the
 * calls it was given.
 */
function runnerOf(...outputs: Awaited<ReturnType<RunCommand>>[]): {
  run: RunCommand
  calls: { argv: readonly string[]; timeoutMs: number }[]
} {
  const calls: { argv: readonly string[]; timeoutMs: number }[] = []

  return {
    calls,
    run: async (argv, init) => {
      calls.push({ argv, timeoutMs: init.timeoutMs })

      const output = outputs[calls.length - 1]

      if (output === undefined) {
        throw new Error('the runner was called once too often')
      }

      return output
    },
  }
}

function printed(stdout: string) {
  return { exitCode: 0, stdout, stderr: '' }
}

describe('gcloudCredentialOf', () => {
  const tests: Record<
    string,
    { stdout: string; expected?: object; error?: string }
  > = {
    'success: the token, its expiry and the project are read': {
      stdout: gcloudOutputOf(EXPIRES_AT, 'test-project'),
      expected: {
        token: VERTEX_TOKEN,
        expiresAt: EXPIRES_AT,
        project: 'test-project',
      },
    },
    'success: a configuration without a project gives none': {
      stdout: gcloudOutputOf(EXPIRES_AT),
      expected: { token: VERTEX_TOKEN, expiresAt: EXPIRES_AT },
    },
    'error: output that is not JSON is refused without being quoted': {
      stdout: 'not json test-vertex-token',
      error: 'gcloud printed no JSON',
    },
    'error: output without a token asks for a login': {
      stdout: JSON.stringify({ credential: { token_expiry: '2026-12-12T00:00:00Z' } }),
      error: 'gcloud printed no access token; run `gcloud auth login`',
    },
    'error: a token without a readable expiry is refused': {
      stdout: JSON.stringify({
        credential: { access_token: VERTEX_TOKEN, token_expiry: 'soon' },
      }),
      error:
        'gcloud printed no token expiry; set GOOGLE_OAUTH_ACCESS_TOKEN instead',
    },
  }

  for (const [name, { stdout, expected, error }] of Object.entries(tests)) {
    test(name, () => {
      if (error === undefined) {
        expect(gcloudCredentialOf(stdout)).toEqual(expected)

        return
      }

      let message = ''

      try {
        gcloudCredentialOf(stdout)
      } catch (thrown) {
        message = thrown instanceof Error ? thrown.message : String(thrown)
      }

      expect(message).toBe(error)
      expect(message).not.toContain(VERTEX_TOKEN)
    })
  }
})

describe('gcloudCacheOf', () => {
  test('success: the command asks only for the three fields it reads, and never prompts', () => {
    expect(GCLOUD_ARGV.slice(0, 4)).toEqual([
      'gcloud',
      'config',
      'config-helper',
      '--quiet',
    ])
    expect(GCLOUD_ARGV).toContain(
      `--min-expiry=${(2 * EXPIRY_MARGIN_MS) / 1000}s`,
    )
    expect(GCLOUD_REFRESH_ARGV).toContain('--force-auth-refresh')
    expect(
      GCLOUD_REFRESH_ARGV.some(arg => arg.startsWith('--min-expiry')),
      'gcloud refuses --force-auth-refresh beside --min-expiry',
    ).toBe(false)
    expect(GCLOUD_ARGV.join(' ')).not.toContain('id_token')
    expect(GCLOUD_ARGV.join(' ')).toContain(
      'json(credential.access_token,credential.token_expiry,' +
        'configuration.properties.core.project)',
    )
  })

  test('success: a token is held until the margin before its expiry', async () => {
    const { run, calls } = runnerOf(
      printed(gcloudOutputOf(EXPIRES_AT)),
      printed(gcloudOutputOf(EXPIRES_AT * 2, undefined, 'test-vertex-later')),
    )
    const cache = gcloudCacheOf(text => text)

    expect((await cache.get(run, 0, 5000)).token).toBe(VERTEX_TOKEN)
    expect(
      (await cache.get(run, EXPIRES_AT - EXPIRY_MARGIN_MS - 1, 5000)).token,
    ).toBe(VERTEX_TOKEN)
    expect(calls).toHaveLength(1)
    expect(
      (await cache.get(run, EXPIRES_AT - EXPIRY_MARGIN_MS, 5000)).token,
    ).toBe('test-vertex-later')
    expect(calls).toEqual([
      { argv: GCLOUD_ARGV, timeoutMs: 5000 },
      { argv: GCLOUD_ARGV, timeoutMs: 5000 },
    ])
  })

  test('success: a dropped token is asked for again, with gcloud told to refresh it once', async () => {
    const { run, calls } = runnerOf(
      printed(gcloudOutputOf(EXPIRES_AT)),
      printed(gcloudOutputOf(EXPIRES_AT)),
      printed(gcloudOutputOf(EXPIRES_AT * 2)),
    )
    const cache = gcloudCacheOf(text => text)

    await cache.get(run, 0, 5000)
    cache.drop()
    await cache.get(run, 0, 5000)
    await cache.get(run, EXPIRES_AT - EXPIRY_MARGIN_MS, 5000)

    expect(calls.map(call => call.argv)).toEqual([
      GCLOUD_ARGV,
      GCLOUD_REFRESH_ARGV,
      GCLOUD_ARGV,
    ])
  })

  test('error: a failed gcloud is quoted from what it wrote to stderr, never stdout', async () => {
    const { run } = runnerOf({
      exitCode: 1,
      stdout: VERTEX_TOKEN,
      stderr: 'ERROR: (gcloud.config.config-helper) Reauthentication failed.',
    })
    const cache = gcloudCacheOf(text => `<${text}>`)
    const message = await cache.get(run, 0, 5000).then(
      () => '',
      (thrown: unknown) =>
        thrown instanceof Error ? thrown.message : String(thrown),
    )

    expect(message).toBe(
      'gcloud exited with 1: <ERROR: (gcloud.config.config-helper) ' +
        'Reauthentication failed.>',
    )
    expect(message).not.toContain(VERTEX_TOKEN)
  })

  test('error: a gcloud that cannot be run says why', async () => {
    const cache = gcloudCacheOf(text => text)

    await expect(
      cache.get(
        async () => {
          throw new Error('command not found')
        },
        0,
        5000,
      ),
    ).rejects.toThrow('gcloud could not be run: command not found')
  })

  test('error: a token that expires within the margin is not held', async () => {
    const { run, calls } = runnerOf(
      printed(gcloudOutputOf(EXPIRY_MARGIN_MS)),
      printed(gcloudOutputOf(EXPIRES_AT)),
    )
    const cache = gcloudCacheOf(text => text)

    await expect(cache.get(run, 0, 5000)).rejects.toThrow(
      'gcloud printed a token that is about to expire',
    )
    expect((await cache.get(run, 0, 5000)).token).toBe(VERTEX_TOKEN)
    expect(calls).toHaveLength(2)
  })
})
