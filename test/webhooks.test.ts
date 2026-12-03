import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { signWebhook, verifyWebhook } from '../src/webhooks.ts'

const secret = 'whsec_test'
const body = JSON.stringify({ id: 'evt_1', event: 'reservation.created', created_at: '2026-01-31T12:00:00Z', data: {} })
const now = new Date('2026-01-31T12:00:10Z')
const timestamp = String(Math.floor(new Date('2026-01-31T12:00:00Z').getTime() / 1000))

function headers(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    'X-Deux-Event': 'reservation.created',
    'X-Deux-Delivery': 'delivery-1',
    'X-Deux-Timestamp': timestamp,
    'X-Deux-Signature-256': signWebhook(secret, timestamp, body),
    ...overrides,
  }
}

test('accepts a delivery signed with the secret', () => {
  const result = verifyWebhook({ secret, rawBody: body, headers: headers(), now })
  assert.equal(result.ok, true)
  assert.ok(result.ok)
  assert.equal(result.event.event, 'reservation.created')
  assert.equal(result.deliveryId, 'delivery-1')
  assert.equal(result.sentAt.toISOString(), '2026-01-31T12:00:00.000Z')
})

test('reads headers whatever their case, from a Headers object or a plain one', () => {
  const lower = Object.fromEntries(Object.entries(headers()).map(([name, value]) => [name.toLowerCase(), value]))
  assert.equal(verifyWebhook({ secret, rawBody: body, headers: lower, now }).ok, true)
  assert.equal(verifyWebhook({ secret, rawBody: body, headers: new Headers(lower as Record<string, string>), now }).ok, true)
})

test('accepts the body as bytes', () => {
  assert.equal(verifyWebhook({ secret, rawBody: Buffer.from(body), headers: headers(), now }).ok, true)
})

test('rejects a body that was changed after signing', () => {
  const result = verifyWebhook({ secret, rawBody: body.replace('evt_1', 'evt_2'), headers: headers(), now })
  assert.deepEqual([result.ok, !result.ok && result.reason], [false, 'signature_mismatch'])
})

test('rejects a delivery signed with another secret', () => {
  const forged = headers({ 'X-Deux-Signature-256': signWebhook('another secret', timestamp, body) })
  const result = verifyWebhook({ secret, rawBody: body, headers: forged, now })
  assert.equal(!result.ok && result.reason, 'signature_mismatch')
})

test('rejects a signature that does not cover the timestamp', () => {
  const later = String(Number(timestamp) + 5)
  const result = verifyWebhook({ secret, rawBody: body, headers: headers({ 'X-Deux-Timestamp': later }), now })
  assert.equal(!result.ok && result.reason, 'signature_mismatch')
})

test('rejects a correctly signed delivery that is older than the tolerance', () => {
  const muchLater = new Date(now.getTime() + 10 * 60 * 1000)
  const result = verifyWebhook({ secret, rawBody: body, headers: headers(), now: muchLater })
  assert.equal(!result.ok && result.reason, 'stale')
  assert.equal(verifyWebhook({ secret, rawBody: body, headers: headers(), now: muchLater, toleranceSeconds: 3600 }).ok, true)
})

test('rejects a delivery without its headers', () => {
  const noSignature = verifyWebhook({ secret, rawBody: body, headers: headers({ 'X-Deux-Signature-256': undefined }), now })
  assert.equal(!noSignature.ok && noSignature.reason, 'missing_headers')
  const noTimestamp = verifyWebhook({ secret, rawBody: body, headers: headers({ 'X-Deux-Timestamp': undefined }), now })
  assert.equal(!noTimestamp.ok && noTimestamp.reason, 'missing_headers')
})

test('rejects a timestamp that is not a number', () => {
  const result = verifyWebhook({ secret, rawBody: body, headers: headers({ 'X-Deux-Timestamp': 'yesterday' }), now })
  assert.equal(!result.ok && result.reason, 'invalid_timestamp')
})

test('rejects a signed body that is not JSON', () => {
  const text = 'not json'
  const signed = headers({ 'X-Deux-Signature-256': signWebhook(secret, timestamp, text) })
  const result = verifyWebhook({ secret, rawBody: text, headers: signed, now })
  assert.equal(!result.ok && result.reason, 'invalid_body')
})

// The expected signature, computed here over the raw bytes and not with the code under test.
function signBytes(ts: string, bytes: Uint8Array): string {
  return 'sha256=' + createHmac('sha256', secret).update(Buffer.concat([Buffer.from(`${ts}.`), bytes])).digest('hex')
}

function signedHeaders(bytes: Uint8Array, ts = timestamp): Record<string, string> {
  return { 'X-Deux-Timestamp': ts, 'X-Deux-Signature-256': signBytes(ts, bytes) }
}

const envelope = { id: 'evt_0123456789abcdef01234567', event: 'reservation.created', created_at: '2026-01-31T12:00:00Z', data: {} }

/** A full envelope as bytes, with `middle` inside a string value. */
function bodyWithByte(middle: number): Buffer {
  const text = JSON.stringify({ ...envelope, note: 'AXB' })
  const bytes = Buffer.from(text)
  bytes[bytes.indexOf(Buffer.from('X'))] = middle
  return bytes
}

test('two bodies that differ only in an invalid byte do not share a signature', () => {
  const signed = bodyWithByte(0xff)
  const other = bodyWithByte(0xfe)
  const result = verifyWebhook({ secret, rawBody: other, headers: signedHeaders(signed), now })
  assert.equal(!result.ok && result.reason, 'signature_mismatch')
})

test('a signature over the lenient decoding of a body does not verify either of the bodies that decode to it', () => {
  // Lenient decoding turns 0xFF and 0xFE alike into U+FFFD: the signature of that text must not pass for the raw bytes.
  const decoded = Buffer.from(bodyWithByte(0xff).toString('utf8'))
  for (const middle of [0xff, 0xfe]) {
    const result = verifyWebhook({ secret, rawBody: bodyWithByte(middle), headers: signedHeaders(decoded), now })
    assert.equal(!result.ok && result.reason, 'signature_mismatch')
  }
})

test('a body that is not valid UTF-8 is refused as invalid_body, once correctly signed', () => {
  const bytes = bodyWithByte(0xff)
  const result = verifyWebhook({ secret, rawBody: bytes, headers: signedHeaders(bytes), now })
  assert.equal(!result.ok && result.reason, 'invalid_body')
  assert.match(!result.ok ? result.detail : '', /UTF-8/)
})

const badEnvelopes: Array<[string, string]> = [
  ['body that is null', 'null'],
  ['body that is a list', '[]'],
  ['body that is a string', '"text"'],
  ['body that is a number', '5'],
  ['body without an id', JSON.stringify({ event: 'ping', created_at: '2026-01-31T12:00:00Z', data: {} })],
  ['body with an empty id', JSON.stringify({ ...envelope, id: '' })],
  ['body with a numeric id', JSON.stringify({ ...envelope, id: 7 })],
  ['body without an event', JSON.stringify({ id: envelope.id, created_at: envelope.created_at, data: {} })],
  ['body without created_at', JSON.stringify({ id: envelope.id, event: 'ping', data: {} })],
  ['body whose created_at is not a time', JSON.stringify({ ...envelope, created_at: 'yesterday' })],
  ['body without data', JSON.stringify({ id: envelope.id, event: 'ping', created_at: envelope.created_at })],
  ['body whose data is a list', JSON.stringify({ ...envelope, data: [] })],
]
for (const [name, text] of badEnvelopes) {
  test(`a correctly signed ${name} is invalid_body`, () => {
    const bytes = Buffer.from(text)
    const result = verifyWebhook({ secret, rawBody: bytes, headers: signedHeaders(bytes), now })
    assert.equal(!result.ok && result.reason, 'invalid_body')
    assert.ok(!result.ok && result.detail.length > 0)
  })
}

test('an event name nobody has heard of is accepted, with its fields', () => {
  const bytes = Buffer.from(JSON.stringify({ ...envelope, event: 'product.something_new', data: { anything: 1 } }))
  const result = verifyWebhook({ secret, rawBody: bytes, headers: signedHeaders(bytes), now })
  assert.ok(result.ok)
  assert.equal(result.event.event, 'product.something_new')
  assert.equal(result.event.id, envelope.id)
  assert.equal(result.event.created_at, envelope.created_at)
  assert.deepEqual(result.event.data, { anything: 1 })
})

test('a correctly signed delivery with an absurdly long timestamp is invalid_timestamp, never fresh', () => {
  const huge = '9'.repeat(400)
  const bytes = Buffer.from(JSON.stringify(envelope))
  const result = verifyWebhook({ secret, rawBody: bytes, headers: signedHeaders(bytes, huge), now })
  assert.equal(!result.ok && result.reason, 'invalid_timestamp')
})

test('the same body verifies as a string, a Buffer and a plain Uint8Array, and signs the same', () => {
  const text = JSON.stringify({ ...envelope, note: 'ä€' })
  const bytes = Buffer.from(text)
  const plain = new Uint8Array(bytes)
  assert.equal(signWebhook(secret, timestamp, text), signWebhook(secret, timestamp, plain))
  assert.equal(signWebhook(secret, timestamp, text), signBytes(timestamp, bytes))
  for (const rawBody of [text, bytes, plain]) {
    assert.equal(verifyWebhook({ secret, rawBody, headers: signedHeaders(bytes), now }).ok, true)
  }
})

test('a body that starts with a byte order mark is invalid_body, not silently accepted', () => {
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(envelope))])
  const result = verifyWebhook({ secret, rawBody: bytes, headers: signedHeaders(bytes), now })
  assert.equal(!result.ok && result.reason, 'invalid_body')
})

test('a delivery signed with an empty key is not verified by a verifier whose secret is empty', () => {
  const signedWithNothing = 'sha256=' + createHmac('sha256', '').update(`${timestamp}.`).update(body).digest('hex')
  const forged = headers({ 'X-Deux-Signature-256': signedWithNothing })
  assert.throws(() => verifyWebhook({ secret: '', rawBody: body, headers: forged, now }), /secret/i)
})

test('an unusable secret is a configuration error, checked before the headers are read', () => {
  for (const bad of ['', undefined, null, 42, {}]) {
    assert.throws(() => verifyWebhook({ secret: bad as unknown as string, rawBody: body, headers: {}, now }), /secret/i)
  }
})

test('signing with an unusable secret throws', () => {
  for (const bad of ['', undefined, null, 42]) {
    assert.throws(() => signWebhook(bad as unknown as string, timestamp, body), /secret/i)
  }
})
