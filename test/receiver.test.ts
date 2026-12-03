import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { connect } from 'node:net'
import { test } from 'node:test'
import { startWebhookReceiver, type MissedRequest } from '../src/receiver.ts'
import { signWebhook } from '../src/webhooks.ts'

test('a request to any other path is refused with 404 and recorded as a miss', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: undefined, host: '127.0.0.1' })
  const seen: MissedRequest[] = []
  receiver.subscribeMisses((miss) => seen.push(miss))
  try {
    const url = `http://127.0.0.1:${receiver.port}`
    const stray = await fetch(`${url}/`, { method: 'POST', headers: { 'X-Deux-Event': 'reservation.created' }, body: '{}' })
    const probe = await fetch(`${url}/other`)
    assert.equal(stray.status, 404)
    assert.equal(probe.status, 404)

    assert.equal(receiver.deliveries.length, 0)
    assert.deepEqual(
      receiver.misses.map(({ method, path, looksLikeDelivery }) => ({ method, path, looksLikeDelivery })),
      [
        { method: 'GET', path: '/other', looksLikeDelivery: false },
        { method: 'POST', path: '/', looksLikeDelivery: true },
      ],
    )
    assert.equal(seen.length, 2)
  } finally {
    await receiver.close()
  }
})

test('a Deux-Webhooks user agent also marks a miss as a delivery, and only 50 misses are kept', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: undefined, host: '127.0.0.1' })
  try {
    const url = `http://127.0.0.1:${receiver.port}`
    await fetch(`${url}/x`, { method: 'POST', headers: { 'User-Agent': 'Deux-Webhooks/1' } })
    assert.equal(receiver.misses[0]?.looksLikeDelivery, true)
    for (let i = 0; i < 55; i++) await fetch(`${url}/n${i}`)
    assert.equal(receiver.misses.length, 50)
    assert.equal(receiver.misses[0]?.path, '/n54')
  } finally {
    await receiver.close()
  }
})

const SECRET = 'test-secret'

async function post(url: string, body: string, headers: Record<string, string> = {}, secret = SECRET, timestamp = String(Math.floor(Date.now() / 1000))): Promise<Response> {
  return fetch(`${url}/webhooks`, {
    method: 'POST',
    headers: { 'X-Deux-Timestamp': timestamp, 'X-Deux-Signature-256': signWebhook(secret, timestamp, body), ...headers },
    body,
  })
}

const eventBody = (id: string, event = 'reservation.created'): string =>
  JSON.stringify({ id, event, created_at: '2026-01-01T00:00:00Z', data: { reservation: { id: 7 } } })

test('an event is identified and named by its signed body, not by the unsigned headers', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: SECRET, host: '127.0.0.1' })
  try {
    const url = `http://127.0.0.1:${receiver.port}`
    // The headers lie about both the event and the delivery.
    const response = await post(url, eventBody('evt_real', 'reservation.cancelled'), { 'X-Deux-Event': 'ping', 'X-Deux-Delivery': '99' })
    assert.equal(response.status, 200)
    const [delivery] = receiver.deliveries
    assert.equal(delivery?.eventId, 'evt_real')
    assert.equal(delivery?.event, 'reservation.cancelled')
    assert.equal(delivery?.verified, true)
    // Still available, as information.
    assert.equal(delivery?.deliveryId, '99')
    assert.equal(delivery?.headers['x-deux-event'], 'ping')
  } finally {
    await receiver.close()
  }
})

test('a retry of one event is marked as a repeat whatever its delivery id says, and two events are not', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: SECRET, host: '127.0.0.1' })
  try {
    const url = `http://127.0.0.1:${receiver.port}`
    await post(url, eventBody('evt_a'), { 'X-Deux-Delivery': '1' })
    await post(url, eventBody('evt_a'), { 'X-Deux-Delivery': '2' })
    await post(url, eventBody('evt_b'), { 'X-Deux-Delivery': '2' })
    assert.deepEqual(
      [...receiver.deliveries].reverse().map(({ eventId, repeat }) => [eventId, repeat]),
      [['evt_a', false], ['evt_a', true], ['evt_b', false]],
    )
  } finally {
    await receiver.close()
  }
})

test('a rejected delivery is kept as a short summary only and is not passed to subscribers', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: SECRET, host: '127.0.0.1' })
  const received: unknown[] = []
  const missed: MissedRequest[] = []
  receiver.subscribe((delivery) => received.push(delivery))
  receiver.subscribeMisses((miss) => missed.push(miss))
  try {
    const url = `http://127.0.0.1:${receiver.port}`
    const body = eventBody('evt_forged')
    const response = await post(url, body, { 'X-Deux-Delivery': 'secret-looking-header' }, 'the wrong secret')
    assert.equal(response.status, 401)
    assert.equal(receiver.deliveries.length, 0)
    assert.deepEqual(received, [])

    assert.equal(receiver.misses.length, 1)
    const [miss] = receiver.misses
    assert.deepEqual(
      { method: miss?.method, path: miss?.path, reason: miss?.reason, bodyBytes: miss?.bodyBytes },
      { method: 'POST', path: '/webhooks', reason: 'signature_mismatch', bodyBytes: Buffer.byteLength(body) },
    )
    assert.ok((miss?.headerBytes ?? 0) > 0)
    assert.deepEqual(Object.keys(miss!).sort(), ['at', 'bodyBytes', 'headerBytes', 'looksLikeDelivery', 'method', 'path', 'reason'])
    const everything = JSON.stringify([receiver.misses, missed])
    assert.equal(everything.includes('evt_forged'), false)
    assert.equal(everything.includes('secret-looking-header'), false)
  } finally {
    await receiver.close()
  }
})

test('a stale or oversized delivery is refused with a summary', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: SECRET, host: '127.0.0.1' })
  try {
    const url = `http://127.0.0.1:${receiver.port}`
    const stale = await post(url, eventBody('evt_old'), {}, SECRET, String(Math.floor(Date.now() / 1000) - 3600))
    assert.equal(stale.status, 401)
    const huge = await post(url, 'x'.repeat(1_100_000)).catch(() => null)
    if (huge) assert.equal(huge.status, 413)
    assert.equal(receiver.deliveries.length, 0)
    assert.equal(receiver.misses.some((miss) => miss.reason === 'stale'), true)
    assert.equal(receiver.misses.some((miss) => miss.reason === 'body_too_large'), true)
  } finally {
    await receiver.close()
  }
})

test('the receiver listens on loopback unless told otherwise', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: SECRET })
  try {
    assert.equal(receiver.address, '127.0.0.1')
  } finally {
    await receiver.close()
  }
  const open = await startWebhookReceiver({ port: 0, secret: SECRET, host: '0.0.0.0' })
  try {
    assert.equal(open.address, '0.0.0.0')
  } finally {
    await open.close()
  }
})

/** Sends the bytes as they are and returns what the server answered, up to the end of the connection. */
function rawExchange(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => socket.write(text))
    let answer = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => (answer += chunk))
    socket.on('error', reject)
    socket.on('close', () => resolve(answer))
  })
}

test('a malformed request target is answered with 400, recorded in brief, and the receiver keeps serving', async () => {
  // new URL('http://[', 'http://localhost') throws on Node 22: an unterminated IPv6 host.
  const receiver = await startWebhookReceiver({ port: 0, secret: SECRET, host: '127.0.0.1' })
  try {
    const answer = await rawExchange(receiver.port, 'GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
    assert.match(answer, /^HTTP\/1\.1 400 /)
    assert.equal(receiver.misses.length, 1)
    assert.equal(receiver.misses[0]?.reason, 'bad_request_target')
    assert.ok((receiver.misses[0]?.path.length ?? 0) <= 200)

    const ok = await post(`http://127.0.0.1:${receiver.port}`, eventBody('evt_after_bad_target'))
    assert.equal(ok.status, 200)
    assert.equal(receiver.deliveries[0]?.eventId, 'evt_after_bad_target')
  } finally {
    await receiver.close()
  }
})

test('the path kept in a miss is bounded, whatever the sender sends', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: SECRET, host: '127.0.0.1' })
  try {
    await fetch(`http://127.0.0.1:${receiver.port}/${'a'.repeat(5000)}`)
    await rawExchange(receiver.port, `GET http://[${'b'.repeat(5000)} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)
    assert.equal(receiver.misses.length, 2)
    for (const miss of receiver.misses) assert.ok(miss.path.length <= 200, `path is ${miss.path.length} long`)
  } finally {
    await receiver.close()
  }
})

/** Posts raw bytes signed (over those bytes) by `signedOver`, which defaults to the bytes themselves. */
async function postBytes(url: string, bytes: Buffer, signedOver: Buffer = bytes): Promise<Response> {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const signature = 'sha256=' + createHmac('sha256', SECRET).update(Buffer.concat([Buffer.from(`${timestamp}.`), signedOver])).digest('hex')
  return fetch(`${url}/webhooks`, { method: 'POST', headers: { 'X-Deux-Timestamp': timestamp, 'X-Deux-Signature-256': signature }, body: bytes })
}

function bytesWith(middle: number): Buffer {
  const bytes = Buffer.from(JSON.stringify({ id: 'evt_1', event: 'ping', created_at: '2026-01-01T00:00:00Z', data: {}, note: 'AXB' }))
  bytes[bytes.indexOf(Buffer.from('X'))] = middle
  return bytes
}

test('signed bytes that are not valid UTF-8 are refused as invalid_body and kept nowhere', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: SECRET, host: '127.0.0.1' })
  try {
    const bytes = bytesWith(0xff)
    const response = await postBytes(`http://127.0.0.1:${receiver.port}`, bytes)
    assert.equal(response.status, 401)
    assert.equal(receiver.deliveries.length, 0)
    assert.equal(receiver.misses[0]?.reason, 'invalid_body')
    assert.equal(receiver.misses[0]?.bodyBytes, bytes.length)
  } finally {
    await receiver.close()
  }
})

test('bytes that differ from the signed ones only in an invalid byte are a signature_mismatch', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: SECRET, host: '127.0.0.1' })
  try {
    const response = await postBytes(`http://127.0.0.1:${receiver.port}`, bytesWith(0xfe), bytesWith(0xff))
    assert.equal(response.status, 401)
    assert.equal(receiver.deliveries.length, 0)
    assert.equal(receiver.misses[0]?.reason, 'signature_mismatch')
  } finally {
    await receiver.close()
  }
})

test('a signature over the lenient decoding of the bytes does not verify them', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: SECRET, host: '127.0.0.1' })
  try {
    const decoded = Buffer.from(bytesWith(0xff).toString('utf8'))
    const response = await postBytes(`http://127.0.0.1:${receiver.port}`, bytesWith(0xfe), decoded)
    assert.equal(response.status, 401)
    assert.equal(receiver.deliveries.length, 0)
    assert.equal(receiver.misses[0]?.reason, 'signature_mismatch')
  } finally {
    await receiver.close()
  }
})

test('an accepted delivery carries the verified event object, with its id and name', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: SECRET, host: '127.0.0.1' })
  try {
    const text = eventBody('evt_parsed', 'product.created')
    assert.equal((await post(`http://127.0.0.1:${receiver.port}`, text)).status, 200)
    const [delivery] = receiver.deliveries
    assert.deepEqual(delivery?.body, JSON.parse(text))
    assert.equal(delivery?.eventId, 'evt_parsed')
    assert.equal(delivery?.event, 'product.created')
  } finally {
    await receiver.close()
  }
})

test('a correctly signed body without an id is refused as invalid_body', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: SECRET, host: '127.0.0.1' })
  try {
    const text = JSON.stringify({ event: 'ping', created_at: '2026-01-01T00:00:00Z', data: {} })
    const response = await post(`http://127.0.0.1:${receiver.port}`, text)
    assert.equal(response.status, 401)
    assert.equal(receiver.deliveries.length, 0)
    assert.equal(receiver.misses[0]?.reason, 'invalid_body')
  } finally {
    await receiver.close()
  }
})

test('a receiver with an empty secret refuses to start, and listens on nothing', async () => {
  await assert.rejects(startWebhookReceiver({ port: 0, secret: '', host: '127.0.0.1' }), /secret/i)
})

test('a receiver with no secret at all keeps deliveries unverified', async () => {
  const receiver = await startWebhookReceiver({ port: 0, secret: undefined, host: '127.0.0.1' })
  try {
    const response = await fetch(`http://127.0.0.1:${receiver.port}/webhooks`, { method: 'POST', body: eventBody('evt_nosecret') })
    assert.equal(response.status, 200)
    assert.equal(receiver.deliveries[0]?.verified, null)
    assert.equal(receiver.deliveries[0]?.eventId, 'evt_nosecret')
  } finally {
    await receiver.close()
  }
})
