// Command line entry point.
//
//   node src/cli.ts check      run the API check
//   node src/cli.ts console    open the web console
//   node src/cli.ts listen     print webhook deliveries as they arrive
//   node src/cli.ts request    send one request and print the exchange
//   node src/cli.ts mock       run the mock API on its own

import { parseArgs } from 'node:util'
import { runChecks, type CheckContext } from './check/checks.ts'
import { holdLines, type Hold, type Report, type StepResult } from './check/runner.ts'
import { DeuxClient, maskKey, type Exchange } from './client.ts'
import { ConfigError, loadConfig, merchantUrl, port, productId } from './config.ts'
import { startConsole } from './console/server.ts'
import { startMockApi, type MockApi } from './mock/server.ts'
import { hintForMiss, startWebhookReceiver, type MissedRequest, type ReceivedDelivery, type WebhookReceiver } from './receiver.ts'

const HELP = `Usage: node src/cli.ts <command> [options]

Commands
  check                 Run the API check and exit 0 if every check passes.
    --write             Include the checks that reserve and cancel one product.
    --product ID        With --write: the product (its id) the reservation checks reserve. Needed against a real API;
                        with --mock the check picks one when none is named.
    --json              Print the report as JSON.
  console               Serve the web console (port DEUX_CONSOLE_PORT, default 4600).
  listen                Print webhook deliveries as they arrive.
  request METHOD PATH [JSON]
                        Send one request, for example: request GET "/v1/products?limit=2"
                        PATH begins with /v1/; a full URL is refused.
  mock                  Run the mock API on its own (port DEUX_MOCK_PORT, default 4610).

Options for check, console, listen and request
  --mock                Use the built-in mock API instead of DEUX_API_URL.

Settings come from the environment or a .env file; see .env.example.`

interface Session {
  context: CheckContext
  receiver: WebhookReceiver | undefined
  apiUrl: string
  keyLabel: string
  mock: boolean
  webhookUrl: string | null
  consolePort: number
  merchantUrl: string | undefined
  /** The product the reservation checks reserve; undefined in mock mode and when unset. */
  checkProductId: string | undefined
  close(): Promise<void>
}

async function main(): Promise<number> {
  // Mock mode reads the file too, for the ports; it needs none of the API settings.
  try {
    process.loadEnvFile()
  } catch {
    // No .env file: the environment alone decides.
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      mock: { type: 'boolean', default: false },
      write: { type: 'boolean', default: false },
      product: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  })
  const [command, ...rest] = positionals
  if (values.help || !command) {
    console.log(HELP)
    return command || values.help ? 0 : 1
  }

  switch (command) {
    case 'check': {
      // Checked before anything is started, so that a bad option leaves nothing running.
      if (values.product !== undefined && !values.write) {
        throw new ConfigError('--product names the product the reservation checks reserve, so it needs --write.')
      }
      const named = productId(values.product, '--product')
      // A read-only run uses no receiver, and must run beside a listener or console that holds its port.
      const session = await open(values.mock, values.write)
      try {
        const product = named ?? session.checkProductId
        // Refused here, not only in the check: the reservation checks put a real hold on the product.
        if (values.write && !session.mock && !product) {
          throw new ConfigError(
            "--write against a real API needs the product to reserve: add --product <id>, or set DEUX_CHECK_PRODUCT_ID. The check puts a real hold on it, so it has to be a test product of the shop's own, not a seller's item. With --mock the check picks one itself.",
          )
        }
        const printer = values.json ? undefined : printResult()
        const report = await runChecks(session.context, {
          write: values.write,
          productId: product,
          pickProduct: session.mock,
          onResult: printer?.onResult,
          onHold: (hold) => {
            if (printer) printer.onHold(hold)
            else for (const line of holdLines(hold)) console.error(line)
          },
        })
        if (values.json) console.log(JSON.stringify(report, null, 2))
        else printSummary(report)
        return report.ok ? 0 : 1
      } finally {
        await session.close()
      }
    }

    case 'console': {
      const session = await open(values.mock, true)
      const served = await startConsole({
        port: session.consolePort,
        context: session.context,
        receiver: session.receiver,
        onHold: (hold) => {
          console.log('\nAPI check started from the console:')
          for (const line of holdLines(hold)) console.log(`  ${line}`)
        },
        session: {
          apiUrl: session.apiUrl,
          keyLabel: session.keyLabel,
          mock: session.mock,
          webhookUrl: session.webhookUrl,
          webhookSecretConfigured: session.receiver !== undefined,
          merchantUrl: session.merchantUrl ?? null,
          checkProductId: session.checkProductId ?? null,
        },
      }).catch(async (error: unknown) => {
        // The mock API and the receiver are already listening, and would keep the process alive.
        await session.close()
        return cannotListen(error, 'The console', session.consolePort, 'DEUX_CONSOLE_PORT')
      })
      session.receiver?.subscribeMisses(printMiss)
      console.log(`Console:  ${served.url}`)
      console.log(`API:      ${session.apiUrl}${session.mock ? ' (mock)' : ''}`)
      console.log(`Webhooks: ${session.webhookUrl ?? 'not listening'}`)
      console.log('Press Ctrl+C to stop.')
      await untilInterrupted()
      await served.close()
      await session.close()
      return 0
    }

    case 'listen': {
      const session = await open(values.mock, true)
      if (!session.receiver) throw new ConfigError('Nothing to listen with: set DEUX_WEBHOOK_SECRET, or add --mock.')
      session.receiver.subscribe(printDelivery)
      session.receiver.subscribeMisses(printMiss)
      console.log(`Listening for webhooks on ${session.webhookUrl}. Press Ctrl+C to stop.`)
      await untilInterrupted()
      await session.close()
      return 0
    }

    case 'request': {
      const [method, target, body] = rest
      if (!method || !target) throw new ConfigError('Usage: request METHOD PATH [JSON]')
      // Checked before anything is started or sent: a full URL would otherwise lose its host
      // and go to the configured API, which may be a live shop.
      // The argument is looked at as typed first, so that a URL that cannot be parsed gets the same answer.
      const url = target.startsWith('/v1/') ? new URL(target, 'http://placeholder') : undefined
      if (!url || !url.pathname.startsWith('/v1/')) {
        throw new ConfigError(
          'The path must begin with /v1/, for example "/v1/products?limit=2". A full URL is not accepted: the request goes to the API in DEUX_API_URL, or to the mock with --mock, and nowhere else.',
        )
      }
      let json: unknown
      if (body !== undefined) {
        try {
          json = JSON.parse(body)
        } catch {
          throw new ConfigError('The request body is not valid JSON.')
        }
      }
      const session = await open(values.mock, false)
      try {
        const response = await session.context.client.request(method.toUpperCase(), url.pathname, {
          query: Object.fromEntries(url.searchParams),
          body: json,
        })
        printExchange(response.exchange)
        return response.ok ? 0 : 1
      } finally {
        await session.close()
      }
    }

    case 'mock': {
      const mockPort = port(process.env.DEUX_MOCK_PORT, 4610, 'DEUX_MOCK_PORT')
      const mock = await startMockApi({ port: mockPort }).catch((error: unknown) =>
        cannotListen(error, 'The mock API', mockPort, 'DEUX_MOCK_PORT'),
      )
      console.log(`Mock API:            ${mock.url}`)
      console.log(`Key:                 ${mock.apiKey}`)
      console.log(`Read-only key:       ${mock.readonlyApiKey}`)
      console.log(`Webhook secret:      ${mock.webhookSecret}`)
      console.log('Press Ctrl+C to stop.')
      await untilInterrupted()
      await mock.close()
      return 0
    }

    default:
      console.error(`Unknown command "${command}".\n\n${HELP}`)
      return 1
  }
}

/** Connects to the configured API, or starts the mock, and starts the webhook receiver when it can be used. */
async function open(useMock: boolean, withReceiver: boolean): Promise<Session> {
  if (useMock) {
    // Checked before anything is started, so that a bad value leaves nothing running.
    const siteUrl = merchantUrl(process.env.DEUX_MERCHANT_URL)
    const mock: MockApi = await startMockApi()
    const receiver = withReceiver ? await startWebhookReceiver({ port: 0, secret: mock.webhookSecret, host: '127.0.0.1' }) : undefined
    if (receiver) mock.webhookUrl = `http://127.0.0.1:${receiver.port}/webhooks`
    const client = (apiKey: string): DeuxClient => new DeuxClient({ baseUrl: mock.url, apiKey })
    return {
      context: {
        client: client(mock.apiKey),
        readonlyClient: client(mock.readonlyApiKey),
        receiver,
      },
      receiver,
      apiUrl: mock.url,
      keyLabel: maskKey(mock.apiKey),
      mock: true,
      webhookUrl: mock.webhookUrl ?? null,
      consolePort: port(process.env.DEUX_CONSOLE_PORT, 4600, 'DEUX_CONSOLE_PORT'),
      merchantUrl: siteUrl,
      checkProductId: undefined,
      close: async () => {
        await receiver?.close()
        await mock.close()
      },
    }
  }

  const config = loadConfig()
  const client = (apiKey: string): DeuxClient => new DeuxClient({ baseUrl: config.apiUrl, apiKey })
  const receiver =
    withReceiver && config.webhookSecret
      ? await startWebhookReceiver({ port: config.webhookPort, secret: config.webhookSecret, host: config.webhookHost }).catch((error: unknown) =>
          cannotListen(error, 'The webhook receiver', config.webhookPort, 'DEUX_WEBHOOK_PORT'),
        )
      : undefined
  return {
    context: {
      client: client(config.apiKey),
      readonlyClient: config.readonlyApiKey ? client(config.readonlyApiKey) : undefined,
      receiver,
    },
    receiver,
    apiUrl: config.apiUrl,
    keyLabel: maskKey(config.apiKey),
    mock: false,
    webhookUrl: receiver ? (config.webhookPublicUrl ?? `http://localhost:${receiver.port}/webhooks`) : null,
    consolePort: config.consolePort,
    merchantUrl: config.merchantUrl,
    checkProductId: config.checkProductId,
    close: async () => {
      await receiver?.close()
    },
  }
}

/** Says in a sentence that a listener's port is taken; any other error is passed on as it is. */
function cannotListen(error: unknown, what: string, listenPort: number, setting: string): never {
  if ((error as NodeJS.ErrnoException | undefined)?.code === 'EADDRINUSE') {
    throw new ConfigError(
      `${what} cannot listen on port ${listenPort}: something else is using it, perhaps this tool in another terminal. Stop that one, or set ${setting} to a free port.`,
    )
  }
  throw error
}

// --- Output ----------------------------------------------------------------

const MARK = { pass: '✓', fail: '✗', skip: '–' } as const

/** Prints each result as its step ends. The hold, announced during a step, is printed under that step's result line. */
function printResult(): { onResult: (result: StepResult) => void; onHold: (hold: Hold) => void } {
  let group = ''
  let pending: Hold | null = null
  const onResult = (result: StepResult): void => {
    if (result.group !== group) {
      group = result.group
      console.log(`\n${group}`)
    }
    console.log(`  ${MARK[result.outcome]} ${result.name}`)
    if (result.outcome === 'skip') console.log(`      skipped: ${result.detail}`)
    if (result.outcome === 'fail') {
      console.log(`      ${result.detail}`)
      if (result.exchange) {
        const { request, response } = result.exchange
        console.log(`      ${request.method} ${request.url} → ${response.status || 'no response'}`)
        if (response.body !== null) console.log(`      ${JSON.stringify(response.body).slice(0, 300)}`)
      }
    }
    if (pending) {
      for (const line of holdLines(pending)) console.log(`      ${line}`)
      pending = null
    }
  }
  return { onResult, onHold: (hold) => (pending = hold) }
}

function printSummary(report: Report): void {
  const seconds = (report.durationMs / 1000).toFixed(1)
  console.log(`\n${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped in ${seconds} s against ${report.apiUrl}`)
}

function printExchange(exchange: Exchange): void {
  const { request, response } = exchange
  console.log(`${request.method} ${request.url}`)
  for (const [name, value] of Object.entries(request.headers)) console.log(`${name}: ${value}`)
  if (request.body !== null) console.log(`\n${JSON.stringify(request.body, null, 2)}`)
  console.log(`\n${response.status || 'no response'} (${response.durationMs} ms)`)
  for (const [name, value] of Object.entries(response.headers)) console.log(`${name}: ${value}`)
  if (response.body !== null) console.log(`\n${typeof response.body === 'string' ? response.body : JSON.stringify(response.body, null, 2)}`)
}

function printDelivery(delivery: ReceivedDelivery): void {
  const verdict = delivery.verified === null ? 'not verified' : 'verified'
  const repeat = delivery.repeat ? '  repeat of an event already received' : ''
  console.log(`\n${delivery.receivedAt}  ${delivery.event}  ${verdict}  event ${delivery.eventId ?? 'unknown'}${repeat}  (unsigned delivery header: ${delivery.deliveryId ?? 'none'})`)
  console.log(typeof delivery.body === 'string' ? delivery.body : JSON.stringify(delivery.body, null, 2))
}

function printMiss(miss: MissedRequest): void {
  const hint = hintForMiss(miss)
  const note = hint ? ` ${hint}` : ''
  if (miss.reason !== 'not_found') {
    console.log(`\n${miss.at}  ${miss.method} ${miss.path}  refused: ${miss.reason} (${miss.bodyBytes ?? '?'} byte body).${note}`)
    return
  }
  console.log(`\n${miss.at}  ${miss.method} ${miss.path}  not accepted: this listener takes POST /webhooks only.${note}`)
}

function untilInterrupted(): Promise<void> {
  return new Promise((resolve) => {
    process.once('SIGINT', resolve)
    process.once('SIGTERM', resolve)
  })
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    if (error instanceof ConfigError) console.error(error.message)
    else console.error(error)
    process.exitCode = 1
  },
)
