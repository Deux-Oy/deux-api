// The web console: a page for trying the API by hand, served on the loopback
// interface. The API key stays in this process; the page asks it to make
// requests and never sees the key.

import { readFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { runChecks, type CheckContext } from '../check/checks.ts'
import type { Hold } from '../check/runner.ts'
import { hintForMiss, type WebhookReceiver } from '../receiver.ts'

export interface ConsoleOptions {
  port: number
  context: CheckContext
  receiver?: WebhookReceiver
  /** Shown in the page so that it is clear what the console is talking to. */
  session: {
    apiUrl: string
    keyLabel: string
    mock: boolean
    /** The address to register as a webhook endpoint, when a receiver is running. */
    webhookUrl: string | null
    webhookSecretConfigured: boolean
    /** Origin of the merchant's own Deux site, when set; the page links seller and sales period ids to it. */
    merchantUrl: string | null
    /** The product the check is set to reserve, to prefill the page's field; null when unset. */
    checkProductId: string | null
  }
  /** Called when a check started from the page knows what it holds. */
  onHold?: (hold: Hold) => void
}

const WEB = new URL('../../web/', import.meta.url)
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
}
const METHODS = new Set(['GET', 'POST', 'DELETE'])

export async function startConsole(options: ConsoleOptions): Promise<{ url: string; close(): Promise<void> }> {
  const { context, receiver } = options
  let checkRunning = false
  // The hold of the running or last check.
  let checkHold: Hold | null = null

  const server = createServer((request, response) => {
    route(request, response).catch((error: unknown) => {
      json(response, 500, { error: error instanceof Error ? error.message : String(error) })
    })
  })

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost')
    const method = request.method ?? 'GET'

    // The console is for this machine only. A page on another site must not be
    // able to drive it: the Host header rules out DNS rebinding, and browsers
    // do not let a foreign page send the custom header without permission.
    const host = (request.headers.host ?? '').replace(/:\d+$/, '')
    if (host !== 'localhost' && host !== '127.0.0.1') return json(response, 403, { error: 'This console answers on localhost only.' })
    if (method !== 'GET' && request.headers['x-deux-console'] !== '1') return json(response, 403, { error: 'Missing X-Deux-Console header.' })

    const asset = STATIC[url.pathname]
    if (method === 'GET' && asset) {
      response.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-store' })
      response.end(await readFile(new URL(asset.file, WEB)))
      return
    }

    if (method === 'GET' && url.pathname === '/api/session') return json(response, 200, options.session)

    if (method === 'POST' && url.pathname === '/api/request') {
      const input = (await readJson(request)) as { method?: string; path?: string; query?: Record<string, string>; body?: unknown }
      if (!METHODS.has(input.method ?? '') || !/^\/v1\//.test(input.path ?? '')) {
        return json(response, 400, { error: 'Expected a GET, POST or DELETE to a path under /v1/.' })
      }
      const result = await context.client.request(input.method!, input.path!, { query: input.query, body: input.body ?? undefined })
      return json(response, 200, result.exchange)
    }

    if (method === 'POST' && url.pathname === '/api/check') {
      if (checkRunning) return json(response, 409, { error: 'A check is already running.' })
      const input = (await readJson(request)) as { write?: boolean; productId?: unknown }
      const productId = typeof input.productId === 'string' && input.productId.trim() !== '' ? input.productId : undefined
      // Decided before anything is started or cleared, so a refused request changes nothing.
      if (input.write === true && !productId && !options.session.mock) {
        return json(response, 422, {
          error:
            "Name the product to reserve. Against a real API the reservation checks reserve only a product you name: a test product of the shop's own, not a seller's item.",
        })
      }
      checkRunning = true
      checkHold = null
      try {
        const onHold = (hold: Hold): void => {
          checkHold = hold
          options.onHold?.(hold)
        }
        return json(response, 200, await runChecks(context, { write: input.write === true, productId, pickProduct: options.session.mock, onHold }))
      } finally {
        checkRunning = false
      }
    }

    if (method === 'GET' && url.pathname === '/api/check/hold') return json(response, 200, { running: checkRunning, hold: checkHold })

    if (url.pathname === '/api/webhooks') {
      if (method === 'GET') return json(response, 200, receiver?.deliveries ?? [])
      if (method === 'DELETE') {
        receiver?.clear()
        return json(response, 200, [])
      }
    }

    if (method === 'GET' && url.pathname === '/api/webhooks/misses') {
      return json(response, 200, (receiver?.misses ?? []).map((miss) => ({ ...miss, hint: hintForMiss(miss) })))
    }

    if (method === 'GET' && url.pathname === '/api/webhooks/stream') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
      response.write(': connected\n\n')
      const stop = receiver?.subscribe((delivery) => response.write(`data: ${JSON.stringify(delivery)}\n\n`))
      // A refused request goes out as a named event, so the page's handler for deliveries does not see it.
      const stopMisses = receiver?.subscribeMisses((miss) => response.write(`event: miss\ndata: ${JSON.stringify({ ...miss, hint: hintForMiss(miss) })}\n\n`))
      request.on('close', () => {
        stop?.()
        stopMisses?.()
      })
      return
    }

    json(response, 404, { error: 'Not found.' })
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, '127.0.0.1', resolve)
  })

  return {
    url: `http://localhost:${(server.address() as AddressInfo).port}`,
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve())
        server.closeAllConnections()
      })
    },
  }
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  response.end(JSON.stringify(body))
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(chunk as Buffer)
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? {}
  } catch {
    return {}
  }
}
