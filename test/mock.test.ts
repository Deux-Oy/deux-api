import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { DeuxClient } from '../src/client.ts'
import { startMockApi, type MockApi } from '../src/mock/server.ts'
import { startWebhookReceiver } from '../src/receiver.ts'
import type { Product, WebhookEvent } from '../src/types.ts'

let mock: MockApi
let client: DeuxClient

before(async () => {
  mock = await startMockApi()
  client = new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey })
})

after(() => mock.close())

/** A product that can be reserved and nobody has reserved; each call returns one that no earlier call has, the oldest first. */
const used = new Set<string>()
async function freshProduct(): Promise<Product> {
  const list = (await client.listProducts({ scope: 'current_all', status: 'confirmed,tagged', reserved: false, limit: 200 })).data
  const product = list.find((candidate) => !used.has(candidate.id))
  assert.ok(product)
  used.add(product.id)
  return product
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

test('a reservation made and cancelled moves the product in a poll with since', async () => {
  const before = await freshProduct()
  const t0 = before.updated_at

  const { reservation } = await client.createReservation({ product_id: before.id })
  const afterReserve = (await client.listProducts({ scope: 'current_all', since: t0, product_number: before.product_number })).data
  assert.deepEqual(afterReserve.map((product) => product.id), [before.id])
  const t1 = afterReserve[0]!.updated_at
  assert.equal(afterReserve[0]!.reservation?.id, reservation.id)
  assert.ok(t1 > t0, `${t1} is not later than ${t0}`)
  assert.equal((await client.getProduct(before.id)).updated_at, t1)

  await client.cancelReservation(reservation.id)
  const afterCancel = (await client.listProducts({ scope: 'current_all', since: t1, product_number: before.product_number })).data
  assert.deepEqual(afterCancel.map((product) => product.id), [before.id])
  assert.equal(afterCancel[0]!.reservation, null)
  assert.ok(afterCancel[0]!.updated_at > t1)
})

test('a reservation that runs out is seen in the first poll after it', async () => {
  const product = await freshProduct()
  const { reservation } = await client.createReservation({ product_id: product.id, expires_in: 1 })
  const t1 = (await client.getProduct(product.id)).updated_at
  assert.ok(reservation.expires_at)
  await sleep(Math.max(0, Date.parse(reservation.expires_at) - Date.now()) + 1100)

  // Nothing has read the product since it ran out: this one request has to find it.
  const list = (await client.listProducts({ scope: 'current_all', since: t1, product_number: product.product_number })).data
  assert.deepEqual(list.map((item) => item.id), [product.id])
  assert.equal(list[0]!.reservation, null)
  assert.ok(list[0]!.updated_at > t1)
})

test('a product read on its own after its reservation ran out carries the new time', async () => {
  const product = await freshProduct()
  const { reservation } = await client.createReservation({ product_id: product.id, expires_in: 1 })
  const t1 = (await client.getProduct(product.id)).updated_at
  assert.ok(reservation.expires_at)
  await sleep(Math.max(0, Date.parse(reservation.expires_at) - Date.now()) + 1100)

  // This read is the first thing to notice the expiry, and it must already show it.
  const read = await client.getProduct(product.id)
  assert.equal(read.reservation, null)
  assert.ok(read.updated_at > t1, `${read.updated_at} is not later than ${t1}`)
})

test('two changes in a row are both visible to a poll', async () => {
  const product = await freshProduct()
  const { reservation } = await client.createReservation({ product_id: product.id })
  const afterReserve = (await client.getProduct(product.id)).updated_at
  await client.cancelReservation(reservation.id)
  const afterCancel = (await client.getProduct(product.id)).updated_at
  assert.ok(afterCancel > afterReserve, `${afterCancel} is not later than ${afterReserve}`)
  const seen = (await client.listProducts({ scope: 'current_all', since: afterReserve, product_number: product.product_number })).data
  assert.equal(seen.length, 1)
})

test('a reserved product moves to the end of the list', async () => {
  const product = await freshProduct()
  await client.createReservation({ product_id: product.id })
  const ids: string[] = []
  for await (const item of client.products({ scope: 'current_all', limit: 3 })) ids.push(item.id)
  assert.equal(ids.at(-1), product.id)
})

test('the webhook for a reservation carries the product with its new time', async () => {
  const product = await freshProduct()
  const receiver = await startWebhookReceiver({ port: 0, secret: mock.webhookSecret, host: '127.0.0.1' })
  mock.webhookUrl = `http://127.0.0.1:${receiver.port}/webhooks`
  try {
    const { reservation } = await client.createReservation({ product_id: product.id })
    const delivery = await receiver.waitFor((item) => (item.body as WebhookEvent).data.reservation?.id === reservation.id, 2000)
    const sent = (delivery.body as WebhookEvent).data.product
    assert.ok(sent)
    assert.ok(sent.updated_at > product.updated_at)
    assert.equal(sent.updated_at, (await client.getProduct(product.id)).updated_at)
  } finally {
    mock.webhookUrl = undefined
    await receiver.close()
  }
})

// --- Length limits on reservation text -----------------------------------------------------

// These tests run on a mock of their own, so they do not use up the shared one's products.
const own = {} as { mock: MockApi; client: DeuxClient }
before(async () => {
  own.mock = await startMockApi()
  own.client = new DeuxClient({ baseUrl: own.mock.url, apiKey: own.mock.apiKey })
})
after(() => own.mock.close())

async function ownProduct(): Promise<Product> {
  const list = (await own.client.listProducts({ scope: 'current_all', status: 'confirmed,tagged', reserved: false, limit: 200 })).data
  assert.ok(list[0])
  return list[0]
}

const TOO_LONG = {
  reference: 'Reference is too long (maximum is 255 characters)',
  reserved_for: 'Reserved for is too long (maximum is 255 characters)',
  notes: 'Notes is too long (maximum is 2000 characters)',
}

/** Posts a reservation and returns the status and the body; the caller asserts on both. */
async function post(body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const response = await own.client.request('POST', '/v1/reservations', { body })
  return { status: response.status, body: response.body }
}

function assertTooLong(result: { status: number; body: any }, message: string): void {
  assert.equal(result.status, 422)
  assert.deepEqual(result.body, { error: { code: 'unprocessable_entity', message, status: 422 } })
}

test('text exactly at the limits is accepted and returned as sent', async () => {
  const product = await ownProduct()
  const fields = { reference: 'r'.repeat(255), reserved_for: 'f'.repeat(255), notes: 'n'.repeat(2000) }
  const result = await post({ product_id: product.id, ...fields })
  assert.equal(result.status, 201)
  assert.equal(result.body.data.reference, fields.reference)
  assert.equal(result.body.data.reserved_for, fields.reserved_for)
  assert.equal(result.body.data.notes, fields.notes)
  await own.client.cancelReservation(result.body.data.id)
})

test('one field over its limit is refused with its own message and nothing is stored', async () => {
  const product = await ownProduct()
  const cases: Array<[string, string]> = [
    ['reference', 'r'.repeat(256)],
    ['reserved_for', 'f'.repeat(256)],
    ['notes', 'n'.repeat(2001)],
  ]
  for (const [name, value] of cases) {
    assertTooLong(await post({ product_id: product.id, [name]: value }), TOO_LONG[name as keyof typeof TOO_LONG])
    assert.equal((await own.client.getProduct(product.id)).reservation, null, `${name} left a reservation behind`)
  }
})

test('several fields over their limits come as one message, joined as an English list', async () => {
  const product = await ownProduct()
  const long = { reference: 'r'.repeat(256), reserved_for: 'f'.repeat(256), notes: 'n'.repeat(2001) }
  assertTooLong(
    await post({ product_id: product.id, reference: long.reference, notes: long.notes }),
    `${TOO_LONG.reference} and ${TOO_LONG.notes}`,
  )
  assertTooLong(await post({ product_id: product.id, ...long }), `${TOO_LONG.reference}, ${TOO_LONG.reserved_for}, and ${TOO_LONG.notes}`)
  assert.equal((await own.client.getProduct(product.id)).reservation, null)
})

test('the limits count characters, not bytes', async () => {
  const product = await ownProduct()
  assertTooLong(await post({ product_id: product.id, reserved_for: 'ä'.repeat(256) }), TOO_LONG.reserved_for)
  // A character outside the basic plane is one character, although it takes two UTF-16 units and four bytes.
  assertTooLong(await post({ product_id: product.id, reference: '\u{1D11E}'.repeat(256) }), TOO_LONG.reference)
  const accepted = await post({ product_id: product.id, reserved_for: 'ä'.repeat(255), reference: '\u{1D11E}'.repeat(255) })
  assert.equal(accepted.status, 201)
  await own.client.cancelReservation(accepted.body.data.id)
})

test('a product that is already reserved answers 409 before the length is looked at', async () => {
  const product = await ownProduct()
  const { reservation } = await own.client.createReservation({ product_id: product.id, reference: 'first' })
  const result = await post({ product_id: product.id, reference: 'r'.repeat(256) })
  assert.equal(result.status, 409)
  assert.equal(result.body.error.code, 'conflict')
  await own.client.cancelReservation(reservation.id)
})

test('a refused reservation sends no webhook', async () => {
  const product = await ownProduct()
  const receiver = await startWebhookReceiver({ port: 0, secret: own.mock.webhookSecret, host: '127.0.0.1' })
  own.mock.webhookUrl = `http://127.0.0.1:${receiver.port}/webhooks`
  try {
    assertTooLong(await post({ product_id: product.id, notes: 'n'.repeat(2001) }), TOO_LONG.notes)
    await assert.rejects(receiver.waitFor(() => true, 300))
  } finally {
    own.mock.webhookUrl = undefined
    await receiver.close()
  }
})
