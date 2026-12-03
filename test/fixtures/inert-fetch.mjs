// Preloaded with node --import: replaces fetch so that a command under test sends nothing.
// Each call appends "METHOD URL" as a line to the file named by INERT_FETCH_LOG and answers 200.
import { appendFileSync } from 'node:fs'

globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  appendFileSync(process.env.INERT_FETCH_LOG, `${init?.method ?? 'GET'} ${url}\n`)
  return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
}
