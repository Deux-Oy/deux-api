import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DeuxClient } from '../src/client.ts'
import { startConsole } from '../src/console/server.ts'
import { startMockApi } from '../src/mock/server.ts'

interface Exchange {
  request: { method: string; url: string }
  response: { status: number }
}

interface Page {
  server(method: string, path: string, body?: unknown): Promise<unknown>
  ask(method: string, path: string, options?: { query?: Record<string, string>; quiet?: boolean }): Promise<Exchange>
  history: Exchange[]
  historyLabel(exchange: Exchange): string
  viewNamed(hash: string, names: string[]): string
  warnsBeforeWrite(mock: boolean, writeTicked: boolean): boolean
  noticeHeading(error: unknown): string
  checkBody(values: { write?: string; product?: string }): { write: boolean; productId?: string }
  heldAnother(hold: Hold, namedProduct: string | undefined): boolean
  warningVariant(productField: string | undefined, productOffered: boolean): 'named' | 'missing' | 'restart'
  checkRefusal(input: { mock: boolean; write: boolean; product: string | undefined; productOffered: boolean }): string | null
  offersProduct(session: unknown): boolean
  isHold(value: unknown): boolean
  holdLines(hold: Hold): [string, string]
  fetchHold(): Promise<Hold | null>
  pollHold(onHold: (hold: Hold) => void, intervalMs?: number): () => void
}

interface Hold {
  reference: string
  productId: string
  productNumber: string
  named: boolean
}

// The page is a browser module; a non-literal specifier keeps the typechecker out of it.
const pagePath = new URL('../web/app.js', import.meta.url)
const page = (await import(pagePath.href)) as Page

/** Runs a test with the page's relative fetches resolved against `base`, or answered by `stub`. */
async function withFetch<T>(resolve: string | ((path: string) => Response), run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    if (typeof resolve === 'function') return Promise.resolve(resolve(String(input)))
    return original(new URL(String(input), resolve), init)
  }) as typeof fetch
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

async function withConsole(run: (url: string) => Promise<void>): Promise<void> {
  const mock = await startMockApi()
  const served = await startConsole({
    port: 0,
    context: { client: new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey }) },
    session: { apiUrl: mock.url, keyLabel: 'test', mock: true, webhookUrl: null, webhookSecretConfigured: false, merchantUrl: null, checkProductId: null },
  })
  try {
    await run(served.url.replace('localhost', '127.0.0.1'))
  } finally {
    await served.close()
    await mock.close()
  }
}

test('a request the console refuses leaves the history alone and the next request works', async () => {
  page.history.length = 0
  await withConsole((url) =>
    withFetch(url, async () => {
      await assert.rejects(page.ask('GET', '/products'), { message: 'Expected a GET, POST or DELETE to a path under /v1/.' })
      assert.equal(page.history.length, 0)

      const exchange = await page.ask('GET', '/v1/products')
      assert.equal(exchange.response.status, 200)
      assert.equal(page.history.length, 1)
      assert.equal(page.historyLabel(page.history[0]!), '200 GET /v1/products')
    }),
  )
})

test('an error of the API is kept as an exchange', async () => {
  page.history.length = 0
  await withConsole((url) =>
    withFetch(url, async () => {
      const exchange = await page.ask('GET', '/v1/products', { query: { scope: 'everything' } })
      assert.equal(exchange.response.status, 422)
      assert.equal(page.history.length, 1)
      assert.equal(page.history[0]!.response.status, 422)
    }),
  )
})

test('a console answer that is not an exchange is an error and adds nothing to the history', async () => {
  page.history.length = 0
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

  await withFetch(() => json(500, { error: 'boom' }), () => assert.rejects(page.ask('GET', '/v1/products'), { message: 'boom' }))
  await withFetch(() => new Response('<html>bad gateway</html>', { status: 502 }), () =>
    assert.rejects(page.ask('GET', '/v1/products'), { message: 'The console answered 502.' }),
  )
  await withFetch(() => json(409, {}), () => assert.rejects(page.server('POST', '/api/check', {}), { message: 'The console answered 409.' }))
  await withFetch(() => json(200, { error: 'not an exchange' }), () => assert.rejects(page.ask('GET', '/v1/products')))
  await withFetch(() => json(200, { request: { method: 'GET', url: 'http://x/v1', headers: {} }, response: { status: '200', headers: {} } }), () =>
    assert.rejects(page.ask('GET', '/v1/products')),
  )
  assert.equal(page.history.length, 0)
})

test('a console that cannot be reached is named as the cause, and adds nothing to the history', async () => {
  page.history.length = 0
  const original = globalThis.fetch
  globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch
  try {
    await assert.rejects(page.ask('POST', '/v1/reservations'), { message: 'The console did not answer. Is it still running in the terminal?' })
  } finally {
    globalThis.fetch = original
  }
  assert.equal(page.history.length, 0)
})

test('the view in the address is looked up by its plain name, without decoding', () => {
  const names = ['products', 'reservations', 'webhooks', 'request', 'check']
  assert.equal(page.viewNamed('#webhooks', names), 'webhooks')
  for (const hash of ['#%', '#nope', '', '#', '#%77ebhooks']) assert.equal(page.viewNamed(hash, names), 'products', hash)
})

test('the check warns before it holds a real product, and not against the mock', () => {
  assert.equal(page.warnsBeforeWrite(false, true), true)
  assert.equal(page.warnsBeforeWrite(false, false), false)
  assert.equal(page.warnsBeforeWrite(true, true), false)
})

test('the notice says "No answer" only when the console was not reached', async () => {
  const original = globalThis.fetch
  globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch
  let unreached: unknown
  try {
    await page.server('POST', '/api/check', {}).catch((error) => (unreached = error))
  } finally {
    globalThis.fetch = original
  }
  assert.equal((unreached as { unreached?: boolean }).unreached, true)
  assert.equal(page.noticeHeading(unreached), 'No answer from the console')

  const heading = async (resolve: () => Response, run: () => Promise<unknown>) => {
    let caught: unknown
    await withFetch(resolve, () => run().catch((error) => (caught = error)))
    assert.ok(caught instanceof Error)
    return page.noticeHeading(caught)
  }
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
  assert.equal(await heading(() => json(409, { error: 'A check is already running.' }), () => page.server('POST', '/api/check', {})), 'Answer from the console')
  assert.equal(await heading(() => new Response('<html>bad gateway</html>', { status: 502 }), () => page.ask('GET', '/v1/products')), 'Answer from the console')
  assert.equal(await heading(() => json(200, { error: 'not an exchange' }), () => page.ask('GET', '/v1/products')), 'Answer from the console')
  assert.equal(page.noticeHeading('plain text'), 'Answer from the console')
})

const hold: Hold = { reference: 'check-1', productId: 'b7e1c6a0-0000-4000-8000-000000000001', productNumber: '1042', named: false }
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

test('the check body names the product only with the reservation checks and only when it holds something', () => {
  assert.deepEqual(page.checkBody({}), { write: false })
  assert.deepEqual(page.checkBody({ product: 'abc' }), { write: false })
  assert.deepEqual(page.checkBody({ write: 'on' }), { write: true })
  assert.deepEqual(page.checkBody({ write: 'on', product: '   ' }), { write: true })
  assert.deepEqual(page.checkBody({ write: 'on', product: ' abc-123 ' }), { write: true, productId: 'abc-123' })
  assert.deepEqual(page.checkBody({ write: 'on', product: '  00000000-0000-4000-8000-00000000ABCD ' }), {
    write: true,
    productId: '00000000-0000-4000-8000-00000000abcd',
  })
})

test('a product typed in capitals is not reported as another product when the check holds it', () => {
  const typed = '  00000000-0000-4000-8000-00000000ABCD '
  const named = page.checkBody({ write: 'on', product: typed }).productId
  const same: Hold = { ...hold, productId: '00000000-0000-4000-8000-00000000abcd' }
  assert.equal(page.heldAnother(same, named), false)
  assert.equal(page.heldAnother({ ...hold, productId: '00000000-0000-4000-8000-00000000abce' }, named), true)
  assert.equal(page.heldAnother(same, undefined), false)
  assert.equal(page.heldAnother(same, ''), false)
})

test('the warning says whether the product is named, still to be named, or the console must be restarted', () => {
  const cases: Array<[string | undefined, boolean, 'named' | 'missing' | 'restart']> = [
    [undefined, true, 'missing'],
    ['', true, 'missing'],
    ['  ', true, 'missing'],
    [' abc ', true, 'named'],
    ['abc', false, 'restart'],
    ['', false, 'restart'],
    [undefined, false, 'restart'],
  ]
  for (const [field, offered, expected] of cases) assert.equal(page.warningVariant(field, offered), expected, `${JSON.stringify(field)}, offered ${offered}`)
  assert.equal(page.warnsBeforeWrite(true, true), false)
})

test('a check run is refused only against a real API with the reservation checks ticked and no product to reserve', () => {
  const real = { mock: false, write: true, product: 'abc', productOffered: true }
  assert.equal(page.checkRefusal(real), null, 'a named product on a console that takes one')
  assert.equal(page.checkRefusal({ ...real, write: false, product: '' }), null, 'no reservation checks')
  assert.equal(page.checkRefusal({ ...real, write: false, productOffered: false }), null, 'no reservation checks, old console')
  assert.equal(page.checkRefusal({ ...real, mock: true, product: '' }), null, 'the mock picks')
  assert.equal(page.checkRefusal({ ...real, mock: true, product: '', productOffered: false }), null, 'an old console on the mock')
  for (const product of ['', '   ', undefined]) {
    assert.equal(
      page.checkRefusal({ ...real, product }),
      "Name the product to reserve. Against a real API the reservation checks reserve only a product you name: one of the shop's own test products, not a seller's item.",
    )
  }
  for (const product of ['abc', '']) {
    assert.equal(
      page.checkRefusal({ ...real, product, productOffered: false }),
      'This console was started before the tool was updated and cannot be told which product to reserve. Stop it (Ctrl+C) and start it again to run the reservation checks against a real API.',
    )
  }
})

test('the product field is offered only by a console that sends checkProductId', () => {
  assert.equal(page.offersProduct({ apiUrl: 'x', checkProductId: null }), true)
  assert.equal(page.offersProduct({ apiUrl: 'x', checkProductId: 'abc' }), true)
  assert.equal(page.offersProduct({ apiUrl: 'x' }), false)
  assert.equal(page.offersProduct(undefined), false)
})

test('a hold is told in two lines, saying how its product was chosen', () => {
  assert.deepEqual(page.holdLines(hold), [
    "This run's reference: check-1",
    'Product it reserves: b7e1c6a0-0000-4000-8000-000000000001, number 1042 (picked by the check)',
  ])
  assert.match(page.holdLines({ ...hold, named: true })[1]!, /\(the product you named\)$/)
})

test('asking an older console for the hold gives nothing, quietly', async () => {
  // A console started before this page was written has no such route and answers as it does to any unknown path.
  page.history.length = 0
  await withFetch(
    () => json(404, { error: 'Not found.' }),
    async () => {
      assert.equal(await page.fetchHold(), null)
      assert.equal(page.history.length, 0)
    },
  )
})

test('a console that has run no check has no hold, and asking adds nothing to the history', async () => {
  page.history.length = 0
  await withConsole((url) =>
    withFetch(url, async () => {
      assert.equal(await page.fetchHold(), null)
      assert.equal(page.history.length, 0)
    }),
  )
})

test('the hold is what a console that has one answers, and nothing for any other shape', async () => {
  await withFetch(() => json(200, { running: true, hold }), async () => assert.deepEqual(await page.fetchHold(), hold))
  await withFetch(() => json(200, { running: true, hold: null }), async () => assert.equal(await page.fetchHold(), null))
  for (const answer of [{}, { hold: 'x' }, { hold: { reference: 'r' } }, { hold: { ...hold, named: 'yes' } }, []]) {
    await withFetch(() => json(200, answer), async () => assert.equal(await page.fetchHold(), null, JSON.stringify(answer)))
  }
  await withFetch(() => new Response('<html>', { status: 502 }), async () => assert.equal(await page.fetchHold(), null))
  const original = globalThis.fetch
  globalThis.fetch = (() => Promise.reject(new TypeError('Failed to fetch'))) as typeof fetch
  try {
    assert.equal(await page.fetchHold(), null)
  } finally {
    globalThis.fetch = original
  }
})

test('the hold poll reports the hold, and makes no request once stopped', async () => {
  let requests = 0
  const seen: Hold[] = []
  await withFetch(
    () => {
      requests += 1
      return json(200, { running: true, hold })
    },
    async () => {
      const stop = page.pollHold((found) => seen.push(found), 5)
      await new Promise((resolve) => setTimeout(resolve, 60))
      stop()
      const atStop = requests
      await new Promise((resolve) => setTimeout(resolve, 40))
      assert.ok(seen.length >= 1)
      assert.deepEqual(seen[0], hold)
      assert.ok(requests <= atStop + 1, 'at most the request already in flight')
    },
  )
})
