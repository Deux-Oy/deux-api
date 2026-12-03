import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { NO_PRODUCT_NAMED, runChecks, type CheckContext } from '../src/check/checks.ts'
import type { Hold, Report } from '../src/check/runner.ts'
import { DeuxClient } from '../src/client.ts'
import { startMockApi, type MockApi, type MockFaults } from '../src/mock/server.ts'
import { startWebhookReceiver, type WebhookReceiver } from '../src/receiver.ts'
import { signWebhook } from '../src/webhooks.ts'

/** Runs every check against a mock API with the given defects, with a webhook receiver attached. */
async function check(
  faults: MockFaults = {},
  options: { write?: boolean; productId?: string; pickProduct?: boolean; onHold?: (hold: Hold) => void } = { write: true, pickProduct: true },
  webhookPath = '/webhooks',
  setup: {
    /** Called with the receiver and the mock before the run starts, to put other traffic into the inbox. */
    before?: (receiver: WebhookReceiver, mock: MockApi) => Promise<void>
    /** Replaces the fetch of every client, to watch or interfere with the requests. */
    fetch?: typeof fetch
  } = {},
): Promise<Report> {
  const mock = await startMockApi({ faults })
  const receiver = await startWebhookReceiver({ port: 0, secret: mock.webhookSecret, host: '127.0.0.1' })
  mock.webhookUrl = `http://127.0.0.1:${receiver.port}${webhookPath}`
  await setup.before?.(receiver, mock)
  const client = (apiKey: string): DeuxClient => new DeuxClient({ baseUrl: mock.url, apiKey, fetch: setup.fetch })
  const context: CheckContext = {
    client: client(mock.apiKey),
    readonlyClient: client(mock.readonlyApiKey),
    receiver,
  }
  try {
    return await runChecks(context, { ...options, webhookWaitMs: 2000 })
  } finally {
    await receiver.close()
    await mock.close()
  }
}

const failures = (report: Report): string[] => report.results.filter((result) => result.outcome === 'fail').map((result) => result.name)

test('every check passes against a conforming API', async () => {
  const report = await check()
  assert.deepEqual(failures(report), [])
  assert.equal(report.ok, true)
  assert.equal(report.skipped, 0, 'with --write, both keys and a receiver, nothing is skipped')
})

test('without --write nothing is reserved and the changing checks are skipped', async () => {
  const report = await check({}, { write: false })
  assert.equal(report.ok, true)
  const reservationSteps = report.results.filter((result) => result.group === 'Reservations')
  assert.ok(reservationSteps.length > 5)
  assert.ok(reservationSteps.every((result) => result.outcome === 'skip'))
})

test('catches a product that cannot be reserved a second time', async () => {
  const report = await check({ reserveOnlyOnce: true })
  assert.deepEqual(failures(report), ['the same product can be reserved again'])
  const failure = report.results.find((result) => result.outcome === 'fail')
  assert.equal(failure?.exchange?.response.status, 500)
})

test('catches a webhook signature that does not cover the timestamp', async () => {
  const report = await check({ signWithoutTimestamp: true })
  assert.deepEqual(failures(report), [
    'reservation.created arrives, signed and timestamped',
    'reservation.cancelled arrives for the same reservation',
  ])
})

test('catches a default product list that includes untagged products', async () => {
  const report = await check({ listsUntaggedByDefault: true })
  assert.deepEqual(failures(report), ['the default list shows only tagged products'])
})

test('catches a malformed request body that is accepted', async () => {
  const report = await check({ acceptsMalformedBodies: true })
  assert.deepEqual(failures(report), ['a malformed body or a missing product_id is refused in the error format'])
})

test('a delivery sent to the wrong path is named in the failure', async () => {
  const report = await check({}, { write: true, pickProduct: true }, '/')
  const created = report.results.find((result) => result.name.startsWith('reservation.created'))
  assert.equal(created?.outcome, 'fail')
  assert.match(created?.detail ?? '', /A delivery arrived at "\/" instead of "\/webhooks"/)
})

test('the repeated-delivery step is skipped when no delivery arrived', async () => {
  const report = await check({}, { write: true, pickProduct: true }, '/')
  const step = report.results.find((result) => result.name.startsWith('a delivery repeated by a retry'))
  assert.equal(step?.outcome, 'skip')
  assert.equal(step?.detail, 'No delivery of this run arrived, so there is nothing to compare.')
})

test('leaves no reservation behind', async () => {
  const mock = await startMockApi()
  const client = new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey })
  try {
    await runChecks({ client }, { write: true, pickProduct: true })
    assert.deepEqual(await client.listReservations({ status: 'active' }), [])
  } finally {
    await mock.close()
  }
})

/** Posts a correctly signed delivery to the receiver, as the API would. */
async function deliver(receiver: WebhookReceiver, mock: MockApi, body: object, deliveryId: string): Promise<void> {
  const raw = JSON.stringify(body)
  const timestamp = String(Math.floor(Date.now() / 1000))
  await fetch(`http://127.0.0.1:${receiver.port}/webhooks`, {
    method: 'POST',
    headers: {
      'X-Deux-Event': (body as { event: string }).event,
      'X-Deux-Delivery': deliveryId,
      'X-Deux-Timestamp': timestamp,
      'X-Deux-Signature-256': signWebhook(mock.webhookSecret, timestamp, raw),
    },
    body: raw,
  })
}

test('a delivery that is retried, with the same delivery id and body, is one event and passes', async () => {
  const report = await check({ repeatsDeliveries: true })
  assert.deepEqual(failures(report), [])
  const step = report.results.find((result) => result.name.startsWith('a delivery repeated by a retry'))
  assert.equal(step?.outcome, 'pass')
})

test('other traffic in the inbox, even with a delivery id the run also gets, does not fail or confuse the check', async () => {
  const report = await check({}, { write: true, pickProduct: true }, '/webhooks', {
    before: async (receiver, mock) => {
      // The mock numbers its first deliveries 1 and 2; these use the same numbers for other events.
      for (const deliveryId of ['1', '1', '2']) {
        await deliver(receiver, mock, { id: 'evt_other', event: 'reservation.created', created_at: '2026-01-01T00:00:00Z', data: { reservation: { id: 424242 } } }, deliveryId)
      }
      await deliver(receiver, mock, { id: 'evt_ping', event: 'ping', created_at: '2026-01-01T00:00:00Z', data: {} }, '2')
    },
  })
  assert.deepEqual(failures(report), [])
})

test('every reservation request carries the run reference or a short expiry', async () => {
  const bodies: Array<Record<string, unknown>> = []
  const spy: typeof fetch = async (input, init) => {
    const url = String(input instanceof Request ? input.url : input)
    if (init?.method === 'POST' && url.endsWith('/v1/reservations') && typeof init.body === 'string') {
      try {
        bodies.push(JSON.parse(init.body))
      } catch {
        // The deliberately malformed request.
      }
    }
    return fetch(input, init)
  }
  const first = await check({}, { write: true, pickProduct: true }, '/webhooks', { fetch: spy })
  assert.deepEqual(failures(first), [])
  const references = new Set(bodies.map((body) => body.reference).filter(Boolean) as string[])
  const roots = new Set([...references].map((reference) => /^api-tester-[0-9a-f]{12}/.exec(reference)?.[0]))
  assert.equal(roots.size, 1, 'one run, one root reference')
  assert.ok(!roots.has(undefined))

  // The read-only key's request is refused before it looks at anything, so it is left out.
  const withProduct = bodies.filter((body) => 'product_id' in body && Object.keys(body).length > 1)
  assert.ok(withProduct.length >= 8)
  const unreferenced = withProduct.filter((body) => body.reference === undefined)
  assert.equal(unreferenced.length, 1, 'only the request about a missing reference has none')
  for (const body of withProduct) {
    assert.notEqual(body.expires_in, undefined, JSON.stringify(body))
    // 0 and 49 hours are the invalid expiries under test; everything else is short.
    // The values that are not whole numbers are the malformed ones under test.
    if (typeof body.expires_in === 'number' && body.expires_in !== 0 && body.expires_in !== 49 * 3600) assert.ok(body.expires_in <= 600, JSON.stringify(body))
  }

  bodies.length = 0
  await check({}, { write: true, pickProduct: true }, '/webhooks', { fetch: spy })
  const second = new Set(bodies.map((body) => /^api-tester-[0-9a-f]{12}/.exec(String(body.reference))?.[0]).filter(Boolean))
  assert.equal([...second].some((root) => roots.has(root)), false, 'a second run uses a different reference')
})

test('the cleanup cancels a reservation a failed step left active, and checks the answer', async () => {
  let deletes = 0
  // The third DELETE is the check cancelling its second reservation: it never reaches the API.
  const flaky: typeof fetch = async (input, init) => {
    if (init?.method === 'DELETE' && ++deletes === 3) return new Response('{}', { status: 500 })
    return fetch(input, init)
  }
  const mock = await startMockApi()
  const client = new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey, fetch: flaky })
  try {
    const report = await runChecks({ client }, { write: true, pickProduct: true })
    assert.deepEqual(failures(report), ['the same product can be reserved again'])
    const cleanup = report.results.find((result) => result.name === 'nothing this check reserved is left active')
    assert.equal(cleanup?.outcome, 'pass')
    assert.deepEqual(await new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey }).listReservations({ status: 'active' }), [])
  } finally {
    await mock.close()
  }
})

test('the cleanup reports a reservation it could not cancel', async () => {
  const stubborn: typeof fetch = async (input, init) =>
    init?.method === 'DELETE' ? new Response('{"error":{"code":"internal_error","message":"no","status":500}}', { status: 500 }) : fetch(input, init)
  const mock = await startMockApi()
  const client = new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey, fetch: stubborn })
  try {
    const report = await runChecks({ client }, { write: true, pickProduct: true })
    const cleanup = report.results.find((result) => result.name === 'nothing this check reserved is left active')
    assert.equal(cleanup?.outcome, 'fail')
    assert.match(cleanup?.detail ?? '', /still active; cancelling answered 500/)
    assert.match(cleanup?.detail ?? '', /api-tester-[0-9a-f]{12}/)
  } finally {
    await mock.close()
  }
})

/** A client of the mock that sends the request and returns status and error code. */
async function raw(mock: MockApi, key: string, method: string, path: string, body?: unknown): Promise<{ status: number; code?: string; body: any }> {
  const response = await fetch(mock.url + path, {
    method,
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const parsed = (await response.json()) as { error?: { code?: string } }
  return { status: response.status, code: parsed?.error?.code, body: parsed }
}

test('the mock gives every key an explicit scope list and refuses what it lacks', async () => {
  const mock = await startMockApi()
  try {
    assert.equal((await raw(mock, mock.readonlyApiKey, 'GET', '/v1/products')).status, 200)
    for (const [method, path, body] of [['GET', '/v1/reservations'], ['POST', '/v1/reservations', {}], ['DELETE', '/v1/reservations/1']] as const) {
      const refused = await raw(mock, mock.readonlyApiKey, method, path, body)
      assert.deepEqual([refused.status, refused.code], [403, 'insufficient_scope'], `${method} ${path}`)
    }
    assert.equal((await raw(mock, mock.apiKey, 'GET', '/v1/reservations')).status, 200)
  } finally {
    await mock.close()
  }
})

test('the mock hides reserved_for and reference from a key without reservations.write, but not in webhooks', async () => {
  const mock = await startMockApi()
  try {
    const [product] = (await raw(mock, mock.apiKey, 'GET', '/v1/products?limit=1')).body.data
    await raw(mock, mock.apiKey, 'POST', '/v1/reservations', { product_id: product.id, reference: 'order-9', reserved_for: 'Aino' })
    const limited = (await raw(mock, mock.readonlyApiKey, 'GET', `/v1/products/${product.id}`)).body.data.reservation
    assert.equal(limited.reserved_for, null)
    assert.equal(limited.reference, null)
    assert.ok('reserved_for' in limited && 'reference' in limited)
    const inList = (await raw(mock, mock.readonlyApiKey, 'GET', '/v1/products?reserved=true')).body.data[0].reservation
    assert.deepEqual([inList.reserved_for, inList.reference], [null, null])
    const full = (await raw(mock, mock.apiKey, 'GET', `/v1/products/${product.id}`)).body.data.reservation
    assert.deepEqual([full.reserved_for, full.reference], ['Aino', 'order-9'])
  } finally {
    await mock.close()
  }
})

test('the mock refuses lists, objects and fractions where one whole value is expected', async () => {
  const mock = await startMockApi()
  try {
    const [product] = (await raw(mock, mock.apiKey, 'GET', '/v1/products?limit=1')).body.data
    for (const path of ['/v1/products?status[]=tagged', '/v1/products?seller_id[a]=1', '/v1/reservations?status[]=active']) {
      const refused = await raw(mock, mock.apiKey, 'GET', path)
      assert.deepEqual([refused.status, refused.code], [422, 'invalid_parameter'], path)
    }
    assert.deepEqual((await raw(mock, mock.apiKey, 'GET', '/v1/products?limit=%zz')).status, 400)
    assert.equal((await raw(mock, mock.apiKey, 'GET', '/v1/products?limit=%zz')).code, 'bad_request')

    for (const expires_in of ['soon', 1.5, '1.5', true, [60], { a: 1 }]) {
      const refused = await raw(mock, mock.apiKey, 'POST', '/v1/reservations', { product_id: product.id, expires_in })
      assert.deepEqual([refused.status, refused.code], [422, 'invalid_parameter'], JSON.stringify(expires_in))
    }
    for (const reference of [['a'], { a: 1 }]) {
      const refused = await raw(mock, mock.apiKey, 'POST', '/v1/reservations', { product_id: product.id, reference })
      assert.deepEqual([refused.status, refused.code], [422, 'invalid_parameter'])
    }
    for (const expires_in of [0, -5, 172801]) {
      const refused = await raw(mock, mock.apiKey, 'POST', '/v1/reservations', { product_id: product.id, expires_in })
      assert.deepEqual([refused.status, refused.code], [422, 'unprocessable_entity'], String(expires_in))
    }
    for (const expires_in of [60, '60']) {
      const made = await raw(mock, mock.apiKey, 'POST', '/v1/reservations', { product_id: product.id, expires_in })
      assert.equal(made.status, 201)
      await raw(mock, mock.apiKey, 'DELETE', `/v1/reservations/${made.body.data.id}`)
    }
  } finally {
    await mock.close()
  }
})

test('cancelling a reservation that is no longer active is refused with 422, cancelled or expired', async () => {
  const mock = await startMockApi()
  try {
    const [first, second] = (await raw(mock, mock.apiKey, 'GET', '/v1/products?limit=2')).body.data
    const cancelled = (await raw(mock, mock.apiKey, 'POST', '/v1/reservations', { product_id: first.id })).body.data
    await raw(mock, mock.apiKey, 'DELETE', `/v1/reservations/${cancelled.id}`)
    const expiring = (await raw(mock, mock.apiKey, 'POST', '/v1/reservations', { product_id: second.id, expires_in: 1 })).body.data
    await new Promise((resolve) => setTimeout(resolve, 1200))
    for (const id of [cancelled.id, expiring.id]) {
      const refused = await raw(mock, mock.apiKey, 'DELETE', `/v1/reservations/${id}`)
      assert.deepEqual([refused.status, refused.code], [422, 'unprocessable_entity'], String(id))
    }
    assert.equal((await raw(mock, mock.apiKey, 'GET', `/v1/reservations/${expiring.id}`)).body.data.status, 'expired')
  } finally {
    await mock.close()
  }
})

test('a server that ignores the reservation filters does not make the clean-up cancel other holds', async () => {
  const unrelated: number[] = []
  const deleted: number[] = []
  // The filters reference and status are dropped, so the list returns every reservation of the merchant.
  const ignoringFilters: typeof fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if ((init?.method ?? 'GET') === 'GET' && url.pathname === '/v1/reservations') {
      url.searchParams.delete('reference')
      url.searchParams.delete('status')
    }
    if (init?.method === 'DELETE') deleted.push(Number(url.pathname.split('/').pop()))
    return fetch(url, init)
  }
  const report = await check({}, { write: true, pickProduct: true }, '/webhooks', {
    fetch: ignoringFilters,
    before: async (_receiver, mock) => {
      const own = new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey })
      const free = []
      for await (const product of own.products({ reserved: false })) free.push(product)
      // The run takes the first reservable product; hold the next two for someone else.
      for (const product of free.slice(1, 3)) {
        const { reservation } = await own.createReservation({ product_id: product.id, reference: 'someone-else', expires_in: 600 })
        unrelated.push(reservation.id)
      }
    },
  })
  assert.equal(unrelated.length, 2)
  assert.deepEqual(deleted.filter((id) => unrelated.includes(id)), [], 'the other holds were not cancelled')
  const cleanup = report.results.find((result) => result.name === 'nothing this check reserved is left active')
  assert.equal(cleanup?.outcome, 'fail')
  assert.match(cleanup?.detail ?? '', /reference/)
  assert.doesNotMatch(cleanup?.detail ?? '', /someone-else/, 'the other party reference is not printed')
})

const RUN_REFERENCE = /^api-tester-[0-9a-f]{12}(-again)?$/
const STEP_CREATE = 'reserving a product answers 201 with the reservation'
const STEP_AGAIN = 'the same product can be reserved again'
const STEP_CLEANUP = 'nothing this check reserved is left active'
const FOREIGN_REFERENCE = 'someone-elses-order-7'
const FOREIGN_NAME = 'Aino Foreign'
const SKIPPED_AFTER_CREATE = [
  'the reservation can be read back, by id and by reference',
  'cancelling answers 200 and frees the product',
  'cancelling a second time is refused with 422',
  STEP_AGAIN,
]

type Loose = Record<string, any>

/**
 * Runs the write checks against a mock where the answer to one create of the run is replaced by another
 * reservation (a foreign hold made before the run, on a different product), as a faulty API might answer.
 * `mutate` can alter the replacement; the mock still really creates the run's own hold.
 */
async function runWithSwappedCreate(which: 'first' | 'second', mutate: (foreign: Loose, real: Loose) => Loose = (foreign) => foreign) {
  const mock = await startMockApi()
  const deleted: number[] = []
  const realIds: number[] = []
  let foreign: Loose | undefined
  const swapping: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const method = init?.method ?? 'GET'
    if (method === 'DELETE') deleted.push(Number(url.pathname.split('/').pop()))
    const response = await fetch(input, init)
    if (method === 'POST' && url.pathname === '/v1/reservations' && response.status === 201 && typeof init?.body === 'string') {
      const sent = JSON.parse(init.body) as { reference?: string }
      if (typeof sent.reference === 'string' && RUN_REFERENCE.test(sent.reference)) {
        const body = (await response.json()) as { data: Loose }
        realIds.push(body.data.id)
        const data = sent.reference.endsWith('-again') === (which === 'second') ? mutate(foreign!, body.data) : body.data
        return new Response(JSON.stringify({ data }), { status: 201, headers: { 'Content-Type': 'application/json' } })
      }
    }
    return response
  }
  const own = new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey })
  try {
    const free = []
    for await (const product of own.products({ reserved: false })) free.push(product)
    // The run takes the first reservable product; this hold is on the next one.
    const made = await own.createReservation({ product_id: free[1]!.id, reference: FOREIGN_REFERENCE, reserved_for: FOREIGN_NAME, expires_in: 600 })
    foreign = made.reservation as unknown as Loose
    const client = new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey, fetch: swapping })
    const report = await runChecks({ client }, { write: true, pickProduct: true })
    const foreignStatus = (await own.getReservation(foreign.id)).status
    const realStatuses = await Promise.all(realIds.map(async (id) => (await own.getReservation(id)).status))
    return { report, deleted, realIds, foreign, foreignStatus, realStatuses }
  } finally {
    await mock.close()
  }
}

const resultOf = (report: Report, name: string) => report.results.find((result) => result.name === name)

for (const which of ['first', 'second'] as const) {
  test(`a foreign reservation answered to the ${which} create is never cancelled, and the run's own hold is`, async () => {
    const seen = await runWithSwappedCreate(which)
    const name = which === 'first' ? STEP_CREATE : STEP_AGAIN
    assert.deepEqual(seen.deleted.filter((id) => id === seen.foreign.id), [], 'no DELETE for the foreign reservation')
    assert.equal(seen.foreignStatus, 'active', 'the foreign hold is untouched')
    assert.equal(resultOf(seen.report, name)?.outcome, 'fail')
    if (which === 'first') {
      for (const skipped of SKIPPED_AFTER_CREATE) assert.equal(resultOf(seen.report, skipped)?.outcome, 'skip', skipped)
      assert.match(resultOf(seen.report, SKIPPED_AFTER_CREATE[0]!)?.detail ?? '', /not this run's/)
    }
    const text = JSON.stringify(resultOf(seen.report, name))
    assert.ok(text.includes(String(seen.foreign.id)), 'the failure names the reservation id')
    assert.ok(!text.includes(FOREIGN_REFERENCE), 'the foreign reference is not printed')
    assert.ok(!text.includes(FOREIGN_NAME), 'the foreign reserved_for is not printed')
    const cleanup = resultOf(seen.report, STEP_CLEANUP)
    assert.equal(cleanup?.outcome, 'pass', cleanup?.detail ?? '')
    assert.ok(seen.realStatuses.length > 0 && seen.realStatuses.every((status) => status !== 'active'), `the run's own holds: ${seen.realStatuses}`)
  })
}

test('an answer that matches only the reference, or only the product, is not the run\'s and is not cancelled', async () => {
  const cases: Array<[string, (foreign: Loose, real: Loose) => Loose]> = [
    ['right reference, other product', (foreign, real) => ({ ...real, id: foreign.id, product_id: foreign.product_id })],
    ['right product, other reference', (foreign, real) => ({ ...real, id: foreign.id, reference: FOREIGN_REFERENCE })],
  ]
  for (const [label, mutate] of cases) {
    const seen = await runWithSwappedCreate('first', mutate)
    assert.deepEqual(seen.deleted.filter((id) => id === seen.foreign.id), [], label)
    assert.equal(seen.foreignStatus, 'active', label)
    assert.equal(resultOf(seen.report, STEP_CREATE)?.outcome, 'fail', label)
    assert.equal(resultOf(seen.report, STEP_CLEANUP)?.outcome, 'pass', label)
    assert.ok(seen.realStatuses.every((status) => status !== 'active'), label)
  }
})

test('cancelling a reservation id that does not exist is refused with 404 not_found', async () => {
  const mock = await startMockApi()
  try {
    const refused = await raw(mock, mock.apiKey, 'DELETE', '/v1/reservations/999999999')
    assert.deepEqual([refused.status, refused.code], [404, 'not_found'])
  } finally {
    await mock.close()
  }
})

test('every reservation a passing run cancels is one it made under its own reference', async () => {
  const mock = await startMockApi()
  const deleted: number[] = []
  const madeUnderRun = new Set<number>()
  const watching: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const method = init?.method ?? 'GET'
    if (method === 'DELETE') deleted.push(Number(url.pathname.split('/').pop()))
    const response = await fetch(input, init)
    if (method === 'POST' && url.pathname === '/v1/reservations' && response.status === 201 && typeof init?.body === 'string') {
      const sent = JSON.parse(init.body) as { reference?: string }
      if (typeof sent.reference === 'string' && sent.reference.startsWith('api-tester-')) {
        madeUnderRun.add(((await response.clone().json()) as { data: { id: number } }).data.id)
      }
    }
    return response
  }
  try {
    const client = new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey, fetch: watching })
    const report = await runChecks({ client }, { write: true, pickProduct: true })
    assert.deepEqual(failures(report), [])
    assert.ok(deleted.length >= 3)
    assert.deepEqual(deleted.filter((id) => !madeUnderRun.has(id)), [], 'a DELETE was sent for a reservation the run did not make')
  } finally {
    await mock.close()
  }
})

// --- The hold: which reference and which product a run uses -------------------

interface Seen {
  method: string
  path: string
  body: Record<string, unknown> | null
  /** Sent with the read-only key, whose one reservation request is refused before it looks at anything. */
  readonly: boolean
}

/** A fetch that records every request of the run, in order, and passes it on. */
function recording(seen: Seen[]): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    let body: Record<string, unknown> | null = null
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>
      } catch {
        // The deliberately malformed request.
      }
    }
    const authorization = new Headers(init?.headers).get('authorization') ?? ''
    seen.push({ method: init?.method ?? 'GET', path: url.pathname, body, readonly: authorization.includes('mockread') })
    return fetch(input, init)
  }
}

const reservationPosts = (seen: Seen[]): Seen[] => seen.filter((request) => request.method === 'POST' && request.path === '/v1/reservations' && !request.readonly)
const FIFTH = '00000000-0000-4000-8000-000000000005'

test('the hold is announced once, before the first reservation request, and every reference of the run belongs to it', async () => {
  const seen: Seen[] = []
  const events: string[] = []
  const announced: Hold[] = []
  const spy = recording(seen)
  const watching: typeof fetch = async (input, init) => {
    if (init?.method === 'POST' && String(input instanceof Request ? input.url : input).endsWith('/v1/reservations')) events.push('reservation request')
    return spy(input, init)
  }
  const report = await check({}, { write: true, pickProduct: true, onHold: (hold) => (events.push('hold'), announced.push(hold)) }, '/webhooks', { fetch: watching })
  assert.deepEqual(failures(report), [])
  assert.equal(announced.length, 1)
  assert.equal(events.indexOf('hold'), events.lastIndexOf('hold'))
  assert.ok(events.indexOf('hold') < events.indexOf('reservation request'), 'the hold is announced first')
  assert.deepEqual(report.hold, announced[0])
  assert.equal(report.hold?.named, false)
  assert.match(report.hold!.reference, /^api-tester-[0-9a-f]{12}$/)
  const references = reservationPosts(seen).map((request) => request.body?.reference).filter((reference): reference is string => typeof reference === 'string')
  assert.ok(references.length > 5)
  for (const reference of references) {
    assert.ok(reference === report.hold!.reference || reference.startsWith(`${report.hold!.reference}-`), reference)
  }
})

test('without --write nothing is announced and the report has no hold', async () => {
  let called = 0
  const report = await check({}, { write: false, productId: FIFTH, onHold: () => called++ })
  assert.equal(called, 0)
  assert.equal(report.hold, null)
  assert.ok(report.results.some((result) => result.name === 'a product that can be reserved exists'))
})

test('with no product named and no permission to pick, nothing is reserved and the check says so', async () => {
  const seen: Seen[] = []
  let called = 0
  // Without the permission to pick, as against a real API; the mock only stands in for it.
  const report = await check({}, { write: true, onHold: () => called++ }, '/webhooks', { fetch: recording(seen) })
  const steps = report.results.filter((result) => result.group === 'Reservations')
  assert.equal(steps[0]!.name, 'a product to reserve is named')
  assert.equal(steps[0]!.outcome, 'fail')
  assert.equal(steps[0]!.detail, NO_PRODUCT_NAMED)
  assert.ok(steps.length > 5)
  assert.ok(steps.slice(1).every((result) => result.outcome === 'skip' && result.detail === 'No product was named, so the reservation checks did not run.'))
  assert.equal(report.ok, false)
  assert.equal(report.hold, null)
  assert.equal(called, 0)
  // The read-only key's one refused POST belongs to the Scopes group and reserves nothing; every other write is the reservation checks'.
  assert.equal(seen.filter((request) => request.path.startsWith('/v1/reservations') && request.method !== 'GET' && !request.readonly).length, 0)
  assert.equal(reservationPosts(seen).length, 0)
  assert.ok(!report.results.some((result) => result.name === 'a product that can be reserved exists'))
})

test('an empty or blank product id is no product named, and picking is allowed only on request', async () => {
  const blank = await check({}, { write: true, productId: '   ' })
  assert.equal(blank.results.find((result) => result.group === 'Reservations')!.name, 'a product to reserve is named')
  const picked = await check({}, { write: true, productId: '  ', pickProduct: true })
  assert.deepEqual(failures(picked), [])
  assert.equal(picked.hold?.named, false)
})

test('without --write the missing product does not matter', async () => {
  const report = await check({}, { write: false })
  assert.equal(report.ok, true)
  assert.ok(!report.results.some((result) => result.name === 'a product to reserve is named'))
})

test('a named product is the one reserved, however its id is spelled', async () => {
  for (const spelling of [FIFTH, `  ${FIFTH.toUpperCase()} `]) {
    const seen: Seen[] = []
    const announced: Hold[] = []
    const report = await check({}, { write: true, productId: spelling, onHold: (hold) => announced.push(hold) }, '/webhooks', { fetch: recording(seen) })
    assert.deepEqual(failures(report), [])
    assert.equal(report.skipped, 0)
    assert.ok(report.results.some((result) => result.name === 'the named product can be reserved'))
    assert.equal(report.hold?.named, true)
    assert.equal(report.hold?.productId, FIFTH)
    assert.deepEqual(announced, [report.hold])
    const withProduct = reservationPosts(seen).filter((request) => request.body && 'product_id' in request.body)
    const others = withProduct.filter((request) => request.body!.product_id !== FIFTH)
    // The one probe with a random id that no product has.
    assert.equal(others.length, 1)
    assert.match(String(others[0]!.body!.reference), /-unknown-product$/)
    assert.ok(withProduct.length > 8)
  }
})

// The API answers a product of another merchant exactly as it answers an unknown id (404), so the
// unknown id stands for both.
const REFUSED: Array<{ name: string; id: () => string; message: RegExp }> = [
  { name: 'unknown id', id: () => randomUUID(), message: /was not found with this key \(404\): it does not exist, or it belongs to another merchant\. Nothing was reserved\.$/ },
  { name: 'sold', id: () => '00000000-0000-4000-8000-000000000004', message: /has status "sold"; only a confirmed or tagged product can be reserved\. Nothing was reserved\.$/ },
  { name: 'initial', id: () => '00000000-0000-4000-8000-000000000008', message: /has status "initial"; only a confirmed or tagged product can be reserved/ },
  { name: 'not on sale today', id: () => '00000000-0000-4000-8000-000000000010', message: /is not on sale today: the product list's default scope, sales periods that include today, does not show it\. Nothing was reserved\./ },
]

for (const refused of REFUSED) {
  test(`a named product that cannot be used (${refused.name}) reserves and cancels nothing`, async () => {
    const seen: Seen[] = []
    let called = 0
    const id = refused.id()
    const report = await check({}, { write: true, productId: id, onHold: () => called++ }, '/webhooks', { fetch: recording(seen) })
    const first = report.results.find((result) => result.group === 'Reservations')!
    assert.equal(first.name, 'the named product can be reserved')
    assert.equal(first.outcome, 'fail')
    assert.match(first.detail ?? '', refused.message)
    assert.equal(report.ok, false)
    assert.equal(report.hold, null)
    assert.equal(called, 0)
    assert.equal(reservationPosts(seen).length, 0)
    assert.equal(seen.filter((request) => request.method === 'DELETE').length, 0)
    const rest = report.results.filter((result) => result.group === 'Reservations').slice(1)
    assert.ok(rest.length > 5)
    assert.ok(rest.every((result) => result.outcome === 'skip' && result.detail === 'The named product cannot be reserved, so the reservation checks did not run.'))
  })
}

test('a named product that is already reserved is left alone', async () => {
  const seen: Seen[] = []
  let held: number | undefined
  let probe: DeuxClient | undefined
  const report = await check({}, { write: true, productId: FIFTH }, '/webhooks', {
    fetch: recording(seen),
    before: async (_receiver, mock) => {
      probe = new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey })
      held = (await probe.createReservation({ product_id: FIFTH, reference: 'someone-else', reserved_for: 'A customer', expires_in: 600 })).reservation.id
    },
  })
  const first = report.results.find((result) => result.group === 'Reservations')!
  assert.equal(first.outcome, 'fail')
  assert.equal(first.detail, `Product ${FIFTH} is already reserved (reservation ${held}). The check does not touch a hold it did not make. Nothing was reserved.`)
  assert.equal(report.hold, null)
  // The only reservation request is the setup's own, which the wrapped fetch did not see.
  assert.equal(reservationPosts(seen).length, 0)
  assert.equal(seen.filter((request) => request.method === 'DELETE').length, 0)
  // Nothing of the other hold's customer fields is in the report: not in the message, and no exchange is attached.
  assert.equal(first.exchange, null)
  assert.doesNotMatch(JSON.stringify(report), /someone-else|A customer/)
})

test('a value that is not a UUID is refused without any request, and a product number is not accepted', async () => {
  for (const value of ['nonsense', '000001-000001']) {
    const seen: Seen[] = []
    const report = await check({}, { write: true, productId: value }, '/webhooks', { fetch: recording(seen) })
    const first = report.results.find((result) => result.group === 'Reservations')!
    assert.equal(first.outcome, 'fail')
    assert.equal(first.detail, `"${value}" is not a product id. A product id is a UUID, as in the "id" field of a product; a product number is not accepted. Nothing was reserved.`)
    assert.equal(report.hold, null)
    assert.equal(seen.filter((request) => request.path === `/v1/products/${value}`).length, 0)
    assert.equal(reservationPosts(seen).length, 0)
  }
})

test('if the hold cannot be announced nothing is reserved', async () => {
  const seen: Seen[] = []
  const report = await check({}, { write: true, pickProduct: true, onHold: () => { throw new Error('stdout closed') } }, '/webhooks', { fetch: recording(seen) })
  const first = report.results.find((result) => result.group === 'Reservations')!
  assert.equal(first.outcome, 'fail')
  assert.match(first.detail ?? '', /could not announce its reference and product, so nothing was reserved\. stdout closed/)
  assert.equal(report.hold, null)
  assert.equal(reservationPosts(seen).length, 0)
  const rest = report.results.filter((result) => result.group === 'Reservations').slice(1)
  assert.ok(rest.every((result) => result.outcome === 'skip' && result.detail === 'The run could not announce its reference and product, so nothing was reserved.'))
})

test('recovery by product selects one hold, where the shared reference prefix selects two', async () => {
  const mock = await startMockApi()
  try {
    const client = new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey })
    const [firstProduct, secondProduct] = (await client.listProducts()).data
    const firstReference = 'api-tester-aaaaaaaaaaaa'
    await client.createReservation({ product_id: firstProduct!.id, reference: firstReference, expires_in: 600 })
    await client.createReservation({ product_id: secondProduct!.id, reference: 'api-tester-bbbbbbbbbbbb-again', expires_in: 600 })

    const byProduct = await client.listReservations({ product_id: firstProduct!.id, status: 'active' })
    assert.equal(byProduct.length, 1)
    assert.equal(byProduct[0]!.product_id, firstProduct!.id)
    assert.ok(byProduct[0]!.reference === firstReference || byProduct[0]!.reference?.startsWith(`${firstReference}-`))

    // Every run's reference begins with api-tester-, so a lookup by that prefix finds other runs' holds too.
    // That is why recovery goes by the run's own product and reference.
    const byPrefix = (await client.listReservations({ status: 'active', limit: 200 })).filter((reservation) => reservation.reference?.startsWith('api-tester-'))
    assert.equal(byPrefix.length, 2)
  } finally {
    await mock.close()
  }
})
