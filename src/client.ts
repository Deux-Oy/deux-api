// A small client for the Deux public API. It has no dependencies and can be
// copied into another project together with types.ts.

import type {
  ApiErrorBody,
  CreateReservationInput,
  ListProductsParams,
  ListReservationsParams,
  Page,
  Product,
  Reservation,
} from './types.ts'

export interface ClientOptions {
  /** For example https://api.deux.fi */
  baseUrl: string
  apiKey: string
  /** Replace the global fetch, for tests or a custom transport. */
  fetch?: typeof fetch
  /** Called after every request with what was sent and what came back. */
  onExchange?: (exchange: Exchange) => void
  userAgent?: string
  /** How long one request may take, from sending it to reading the whole answer. Default 30 000 ms. */
  timeoutMs?: number
  /** The largest response body that is read, in bytes. Default 5 000 000. */
  maxResponseBytes?: number
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Parses a base URL and refuses one that would send the key in the clear. Only https is accepted, and plain http only
 * when the host is this machine, for a mock or a local stack: localhost, a name under .localhost (reserved for
 * loopback, RFC 6761), 127.0.0.1 or ::1.
 */
export function checkBaseUrl(raw: string): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`The base URL is not a URL: "${raw}".`)
  }
  if (url.protocol === 'https:') return url
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url
  throw new Error(
    url.protocol === 'http:'
      ? `The base URL "${raw}" is plain http and its host is not this machine (localhost, a name under .localhost, 127.0.0.1, ::1), so the API key would travel unencrypted. Use https.`
      : `The base URL must start with https:// (or http:// for this machine): "${raw}".`,
  )
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost')
}

/** A request or its answer went past a limit the client enforces. Reported as a network_error exchange. */
class LimitError extends Error {}

/** One request and its response, with the API key masked. */
export interface Exchange {
  request: {
    method: string
    url: string
    headers: Record<string, string>
    body: unknown
  }
  response: {
    /** 0 when no response arrived. */
    status: number
    headers: Record<string, string>
    /** Parsed JSON, or the raw text when the body is not JSON. */
    body: unknown
    durationMs: number
  }
}

export interface ApiResponse<T = unknown> {
  status: number
  ok: boolean
  headers: Record<string, string>
  body: T
  exchange: Exchange
}

/** Thrown by the typed methods when the API answers with an error. */
export class DeuxApiError extends Error {
  readonly status: number
  /** The API's error code, for example "conflict". "network_error" when no response arrived. */
  readonly code: string
  readonly exchange: Exchange

  constructor(status: number, code: string, message: string, exchange: Exchange) {
    super(message)
    this.name = 'DeuxApiError'
    this.status = status
    this.code = code
    this.exchange = exchange
  }
}

type Query = Record<string, string | number | boolean | undefined>

export class DeuxClient {
  readonly baseUrl: string
  readonly #apiKey: string
  readonly #fetch: typeof fetch
  readonly #onExchange: ((exchange: Exchange) => void) | undefined
  readonly #userAgent: string
  readonly #origin: string
  readonly #timeoutMs: number
  readonly #maxResponseBytes: number

  constructor(options: ClientOptions) {
    this.#origin = checkBaseUrl(options.baseUrl).origin
    this.#timeoutMs = options.timeoutMs ?? 30_000
    this.#maxResponseBytes = options.maxResponseBytes ?? 5_000_000
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.#apiKey = options.apiKey
    this.#fetch = options.fetch ?? fetch
    this.#onExchange = options.onExchange
    this.#userAgent = options.userAgent ?? 'deux-api-tester'
  }

  // --- Products ------------------------------------------------------------

  async listProducts(params: ListProductsParams = {}): Promise<Page<Product>> {
    return this.#expectOk(await this.request<Page<Product>>('GET', '/v1/products', { query: { ...params } }))
  }

  /**
   * Every product matching the filters, following the cursor page by page. The
   * cursor lives inside the generator: an error ends the iteration, and a new
   * call starts again at the first page. A long read that has to survive a rate
   * limit pages with `listProducts()` and keeps the cursor itself, as the README shows.
   */
  async *products(params: Omit<ListProductsParams, 'cursor'> = {}): AsyncGenerator<Product> {
    let cursor: string | undefined
    do {
      const page = await this.listProducts({ ...params, cursor })
      yield* page.data
      cursor = page.pagination.has_more ? (page.pagination.next_cursor ?? undefined) : undefined
    } while (cursor)
  }

  async getProduct(id: string): Promise<Product> {
    const response = await this.request<{ data: Product }>('GET', `/v1/products/${encodeURIComponent(id)}`)
    return this.#expectOk(response).data
  }

  // --- Reservations --------------------------------------------------------

  /**
   * Reserves a product. Repeating the call with the same `reference` while the
   * reservation is active returns that reservation with `created: false`, so a
   * request that timed out can safely be sent again.
   */
  async createReservation(input: CreateReservationInput): Promise<{ reservation: Reservation; created: boolean }> {
    const response = await this.request<{ data: Reservation }>('POST', '/v1/reservations', { body: input })
    return { reservation: this.#expectOk(response).data, created: response.status === 201 }
  }

  async getReservation(id: number): Promise<Reservation> {
    return this.#expectOk(await this.request<{ data: Reservation }>('GET', `/v1/reservations/${id}`)).data
  }

  async listReservations(params: ListReservationsParams = {}): Promise<Reservation[]> {
    const response = await this.request<{ data: Reservation[] }>('GET', '/v1/reservations', { query: { ...params } })
    return this.#expectOk(response).data
  }

  async cancelReservation(id: number): Promise<Reservation> {
    return this.#expectOk(await this.request<{ data: Reservation }>('DELETE', `/v1/reservations/${id}`)).data
  }

  // --- Transport -----------------------------------------------------------

  /**
   * Sends one request and returns whatever came back, including error
   * responses. It rejects only on a programming error; a network failure is
   * reported as status 0.
   */
  async request<T = unknown>(
    method: string,
    path: string,
    options: {
      query?: Query
      body?: unknown
      /** Sent exactly as given instead of `body`, for testing how an API handles malformed input. */
      rawBody?: string
      apiKey?: string | null
    } = {},
  ): Promise<ApiResponse<T>> {
    const url = new URL(this.baseUrl + path)
    // A path such as "@other.example/x" would move the request to another host. The key goes nowhere but the base URL.
    if (url.origin !== this.#origin) {
      throw new Error(`The request URL ${url.origin} is not the configured origin ${this.#origin}; the API key is not sent there.`)
    }
    for (const [name, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined && value !== '') url.searchParams.set(name, String(value))
    }

    const apiKey = options.apiKey === undefined ? this.#apiKey : options.apiKey
    const headers: Record<string, string> = { Accept: 'application/json', 'User-Agent': this.#userAgent }
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`
    if (options.rawBody !== undefined || options.body !== undefined) headers['Content-Type'] = 'application/json'

    const exchange: Exchange = {
      request: {
        method,
        url: url.toString(),
        headers: { ...headers, ...(apiKey ? { Authorization: `Bearer ${maskKey(apiKey)}` } : {}) },
        body: options.rawBody ?? options.body ?? null,
      },
      response: { status: 0, headers: {}, body: null, durationMs: 0 },
    }

    const started = performance.now()
    try {
      const response = await this.#fetch(url, {
        method,
        headers,
        body: options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body)),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.#timeoutMs),
      })
      const text = await readText(response, this.#maxResponseBytes)
      exchange.response = {
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: parseJson(text),
        durationMs: Math.round(performance.now() - started),
      }
    } catch (error) {
      exchange.response.durationMs = Math.round(performance.now() - started)
      const message = isTimeout(error) ? `The request timed out after ${this.#timeoutMs} ms.` : describe(error)
      exchange.response.body = { error: { code: 'network_error', message, status: 0 } }
    }

    this.#onExchange?.(exchange)
    const { status, headers: responseHeaders, body } = exchange.response
    return { status, ok: status >= 200 && status < 300, headers: responseHeaders, body: body as T, exchange }
  }

  #expectOk<T>(response: ApiResponse<T>): T {
    if (response.ok) return response.body
    const error = (response.body as Partial<ApiErrorBody> | null)?.error
    throw new DeuxApiError(
      response.status,
      error?.code ?? 'unexpected_response',
      error?.message ?? `The API answered ${response.status} without an error description.`,
      response.exchange,
    )
  }
}

/** "deux_live_AbCdEfGh…" — enough to tell keys apart, never enough to use one. */
export function maskKey(apiKey: string): string {
  return apiKey.length > 18 ? `${apiKey.slice(0, 18)}…` : '…'
}

/** The response body as text, refusing to read more than `maxBytes`. */
async function readText(response: Response, maxBytes: number): Promise<string> {
  const tooLarge = (): LimitError => new LimitError(`The response is larger than the limit of ${maxBytes} bytes.`)
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel()
    throw tooLarge()
  }
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      throw tooLarge()
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || (error.cause instanceof Error && error.cause.name === 'TimeoutError'))
}

function parseJson(text: string): unknown {
  if (text === '') return null
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  const cause = error.cause instanceof Error ? `: ${error.cause.message}` : ''
  return `${error.message}${cause}`
}
