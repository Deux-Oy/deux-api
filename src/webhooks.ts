// Verifying a webhook delivery from Deux. No dependencies beyond Node's
// crypto module; copy it into your own receiver.
//
// Deux signs every delivery with the endpoint's secret:
//
//   X-Deux-Timestamp:     seconds since the epoch, when the delivery was sent
//   X-Deux-Signature-256: "sha256=" + hex(HMAC-SHA256(secret, timestamp + "." + body))
//   X-Deux-Delivery:      the delivery number; informational
//   X-Deux-Event:         the event name; informational
//
// The signature covers the timestamp and the body only. The delivery and event
// headers are not signed, so anyone who has seen one delivery could replay its
// body under other headers. Take the event's identity and name from the verified
// body (`id` and `event`), and de-duplicate on the body's `id`: a retry sends the
// same body again.
//
// The signature is over the body's bytes, exactly as they arrived. Verify those
// bytes before decoding or parsing anything: never re-serialise parsed JSON, and
// never turn the bytes into a string first, because decoding is lossy and two
// different byte sequences can decode to the same text.
//
// verifyWebhook does it in that order: signature, then the timestamp's age, then
// a strict UTF-8 decode and one JSON parse, then a check of the envelope (`id`,
// `event`, `created_at` and `data`). Any event name is accepted: new ones appear
// over time, so ignore the ones you do not handle.
//
// Check once, when your service starts, that the secret is set: both functions
// throw an Error if it is ever empty or not a string, because a signature made
// with an empty key can be computed by anybody.

import { createHmac, timingSafeEqual } from 'node:crypto'
import type { WebhookEvent } from './types.ts'

/** How far a delivery's timestamp may be from the clock, in seconds, unless told otherwise. */
export const DEFAULT_TOLERANCE_SECONDS = 300

export interface VerifyWebhookInput {
  /**
   * The secret shown once when the endpoint was created. It must be a non-empty string: an empty or
   * missing one (an unset environment variable, say) makes verifyWebhook throw, because anybody can
   * sign with an empty key. That is a broken installation, not a forged delivery, so it is not one of
   * the VerifyFailure reasons.
   */
  secret: string
  /** The request body, unparsed. Pass the bytes as they arrived when you have them; a string is taken as its UTF-8 encoding. */
  rawBody: string | Uint8Array
  headers: Headers | Record<string, string | string[] | undefined>
  /** How old a delivery may be. Default 300 seconds (DEFAULT_TOLERANCE_SECONDS). */
  toleranceSeconds?: number
  now?: Date
}

export type VerifyWebhookResult =
  // `deliveryId` is the unsigned X-Deux-Delivery header, for display. Identify the event by `event.id`.
  | { ok: true; event: WebhookEvent; deliveryId: string | null; sentAt: Date }
  | { ok: false; reason: VerifyFailure; detail: string }

export type VerifyFailure = 'missing_headers' | 'invalid_timestamp' | 'stale' | 'signature_mismatch' | 'invalid_body'

export function verifyWebhook(input: VerifyWebhookInput): VerifyWebhookResult {
  // First, whatever the delivery holds: a misconfigured receiver must fail on its first one.
  assertWebhookSecret(input.secret)
  const timestamp = header(input.headers, 'x-deux-timestamp')
  const signature = header(input.headers, 'x-deux-signature-256')
  if (!timestamp || !signature) {
    return fail('missing_headers', 'X-Deux-Timestamp and X-Deux-Signature-256 are both required.')
  }
  if (!/^\d+$/.test(timestamp)) {
    return fail('invalid_timestamp', `X-Deux-Timestamp is not a number of seconds: "${timestamp.slice(0, 40)}".`)
  }

  // The signature is checked over the bytes as given; nothing is decoded before it matches.
  const expected = signWebhook(input.secret, timestamp, input.rawBody)
  if (!sameString(expected, signature)) {
    return fail('signature_mismatch', 'The signature does not match this body and secret.')
  }

  // Checked after the signature, so that the answer to a forged request
  // never depends on its timestamp.
  const sentAt = new Date(Number(timestamp) * 1000)
  if (Number.isNaN(sentAt.getTime())) {
    return fail('invalid_timestamp', 'X-Deux-Timestamp is not a time that exists.')
  }
  const ageSeconds = Math.abs((input.now ?? new Date()).getTime() - sentAt.getTime()) / 1000
  const tolerance = input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS
  if (ageSeconds > tolerance) {
    return fail('stale', `The delivery was signed ${Math.round(ageSeconds)} seconds ago; the limit is ${tolerance}.`)
  }

  // Strict: invalid UTF-8 is an error, and a byte order mark is kept so that it fails as JSON.
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(input.rawBody instanceof Uint8Array ? input.rawBody : Buffer.from(input.rawBody))
  } catch {
    return fail('invalid_body', 'The body is not valid UTF-8.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return fail('invalid_body', 'The body is not JSON.')
  }
  const problem = envelopeProblem(parsed)
  if (problem) return fail('invalid_body', problem)
  const event = parsed as WebhookEvent
  return { ok: true, event, deliveryId: header(input.headers, 'x-deux-delivery') ?? null, sentAt }
}

/** The value Deux puts in X-Deux-Signature-256 for this secret, timestamp and body. */
export function signWebhook(secret: string, timestamp: string | number, body: string | Uint8Array): string {
  assertWebhookSecret(secret)
  // A string is its UTF-8 bytes; bytes go in as they are.
  return 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex')
}

/** Throws unless the secret is a non-empty string, whatever the types said. */
export function assertWebhookSecret(secret: unknown): asserts secret is string {
  if (typeof secret !== 'string' || secret === '') {
    throw new Error("The webhook secret is empty. Set it to the endpoint's secret: without it no delivery can be verified.")
  }
}

/** Why a parsed body is not a webhook envelope, or null when it is one. */
function envelopeProblem(value: unknown): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'The body is not a JSON object.'
  const fields = value as Record<string, unknown>
  if (typeof fields.id !== 'string' || fields.id === '') return 'The body has no "id" that is a non-empty string.'
  if (typeof fields.event !== 'string' || fields.event === '') return 'The body has no "event" that is a non-empty string.'
  if (typeof fields.created_at !== 'string' || Number.isNaN(Date.parse(fields.created_at))) {
    return 'The body has no "created_at" that is a time.'
  }
  if (fields.data === null || typeof fields.data !== 'object' || Array.isArray(fields.data)) {
    return 'The body has no "data" that is an object.'
  }
  return null
}

function sameString(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function header(headers: VerifyWebhookInput['headers'], name: string): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name) return Array.isArray(value) ? value[0] : value
  }
  return undefined
}

function fail(reason: VerifyFailure, detail: string): VerifyWebhookResult {
  return { ok: false, reason, detail }
}
