import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ConfigError, loadConfig, merchantUrl, productId } from '../src/config.ts'

test('the merchant site address is optional', () => {
  assert.equal(merchantUrl(undefined), undefined)
  assert.equal(merchantUrl('  '), undefined)
})

test('the merchant site address is reduced to its origin', () => {
  assert.equal(merchantUrl('https://yourshop.deux.fi'), 'https://yourshop.deux.fi')
  assert.equal(merchantUrl('https://yourshop.deux.fi/some/path/?a=1#top'), 'https://yourshop.deux.fi')
  assert.equal(merchantUrl('http://localhost:3050/'), 'http://localhost:3050')
})

test('a merchant site address that is not http or https is refused', () => {
  for (const bad of ['javascript:alert(1)', 'ftp://x', 'not a url']) {
    assert.throws(() => merchantUrl(bad), ConfigError, bad)
  }
})

test('a plain http API URL is refused unless the host is loopback', () => {
  const env = (url: string): NodeJS.ProcessEnv => ({ DEUX_API_URL: url, DEUX_API_KEY: 'key' })
  for (const bad of ['http://api.example.com', 'http://10.0.0.5:3000', 'http://localhost.example.com', 'ftp://api.example.com']) {
    assert.throws(() => loadConfig(env(bad)), ConfigError, bad)
  }
  for (const good of ['https://api.example.com', 'http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
    assert.equal(loadConfig(env(good)).apiUrl, good)
  }
})

test('plain http with another host name is refused, a name under .localhost is accepted', () => {
  const env = (url: string) => ({ DEUX_API_URL: url, DEUX_API_KEY: 'key' })
  assert.throws(() => loadConfig(env('http://shop.local:3050')), ConfigError)
  assert.equal(loadConfig(env('http://api.localhost:3050')).apiUrl, 'http://api.localhost:3050')
})

test('the receiver host is optional', () => {
  const env = { DEUX_API_URL: 'https://api.example.com', DEUX_API_KEY: 'key' }
  assert.equal(loadConfig(env).webhookHost, undefined)
  assert.equal(loadConfig({ ...env, DEUX_WEBHOOK_HOST: ' 0.0.0.0 ' }).webhookHost, '0.0.0.0')
})

const ENV = { DEUX_API_URL: 'https://api.example.test', DEUX_API_KEY: 'deux_live_x' }
const SOME_ID = '00000000-0000-4000-8000-000000000005'

test('the product the check reserves is optional, trimmed and lowercased', () => {
  assert.equal(loadConfig({ ...ENV }).checkProductId, undefined)
  assert.equal(loadConfig({ ...ENV, DEUX_CHECK_PRODUCT_ID: '  ' }).checkProductId, undefined)
  assert.equal(loadConfig({ ...ENV, DEUX_CHECK_PRODUCT_ID: ` ${SOME_ID.toUpperCase()} ` }).checkProductId, SOME_ID)
  assert.equal(productId(undefined, 'X'), undefined)
})

test('a product id that is not a UUID is refused, naming where it came from', () => {
  assert.throws(() => loadConfig({ ...ENV, DEUX_CHECK_PRODUCT_ID: '000001-000001' }), (error: Error) => {
    assert.ok(error instanceof ConfigError)
    assert.equal(error.message, 'DEUX_CHECK_PRODUCT_ID is not a product id (a UUID, as in the "id" field of a product): "000001-000001".')
    return true
  })
  assert.throws(() => productId('nonsense', '--product'), /^ConfigError: --product is not a product id|--product is not a product id/)
})
