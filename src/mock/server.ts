// An in-memory stand-in for the Deux public API, version 1. It lets you try
// the console and the checks without credentials, and it is what this
// project's own tests run against.

import { createHmac, randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Product, Reservation, WebhookEvent } from '../types.ts'
import { signWebhook } from '../webhooks.ts'
import { sampleProducts, type StoredProduct } from './data.ts'

export interface MockApi {
  readonly url: string
  readonly apiKey: string
  readonly readonlyApiKey: string
  readonly webhookSecret: string
  /** Where the mock sends webhooks. Undefined: it sends none. */
  webhookUrl: string | undefined
  close(): Promise<void>
}

/** Deliberate defects, so that the checks can be shown to catch them. */
export interface MockFaults {
  /** A product that was reserved once can never be reserved again. */
  reserveOnlyOnce?: boolean
  /** Webhooks are signed over the body alone, without the timestamp. */
  signWithoutTimestamp?: boolean
  /** The default product list also shows products that have no price tag yet. */
  listsUntaggedByDefault?: boolean
  /** A request body that is not valid JSON is treated as empty instead of being refused. */
  acceptsMalformedBodies?: boolean
  /** Every webhook is sent twice, as a retry would: the same body and delivery id, a fresh signature. */
  repeatsDeliveries?: boolean
}

interface Key {
  /** What the key may do. Every key lists at least one scope; there is no key that may do everything by default. */
  scopes: string[]
}

const ALL_SCOPES = ['products.read', 'reservations.write']
const MAX_EXPIRY_SECONDS = 48 * 60 * 60
/** The longest text a reservation takes, in the order the real API reports them. */
const TEXT_LIMITS = {
  reference: { label: 'Reference', max: 255 },
  reserved_for: { label: 'Reserved for', max: 255 },
  notes: { label: 'Notes', max: 2000 },
} as const
const RATE_LIMIT_PER_MINUTE = 100
const STATUSES = ['initial', 'confirmed', 'tagged', 'sold']
const RESERVATION_STATUSES = ['active', 'cancelled', 'expired', 'fulfilled']

/** Times in reservations and webhook envelopes are whole seconds; only a product's `updated_at` has milliseconds. */
function whole(date: Date = new Date()): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

export async function startMockApi(
  options: { port?: number; webhookUrl?: string; faults?: MockFaults } = {},
): Promise<MockApi> {
  const keys = new Map<string, Key>([
    ['deux_live_mockfull00000000000000000000000000000000000', { scopes: ALL_SCOPES }],
    ['deux_live_mockread00000000000000000000000000000000000', { scopes: ['products.read'] }],
  ])
  const [apiKey, readonlyApiKey] = [...keys.keys()] as [string, string]
  const webhookSecret = 'mock-webhook-secret'
  const faults = options.faults ?? {}

  const products: StoredProduct[] = sampleProducts()
  const reservations: Reservation[] = []
  const everReserved = new Set<string>()
  const requestTimes = new Map<string, number[]>()
  let webhookUrl = options.webhookUrl
  let deliveryCounter = 0

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      send(response, 500, errorBody('internal_error', error instanceof Error ? error.message : String(error), 500))
    })
  })

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://mock')
    const segments = url.pathname.split('/').filter(Boolean)
    const method = request.method ?? 'GET'

    const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1]
    const key = token ? keys.get(token) : undefined

    if (token && key && !withinRateLimit(token)) {
      response.setHeader('Retry-After', '60')
      return send(response, 429, errorBody('rate_limited', 'Rate limit exceeded. Retry after the Retry-After period.', 429))
    }
    if (segments[0] !== 'v1' || !['products', 'reservations'].includes(segments[1] ?? '') || segments.length > 3) {
      return send(response, 404, errorBody('not_found', 'No such endpoint.', 404))
    }
    if (!token) {
      return send(response, 401, errorBody('unauthorized', 'Missing or invalid Authorization header. Use: Bearer <api_key>', 401))
    }
    if (!key) {
      return send(response, 401, errorBody('unauthorized', 'Invalid API key, or key is expired/inactive.', 401))
    }

    const [, resource, id] = segments
    const requires = resource === 'products' ? 'products.read' : 'reservations.write'
    if (!key.scopes.includes(requires)) {
      return send(response, 403, errorBody('insufficient_scope', `This API key does not have the '${requires}' scope.`, 403))
    }

    // A query string that cannot be decoded is a bad request, before any parameter is looked at.
    if (/%(?![0-9a-fA-F]{2})/.test(url.search)) {
      return send(response, 400, errorBody('bad_request', 'The query string could not be parsed.', 400))
    }
    if (method === 'GET' && !id) {
      // A bracketed name (`status[]=a`, `status[a]=b`) is a list or an object. A plain name given twice is not:
      // the server takes the last value, and so does this.
      const notSingle = [...new Set(url.searchParams.keys())].find((name) => /\[[^\]]*\]$/.test(name))
      if (notSingle) return invalid(response, `Invalid ${notSingle.replace(/\[.*$/, '')}. Send a single value, not a list or an object.`)
    }

    if (resource === 'products' && method === 'GET') {
      return id ? showProduct(response, key, id) : listProducts(response, key, url.searchParams)
    }
    if (resource === 'reservations') {
      if (method === 'POST' && !id) {
        const body = await readJson(request)
        if (body === MALFORMED && !faults.acceptsMalformedBodies) {
          return send(response, 400, errorBody('bad_request', 'The request body is not valid JSON.', 400))
        }
        return createReservation(response, body === MALFORMED ? null : body)
      }
      if (method === 'GET') return id ? showReservation(response, id) : listReservations(response, url.searchParams)
      if (method === 'DELETE' && id) return cancelReservation(response, id)
    }
    return send(response, 404, errorBody('not_found', 'Resource not found.', 404))
  }

  // --- Products ------------------------------------------------------------

  function listProducts(response: ServerResponse, key: Key, query: URLSearchParams): void {
    // Reservations that ran out count before the list is filtered and ordered by `updated_at`.
    expireOverdue()
    const today = new Date().toISOString().slice(0, 10)
    const scope = query.get('scope') ?? 'current_unsold'
    let list = [...products]

    const current = (product: StoredProduct): boolean =>
      (product.sales_period?.from ?? '') <= today && (product.sales_period?.to ?? '') >= today
    if (scope === 'current_unsold') list = list.filter((product) => current(product) && product.status !== 'sold')
    else if (scope === 'current_all') list = list.filter(current)
    else if (scope === 'upcoming') {
      list = list.filter((product) => (product.sales_period?.from ?? '') > today && product.status === 'confirmed')
    } else {
      return invalid(response, `Invalid scope '${scope}'. Valid: current_unsold, current_all, upcoming`)
    }

    const statuses = query.get('status')?.split(',').map((status) => status.trim())
    // The default list is what is physically in the shop: products with a price tag. Asking for
    // statuses widens it, but sold products stay out of the default scope either way.
    if (!statuses && scope === 'current_unsold' && !faults.listsUntaggedByDefault) {
      list = list.filter((product) => product.status === 'tagged')
    }
    if (statuses) {
      const unknown = statuses.filter((status) => !STATUSES.includes(status))
      if (unknown.length) return invalid(response, `Invalid status: ${unknown.join(', ')}`)
      list = list.filter((product) => statuses.includes(product.status))
    }

    const reserved = query.get('reserved')
    if (reserved !== null) {
      if (reserved !== 'true' && reserved !== 'false') return invalid(response, "Invalid reserved value. Use 'true' or 'false'.")
      list = list.filter((product) => (activeReservation(product.id) !== undefined) === (reserved === 'true'))
    }

    const since = query.get('since')
    if (since !== null) {
      if (Number.isNaN(Date.parse(since))) return invalid(response, "Invalid 'since' timestamp. Use ISO 8601 format.")
      list = list.filter((product) => Date.parse(product.updated_at) > Date.parse(since))
    }

    for (const name of ['seller_id', 'sales_period_id', 'store_id'] as const) {
      const value = query.get(name)
      if (value === null) continue
      if (!/^[1-9]\d*$/.test(value)) return invalid(response, `Invalid ${name}. Use a positive integer.`)
      const idOf = (product: StoredProduct): number | null | undefined =>
        name === 'seller_id' ? product.seller_id : name === 'store_id' ? product.sales_period?.store_id : product.sales_period?.id
      list = list.filter((product) => String(idOf(product)) === value)
    }

    const productNumber = query.get('product_number')
    if (productNumber !== null) {
      if (!/^\d{6}-\d{6}$/.test(productNumber)) return invalid(response, "Invalid product_number. Use six digits, a hyphen and six digits, like '003037-006208'.")
      list = list.filter((product) => product.product_number === productNumber)
    }

    list.sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.sequence - b.sequence)

    const cursor = query.get('cursor')
    if (cursor !== null) {
      const [updatedAt, sequence] = Buffer.from(cursor, 'base64').toString('utf8').split(',')
      if (!updatedAt || Number.isNaN(Date.parse(updatedAt)) || !/^\d+$/.test(sequence ?? '')) {
        return invalid(response, 'Invalid cursor.')
      }
      list = list.filter(
        (product) => product.updated_at > updatedAt || (product.updated_at === updatedAt && product.sequence > Number(sequence)),
      )
    }

    const limit = Math.min(Math.max(Number.parseInt(query.get('limit') ?? '50', 10) || 1, 1), 200)
    const page = list.slice(0, limit)
    const last = page.at(-1)
    const hasMore = list.length > limit
    send(response, 200, {
      data: page.map((product) => present(product, key)),
      pagination: {
        next_cursor: hasMore && last ? Buffer.from(`${last.updated_at},${last.sequence}`).toString('base64') : null,
        has_more: hasMore,
      },
    })
  }

  function showProduct(response: ServerResponse, key: Key, id: string): void {
    const product = products.find((candidate) => candidate.id === id)
    if (!product) return send(response, 404, errorBody('not_found', 'Resource not found.', 404))
    send(response, 200, { data: present(product, key) })
  }

  /** The product as the API shows it: with its active reservation, without the mock's bookkeeping. */
  function present(stored: StoredProduct, key?: Key): Product {
    // The customer's name and the reference are shown to keys that may write reservations; others get null.
    // Webhook bodies are built without a key and always carry them.
    const showCustomer = key === undefined || key.scopes.includes('reservations.write')
    // Looked up first: finding that the reservation has run out moves the product's `updated_at`, read just below.
    const reservation = activeReservation(stored.id)
    const { sequence: _sequence, ...product } = stored
    return {
      ...product,
      reservation: reservation
        ? {
            id: reservation.id,
            status: reservation.status,
            reserved_for: showCustomer ? reservation.reserved_for : null,
            reserved_at: reservation.reserved_at,
            expires_at: reservation.expires_at,
            reference: showCustomer ? reservation.reference : null,
          }
        : null,
    }
  }

  // --- Reservations --------------------------------------------------------

  function activeReservation(productId: string): Reservation | undefined {
    expireOverdue()
    return reservations.find((reservation) => reservation.product_id === productId && reservation.status === 'active')
  }

  /** A reservation changing also moves its product's `updated_at`, strictly later than before even within one millisecond. */
  function touch(productId: string): void {
    const product = products.find((candidate) => candidate.id === productId)
    if (!product) return
    const previous = Date.parse(product.updated_at)
    product.updated_at = new Date(Math.max(Date.now(), previous + 1)).toISOString()
  }

  function expireOverdue(): void {
    for (const reservation of reservations) {
      if (reservation.status === 'active' && reservation.expires_at && Date.parse(reservation.expires_at) < Date.now()) {
        reservation.status = 'expired'
        touch(reservation.product_id)
        notify('reservation.expired', reservation)
      }
    }
  }

  function createReservation(response: ServerResponse, body: unknown): void {
    const input = (typeof body === 'object' && body !== null && !Array.isArray(body) ? body : {}) as Record<string, unknown>
    // Every parameter takes a single value, and expires_in a whole number.
    for (const name of ['product_id', 'reference', 'reserved_for', 'notes'] as const) {
      if (typeof input[name] === 'object' && input[name] !== null) return invalid(response, `Invalid ${name}. Send a single value, not a list or an object.`)
    }
    const given = input.expires_in
    if (given !== undefined && given !== null && given !== '' && !(typeof given === 'number' && Number.isInteger(given)) && !(typeof given === 'string' && /^-?\d+$/.test(given))) {
      return invalid(response, "Invalid parameter 'expires_in': give a whole number of seconds.")
    }
    if (typeof input.product_id !== 'string' || input.product_id === '') {
      return send(response, 422, errorBody('unprocessable_entity', 'Missing parameter: product_id', 422))
    }
    const product = products.find((candidate) => candidate.id === input.product_id)
    if (!product) return send(response, 404, errorBody('not_found', 'Product not found.', 404))
    if (product.status !== 'confirmed' && product.status !== 'tagged') {
      return send(
        response,
        422,
        errorBody('unprocessable_entity', "Product is not in a reservable state. Status must be 'confirmed' or 'tagged'.", 422),
      )
    }

    const reference = typeof input.reference === 'string' && input.reference !== '' ? input.reference : null
    const existing = activeReservation(product.id)
    if (existing) {
      if (reference && existing.reference === reference) return send(response, 200, { data: existing })
      return send(response, 409, errorBody('conflict', 'Product already has an active reservation.', 409))
    }
    if (faults.reserveOnlyOnce && everReserved.has(product.id)) {
      throw new Error('This product has been reserved before (the reserveOnlyOnce fault).')
    }

    let expiresAt: string | null = null
    if (input.expires_in !== undefined && input.expires_in !== null && input.expires_in !== '') {
      const lifetime = Number(input.expires_in)
      if (lifetime <= 0) {
        return send(response, 422, errorBody('unprocessable_entity', 'expires_in must be a positive integer (seconds).', 422))
      }
      if (lifetime > MAX_EXPIRY_SECONDS) {
        return send(
          response,
          422,
          errorBody('unprocessable_entity', `expires_in cannot exceed ${MAX_EXPIRY_SECONDS} seconds (48 hours).`, 422),
        )
      }
      expiresAt = whole(new Date(Date.now() + lifetime * 1000))
    }

    // Like the real API, text is counted in characters (not bytes or UTF-16 units) and checked last,
    // just before the reservation is stored, so every other refusal above comes first.
    const tooLong = (Object.entries(TEXT_LIMITS) as Array<[keyof typeof TEXT_LIMITS, { label: string; max: number }]>)
      .filter(([name, { max }]) => typeof input[name] === 'string' && [...(input[name] as string)].length > max)
      .map(([, { label, max }]) => `${label} is too long (maximum is ${max} characters)`)
    if (tooLong.length) {
      const message = tooLong.length < 3 ? tooLong.join(' and ') : `${tooLong.slice(0, -1).join(', ')}, and ${tooLong.at(-1)}`
      return send(response, 422, errorBody('unprocessable_entity', message, 422))
    }

    const reservation: Reservation = {
      id: reservations.length + 1001,
      status: 'active',
      product_id: product.id,
      reference,
      reserved_for: typeof input.reserved_for === 'string' ? input.reserved_for : null,
      notes: typeof input.notes === 'string' ? input.notes : null,
      reserved_at: whole(),
      expires_at: expiresAt,
      cancelled_at: null,
    }
    reservations.push(reservation)
    everReserved.add(product.id)
    touch(product.id)
    notify('reservation.created', reservation)
    send(response, 201, { data: reservation })
  }

  function findReservation(id: string): Reservation | undefined {
    expireOverdue()
    return reservations.find((reservation) => String(reservation.id) === id)
  }

  function showReservation(response: ServerResponse, id: string): void {
    const reservation = findReservation(id)
    if (!reservation) return send(response, 404, errorBody('not_found', 'Reservation not found.', 404))
    send(response, 200, { data: reservation })
  }

  function listReservations(response: ServerResponse, query: URLSearchParams): void {
    expireOverdue()
    const status = query.get('status')
    if (status && !RESERVATION_STATUSES.includes(status)) {
      return invalid(response, `Invalid status '${status}'. Valid: ${RESERVATION_STATUSES.join(', ')}`)
    }
    const limit = Math.min(Math.max(Number.parseInt(query.get('limit') ?? '50', 10) || 1, 1), 200)
    const list = reservations
      .filter((reservation) => !query.get('reference') || reservation.reference === query.get('reference'))
      .filter((reservation) => !query.get('status') || reservation.status === query.get('status'))
      .filter((reservation) => !query.get('product_id') || reservation.product_id === query.get('product_id'))
      .reverse()
      .slice(0, limit)
    send(response, 200, { data: list })
  }

  function cancelReservation(response: ServerResponse, id: string): void {
    const reservation = findReservation(id)
    if (!reservation) return send(response, 404, errorBody('not_found', 'Reservation not found.', 404))
    if (reservation.status !== 'active') {
      return send(response, 422, errorBody('unprocessable_entity', `Reservation is already ${reservation.status}.`, 422))
    }
    reservation.status = 'cancelled'
    reservation.cancelled_at = whole()
    touch(reservation.product_id)
    notify('reservation.cancelled', reservation)
    send(response, 200, { data: reservation })
  }

  // --- Webhooks and rate limiting ------------------------------------------

  function notify(event: string, reservation: Reservation): void {
    if (!webhookUrl) return
    const product = products.find((candidate) => candidate.id === reservation.product_id)
    const payload: WebhookEvent = {
      id: `evt_${randomUUID().replaceAll('-', '').slice(0, 24)}`,
      event,
      created_at: whole(),
      data: { ...(product ? { product: present(product) } : {}), reservation: reservation },
    }
    const body = JSON.stringify(payload)
    // A number, the same for every attempt at one delivery.
    const deliveryId = String(++deliveryCounter)
    for (let attempt = 0; attempt < (faults.repeatsDeliveries ? 2 : 1); attempt++) {
      const timestamp = String(Math.floor(Date.now() / 1000))
      const signature = faults.signWithoutTimestamp
        ? 'sha256=' + createHmac('sha256', webhookSecret).update(body).digest('hex')
        : signWebhook(webhookSecret, timestamp, body)
      fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Deux-Webhooks/1',
          'X-Deux-Event': event,
          'X-Deux-Delivery': deliveryId,
          'X-Deux-Timestamp': timestamp,
          'X-Deux-Signature-256': signature,
        },
        body,
      }).catch(() => {
        // Nobody is listening. The real API would retry; the mock does not.
      })
    }
  }

  function withinRateLimit(token: string): boolean {
    const now = Date.now()
    const recent = (requestTimes.get(token) ?? []).filter((time) => now - time < 60_000)
    recent.push(now)
    requestTimes.set(token, recent)
    return recent.length <= RATE_LIMIT_PER_MINUTE
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', resolve)
  })

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    apiKey,
    readonlyApiKey,
    webhookSecret,
    get webhookUrl() {
      return webhookUrl
    },
    set webhookUrl(value) {
      webhookUrl = value
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}

function invalid(response: ServerResponse, message: string): void {
  send(response, 422, errorBody('invalid_parameter', message, 422))
}

function errorBody(code: string, message: string, status: number): unknown {
  return { error: { code, message, status } }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'X-Request-Id': randomUUID() })
  response.end(JSON.stringify(body))
}

const MALFORMED = Symbol('malformed')

/** The parsed body; null when there is none; MALFORMED when there is one and it is not JSON. */
async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return MALFORMED
  }
}
