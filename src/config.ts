// Settings, read from the environment and from a .env file in the working directory.

import { checkBaseUrl } from './client.ts'

export interface Config {
  apiUrl: string
  apiKey: string
  webhookSecret: string | undefined
  webhookPort: number
  /** The interface the receiver listens on; undefined means loopback only. */
  webhookHost: string | undefined
  webhookPublicUrl: string | undefined
  readonlyApiKey: string | undefined
  consolePort: number
  merchantUrl: string | undefined
  /** The product the reservation checks reserve, by its id; undefined means the check picks one. */
  checkProductId: string | undefined
}

export class ConfigError extends Error {}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env === process.env) {
    try {
      process.loadEnvFile()
    } catch {
      // No .env file: the environment alone decides.
    }
  }

  const apiUrl = value(env.DEUX_API_URL)
  const apiKey = value(env.DEUX_API_KEY)
  const missing = [!apiUrl && 'DEUX_API_URL', !apiKey && 'DEUX_API_KEY'].filter(Boolean)
  if (!apiUrl || !apiKey) {
    throw new ConfigError(
      `${missing.join(' and ')} must be set. Copy .env.example to .env and fill it in, ` +
        'or add --mock to try the tool against the built-in mock API.',
    )
  }
  try {
    new URL(apiUrl)
  } catch {
    throw new ConfigError(`DEUX_API_URL is not a URL: "${apiUrl}".`)
  }
  try {
    checkBaseUrl(apiUrl)
  } catch (error) {
    throw new ConfigError(`DEUX_API_URL: ${(error as Error).message}`)
  }

  return {
    apiUrl,
    apiKey,
    webhookSecret: value(env.DEUX_WEBHOOK_SECRET),
    webhookPort: port(env.DEUX_WEBHOOK_PORT, 4601, 'DEUX_WEBHOOK_PORT'),
    webhookHost: value(env.DEUX_WEBHOOK_HOST),
    webhookPublicUrl: value(env.DEUX_WEBHOOK_PUBLIC_URL),
    readonlyApiKey: value(env.DEUX_API_KEY_READONLY),
    consolePort: port(env.DEUX_CONSOLE_PORT, 4600, 'DEUX_CONSOLE_PORT'),
    merchantUrl: merchantUrl(env.DEUX_MERCHANT_URL),
    checkProductId: productId(env.DEUX_CHECK_PRODUCT_ID, 'DEUX_CHECK_PRODUCT_ID'),
  }
}

function value(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  return trimmed ? trimmed : undefined
}

export function port(raw: string | undefined, fallback: number, name: string): number {
  if (!value(raw)) return fallback
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new ConfigError(`${name} is not a port number: "${raw}".`)
  }
  return parsed
}

/** The address of the merchant's own Deux site, reduced to its origin (no path, query or fragment). */
export function merchantUrl(raw: string | undefined): string | undefined {
  const text = value(raw)
  if (!text) return undefined
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new ConfigError(`DEUX_MERCHANT_URL is not a URL: "${text}".`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`DEUX_MERCHANT_URL must start with http:// or https://: "${text}".`)
  }
  return url.origin
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

/** A product id as typed by an operator: trimmed and lowercased, and refused unless it is a UUID. `name` is the setting or option it came from. */
export function productId(raw: string | undefined, name: string): string | undefined {
  const text = value(raw)?.toLowerCase()
  if (!text) return undefined
  if (!UUID.test(text)) throw new ConfigError(`${name} is not a product id (a UUID, as in the "id" field of a product): "${text}".`)
  return text
}
