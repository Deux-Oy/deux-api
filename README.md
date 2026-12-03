# Deux API

The Deux public API is the REST API through which a second-hand shop's own systems read products, place pickup reservations and receive webhooks. This repository is for the developers who integrate with it. It holds two things:

- **[The API guide](docs/api/v1.md)**: getting access, the endpoints, errors, webhooks and what an integration has to be ready for.
- **The API tester**, which the rest of this page describes: a small tool to run beside your integration. It contains a scripted check of the API, a web console for trying requests by hand, a receiver that verifies webhook deliveries, a mock API to practise against, and a small reference client you can copy into your own project.

## Requirements

Node 22.18 or newer. There is nothing to install to run it: the tool has no runtime dependencies, and Node runs the TypeScript sources directly. `npm install` is only needed for `npm run typecheck`, which uses the TypeScript compiler.

## Try it in a minute

The built-in mock API needs no credentials.

```
npm run console -- --mock
```

opens the web console at http://localhost:4600 (set `DEUX_CONSOLE_PORT` to use another port), connected to a mock API with sample products.

```
npm run check -- --mock --write
```

runs the API check against the mock, including the checks that reserve and cancel a product. The output looks like this (trimmed):

```
Authentication
  ✓ a request without a key is refused with 401
  ✓ an unknown key is refused with 401
  ...

Reservations
  ✓ a product that can be reserved exists
      This run's reference: api-tester-f60a893d520c
      Product it reserves:  00000000-0000-4000-8000-000000000001, number 035284-000001 (picked by the check)
  ✓ invalid requests are refused and reserve nothing
  ...

Scopes
  ✓ a key with products.read alone can read products
  ✓ it is refused reservations with 403

41 passed, 0 failed, 0 skipped in 0.1 s against http://127.0.0.1:51777
```

The two indented lines are the run saying what it is about to hold, before it reserves anything. Against the mock they are only information; against a real API they are what identifies the hold if the run is stopped (see below).

## Against a real API

Develop and test against the built-in mock; it needs no credentials. The API itself has one address, `https://api.deux.fi`, and it is production: there is no separate test environment and no test key. When your integration is ready for live use, Deux switches the API on for the merchant, and a key with the scopes the integration needs is created in the merchant admin under API. From then on every request works on the shop's real data.

Copy `.env.example` to `.env`, and put the address in `DEUX_API_URL` and the key in `DEUX_API_KEY`. The file is read from the directory you run the commands in, and real environment variables win over it.

What the key may do decides what works here. `products.read` covers the product list and single products, which is everything the check does without `--write`. Reservations need `reservations.write` for reading as well as for making and cancelling them (there is no read-only scope for reservations), so the console's Reservations view and the checks behind `--write` need a key with both scopes. A request the key's scopes do not cover is answered `403 insufficient_scope`. The [API guide](docs/api/v1.md) describes keys and scopes under "Getting access".

Everything here works the same against production, on the shop's real stock. So test there on the shop's own test products, not on its customers' stock: a shop usually has a seller account of its own for testing, with test products in it, and the shop can tell you which seller that is.

`--write` puts a real hold on a product for the length of the run. Against a real API it therefore reserves only a product you name, and never picks one itself. The product has to be one that is there for the purpose: a test product, which exists in the shop's Deux but is not a seller's item for sale. Arrange one with the shop before you run the reservation checks. Name it by its `id` (the UUID the product list and the console's Products view show):

- `--product <id>` on the command line,
- `DEUX_CHECK_PRODUCT_ID` in `.env`, which the option overrides, or
- the field under the checkbox in the console's API check, filled in from the setting.

With no product named, the reservation checks do not run against a real API: the command stops before it sends anything, and the console asks for the product. Only the built-in mock (`--mock`) lets the check pick a product itself. A mock started on its own with `npm run mock` and reached through `DEUX_API_URL` is an API like any other to the tool, so name a product there too.

Going live does not ask for `--write` against production at all: the [guide's checklist](docs/api/v1.md#8-checklist-before-going-live) asks for the check without it, which only reads, and for the Test button of your webhook endpoint in the merchant admin. The two go together: a check without `--write` starts no webhook receiver, so it runs while the console or `npm run listen` is up for the Test button. The reservation checks are there for the mock.

```
npm run check
```

By default the check only reads: it sends requests that need no changes to your data, including deliberately invalid ones to see that they are refused properly.

- `--write` adds the reservation checks, which change data on the API you run them against. The webhook checks need it too, because they depend on the reservation it makes.
  - **One hold, for ten minutes at most.** The check reserves one product, the one you named (against the mock, with none named, an unreserved product on sale that it picks), for ten minutes under a reference of the form `api-tester-<random>`, unique to the run. It exercises the reservation endpoints on that hold, cancels it, reserves the product once more under `api-tester-<random>-again` and cancels that too. While the run lasts, the product shows as reserved at the shop's till.
  - **The run says what it holds before it reserves.** Before its first reservation request the run prints its reference and the product's id and number; with `--json` they go to the error stream at that moment and are in the report as `hold`, and the console shows them on the page and in its terminal. Keep them: they are what identifies a hold if the run is stopped.
  - **A named product is used or the check stops.** It has to be the merchant's own, unreserved, `confirmed` or `tagged`, and on sale today. If it is not, the check fails before any reservation request and says why. It never picks another product instead.
  - **Requests that must be refused.** On the same product the check also sends requests a correct API refuses, so that nothing is reserved: an `expires_in` of zero, one of 49 hours, several that are not whole numbers, and two more creates while the product is held. A faulty API that accepted one of them would leave a hold, and not always a short one: 49 hours is what one of them asks for, and a malformed expiry could be taken as none at all. Each of these requests carries a reference that begins with the run's `api-tester-<random>`, so that the clean-up finds whatever they left. One does not: the last create on the held product has no reference, because a missing reference is what it tests. It asks for 60 seconds, so a hold it left would lapse by itself.
  - **Clean-up.** The check cancels only what it can identify as its own: a reservation the API answers with is acted on only when it carries the run's reference and product and is active, and when it does not, the check fails and leaves it alone. Whatever happened before, the run ends by looking up its reservations by their references, cancelling any that are still active and checking each answer; it reports any it could not cancel, with their ids.
  - **One run a minute.** A run with `--write` sends about seventy requests, seventeen of them requests to create a reservation. The API allows a key a hundred requests a minute and, within those, twenty creates of a reservation (`POST /v1/reservations`); reading and cancelling reservations count toward the hundred only. A second run started within the same minute is therefore refused part of the way with `429`, its clean-up included. A `429` carries a `Retry-After` header with the seconds left to wait; let that long pass between runs.
  - **If a run was stopped, or the clean-up failed.** A hold may be left on the run's product. Take the reference and the product id that this run printed, and ask for the active reservation of that product:

    ```
    node src/cli.ts request GET "/v1/reservations?product_id=<the run's product id>&status=active"
    ```

    A product has one active reservation at most, so the answer holds one row or none. The row is this run's only if its `product_id` is the run's product and its `reference` is the run's reference, alone or followed by a hyphen and a word (`-again`, for example). Check both in the answer, and only then cancel it by its `id`:

    ```
    node src/cli.ts request DELETE /v1/reservations/<id>
    ```

    Leave any other row alone: with another reference, or none, it is a customer's hold or another run's, whatever its reference begins with. Do not go by the `api-tester-` prefix, which every run shares and which nothing stops a shop's own system from using. Without the run's reference and product, cancel nothing: a hold the check made as intended lapses by itself ten minutes after it was made, and so does, after 60 seconds, the one request the check sends without a reference. If a hold on the product outlives that and you cannot tell whose it is, ask the shop.
- `--json` prints the full report as JSON instead of the readable listing.

Exit codes: 0 when no check failed (skipped checks do not count as failures), 1 when a check failed or the command could not run, for example because a setting is missing.

## Webhooks

Deux sends webhook deliveries to endpoints you register in the merchant admin. To see them here:

1. Create a webhook endpoint in the merchant admin that points at this machine's receiver, and put the secret it shows into `DEUX_WEBHOOK_SECRET`.
2. Run `npm run listen`, or start the console. The receiver listens on `DEUX_WEBHOOK_PORT` (default 4601) at the path `/webhooks`, and answers 404 to everything else. It listens on the loopback interface (127.0.0.1) only, so nothing else on your network can reach it.
3. If the API cannot reach your machine directly, put a tunnel in front of the port and register the tunnel's address as the endpoint. A tunnel that runs on this machine connects to the loopback interface and needs nothing more. Only if the API, or a tunnel on another machine, has to connect to this machine's own address, set `DEUX_WEBHOOK_HOST` to the interface to listen on (`0.0.0.0` for all of them), and then restrict access to the port yourself. Set `DEUX_WEBHOOK_PUBLIC_URL` to the registered address if you want the tool to display it; it does not change where the receiver listens.

Each delivery is checked against the secret and refused with 401 if it does not match. A refused request leaves only a short summary (time, path, reason and sizes), not its headers or body. It is shown in the Webhooks view of the console and printed in the terminal, with the reason and, where there is one, what to do about it. The tool reads its settings once, when it starts: after you regenerate an endpoint's secret in the merchant admin, put the new one in `.env` and restart, or every later delivery is refused. The signature scheme, as implemented in `src/webhooks.ts`:

- `X-Deux-Timestamp` is the time the delivery was sent, in seconds since the epoch.
- `X-Deux-Signature-256` is `sha256=` followed by the hex HMAC-SHA256, keyed with the endpoint's secret, of `timestamp + "." + body`, where body is the raw request body, byte for byte.
- Reject a delivery whose signature does not match, or whose timestamp is more than 300 seconds from now.
- `verifyWebhook` checks the signature over the bytes as they arrived, then the timestamp, and only then decodes the body (strictly, as UTF-8) and parses it, once. It answers `ok` only for a complete envelope: an `id`, an `event`, a `created_at` that is a time and a `data` object. The event name may be one it has never heard of. Otherwise it gives one of five reasons: `missing_headers`, `invalid_timestamp`, `signature_mismatch`, `stale` or `invalid_body`.
- The signature covers the timestamp and the body, nothing else. `X-Deux-Delivery` and `X-Deux-Event` are not signed, so treat them as hints. Identify an event by the `id` in the verified body (`evt_...`) and name it by the body's `event`. A retry sends the same body again, possibly with the same delivery id, so de-duplicate on the body's `id`. The receiver here does that: it marks a second delivery of an event as a repeat, and shows the headers only as unsigned extra information.

Without `DEUX_WEBHOOK_SECRET` the receiver does not start, and the webhook checks are skipped.

One command holds the receiver's port at a time. `npm run check` without `--write` starts no receiver and runs beside a console or listener. With `--write` the check starts a receiver of its own for the webhook checks, so stop the console or listener first, or run the reservation checks from the console, which uses the receiver it already has. A command that finds the port taken says so and stops before it sends anything.

## The console

`npm run console` serves a page for working with the API by hand. Add `--mock` to use the mock API. The address carries the open view (`#webhooks`), so a reload stays on it and views can be bookmarked.

- **Products** lists products with the API's filters (scope, status, reserved, changed since, seller, sales period, store, product number, limit) pages forward and back, and shows each applied filter as a pill you can dismiss. A row's Reserve button opens the Reservations view with the product id filled in.
- **Reservations** creates a reservation, finds reservations by reference or status, and cancels active ones.
- **Webhooks** shows the verified deliveries this machine has received, newest first (the latest 200), with when each was received and when it occurred, the reservation, product and change it is about, the event's id and whether it is a repeat; a filter box narrows the rows by event name, reservation id or reference, product number or event id. Select a delivery to see its headers, which are not signed, and its body.
- **Request** sends any GET, POST or DELETE to a path under `/v1/` of the API the console is connected to, with an optional JSON body for POST, and shows the answer's status and time. The path may carry a query string. A table of the API's six endpoints, with their parameters and the scope each needs, fills the form without sending it. The exchange appears in the request inspector like every other.
- **API check** runs the same checks as `npm run check`. With the reservation checks ticked, a field takes the id of the product to reserve. Against the mock it may stay empty, and the check picks one. Against a real API the page says that a real product will be held, and does not start the reservation checks until a product is named. The run's reference and product appear on the page as soon as the run knows them, before it reserves anything.
- The **request inspector** on the right shows every request made from the page, exactly as sent and answered, with the key masked.

The API key stays in the local process: the page asks the console server to make requests and never receives the key. The console listens on the loopback interface only and refuses requests for any other host name.

## Using the client in your own code

Copy `src/client.ts`, `src/types.ts` and `src/webhooks.ts` into your project (`client.ts` and `webhooks.ts` import `types.ts`). They use only Node's standard library. The examples assume the files sit next to your code. The contents of this repository, the API guide included, are under the MIT licence (see [LICENSE](LICENSE)), so you may copy and change them for your own integration.

The client refuses a base URL that is plain `http` unless its host is this machine (`localhost`, a name under `.localhost`, `127.0.0.1` or `::1`), and refuses to send a request to any other origin than the base URL's, so the key does not leave for another host. Each request has a time limit (`timeoutMs`, default 30 seconds) and a response size limit (`maxResponseBytes`, default 5 MB); exceeding either gives a response with status 0 and a `network_error` that says which.

List the products on sale in the shop (by default those with a price tag, status `tagged`; pass `status: 'confirmed,tagged'` to include confirmed ones), following the cursor page by page:

```ts
import { DeuxClient } from './client.ts'

const client = new DeuxClient({ baseUrl: 'https://api.deux.fi', apiKey: process.env.DEUX_API_KEY! })

for await (const product of client.products({ scope: 'current_unsold', reserved: false })) {
  console.log(product.product_number, product.description, product.price)
}
```

`products()` is the short way to read a list to its end. It keeps the cursor to itself, so an error part of the way through, a `429` for example, ends the iteration, and a new call starts again at the first page. For a catalogue sync, keep the cursor yourself: after a `429`, wait for as long as `Retry-After` says and ask for the same page again, and move the cursor on only when a page has been stored. Reading pages one after another does not by itself keep a client under the rate limit.

```ts
import { DeuxApiError } from './client.ts'
import type { Page, Product } from './types.ts'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let cursor: string | undefined
for (;;) {
  let page: Page<Product>
  try {
    page = await client.listProducts({ scope: 'current_all', limit: 200, cursor })
  } catch (error) {
    // A GET is safe to repeat: wait as long as the API asks, then request the same page again.
    if (error instanceof DeuxApiError && error.status === 429) {
      await sleep((Number(error.exchange.response.headers['retry-after']) || 60) * 1000)
      continue
    }
    throw error
  }
  for (const product of page.data) await upsert(product) // your own storage, keyed by product.id
  // Only now is the page done: move the cursor on.
  if (!page.pagination.has_more || !page.pagination.next_cursor) break
  cursor = page.pagination.next_cursor
}
```

Products come oldest change first, and one that changes during the read moves to the end, so the same product can arrive twice: store by `id`.

Reserve a product for an order. A reservation is a soft hold, not a lock: nobody else can reserve the product through the API and the till warns the cashier, but the shop can still sell it. The [API guide](docs/api/v1.md) says, under "Reservations", what a web shop has to be ready for.

While the reservation is active, repeating the call with the same `reference` returns it (`created` is then false) and creates nothing, so a create that timed out can be sent again unchanged. That holds only while it is active. Once it has been cancelled or has expired, the same call makes a new reservation if the product is still free, and once the product has been sold it is refused. A product that somebody else has reserved answers with the error code `conflict`:

```ts
import { DeuxApiError } from './client.ts'

try {
  const { reservation, created } = await client.createReservation({
    product_id: productId,
    reference: 'order-1001',
    reserved_for: 'Aino Virtanen',
    expires_in: 900,
  })
  console.log(created ? 'Reserved' : 'Already reserved by this order', reservation.id)
} catch (error) {
  if (error instanceof DeuxApiError && error.code === 'conflict') {
    console.log('Someone else got there first.')
  } else {
    throw error
  }
}
```

When you cannot tell what became of an earlier request, because the answer was lost some time ago and the reservation may have closed since, look for it by its reference before sending it again. The list has reservations of every status, newest first:

```ts
const earlier = await client.listReservations({ reference: 'order-1001' })
console.log(earlier.map((reservation) => `${reservation.id} ${reservation.status}`))
```

Verify a webhook in a plain `node:http` handler. The signature covers the body exactly as it arrived, so collect the raw body, with a size limit, and hand the bytes to `verifyWebhook` as they are: do not turn them into a string or parse them first. Read the secret when your service starts and stop if it is missing: an empty secret verifies whatever anyone signs with an empty key, so `verifyWebhook` throws on one instead of answering. Take the event from the result, identify it by its `id` and ignore events you have already handled:

```ts
import { createServer } from 'node:http'
import { verifyWebhook } from './webhooks.ts'

const MAX_BODY_BYTES = 1_000_000
const handled = new Set<string>() // keep this in your database in a real system

// Read the secret once, before serving anything: without it no delivery can be verified.
const secret = process.env.DEUX_WEBHOOK_SECRET
if (!secret) throw new Error('DEUX_WEBHOOK_SECRET is not set. Put the endpoint\'s secret there before starting.')

createServer((request, response) => {
  const chunks: Buffer[] = []
  let size = 0
  request.on('data', (chunk: Buffer) => {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      response.writeHead(413).end()
      request.destroy()
      return
    }
    chunks.push(chunk)
  })
  request.on('end', () => {
    if (size > MAX_BODY_BYTES) return
    const result = verifyWebhook({
      secret,
      rawBody: Buffer.concat(chunks),
      headers: request.headers,
    })
    if (!result.ok) {
      response.writeHead(401).end()
      return
    }
    // A retry sends the same body, so the body's id says whether this event was handled before.
    if (!handled.has(result.event.id)) {
      handled.add(result.event.id)
      console.log(result.event.event, result.event.id)
    }
    response.writeHead(200).end()
  })
}).listen(4601)
```

## What the checks cover

The API check tests the API, not your integration. A run in which every check passes says that what it checked is set up correctly and that the API answers there as the guide says it does: the address and the key in every run, the scopes with a second key, reservations with `--write`, and the webhook endpoint with `--write` and its secret. A skipped check says nothing. A run without `--write`, in particular, does not show that your webhook endpoint works; the endpoint's Test button in the merchant admin does. When your integration misbehaves, a passing run tells you which side to look at. A check that fails where your settings are right is a defect in the API: send Deux the output of `npm run check -- --json`, which has the failing request and its answer with the key masked. Read it through first, because a request or an answer can contain a customer's name or an order reference.

| Group | What it checks | Needs |
| --- | --- | --- |
| Authentication | A missing or unknown key is refused with 401; the configured key is accepted; unknown paths answer 404 in the error format. | |
| Products | The shape of a product; fetching one by id; paging with `limit` and `cursor`; clamping of `limit`; the default list showing only tagged products; the `status` and `since` filters (statuses widen the default list, sold products stay out); a list in place of a single value (`status[]=tagged`) refused with 422 `invalid_parameter`; a query string that cannot be parsed refused with 400; the `seller_id`, `sales_period_id`, `store_id` and `product_number` filters, including an empty result for an id that matches nothing; 422 for invalid parameters; 404 for an unknown id. | At least one product on sale for the id and paging checks |
| Reservations | Invalid requests, including a malformed JSON body, a missing `product_id` and an `expires_in` that is not a whole number (`invalid_parameter`), are refused and reserve nothing; with a read-only key configured, that key sees the reservation's `reserved_for` and `reference` as `null` while the full key sees the values; creating, reading back, repeating with the same reference (idempotence), a second reservation refused with 409, cancelling, cancelling twice, reserving again. | `--write`, and an unreserved product with status `confirmed` or `tagged` on sale: the one you name, or, against the mock, one the check picks |
| Webhooks | `reservation.created` and `reservation.cancelled` arrive for the run's own reservations, signed, timestamped and verifiable, and a delivery repeated by a retry counts as one event, identified by the `id` in its body. Other traffic in the inbox is ignored. Waits up to 15 seconds for each. | `--write`, `DEUX_WEBHOOK_SECRET`, an endpoint that reaches this machine and subscribes to reservation events |
| Scopes | A key with only `products.read` can read products and is refused reservations with 403 `insufficient_scope`. | A second key, `DEUX_API_KEY_READONLY` |

## Settings

Read from the environment or from a `.env` file in the working directory. With `--mock` the API and webhook settings are not used, `DEUX_CHECK_PRODUCT_ID` among them: the mock brings its own keys, secret and products, and its webhooks go to a receiver on a port of its own. `DEUX_CONSOLE_PORT`, `DEUX_MOCK_PORT` and `DEUX_MERCHANT_URL` are still read.

| Variable | Default | Meaning |
| --- | --- | --- |
| `DEUX_API_URL` | | Base URL of the API, for example `https://api.deux.fi`. Required without `--mock`. Must be `https`; plain `http` is accepted only for this machine: `localhost`, a name under `.localhost`, `127.0.0.1` or `::1`. |
| `DEUX_API_KEY` | | The API key. Required without `--mock`. |
| `DEUX_CHECK_PRODUCT_ID` | | The `id` (a UUID) of the product the reservation checks reserve: a test product of the shop's own, not a seller's item for sale. `--product` overrides it, and the console's field starts from it. `--write` against a real API needs this or `--product`. |
| `DEUX_WEBHOOK_SECRET` | | The secret of the webhook endpoint. Without it no receiver is started. |
| `DEUX_WEBHOOK_PORT` | `4601` | The port the receiver listens on. |
| `DEUX_WEBHOOK_HOST` | `127.0.0.1` | The interface the receiver listens on. Leave it alone unless something on another machine, or a tunnel that is not on this machine, has to connect to the receiver directly; then `0.0.0.0` listens on every interface. |
| `DEUX_WEBHOOK_PUBLIC_URL` | | The address you registered for the receiver, shown by the tool; for use behind a tunnel. Default shown: `http://localhost:<port>/webhooks`. |
| `DEUX_API_KEY_READONLY` | | A second key of the same merchant whose scopes are `products.read` alone, without `reservations.write`. Enables the Scopes checks and the check that customer fields are hidden from such a key. Every key has an explicit list of scopes; the mock's keys do too. |
| `DEUX_MERCHANT_URL` | | The address of the merchant's own Deux site, for example `https://yourshop.deux.fi`. When set, the console links each product's seller and sales period to `/seller/<id>` and `/period/<id>` on that site. Those pages belong to the site and are not part of the API, so they may change. Also read with `--mock`. |
| `DEUX_CONSOLE_PORT` | `4600` | The port of the web console. Also read with `--mock`. |
| `DEUX_MOCK_PORT` | `4610` | The port of the mock API started by the `mock` command. |

## Commands

Run as `npm run <name> -- <options>` or `node src/cli.ts <command> <options>`.

| Command | What it does |
| --- | --- |
| `check` | Runs the API check. Options: `--write`, `--product <id>` (with `--write`: the product to reserve, needed against a real API), `--json`. |
| `console` | Serves the web console on `http://localhost:4600`, or the port in `DEUX_CONSOLE_PORT`. |
| `listen` | Prints webhook deliveries as they arrive. Needs `DEUX_WEBHOOK_SECRET`, or `--mock`. |
| `request METHOD PATH [JSON]` | Sends one request and prints the whole exchange, for example `request GET "/v1/products?limit=2"`. `PATH` is a path under `/v1/`. A full URL is refused: the request goes to the API in `DEUX_API_URL`, or to the mock with `--mock`, and nowhere else. Exits 0 for a 2xx answer, 1 otherwise. |
| `mock` | Runs the mock API on its own on port 4610 (`DEUX_MOCK_PORT`) and prints its keys and webhook secret. |

`--mock` (for `check`, `console`, `listen` and `request`) uses the built-in mock API instead of `DEUX_API_URL`. `--help` prints the usage. `npm run check`, `console`, `listen` and `mock` are shortcuts for the matching commands.

## Development

```
npm test           # node --test, against the mock API
npm run typecheck  # tsc --noEmit
```

The mock API can be given deliberate defects, and the tests use that to show that the checks catch them.

```
src/
  cli.ts             command line entry point
  client.ts          reference client
  types.ts           request and response shapes
  webhooks.ts        signature verification
  receiver.ts        HTTP listener for webhook deliveries
  config.ts          settings
  check/
    checks.ts        the API check
    runner.ts        the small test runner behind them
  console/server.ts  the console's local server
  mock/              the in-memory mock API and its sample data
web/                 the console page (plain HTML, CSS and JavaScript)
test/                tests
```

## Versions

The major version of this repository follows the API's. Every 1.x release holds the guide for version 1 of the API (the paths under `/v1/`) and a tester for it.

## Licence

MIT; see [LICENSE](LICENSE). Copyright (c) 2026 Deux Oy.
