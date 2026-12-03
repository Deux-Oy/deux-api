import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { DeuxApiError, DeuxClient, maskKey, type Exchange } from '../src/client.ts'
import type { Page, Product } from '../src/types.ts'
import { startMockApi, type MockApi } from '../src/mock/server.ts'

let mock: MockApi
let client: DeuxClient
const exchanges: Exchange[] = []

before(async () => {
  mock = await startMockApi()
  client = new DeuxClient({ baseUrl: mock.url + '/', apiKey: mock.apiKey, onExchange: (exchange) => exchanges.push(exchange) })
})

after(() => mock.close())

test('lists products and follows the cursor to the end', async () => {
  const firstPage = await client.listProducts({ scope: 'current_all', limit: 4 })
  assert.equal(firstPage.data.length, 4)
  assert.equal(firstPage.pagination.has_more, true)

  const ids: string[] = []
  for await (const product of client.products({ scope: 'current_all', limit: 4 })) ids.push(product.id)
  assert.equal(ids.length, 9)
  assert.equal(new Set(ids).size, 9)
})

test('the default list shows tagged products; asking for statuses widens it without sold ones', async () => {
  const defaults = (await client.listProducts({ limit: 200 })).data
  assert.ok(defaults.length > 0)
  assert.ok(defaults.every((product) => product.status === 'tagged'))

  const wider = (await client.listProducts({ status: 'confirmed,tagged', limit: 200 })).data
  assert.ok(wider.some((product) => product.status === 'confirmed'))
  assert.ok(wider.every((product) => product.status !== 'sold'))
})

test('the seller, sales period, store and product number filters narrow the list', async () => {
  const all = (await client.listProducts({ scope: 'current_all', limit: 200 })).data
  const [first] = all
  assert.ok(first?.seller_id && first.sales_period)

  const bySeller = (await client.listProducts({ scope: 'current_all', seller_id: first.seller_id, limit: 200 })).data
  assert.ok(bySeller.length > 0 && bySeller.length < all.length)
  assert.ok(bySeller.every((product) => product.seller_id === first.seller_id))

  const byPeriod = (await client.listProducts({ scope: 'current_all', sales_period_id: first.sales_period.id, limit: 200 })).data
  assert.ok(byPeriod.every((product) => product.sales_period?.id === first.sales_period?.id))

  const byStore = (await client.listProducts({ scope: 'current_all', store_id: first.sales_period.store_id!, limit: 200 })).data
  assert.ok(byStore.length > 0)
  assert.ok(byStore.every((product) => product.sales_period?.store_id === first.sales_period?.store_id))

  const byNumber = (await client.listProducts({ scope: 'current_all', product_number: first.product_number })).data
  assert.deepEqual(byNumber.map((product) => product.id), [first.id])

  // The filters combine, and the scope still applies: a seller of the upcoming period is not on sale now.
  assert.equal((await client.listProducts({ seller_id: first.seller_id, store_id: 2 })).data.length, 0)
  assert.equal((await client.listProducts({ scope: 'upcoming', store_id: 2 })).data.length > 0, true)
})

test('filters that match nothing give an empty list; filters in the wrong form give 422', async () => {
  for (const query of [{ seller_id: 2147483647 }, { sales_period_id: 2147483647 }, { store_id: 2147483647 }, { product_number: '999999-999999' }]) {
    const response = await client.request<{ data: unknown[] }>('GET', '/v1/products', { query })
    assert.equal(response.status, 200)
    assert.deepEqual(response.body.data, [])
  }
  for (const query of [{ seller_id: 'abc' }, { sales_period_id: 0 }, { store_id: -1 }, { store_id: '1.5' }, { product_number: '123' }, { product_number: '003037006208' }]) {
    const response = await client.request<{ error: { code: string } }>('GET', '/v1/products', { query })
    assert.equal(response.status, 422, JSON.stringify(query))
    assert.equal(response.body.error.code, 'invalid_parameter')
  }
})

test('reserves, reads back and cancels', async () => {
  const [product] = (await client.listProducts({ status: 'tagged', reserved: false, limit: 1 })).data
  assert.ok(product)

  const first = await client.createReservation({ product_id: product.id, reference: 'order-1', reserved_for: 'Aino' })
  assert.equal(first.created, true)
  const repeat = await client.createReservation({ product_id: product.id, reference: 'order-1' })
  assert.deepEqual([repeat.created, repeat.reservation.id], [false, first.reservation.id])

  assert.equal((await client.getReservation(first.reservation.id)).reserved_for, 'Aino')
  assert.equal((await client.listReservations({ reference: 'order-1' })).length, 1)
  assert.equal((await client.getProduct(product.id)).reservation?.id, first.reservation.id)

  assert.equal((await client.cancelReservation(first.reservation.id)).status, 'cancelled')
  assert.equal((await client.getProduct(product.id)).reservation, null)
})

test('throws DeuxApiError with the status, the code and the exchange', async () => {
  await assert.rejects(client.getProduct('00000000-0000-4000-8000-999999999999'), (error: unknown) => {
    assert.ok(error instanceof DeuxApiError)
    assert.deepEqual([error.status, error.code], [404, 'not_found'])
    assert.equal(error.exchange.response.status, 404)
    return true
  })
})

test('request() returns error responses instead of throwing', async () => {
  const response = await client.request('GET', '/v1/products', { apiKey: null })
  assert.deepEqual([response.ok, response.status], [false, 401])
  assert.equal(response.exchange.request.headers.Authorization, undefined)
})

test('rawBody is sent verbatim and recorded as the request body', async () => {
  const raw = '{"product_id": '
  const response = await client.request('POST', '/v1/reservations', { rawBody: raw })
  assert.deepEqual([response.status, (response.body as { error: { code: string } }).error.code], [400, 'bad_request'])
  assert.equal(response.exchange.request.body, raw)
  assert.equal(response.exchange.request.headers['Content-Type'], 'application/json')
  assert.deepEqual(Object.keys(response.exchange.request).sort(), ['body', 'headers', 'method', 'url'])
  assert.equal(JSON.stringify(response.exchange).includes('rawBody'), false)
})

test('reports an unreachable API as status 0 with a network_error', async () => {
  const nowhere = new DeuxClient({ baseUrl: 'http://127.0.0.1:1', apiKey: mock.apiKey })
  const response = await nowhere.request('GET', '/v1/products')
  assert.equal(response.status, 0)
  await assert.rejects(nowhere.listProducts(), (error: unknown) => error instanceof DeuxApiError && error.code === 'network_error')
})

test('never puts the whole key in an exchange', async () => {
  await client.listProducts({ limit: 1 })
  for (const exchange of exchanges) assert.equal(JSON.stringify(exchange).includes(mock.apiKey), false)
  assert.equal(maskKey(mock.apiKey), 'deux_live_mockfull…')
  assert.equal(maskKey('short'), '…')
})

test('a base URL that would send the key unencrypted is refused', () => {
  for (const bad of ['http://api.example.com', 'http://192.168.1.10:3000', 'ftp://api.example.com', 'not a url']) {
    assert.throws(() => new DeuxClient({ baseUrl: bad, apiKey: 'k' }), Error, bad)
  }
  for (const good of ['https://api.example.com', 'http://localhost:3000', 'http://127.0.0.1:3000/', 'http://[::1]:3000']) {
    assert.doesNotThrow(() => new DeuxClient({ baseUrl: good, apiKey: 'k' }), good)
  }
})

test('plain http is accepted for a name under .localhost and for no other host name', () => {
  for (const good of ['http://api.localhost:3000', 'http://API.Localhost:3000', 'http://a.b.localhost']) {
    assert.doesNotThrow(() => new DeuxClient({ baseUrl: good, apiKey: 'k' }), good)
  }
  for (const bad of ['http://shop.local:3050', 'http://localhost.example.com', 'http://notlocalhost:3000', 'http://127.0.0.1.example.com']) {
    assert.throws(() => new DeuxClient({ baseUrl: bad, apiKey: 'k' }), /plain http/, bad)
  }
})

test('a request whose URL is not on the configured origin is refused before anything is sent', async () => {
  let sent = 0
  const spy = new DeuxClient({ baseUrl: 'https://api.example.com', apiKey: 'k', fetch: async () => (sent++, new Response('{}')) })
  for (const path of ['@evil.example/v1/products', '.evil.example/x', ':8443/v1/products']) {
    await assert.rejects(spy.request('GET', path), /not the configured origin/, path)
  }
  assert.equal(sent, 0)
  await spy.request('GET', '/v1/products')
  assert.equal(sent, 1)
})

/** A local server that answers every request with `handler`. */
async function serve(handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise((resolve) => (server.close(() => resolve()), server.closeAllConnections())),
  }
}

test('a request that takes too long ends with a clear error', async () => {
  const silent = await serve(() => {})
  try {
    const slow = new DeuxClient({ baseUrl: silent.url, apiKey: 'k', timeoutMs: 150 })
    const started = Date.now()
    const response = await slow.request('GET', '/v1/products')
    assert.equal(response.status, 0)
    assert.match((response.body as { error: { message: string } }).error.message, /timed out after 150 ms/)
    assert.ok(Date.now() - started < 3000)
  } finally {
    await silent.close()
  }
})

test('a response that stops halfway also times out', async () => {
  const stalling = await serve((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.write('{"data":[')
  })
  try {
    const slow = new DeuxClient({ baseUrl: stalling.url, apiKey: 'k', timeoutMs: 150 })
    const response = await slow.request('GET', '/v1/products')
    assert.equal(response.status, 0)
    assert.match((response.body as { error: { message: string } }).error.message, /timed out/)
  } finally {
    await stalling.close()
  }
})

test('a response larger than the limit is refused, declared or not', async () => {
  const big = await serve((request, response) => {
    if (request.url === '/declared') {
      response.writeHead(200, { 'Content-Length': 5000 }).end('x'.repeat(5000))
    } else {
      response.writeHead(200) // chunked: no Content-Length
      for (let i = 0; i < 5; i++) response.write('x'.repeat(1000))
      response.end()
    }
  })
  try {
    const small = new DeuxClient({ baseUrl: big.url, apiKey: 'k', maxResponseBytes: 2000 })
    for (const path of ['/declared', '/streamed']) {
      const response = await small.request('GET', path)
      assert.equal(response.status, 0, path)
      assert.match((response.body as { error: { message: string } }).error.message, /larger than the limit of 2000 bytes/, path)
    }
    const roomy = new DeuxClient({ baseUrl: big.url, apiKey: 'k', maxResponseBytes: 10_000 })
    assert.equal((await roomy.request('GET', '/declared')).status, 200)
  } finally {
    await big.close()
  }
})

const RATE_LIMITED = '{"error":{"code":"rate_limited","message":"Rate limit exceeded. Please retry after the period specified in the Retry-After header.","status":429}}'

/** A client on the mock whose first request for any page after the first is answered with 429; `cursors` records every request. */
function clientLimitedOnPageTwo(): { limited: DeuxClient; cursors: (string | null)[] } {
  const cursors: (string | null)[] = []
  let refused = false
  const limitedFetch: typeof fetch = async (input, init) => {
    const cursor = new URL(input instanceof Request ? input.url : String(input)).searchParams.get('cursor')
    cursors.push(cursor)
    if (cursor !== null && !refused) {
      refused = true
      return new Response(RATE_LIMITED, { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '7' } })
    }
    return fetch(input, init)
  }
  return { limited: new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey, fetch: limitedFetch }), cursors }
}

test('a catalogue read that keeps its own cursor asks for the same page again after a 429 and never starts over', async () => {
  const expected: string[] = []
  for await (const product of client.products({ scope: 'current_all', limit: 2 })) expected.push(product.id)
  assert.ok(expected.length > 4)

  const { limited, cursors } = clientLimitedOnPageTwo()
  const sleeps: number[] = []
  const sleep = async (ms: number): Promise<void> => void sleeps.push(ms)
  const upserted: string[] = []
  const upsert = async (product: Product): Promise<void> => void upserted.push(product.id)

  let cursor: string | undefined
  for (;;) {
    let page: Page<Product>
    try {
      page = await limited.listProducts({ scope: 'current_all', limit: 2, cursor })
    } catch (error) {
      // A GET is safe to repeat: wait as long as the API asks, then request the same page again.
      if (error instanceof DeuxApiError && error.status === 429) {
        await sleep((Number(error.exchange.response.headers['retry-after']) || 60) * 1000)
        continue
      }
      throw error
    }
    for (const product of page.data) await upsert(product)
    // Only now is the page done: move the cursor on.
    if (!page.pagination.has_more || !page.pagination.next_cursor) break
    cursor = page.pagination.next_cursor
  }

  assert.deepEqual(upserted, expected)
  assert.equal(cursors.filter((value) => value === null).length, 1)
  const secondCursor = cursors.find((value) => value !== null)
  assert.equal(cursors.filter((value) => value === secondCursor).length, 2)
  assert.deepEqual(sleeps, [7000])
})

test('products() ends on a 429 and a new call starts from the first page', async () => {
  const { limited, cursors } = clientLimitedOnPageTwo()
  const seen: string[] = []
  await assert.rejects(
    (async () => {
      for await (const product of limited.products({ scope: 'current_all', limit: 2 })) seen.push(product.id)
    })(),
    (error: unknown) => error instanceof DeuxApiError && error.status === 429,
  )
  assert.equal(seen.length, 2)

  const again = await limited.products({ scope: 'current_all', limit: 2 }).next()
  assert.equal(again.value?.id, seen[0])
  assert.deepEqual(cursors.map((value) => value === null), [true, false, true])
})
