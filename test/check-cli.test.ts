import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

// As a file path, not a URL's: a checkout directory with a space in its name must work.
const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const FIFTH = '00000000-0000-4000-8000-000000000005'
const SOLD = '00000000-0000-4000-8000-000000000004'

/** Runs the command line against the mock, in an empty directory (so that no .env is read) and without any DEUX_ setting. */
function cli(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'deux-tester-'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('DEUX_')))
  try {
    const run = spawnSync(process.execPath, [CLI, ...args, '--mock'], { cwd, env, encoding: 'utf8', timeout: 60_000 })
    return { status: run.status, stdout: run.stdout, stderr: run.stderr }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

test('the hold is printed under the first reservation step, before the next one', () => {
  const run = cli('check', '--write')
  assert.equal(run.status, 0, run.stdout)
  const lines = run.stdout.split('\n')
  const first = lines.findIndex((line) => line.includes('a product that can be reserved exists'))
  assert.ok(first > 0)
  assert.match(lines[first + 1]!, /^ {6}This run's reference: api-tester-[0-9a-f]{12}$/)
  assert.match(lines[first + 2]!, /^ {6}Product it reserves: {2}[0-9a-f-]{36}, number \d{6}-\d{6} \(picked by the check\)$/)
  assert.match(lines[first + 3]!, /\S/, 'the next step follows directly')
  assert.match(run.stdout, /41 passed, 0 failed, 0 skipped/)
})

test('--json keeps stdout a single JSON report with the hold, and says the hold on stderr', () => {
  const run = cli('check', '--write', '--json')
  assert.equal(run.status, 0)
  const report = JSON.parse(run.stdout) as { hold: { reference: string } }
  assert.match(report.hold.reference, /^api-tester-/)
  assert.match(run.stderr, /This run's reference: api-tester-/)
  assert.match(run.stderr, /Product it reserves: /)
})

test('--product names the product to reserve', () => {
  const run = cli('check', '--write', '--product', FIFTH)
  assert.equal(run.status, 0, run.stdout)
  assert.match(run.stdout, new RegExp(`${FIFTH}, number \\d{6}-\\d{6} \\(the product you named\\)`))
})

test('--product without --write, or with something that is not an id, is refused before anything starts', () => {
  const without = cli('check', '--product', FIFTH)
  assert.equal(without.status, 1)
  assert.match(without.stderr, /--product names the product the reservation checks reserve, so it needs --write\./)
  assert.equal(without.stdout, '')

  const bad = cli('check', '--write', '--product', 'nonsense')
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /--product is not a product id \(a UUID, as in the "id" field of a product\): "nonsense"\./)
  assert.equal(bad.stdout, '')
})

test('a named product that cannot be reserved fails the run and skips the reservation checks', () => {
  const run = cli('check', '--write', '--product', SOLD)
  assert.equal(run.status, 1)
  assert.match(run.stdout, /✗ the named product can be reserved\n {6}Product 00000000-0000-4000-8000-000000000004 has status "sold"/)
  assert.doesNotMatch(run.stdout, /This run's reference/)
  assert.match(run.stdout, /The named product cannot be reserved, so the reservation checks did not run\./)
  assert.match(run.stdout, /24 passed, 1 failed, 16 skipped/)
})

const PRELOAD = fileURLToPath(new URL('./fixtures/inert-fetch.mjs', import.meta.url))
const NEEDS_PRODUCT = '--write against a real API needs the product to reserve: add --product <id>, or set DEUX_CHECK_PRODUCT_ID.'

/** Runs `check` against a fake real API: a fetch that records instead of sending, and an empty directory so no .env file is read. */
function real(args: string[], extra: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string; sent: string[] } {
  const cwd = mkdtempSync(join(tmpdir(), 'deux-tester-'))
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('DEUX_')))
  const log = join(cwd, 'fetch.log')
  Object.assign(env, { DEUX_API_URL: 'https://configured.example', DEUX_API_KEY: 'deux_live_test_key_that_is_not_real', INERT_FETCH_LOG: log }, extra)
  try {
    const run = spawnSync(process.execPath, ['--import', PRELOAD, CLI, 'check', ...args], { cwd, env, encoding: 'utf8', timeout: 60_000 })
    const sent = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : []
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, sent }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

test('--write against a real API without a named product is refused before anything is sent', () => {
  const run = real(['--write'])
  assert.equal(run.status, 1)
  assert.ok(run.stderr.includes(NEEDS_PRODUCT), run.stderr)
  assert.match(run.stderr, /With --mock the check picks one itself\./)
  assert.equal(run.stdout, '')
  assert.deepEqual(run.sent, [])
})

test('--write against a real API runs once the product is named, by --product or by DEUX_CHECK_PRODUCT_ID', () => {
  for (const run of [real(['--write', '--product', FIFTH]), real(['--write'], { DEUX_CHECK_PRODUCT_ID: FIFTH })]) {
    assert.doesNotMatch(run.stderr, /needs the product to reserve/)
    assert.ok(run.sent.length > 0, 'the check started and sent its requests to the fake API')
    assert.match(run.stdout, /the named product can be reserved/)
  }
})

test('without --write a real API needs no product', () => {
  const run = real([])
  assert.doesNotMatch(run.stderr, /needs the product to reserve/)
  assert.ok(run.sent.length > 0)
})

/** Holds a port in this process, as another terminal's console or listener would, while `body` runs. */
async function withPortHeld(body: (heldPort: number) => void): Promise<void> {
  const holder = createServer()
  await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', resolve))
  try {
    body((holder.address() as AddressInfo).port)
  } finally {
    await new Promise((resolve) => holder.close(resolve))
  }
}

test('a read-only check runs while another process holds the webhook port, because it uses no receiver', async () => {
  await withPortHeld((heldPort) => {
    const run = real([], { DEUX_WEBHOOK_SECRET: 'whsec_not_real', DEUX_WEBHOOK_PORT: String(heldPort) })
    assert.ok(run.sent.length > 0, 'the read checks were sent')
    assert.doesNotMatch(run.stderr, /EADDRINUSE|cannot listen/)
    assert.match(run.stdout, /Webhooks\n(?:  . [^\n]*\n {6}skipped: This check changes data\. Run with --write to include it\.\n){3}/)
  })
})

test('--write says in a sentence that the webhook port is taken, and sends nothing', async () => {
  await withPortHeld((heldPort) => {
    const run = real(['--write', '--product', FIFTH], { DEUX_WEBHOOK_SECRET: 'whsec_not_real', DEUX_WEBHOOK_PORT: String(heldPort) })
    assert.equal(run.status, 1)
    assert.ok(run.stderr.includes(`The webhook receiver cannot listen on port ${heldPort}`), run.stderr)
    assert.ok(run.stderr.includes('DEUX_WEBHOOK_PORT'), run.stderr)
    assert.doesNotMatch(run.stderr, /EADDRINUSE|    at /)
    assert.equal(run.stdout, '')
    assert.deepEqual(run.sent, [])
  })
})

/** Runs a command that serves on a port, against the mock where it takes it, in an empty directory and with only the given DEUX_ settings. */
function serve(args: string[], extra: Record<string, string>): { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string } {
  const cwd = mkdtempSync(join(tmpdir(), 'deux-tester-'))
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('DEUX_')))
  Object.assign(env, extra)
  try {
    const run = spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: 'utf8', timeout: 20_000, killSignal: 'SIGTERM' })
    return { status: run.status, signal: run.signal, stdout: run.stdout, stderr: run.stderr }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

test('the console says its port is taken and exits, instead of hanging on the listeners it had started', async () => {
  await withPortHeld((heldPort) => {
    const run = serve(['console', '--mock'], { DEUX_CONSOLE_PORT: String(heldPort) })
    assert.equal(run.signal, null, 'the command ended by itself')
    assert.equal(run.status, 1, run.stderr)
    assert.ok(run.stderr.includes(`The console cannot listen on port ${heldPort}`), run.stderr)
    assert.ok(run.stderr.includes('DEUX_CONSOLE_PORT'), run.stderr)
    assert.doesNotMatch(run.stderr, /EADDRINUSE|    at /)
  })
})

test('the mock API says its port is taken', async () => {
  await withPortHeld((heldPort) => {
    const run = serve(['mock'], { DEUX_MOCK_PORT: String(heldPort) })
    assert.equal(run.status, 1, run.stderr)
    assert.ok(run.stderr.includes(`The mock API cannot listen on port ${heldPort}`), run.stderr)
    assert.ok(run.stderr.includes('DEUX_MOCK_PORT'), run.stderr)
    assert.doesNotMatch(run.stderr, /EADDRINUSE|    at /)
  })
})
