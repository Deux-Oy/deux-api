import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { after, test } from 'node:test'

const CLI = resolve(import.meta.dirname, '../src/cli.ts')
const PRELOAD = resolve(import.meta.dirname, 'fixtures/inert-fetch.mjs')
const REFUSAL =
  'The path must begin with /v1/, for example "/v1/products?limit=2". A full URL is not accepted: the request goes to the API in DEUX_API_URL, or to the mock with --mock, and nowhere else.'

const directories: string[] = []
after(() => {
  for (const directory of directories) rmSync(directory, { recursive: true, force: true })
})

/** Runs the real command with a fetch that records instead of sending, in an empty directory so no .env file is read. */
function run(args: string[]): { status: number | null; stderr: string; stdout: string; sent: string[] } {
  const directory = mkdtempSync(join(tmpdir(), 'deux-request-'))
  directories.push(directory)
  const log = join(directory, 'fetch.log')
  const env: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(process.env)) if (!name.startsWith('DEUX_')) env[name] = value
  env.DEUX_API_URL = 'https://configured.example'
  env.DEUX_API_KEY = 'deux_live_test_key_that_is_not_real'
  env.INERT_FETCH_LOG = log
  const result = spawnSync(process.execPath, ['--import', PRELOAD, CLI, 'request', ...args], { cwd: directory, env, encoding: 'utf8', timeout: 20_000 })
  const sent = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
  return { status: result.status, stderr: result.stderr, stdout: result.stdout, sent }
}

test('a path under /v1/ is sent to the configured API', () => {
  const result = run(['GET', '/v1/products?limit=1'])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(result.sent, ['GET https://configured.example/v1/products?limit=1'])
})

const refused: Array<[string, string[]]> = [
  ['a full URL for a read', ['GET', 'https://other.example/v1/products?limit=1']],
  ['a full URL for a reservation', ['POST', 'https://other.example/v1/reservations', '{"product_id":"x"}']],
  ['a full URL for a cancellation', ['DELETE', 'https://other.example/v1/reservations/1']],
  ['a protocol-relative URL', ['GET', '//other.example/v1/products']],
  ['a path that climbs out of /v1/', ['GET', '/v1/../admin']],
  ['a path without the leading slash', ['GET', 'v1/products']],
  ['a path outside /v1/', ['GET', '/products']],
  ['a URL that cannot be parsed', ['GET', 'http://']],
]

for (const [name, args] of refused) {
  test(`refuses ${name} and sends nothing`, () => {
    const result = run(args)
    assert.equal(result.status, 1)
    assert.equal(result.stderr.trim(), REFUSAL)
    assert.deepEqual(result.sent, [])
  })
}

test('an invalid JSON body sends nothing', () => {
  const result = run(['POST', '/v1/reservations', '{not json'])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /not valid JSON/)
  assert.deepEqual(result.sent, [])
})

test('a full URL with --mock is refused, and the command returns', () => {
  const result = run(['--mock', 'GET', 'http://127.0.0.1:9/v1/products'])
  assert.equal(result.status, 1)
  assert.equal(result.stderr.trim(), REFUSAL)
  assert.deepEqual(result.sent, [])
})
