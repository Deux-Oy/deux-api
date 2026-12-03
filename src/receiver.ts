// Receives webhook deliveries, verifies them and keeps the most recent ones
// in memory. Only POST /webhooks is served, so this listener can be exposed
// through a tunnel without exposing anything else.

import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { assertWebhookSecret, DEFAULT_TOLERANCE_SECONDS, verifyWebhook, type VerifyFailure } from './webhooks.ts'

/** A delivery the receiver accepted. A request that fails verification is never kept as one; see MissedRequest. */
export interface ReceivedDelivery {
  receivedAt: string
  /** The `id` in the body: what identifies the event, and what to de-duplicate on. Always set when verification is on; null only when no secret is configured and the body has none. */
  eventId: string | null
  /** The `event` in the body. */
  event: string
  /** True when the signature was verified; null when no secret is configured, so nothing could be verified. */
  verified: boolean | null
  /** True when an earlier accepted delivery carried the same event id: a retry of one event. */
  repeat: boolean
  /** X-Deux-Delivery, when present. Unsigned: shown for information only, never used to identify an event. */
  deliveryId: string | null
  /** Every header as received. The delivery and event headers among them are not covered by the signature. */
  headers: Record<string, string>
  /** Parsed JSON, or the raw text when the body is not JSON. */
  body: unknown
}

/**
 * A request this listener refused: anything that is not POST /webhooks, and any delivery that failed
 * verification or was too large. Only a short summary is kept, never the headers or the body.
 */
export interface MissedRequest {
  at: string
  method: string
  path: string
  /** Why it was refused: "not_found", "body_too_large", or the verification failure. */
  reason: string
  /** Size of the body in bytes: as read, or as declared by Content-Length when the body was not read; null when unknown. */
  bodyBytes: number | null
  /** Size of the request headers in bytes. */
  headerBytes: number
  /** It carries an X-Deux-Event header or a Deux-Webhooks user agent, so the API probably sent it. */
  looksLikeDelivery: boolean
}

/** What to tell the person watching about a refused request, or null when there is nothing useful to add. */
export function hintForMiss(miss: MissedRequest): string | null {
  switch (miss.reason) {
    case 'signature_mismatch':
      return "The signature does not match the secret this tester was started with. It reads its settings only when it starts, so if the endpoint's secret was regenerated, or DEUX_WEBHOOK_SECRET was changed since, put the endpoint's current secret in .env and restart the tester."
    case 'not_found':
      return miss.looksLikeDelivery ? "If this was a delivery, the endpoint's URL must end with /webhooks." : null
    case 'stale':
      return `The delivery's timestamp is more than ${DEFAULT_TOLERANCE_SECONDS} seconds from this machine's clock.`
    default:
      return null
  }
}

export interface WebhookReceiver {
  readonly port: number
  /** The interface it listens on. */
  readonly address: string
  readonly deliveries: readonly ReceivedDelivery[]
  /** The most recent refused requests, newest first. */
  readonly misses: readonly MissedRequest[]
  /** Calls `listener` for every delivery from now on. Returns a function that stops it. */
  subscribe(listener: (delivery: ReceivedDelivery) => void): () => void
  /** Resolves with the first delivery, past or future, that satisfies `match`; rejects after `timeoutMs`. */
  waitFor(match: (delivery: ReceivedDelivery) => boolean, timeoutMs: number): Promise<ReceivedDelivery>
  /** Calls `listener` for every refused request from now on. Returns a function that stops it. */
  subscribeMisses(listener: (miss: MissedRequest) => void): () => void
  clear(): void
  close(): Promise<void>
}

const KEEP = 200
const KEEP_MISSES = 50
const MAX_BODY_BYTES = 1_000_000
const MAX_PATH_CHARS = 200

/** The path comes from the sender, so only its start is kept. */
const boundPath = (path: string): string => (path.length > MAX_PATH_CHARS ? `${path.slice(0, MAX_PATH_CHARS - 1)}\u2026` : path)

export async function startWebhookReceiver(options: {
  port: number
  /** The endpoint's secret. Undefined is the explicit mode in which nothing can be verified; an empty string is a mistake and rejects. */
  secret: string | undefined
  /** The interface to listen on. Default 127.0.0.1; use 0.0.0.0 only when the API reaches this machine directly. */
  host?: string
}): Promise<WebhookReceiver> {
  // Before anything listens: an empty secret is a mistake, not "no secret".
  if (options.secret !== undefined) assertWebhookSecret(options.secret)
  const deliveries: ReceivedDelivery[] = []
  const listeners = new Set<(delivery: ReceivedDelivery) => void>()
  const misses: MissedRequest[] = []
  const missListeners = new Set<(miss: MissedRequest) => void>()

  const miss = (request: IncomingMessage, path: string, reason: string, bodyBytes: number | null): void => {
    const entry: MissedRequest = {
      at: new Date().toISOString(),
      method: request.method ?? 'GET',
      path: boundPath(path),
      reason,
      bodyBytes,
      headerBytes: request.rawHeaders.reduce((total, part) => total + Buffer.byteLength(part), 0),
      looksLikeDelivery: 'x-deux-event' in request.headers || String(request.headers['user-agent'] ?? '').startsWith('Deux-Webhooks/'),
    }
    misses.unshift(entry)
    misses.length = Math.min(misses.length, KEEP_MISSES)
    for (const listener of missListeners) listener(entry)
  }

  const server: Server = createServer((request, response) => {
    let path: string
    try {
      path = new URL(request.url ?? '/', 'http://localhost').pathname
    } catch {
      // A request target that is not a URL: answer it and keep serving. The raw target is sender-controlled.
      miss(request, request.url ?? '', 'bad_request_target', null)
      response.writeHead(400, { 'Content-Type': 'application/json', Connection: 'close' }).end('{"error":"bad_request"}')
      return
    }
    if (request.method !== 'POST' || path !== '/webhooks') {
      const declared = Number(request.headers['content-length'])
      miss(request, path, 'not_found', Number.isFinite(declared) ? declared : null)
      response.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not_found"}')
      return
    }
    readBody(request).then(
      (rawBody) => {
        const { delivery, rejection } = record(request, rawBody, options.secret, deliveries)
        if (rejection) {
          // Refused deliveries are summarised, not kept: their content is not trusted and goes nowhere.
          miss(request, path, rejection, rawBody.length)
          response.writeHead(401, { 'Content-Type': 'application/json' }).end('{"received":false}')
          return
        }
        deliveries.unshift(delivery)
        deliveries.length = Math.min(deliveries.length, KEEP)
        for (const listener of listeners) listener(delivery)
        response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"received":true}')
      },
      (error: unknown) => {
        miss(request, path, 'body_too_large', error instanceof BodyTooLarge ? error.bytes : null)
        response.writeHead(413).end()
      },
    )
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    // Loopback unless told otherwise: a tunnel on this machine reaches it there too.
    server.listen(options.port, options.host ?? '127.0.0.1', resolve)
  })

  return {
    port: (server.address() as AddressInfo).port,
    address: (server.address() as AddressInfo).address,
    deliveries,
    misses,
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    waitFor(match, timeoutMs) {
      const seen = deliveries.find(match)
      if (seen) return Promise.resolve(seen)
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(listener)
          reject(new Error(`No matching webhook arrived within ${Math.round(timeoutMs / 1000)} seconds.`))
        }, timeoutMs)
        const listener = (delivery: ReceivedDelivery): void => {
          if (!match(delivery)) return
          clearTimeout(timer)
          listeners.delete(listener)
          resolve(delivery)
        }
        listeners.add(listener)
      })
    },
    subscribeMisses(listener) {
      missListeners.add(listener)
      return () => missListeners.delete(listener)
    },
    clear() {
      deliveries.length = 0
      misses.length = 0
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}

function record(
  request: IncomingMessage,
  rawBody: Buffer,
  secret: string | undefined,
  earlier: readonly ReceivedDelivery[],
): { delivery: ReceivedDelivery; rejection: VerifyFailure | null } {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(request.headers)) {
    headers[name] = Array.isArray(value) ? value.join(', ') : (value ?? '')
  }

  const result = secret !== undefined ? verifyWebhook({ secret, rawBody, headers }) : null
  // The event is named and identified by the body, which the signature covers; the headers are not signed.
  // A verified body was parsed once, by the verifier. A refused one is not read at all: the caller keeps
  // only a summary of it. Without a secret nothing can be verified, so the body is decoded for display.
  let body: unknown = null
  if (result?.ok) {
    body = result.event
  } else if (!result) {
    body = rawBody.toString('utf8')
    try {
      body = JSON.parse(body as string)
    } catch {
      // Kept as text.
    }
  }
  const fields = body !== null && typeof body === 'object' ? (body as { id?: unknown; event?: unknown }) : {}
  const eventId = typeof fields.id === 'string' && fields.id !== '' ? fields.id : null
  const delivery: ReceivedDelivery = {
    receivedAt: new Date().toISOString(),
    eventId,
    event: typeof fields.event === 'string' ? fields.event : 'unknown',
    verified: result ? true : null,
    repeat: eventId !== null && earlier.some((candidate) => candidate.eventId === eventId),
    deliveryId: headers['x-deux-delivery'] ?? null,
    headers,
    body,
  }
  return { delivery, rejection: result && !result.ok ? result.reason : null }
}

class BodyTooLarge extends Error {
  readonly bytes: number

  constructor(bytes: number) {
    super('body too large')
    this.bytes = bytes
  }
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new BodyTooLarge(size))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks)))
    request.on('error', reject)
  })
}
