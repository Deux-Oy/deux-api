import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Hold, Report } from '../src/check/runner.ts'
import { DeuxClient } from '../src/client.ts'
import { startMockApi } from '../src/mock/server.ts'
import { startConsole } from '../src/console/server.ts'
import { hintForMiss, startWebhookReceiver, type MissedRequest } from '../src/receiver.ts'

function miss(reason: string, looksLikeDelivery = true): MissedRequest {
  return { at: '2030-01-01T00:00:00.000Z', method: 'POST', path: '/webhooks', reason, bodyBytes: 2, headerBytes: 10, looksLikeDelivery }
}

test('a hint is given for a signature mismatch, a wrong path of a delivery and a stale timestamp, and for nothing else', () => {
  assert.match(hintForMiss(miss('signature_mismatch'))!, /secret this tester was started with.*restart the tester/)
  assert.match(hintForMiss(miss('not_found'))!, /must end with \/webhooks/)
  assert.equal(hintForMiss(miss('not_found', false)), null)
  assert.match(hintForMiss(miss('stale'))!, /more than 300 seconds from this machine's clock/)
  assert.equal(hintForMiss(miss('body_too_large')), null)
  assert.equal(hintForMiss(miss('missing_signature')), null)
})

async function open(withReceiver: boolean) {
  const receiver = withReceiver ? await startWebhookReceiver({ port: 0, secret: 'a-secret', host: '127.0.0.1' }) : undefined
  const client = new DeuxClient({ baseUrl: 'http://127.0.0.1:1', apiKey: 'unused' })
  const served = await startConsole({
    port: 0,
    context: { client },
    receiver,
    session: { apiUrl: 'http://127.0.0.1:1', keyLabel: 'test', mock: true, webhookUrl: null, webhookSecretConfigured: withReceiver, merchantUrl: null, checkProductId: null },
  })
  return {
    receiver,
    url: served.url.replace('localhost', '127.0.0.1'),
    async close() {
      await served.close()
      await receiver?.close()
    },
  }
}

function badDelivery(port: number): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/webhooks`, {
    method: 'POST',
    headers: {
      'X-Deux-Event': 'reservation.created',
      'X-Deux-Timestamp': String(Math.floor(Date.now() / 1000)),
      'X-Deux-Signature-256': 'sha256=' + '0'.repeat(64),
    },
    body: '{}',
  })
}

test('the console serves refused requests with their hint, newest first', async () => {
  const session = await open(true)
  try {
    assert.deepEqual(await (await fetch(`${session.url}/api/webhooks/misses`)).json(), [])
    assert.equal((await badDelivery(session.receiver!.port)).status, 401)
    await fetch(`http://127.0.0.1:${session.receiver!.port}/elsewhere`)
    const misses = (await (await fetch(`${session.url}/api/webhooks/misses`)).json()) as Array<MissedRequest & { hint: string | null }>
    assert.deepEqual(misses.map((entry) => [entry.path, entry.reason, entry.hint === null]), [
      ['/elsewhere', 'not_found', true],
      ['/webhooks', 'signature_mismatch', false],
    ])
    assert.match(misses[1]!.hint!, /restart the tester/)
    assert.equal('headers' in misses[1]!, false)
  } finally {
    await session.close()
  }
})

test('the console answers an empty list of refused requests when there is no receiver', async () => {
  const session = await open(false)
  try {
    assert.deepEqual(await (await fetch(`${session.url}/api/webhooks/misses`)).json(), [])
  } finally {
    await session.close()
  }
})

test('the stream sends a refused request as a named miss event with its hint', async () => {
  const session = await open(true)
  const controller = new AbortController()
  try {
    const stream = await fetch(`${session.url}/api/webhooks/stream`, { signal: controller.signal })
    const reader = stream.body!.getReader()
    const decoder = new TextDecoder()
    // The first chunk is the comment sent on connecting, so the subscription is in place after it.
    await reader.read()
    await badDelivery(session.receiver!.port)
    let text = ''
    const deadline = Date.now() + 5000
    while (!text.includes('\n\n') && Date.now() < deadline) text += decoder.decode((await reader.read()).value)
    const [eventLine, dataLine] = text.split('\n')
    assert.equal(eventLine, 'event: miss')
    const data = JSON.parse(dataLine!.replace('data: ', '')) as MissedRequest & { hint: string }
    assert.equal(data.reason, 'signature_mismatch')
    assert.match(data.hint, /restart the tester/)
  } finally {
    controller.abort()
    await session.close()
  }
})

test('the console reports the hold of a check, and prefills the page with the configured product', async () => {
  const mock = await startMockApi()
  const id = '00000000-0000-4000-8000-000000000005'
  const announced: Hold[] = []
  const served = await startConsole({
    port: 0,
    context: { client: new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey }) },
    onHold: (hold) => announced.push(hold),
    session: { apiUrl: mock.url, keyLabel: 'test', mock: true, webhookUrl: null, webhookSecretConfigured: false, merchantUrl: null, checkProductId: id },
  })
  const url = served.url.replace('localhost', '127.0.0.1')
  try {
    assert.deepEqual(await (await fetch(`${url}/api/check/hold`)).json(), { running: false, hold: null })
    assert.equal(((await (await fetch(`${url}/api/session`)).json()) as { checkProductId: string | null }).checkProductId, id)

    const response = await fetch(`${url}/api/check`, { method: 'POST', headers: { 'X-Deux-Console': '1' }, body: JSON.stringify({ write: true, productId: id }) })
    const report = (await response.json()) as Report
    assert.equal(report.hold?.productId, id)
    assert.equal(report.hold?.named, true)
    assert.deepEqual(announced, [report.hold])
    assert.deepEqual(await (await fetch(`${url}/api/check/hold`)).json(), { running: false, hold: report.hold })

    // An empty field means no product named: the server does not fall back to the setting.
    const picked = (await (await fetch(`${url}/api/check`, { method: 'POST', headers: { 'X-Deux-Console': '1' }, body: JSON.stringify({ write: true, productId: '  ' }) })).json()) as Report
    assert.equal(picked.hold?.named, false)
  } finally {
    await served.close()
    await mock.close()
  }
})

test('a console that is not on the mock refuses a reservation check that names no product, and changes nothing', async () => {
  const mock = await startMockApi()
  const id = '00000000-0000-4000-8000-000000000005'
  const served = await startConsole({
    port: 0,
    context: { client: new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey }) },
    // The client reaches the mock, but the console only knows what its session says.
    session: { apiUrl: mock.url, keyLabel: 'test', mock: false, webhookUrl: null, webhookSecretConfigured: false, merchantUrl: null, checkProductId: id },
  })
  const url = served.url.replace('localhost', '127.0.0.1')
  const post = (body: unknown) => fetch(`${url}/api/check`, { method: 'POST', headers: { 'X-Deux-Console': '1' }, body: JSON.stringify(body) })
  try {
    // A hold left by an earlier run.
    const first = (await (await post({ write: true, productId: id })).json()) as Report
    assert.equal(first.hold?.productId, id)
    const before = { running: false, hold: first.hold }
    assert.deepEqual(await (await fetch(`${url}/api/check/hold`)).json(), before)

    for (const body of [{ write: true }, { write: true, productId: '  ' }, { write: true, productId: 5 }]) {
      const refused = await post(body)
      assert.equal(refused.status, 422)
      assert.deepEqual(await refused.json(), {
        error:
          "Name the product to reserve. Against a real API the reservation checks reserve only a product you name: a test product of the shop's own, not a seller's item.",
      })
      assert.deepEqual(await (await fetch(`${url}/api/check/hold`)).json(), before, 'the earlier hold is still shown')
    }

    // A fresh console shows no hold at all after a refusal.
    const readOnly = await post({ write: false })
    assert.equal(readOnly.status, 200)
    assert.equal(((await readOnly.json()) as Report).hold, null)
  } finally {
    await served.close()
    await mock.close()
  }
})

test('a refused check leaves a console with no earlier run showing no hold and not running', async () => {
  const mock = await startMockApi()
  const served = await startConsole({
    port: 0,
    context: { client: new DeuxClient({ baseUrl: mock.url, apiKey: mock.apiKey }) },
    session: { apiUrl: mock.url, keyLabel: 'test', mock: false, webhookUrl: null, webhookSecretConfigured: false, merchantUrl: null, checkProductId: null },
  })
  const url = served.url.replace('localhost', '127.0.0.1')
  try {
    const refused = await fetch(`${url}/api/check`, { method: 'POST', headers: { 'X-Deux-Console': '1' }, body: JSON.stringify({ write: true }) })
    assert.equal(refused.status, 422)
    assert.deepEqual(await (await fetch(`${url}/api/check/hold`)).json(), { running: false, hold: null })
  } finally {
    await served.close()
    await mock.close()
  }
})
