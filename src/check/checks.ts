// The API check: what the Deux public API, version 1, promises,
// written as requests and the answers they must get.
//
// Reading is always safe. The reservation checks change data: they reserve
// one product for ten minutes and cancel it again, and they run only when
// `write` is set. Every reservation a run makes carries a reference unique to
// that run, and the run ends by finding them by that reference and cancelling
// any that are still active.

import { randomBytes, randomUUID } from 'node:crypto'
import type { ApiResponse, DeuxClient } from '../client.ts'
import type { ReceivedDelivery, WebhookReceiver } from '../receiver.ts'
import type { Page, Product, Reservation, WebhookEvent } from '../types.ts'
import { expect, expectError, expectStatus, Run, skip, type Hold, type Report, type StepResult } from './runner.ts'

export interface CheckContext {
  client: DeuxClient
  /** A key of the same merchant without the reservations.write scope. */
  readonlyClient?: DeuxClient
  /** A running receiver that the merchant's webhook endpoint points at. */
  receiver?: WebhookReceiver
}

export interface CheckOptions {
  /** Run the checks that create and cancel a reservation. */
  write?: boolean
  /** How long to wait for a webhook. Default 15 seconds. */
  webhookWaitMs?: number
  /** The product the reservation checks use, by its id. Without it they run only where `pickProduct` lets the check pick one. Used only with `write`. */
  productId?: string
  /** Lets the reservation checks pick the product themselves when none is named. For the mock only: against a real API the product is named. Absent means false. */
  pickProduct?: boolean
  /** Called once, when the run knows its reference and its product, before it sends any reservation request. */
  onHold?: (hold: Hold) => void
  onResult?: (result: StepResult) => void
}

const WRITE_HINT = 'This check changes data. Run with --write to include it.'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const NAMED_REFUSED = 'The named product cannot be reserved, so the reservation checks did not run.'
const NOT_PICKED = 'No product was named, so the reservation checks did not run.'
/** What the check says when it is asked to reserve and no product is named. */
export const NO_PRODUCT_NAMED =
  "No product is named, so nothing was reserved. Against a real API the reservation checks reserve only a product you name: a test product of the shop's own, not a seller's item. Only the mock lets the check pick one."
const NOT_ANNOUNCED = 'The run could not announce its reference and product, so nothing was reserved.'
const MONEY = /^\d+\.\d{2}$/

export async function runChecks(context: CheckContext, options: CheckOptions = {}): Promise<Report> {
  const { client } = context
  const startedAt = new Date()
  const run = new Run(options.onResult)

  // What later groups need from earlier ones.
  let sample: Product | undefined
  // Set once the Reservations group has announced what it holds.
  let hold: Hold | null = null
  let reservation: Reservation | undefined
  let secondReservation: Reservation | undefined
  // Set when a create was answered with a reservation that is not this run's.
  let foreignAnswer = false
  const noReservation = (): string =>
    foreignAnswer
      ? "The API answered the create with a reservation that is not this run's, so nothing is done with it."
      : 'No reservation was created.'
  /** The ids of the reservations this run made, to tell its webhook events from other traffic. */
  const ownReservationIds = new Set<number>()

  await run.group('Authentication', async (group) => {
    await group.step('a request without a key is refused with 401', async () => {
      expectError(await client.request('GET', '/v1/products', { apiKey: null }), 401, 'unauthorized')
    })

    await group.step('an unknown key is refused with 401', async () => {
      const response = await client.request('GET', '/v1/products', { apiKey: 'deux_live_this_key_does_not_exist' })
      expectError(response, 401, 'unauthorized')
    })

    await group.step('the configured key is accepted', async () => {
      const response = await client.request('GET', '/v1/products', { query: { limit: 1 } })
      if (response.status === 403 && errorCode(response) === 'api_not_enabled') {
        expect(false, 'The key is valid, but the API is not switched on for this merchant. Ask Deux to enable it.', response)
      }
      expectStatus(response, 200)
      expect(response.headers['x-request-id'], 'The response has no X-Request-Id header.', response)
      expect(/application\/json/.test(response.headers['content-type'] ?? ''), 'The response is not served as application/json.', response)
    })

    await group.step('an unknown path answers 404 in the error format', async () => {
      expectError(await client.request('GET', '/v1/no-such-resource'), 404, 'not_found')
    })
  })

  await run.group('Products', async (group) => {
    await group.step('the list has the documented shape', async () => {
      const response = await client.request<Page<Product>>('GET', '/v1/products', { query: { scope: 'current_all', limit: 20 } })
      expectStatus(response, 200)
      expect(Array.isArray(response.body?.data), '"data" is not an array.', response)
      expect(typeof response.body.pagination?.has_more === 'boolean', '"pagination.has_more" is not a boolean.', response)
      // Kept before the shape is judged, so a malformed field does not also skip every step that needs a product.
      sample = response.body.data[0]
      for (const product of response.body.data) {
        const problems = productProblems(product)
        expect(problems.length === 0, `Product ${String(product.id)}: ${problems.join('; ')}.`, response)
      }
    })

    await group.step('a product can be fetched by its id', async () => {
      if (!sample) skip('The merchant has no products on sale today.')
      const product = await client.getProduct(sample.id)
      expect(product.id === sample.id, `Asked for ${sample.id}, got ${product.id}.`)
      expect(product.product_number === sample.product_number, 'The single product differs from its entry in the list.')
    })

    await group.step('limit and cursor page through the list without repeats', async () => {
      const first = await client.listProducts({ scope: 'current_all', limit: 1 })
      if (!first.pagination.has_more) skip('Fewer than two products: nothing to page through.')
      expect(first.data.length === 1, `limit=1 returned ${first.data.length} products.`)
      expect(first.pagination.next_cursor, 'has_more is true but next_cursor is empty.')
      const second = await client.listProducts({ scope: 'current_all', limit: 1, cursor: first.pagination.next_cursor })
      expect(second.data.length === 1, `The second page returned ${second.data.length} products.`)
      expect(second.data[0]?.id !== first.data[0]?.id, 'The second page repeats the first page.')
    })

    await group.step('a limit outside 1 to 200 is clamped, not refused', async () => {
      const zero = await client.request<Page<Product>>('GET', '/v1/products', { query: { limit: 0 } })
      expectStatus(zero, 200)
      expect(zero.body.data.length <= 1, `limit=0 returned ${zero.body.data.length} products.`, zero)
      expectStatus(await client.request('GET', '/v1/products', { query: { limit: 100000 } }), 200)
    })

    await group.step('the status filter returns only that status', async () => {
      const page = await client.listProducts({ scope: 'current_all', status: 'tagged', limit: 50 })
      const others = page.data.filter((product) => product.status !== 'tagged')
      expect(others.length === 0, `status=tagged returned a product with status "${others[0]?.status}".`)
    })

    await group.step('the default list shows only tagged products', async () => {
      const page = await client.listProducts({ limit: 200 })
      const others = page.data.filter((product) => product.status !== 'tagged')
      expect(others.length === 0, `The default list contains a product with status "${others[0]?.status}"; it should list tagged products only.`)
    })

    await group.step('asking for statuses widens the default list but never shows sold products', async () => {
      const page = await client.listProducts({ status: 'confirmed,tagged', limit: 200 })
      const unexpected = page.data.filter((product) => product.status !== 'confirmed' && product.status !== 'tagged')
      expect(unexpected.length === 0, `status=confirmed,tagged returned a product with status "${unexpected[0]?.status}".`)
      const sold = await client.listProducts({ status: 'sold', limit: 200 })
      expect(sold.data.length === 0, 'status=sold listed sold products under the default scope; sold products are excluded.')
    })

    await group.step('since in the future returns nothing', async () => {
      const tomorrow = new Date(Date.now() + 86_400_000).toISOString()
      const page = await client.listProducts({ scope: 'current_all', since: tomorrow })
      expect(page.data.length === 0, `${page.data.length} products claim to have changed after ${tomorrow}.`)
    })

    await group.step('the seller filter returns only that seller\'s products', async () => {
      if (!sample?.seller_id) skip('The merchant has no products on sale today.')
      const page = await client.listProducts({ scope: 'current_all', seller_id: sample.seller_id, limit: 200 })
      expect(page.data.length > 0, `seller_id=${sample.seller_id} returned no products, though the list shows one.`)
      const others = page.data.filter((product) => product.seller_id !== sample!.seller_id)
      expect(others.length === 0, `seller_id=${sample.seller_id} returned a product of seller ${others[0]?.seller_id}.`)
    })

    await group.step('the sales period filter returns only that period\'s products', async () => {
      if (!sample?.sales_period) skip('The merchant has no products on sale today.')
      const id = sample.sales_period.id
      const page = await client.listProducts({ scope: 'current_all', sales_period_id: id, limit: 200 })
      expect(page.data.length > 0, `sales_period_id=${id} returned no products, though the list shows one.`)
      const others = page.data.filter((product) => product.sales_period?.id !== id)
      expect(others.length === 0, `sales_period_id=${id} returned a product of sales period ${others[0]?.sales_period?.id}.`)
    })

    await group.step('the store filter returns only that store\'s products', async () => {
      if (!sample) skip('The merchant has no products on sale today.')
      const id = sample.sales_period?.store_id
      if (typeof id !== 'number') skip('The sample product has no sales_period.store_id.')
      const page = await client.listProducts({ scope: 'current_all', store_id: id, limit: 200 })
      expect(page.data.length > 0, `store_id=${id} returned no products, though the list shows one.`)
      const others = page.data.filter((product) => product.sales_period?.store_id !== id)
      expect(others.length === 0, `store_id=${id} returned a product of store ${others[0]?.sales_period?.store_id}.`)
    })

    await group.step('a product is found by its number', async () => {
      if (!sample) skip('The merchant has no products on sale today.')
      const page = await client.listProducts({ scope: 'current_all', product_number: sample.product_number })
      expect(page.data.length === 1, `product_number=${sample.product_number} returned ${page.data.length} products; expected one.`)
      expect(page.data[0]?.id === sample.id, `product_number=${sample.product_number} returned another product (${page.data[0]?.id}).`)
    })

    await group.step('a seller id that matches nothing gives an empty list', async () => {
      const page = await client.listProducts({ scope: 'current_all', seller_id: 2147483647 })
      expect(page.data.length === 0, `${page.data.length} products claim to belong to seller 2147483647.`)
    })

    await group.step('filters in the wrong form are refused with 422', async () => {
      for (const query of [{ seller_id: 'abc' }, { sales_period_id: 0 }, { store_id: 'abc' }, { product_number: '123' }]) {
        expectError(await client.request('GET', '/v1/products', { query }), 422, 'invalid_parameter')
      }
    })

    await group.step('invalid parameters are refused with 422', async () => {
      expectError(await client.request('GET', '/v1/products', { query: { scope: 'everything' } }), 422, 'invalid_parameter')
      expectError(await client.request('GET', '/v1/products', { query: { status: 'misplaced' } }), 422, 'invalid_parameter')
      expectError(await client.request('GET', '/v1/products', { query: { since: 'yesterday' } }), 422, 'invalid_parameter')
      expectError(await client.request('GET', '/v1/products', { query: { reserved: 'maybe' } }), 422, 'invalid_parameter')
      expectError(await client.request('GET', '/v1/products', { query: { cursor: 'not-a-cursor' } }), 422, 'invalid_parameter')
    })

    await group.step('a list in place of a single value is refused with 422 and names the parameter', async () => {
      const response = await client.request('GET', '/v1/products', { query: { 'status[]': 'tagged' } })
      expectError(response, 422, 'invalid_parameter')
      expect(errorMessage(response)?.includes('status'), `The message does not name the parameter: ${JSON.stringify(errorMessage(response))}.`, response)
    })

    await group.step('a query string that cannot be parsed is refused with 400', async () => {
      expectError(await client.request('GET', '/v1/products?limit=%zz'), 400, 'bad_request')
    })

    await group.step('an unknown product id answers 404', async () => {
      expectError(await client.request('GET', `/v1/products/${randomUUID()}`), 404, 'not_found')
    })
  })

  await run.group('Reservations', async (group) => {
    if (!options.write) group.skipRest(WRITE_HINT)
    let target: Product | undefined
    const reference = `api-tester-${randomBytes(6).toString('hex')}`
    // Every reference this run could have created a reservation under, so that the cleanup can find them.
    const references = new Set<string>([reference])
    const refer = (suffix: string): string => {
      const value = `${reference}-${suffix}`
      references.add(value)
      return value
    }

    try {
      const named = options.write === true && Boolean(options.productId?.trim())
      // Against a real API a picked product would be a seller's real item, so the check never picks one there.
      const refused = options.write === true && !named && options.pickProduct !== true
      const stepName = named ? 'the named product can be reserved' : refused ? 'a product to reserve is named' : 'a product that can be reserved exists'
      await group.step(stepName, async () => {
        if (refused) {
          group.skipRest(NOT_PICKED)
          throw new Error(NO_PRODUCT_NAMED)
        }
        if (named) {
          try {
            target = await findNamedProduct(client, options.productId!)
          } catch (error) {
            group.skipRest(NAMED_REFUSED)
            throw error
          }
        } else {
          for await (const product of client.products({ reserved: false })) {
            if (product.status === 'confirmed' || product.status === 'tagged') {
              target = product
              break
            }
          }
          if (!target) {
            group.skipRest('No unreserved product with status confirmed or tagged is on sale today.')
            skip('No unreserved product with status confirmed or tagged is on sale today.')
          }
        }
        // Said before the first reservation request, so that a run that stops half way leaves a hold someone can identify.
        const announced: Hold = { reference, productId: target.id, productNumber: target.product_number, named }
        try {
          options.onHold?.(announced)
        } catch (error) {
          target = undefined
          group.skipRest(NOT_ANNOUNCED)
          throw new Error(`${NOT_ANNOUNCED} ${error instanceof Error ? error.message : String(error)}`)
        }
        hold = announced
      })

      await group.step('invalid requests are refused and reserve nothing', async () => {
        const product_id = target!.id
        expectError(await client.request('POST', '/v1/reservations', { body: {} }), 422, 'unprocessable_entity')
        // These two test the expiry itself, so it cannot be shortened; the reference lets the cleanup find them.
        const zero = await client.request('POST', '/v1/reservations', { body: { product_id, reference: refer('no-expiry'), expires_in: 0 } })
        expectError(zero, 422, 'unprocessable_entity')
        const tooLong = await client.request('POST', '/v1/reservations', {
          body: { product_id, reference: refer('too-long'), expires_in: 49 * 3600 },
        })
        expectError(tooLong, 422, 'unprocessable_entity')
        expectError(await client.request('POST', '/v1/reservations', { body: { product_id: randomUUID(), reference: refer('unknown-product'), expires_in: 60 } }), 404, 'not_found')
        expect((await client.getProduct(product_id)).reservation === null, 'A refused request left a reservation behind.')
      })

      await group.step('an expires_in that is not a whole number is refused with 422 invalid_parameter', async () => {
        // Each would reserve the product if wrongly accepted; the reference lets the cleanup find it.
        for (const expires_in of ['soon', 1.5, '1.5', true, [60], { seconds: 60 }]) {
          const response = await client.request('POST', '/v1/reservations', {
            body: { product_id: target!.id, reference: refer('bad-expiry'), expires_in },
          })
          expectError(response, 422, 'invalid_parameter')
        }
      })

      await group.step('a malformed body or a missing product_id is refused in the error format', async () => {
        // Neither request names a product, so neither can reserve anything.
        expectError(await client.request('POST', '/v1/reservations', { rawBody: '{"product_id": ' }), 400, 'bad_request')
        const missing = await client.request('POST', '/v1/reservations', { body: { reference: refer('no-product') } })
        expectError(missing, 422, 'unprocessable_entity')
        expect(
          errorMessage(missing) === 'Missing parameter: product_id',
          `The message is ${JSON.stringify(errorMessage(missing))}; expected "Missing parameter: product_id".`,
          missing,
        )
      })

      await group.step('reserving a product answers 201 with the reservation', async () => {
        const response = await client.request<{ data: Reservation }>('POST', '/v1/reservations', {
          body: { product_id: target!.id, reference, reserved_for: 'API tester', notes: 'Created by the API check', expires_in: 600 },
        })
        expectStatus(response, 201)
        // The answer stays in `created` until it is known to be this run's: everything after this step acts on `reservation`.
        const created = response.body?.data
        const wrong = ownershipProblems(created, [reference], target!.id)
        if (wrong.length > 0) {
          foreignAnswer = true
          // No exchange is attached: the answer may hold another party's data.
          expect(false, `The answer is not this run's reservation${typeof created?.id === 'number' ? ` (reservation ${created.id})` : ''}: ${wrong.join('; ')}. Nothing is done with it.`)
        }
        reservation = created
        ownReservationIds.add(created.id)
        const problems = reservationProblems(created)
        expect(problems.length === 0, problems.join('; ') + '.', response)
        expect(created.reserved_for === 'API tester', 'reserved_for was not stored.', response)
        const lifetime = (Date.parse(created.expires_at ?? '') - Date.now()) / 1000
        expect(lifetime > 500 && lifetime < 700, `expires_in was 600 seconds; expires_at is ${Math.round(lifetime)} seconds away.`, response)
      })

      await group.step('the reservation can be read back, by id and by reference', async () => {
        if (!reservation) skip(noReservation())
        const byId = await client.getReservation(reservation.id)
        expect(byId.id === reservation.id && byId.status === 'active', 'Reading the reservation by id returned something else.')
        const byReference = await client.listReservations({ reference })
        expect(byReference.some((found) => found.id === reservation!.id), 'The reservation is not found by its reference.')
      })

      await group.step('the product shows its reservation and keeps its status', async () => {
        if (!reservation) skip(noReservation())
        const product = await client.getProduct(target!.id)
        expect(product.reservation?.id === reservation.id, 'The product does not show the reservation.')
        expect(product.status === target!.status, `Reserving changed the product status to "${product.status}".`)
        const reserved = await client.listProducts({ scope: 'current_all', reserved: true, limit: 200 })
        expect(reserved.data.some((found) => found.id === target!.id), 'reserved=true does not list the product.')
      })

      await group.step('a key without reservations.write sees reserved_for and reference as null, the full key sees them', async () => {
        if (!context.readonlyClient) skip('No read-only key is configured (DEUX_API_KEY_READONLY).')
        if (!reservation) skip(noReservation())
        const limited = (await context.readonlyClient.getProduct(target!.id)).reservation
        expect(limited?.id === reservation.id, 'The read-only key does not see the reservation on the product.')
        expect(
          'reserved_for' in limited && 'reference' in limited && limited.reserved_for === null && limited.reference === null,
          `The read-only key sees reserved_for ${JSON.stringify(limited.reserved_for)} and reference ${JSON.stringify(limited.reference)}; both must be present and null.`,
        )
        const full = (await client.getProduct(target!.id)).reservation
        expect(
          full?.reserved_for === 'API tester' && full.reference === reference,
          `The full key sees reserved_for ${JSON.stringify(full?.reserved_for)} and reference ${JSON.stringify(full?.reference)}.`,
        )
      })

      await group.step('repeating the request with the same reference returns the same reservation', async () => {
        if (!reservation) skip(noReservation())
        const response = await client.request<{ data: Reservation }>('POST', '/v1/reservations', {
          body: { product_id: target!.id, reference, expires_in: 600 },
        })
        expectStatus(response, 200)
        expect(response.body.data.id === reservation.id, 'The repeat returned a different reservation.', response)
      })

      await group.step('a second reservation of the same product is refused with 409', async () => {
        if (!reservation) skip(noReservation())
        // Both would create a reservation if the API wrongly accepted them, so both expire quickly. The second has
        // no reference on purpose: a missing reference on a reserved product is what it tests, so the clean-up
        // could not find a hold it left, and only its 60 seconds would end it.
        const other = await client.request('POST', '/v1/reservations', {
          body: { product_id: target!.id, reference: refer('b'), expires_in: 60 },
        })
        expectError(other, 409, 'conflict')
        expectError(await client.request('POST', '/v1/reservations', { body: { product_id: target!.id, expires_in: 60 } }), 409, 'conflict')
      })

      await group.step('cancelling answers 200 and frees the product', async () => {
        if (!reservation) skip(noReservation())
        const response = await client.request<{ data: Reservation }>('DELETE', `/v1/reservations/${reservation.id}`)
        expectStatus(response, 200)
        expect(response.body.data.status === 'cancelled', `The cancelled reservation has status "${response.body.data.status}".`, response)
        expect((await client.getProduct(target!.id)).reservation === null, 'The product still shows the cancelled reservation.')
      })

      await group.step('cancelling a second time is refused with 422', async () => {
        if (!reservation) skip(noReservation())
        expectError(await client.request('DELETE', `/v1/reservations/${reservation.id}`), 422, 'unprocessable_entity')
      })

      await group.step('the same product can be reserved again', async () => {
        if (!reservation) skip(noReservation())
        const againReference = refer('again')
        const response = await client.request<{ data: Reservation }>('POST', '/v1/reservations', {
          body: { product_id: target!.id, reference: againReference, expires_in: 600 },
        })
        expectStatus(response, 201)
        const second = response.body?.data
        const wrong = ownershipProblems(second, [againReference], target!.id)
        if (wrong.length > 0) {
          // No exchange is attached: the answer may hold another party's data. The clean-up looks for the real hold by reference.
          expect(false, `The answer is not this run's reservation${typeof second?.id === 'number' ? ` (reservation ${second.id})` : ''}: ${wrong.join('; ')}. Nothing is done with it.`)
        }
        secondReservation = second
        ownReservationIds.add(second.id)
        expect(second.id !== reservation.id, 'The new reservation reuses the id of the cancelled one.', response)
        expectStatus(await client.request('DELETE', `/v1/reservations/${second.id}`), 200)
      })
    } finally {
      // Whatever happened above, leave nothing reserved.
      await group.step('nothing this check reserved is left active', async () => {
        const problems = await cancelLeftovers(client, references, target?.id)
        expect(problems.length === 0, `Cleanup incomplete, cancel these by hand: ${problems.join('; ')}.`)
      })
    }
  })

  await run.group('Webhooks', async (group) => {
    const { receiver } = context
    if (!options.write) group.skipRest(WRITE_HINT)
    else if (!receiver) group.skipRest('No webhook secret is configured (DEUX_WEBHOOK_SECRET).')
    else if (!reservation) group.skipRest(foreignAnswer ? noReservation() : 'No reservation was created, so no webhook was caused.')

    const waitMs = options.webhookWaitMs ?? 15_000
    // Only this run's events count: they are found by the reservation they are about, and named by the body's `event`.
    const about = (event: string, id: number) => (delivery: ReceivedDelivery) =>
      delivery.verified === true && delivery.event === event && reservationOf(delivery)?.id === id
    const wrongPath = (): string | null => {
      const miss = receiver!.misses.find((candidate) => candidate.looksLikeDelivery && candidate.at >= startedAt.toISOString())
      if (!miss) return null
      if (miss.reason !== 'not_found') {
        return `A delivery to "${miss.path}" was refused (${miss.reason.replaceAll('_', ' ')}). Check that the secret in DEUX_WEBHOOK_SECRET is the endpoint's current one (regenerating a secret replaces the old one at once), and that nothing alters the body.`
      }
      return `A delivery arrived at "${miss.path}" instead of "/webhooks". The endpoint's URL in the merchant admin must end with /webhooks.`
    }
    const hint =
      ' Check that a webhook endpoint in the merchant admin points at this machine, is active and subscribes to reservation events.'

    await group.step('reservation.created arrives, signed and timestamped', async () => {
      const delivery = await receiver!.waitFor(about('reservation.created', reservation!.id), waitMs).catch((error: Error) => {
        throw new Error(wrongPath() ?? error.message + hint)
      })
      expect(delivery.verified === true, 'The delivery was not verified.')
      const event = delivery.body as WebhookEvent
      expect(typeof event.id === 'string' && event.id.length > 0, 'The event has no id.')
      expect(event.event === 'reservation.created', `The body says event "${event.event}".`)
      expect(!Number.isNaN(Date.parse(event.created_at)), 'The event has no valid created_at.')
      expect(event.data.reservation?.product_id === reservation!.product_id, 'The event names a different product.')
      expect(event.data.product?.id === reservation!.product_id, 'The event does not carry the product.')
    })

    await group.step('reservation.cancelled arrives for the same reservation', async () => {
      const delivery = await receiver!.waitFor(about('reservation.cancelled', reservation!.id), waitMs).catch((error: Error) => {
        throw new Error(wrongPath() ?? error.message)
      })
      expect((delivery.body as WebhookEvent).data.reservation?.status === 'cancelled', 'The event does not show the reservation as cancelled.')
    })

    await group.step('a delivery repeated by a retry is one event, identified by the id in its body', async () => {
      // Other traffic in the inbox is ignored; so is the X-Deux-Delivery header, which a retry may reuse.
      const own = receiver!.deliveries.filter((delivery) => {
        const id = reservationOf(delivery)?.id
        return delivery.verified === true && id !== undefined && ownReservationIds.has(id)
      })
      if (own.length === 0) skip('No delivery of this run arrived, so there is nothing to compare.')
      const copies = new Map<string, ReceivedDelivery[]>()
      for (const delivery of own) {
        const id = (delivery.body as WebhookEvent).id
        expect(typeof id === 'string' && id !== '', 'A delivery of this run has no event id in its body.')
        copies.set(id, [...(copies.get(id) ?? []), delivery])
      }
      const announced = new Map<string, string>()
      for (const [id, group] of copies) {
        const first = JSON.stringify(group[0]!.body)
        expect(group.every((delivery) => JSON.stringify(delivery.body) === first), `Event ${id} arrived twice with different bodies.`)
        const what = `${group[0]!.event} of reservation ${reservationOf(group[0]!)?.id}`
        expect(!announced.has(what) || announced.get(what) === id, `Events ${announced.get(what)} and ${id} both announce the same ${what}.`)
        announced.set(what, id)
      }
    })
  })

  await run.group('Scopes', async (group) => {
    const readonly = context.readonlyClient
    if (!readonly) group.skipRest('No read-only key is configured (DEUX_API_KEY_READONLY).')

    await group.step('a key with products.read alone can read products', async () => {
      expectStatus(await readonly!.request('GET', '/v1/products', { query: { limit: 1 } }), 200)
    })

    await group.step('it is refused reservations with 403', async () => {
      expectError(await readonly!.request('GET', '/v1/reservations'), 403, 'insufficient_scope')
      // Refused before the product is looked at, so nothing can be reserved by this.
      const attempt = await readonly!.request('POST', '/v1/reservations', { body: { product_id: randomUUID() } })
      expectError(attempt, 403, 'insufficient_scope')
    })
  })

  return run.report(client.baseUrl, startedAt, hold)
}

function reservationOf(delivery: ReceivedDelivery): Reservation | undefined {
  return (delivery.body as WebhookEvent | null)?.data?.reservation
}

/**
 * What is wrong with this reservation as one of this run's: the reasons, empty when it is the run's. A
 * reservation is the run's when it has a numeric id, one of the run's references and the run's product, and
 * is active. No reservation is cancelled before it has passed this: a faulty API may answer with somebody
 * else's hold. The reasons never hold a customer field.
 */
function ownershipProblems(candidate: Reservation | undefined | null, references: Iterable<string>, productId: string | undefined): string[] {
  if (typeof candidate !== 'object' || candidate === null || typeof candidate.id !== 'number') return ['it is not a reservation (no numeric id)']
  const wrong: string[] = []
  if (!new Set(references).has(candidate.reference ?? '')) wrong.push('its reference is not one of this run\'s')
  if (candidate.product_id !== productId) wrong.push('its product is not the one this run reserved')
  if (candidate.status !== 'active') wrong.push(`its status is ${JSON.stringify(candidate.status)}, not active`)
  return wrong
}

/**
 * The product the operator named, if it can be reserved by this run. Every refusal says that nothing was reserved,
 * and the check never falls back to another product.
 */
async function findNamedProduct(client: DeuxClient, given: string): Promise<Product> {
  const id = given.trim().toLowerCase()
  expect(
    UUID.test(id),
    `"${id}" is not a product id. A product id is a UUID, as in the "id" field of a product; a product number is not accepted. Nothing was reserved.`,
  )
  const response = await client.request<{ data: Product }>('GET', `/v1/products/${id}`)
  if (response.status !== 404) expectStatus(response, 200)
  expect(response.status !== 404, `Product ${id} was not found with this key (404): it does not exist, or it belongs to another merchant. Nothing was reserved.`, response)
  const product = response.body?.data
  expect(product && product.id === id, `The answer for product ${id} is not that product.`, response)
  // No exchange is attached: the answer holds the other reservation's customer fields.
  expect(
    product.reservation === null,
    `Product ${id} is already reserved (reservation ${product.reservation?.id}). The check does not touch a hold it did not make. Nothing was reserved.`,
  )
  expect(
    product.status === 'confirmed' || product.status === 'tagged',
    `Product ${id} has status "${product.status}"; only a confirmed or tagged product can be reserved. Nothing was reserved.`,
    response,
  )
  const onSale = await client.listProducts({ product_number: product.product_number, status: 'confirmed,tagged', reserved: false })
  expect(
    onSale.data.some((found) => found.id === id),
    `Product ${id} is not on sale today: the product list's default scope, sales periods that include today, does not show it. Nothing was reserved.`,
  )
  return product
}

/**
 * Finds the reservations made under these references that are still active and cancels them, checking each
 * answer. Returns what could not be cleaned up, as sentences; empty when nothing is left.
 *
 * A row is cancelled only if it is this run's: one of its references, its product and still active. A server
 * that ignores the filters would otherwise have this cancel other people's holds. On the first row that does not
 * match, nothing further is cancelled and the problem names what was wrong (never a customer field).
 */
async function cancelLeftovers(client: DeuxClient, references: Iterable<string>, productId: string | undefined): Promise<string[]> {
  const problems: string[] = []
  const ownReferences = new Set(references)
  for (const reference of ownReferences) {
    const found = await client.request<{ data: Reservation[] }>('GET', '/v1/reservations', { query: { reference, status: 'active' } })
    if (!found.ok || !Array.isArray(found.body?.data)) {
      problems.push(`could not look up reservations with reference ${reference} (status ${found.status})`)
      continue
    }
    for (const left of found.body.data) {
      const wrong = ownershipProblems(left, ownReferences, productId)
      if (wrong.length > 0) {
        problems.push(`the list of reservations with reference ${reference} returned reservation ${left?.id}, which is not this run's (${wrong.join('; ')}), so the filter is not honoured; clean-up stopped and nothing further was cancelled`)
        return problems
      }
      const cancelled = await client.request<{ data: Reservation }>('DELETE', `/v1/reservations/${left.id}`)
      if (!cancelled.ok || cancelled.body?.data?.status !== 'cancelled') {
        problems.push(`reservation ${left.id} (reference ${reference}) is still active; cancelling answered ${cancelled.status}`)
      }
    }
  }
  return problems
}

function errorCode(response: ApiResponse): string | undefined {
  return (response.body as { error?: { code?: string } } | null)?.error?.code
}

function errorMessage(response: ApiResponse): string | undefined {
  return (response.body as { error?: { message?: string } } | null)?.error?.message
}

function productProblems(product: Product): string[] {
  const problems: string[] = []
  const nullableString = (value: unknown): boolean => value === null || typeof value === 'string'
  if (typeof product.id !== 'string' || !UUID.test(product.id)) problems.push(`id is not a UUID (${JSON.stringify(product.id)})`)
  if (typeof product.product_number !== 'string' || product.product_number === '') problems.push('product_number is missing')
  if (typeof product.status !== 'string') problems.push('status is missing')
  if (product.price !== null && !(typeof product.price === 'string' && MONEY.test(product.price))) {
    problems.push(`price is not a decimal string (${JSON.stringify(product.price)})`)
  }
  if (product.sale_price !== null && !(typeof product.sale_price === 'string' && MONEY.test(product.sale_price))) {
    problems.push(`sale_price is not a decimal string (${JSON.stringify(product.sale_price)})`)
  }
  for (const field of ['description', 'brand', 'type', 'size', 'color', 'condition', 'note'] as const) {
    if (!nullableString(product[field])) problems.push(`${field} is neither a string nor null`)
  }
  if (product.reservation === undefined) problems.push('reservation is missing (it must be an object or null)')
  if (typeof product.updated_at !== 'string' || Number.isNaN(Date.parse(product.updated_at))) problems.push('updated_at is not a timestamp')
  if (product.sales_period !== null && typeof product.sales_period?.id !== 'number') problems.push('sales_period.id is missing')
  // Null is a valid store_id (a sales period without a store); only its absence is a problem.
  if (product.sales_period && product.sales_period.store_id === undefined) problems.push('sales_period.store_id is missing')
  return problems
}

function reservationProblems(reservation: Reservation): string[] {
  const problems: string[] = []
  if (typeof reservation.id !== 'number') problems.push('id is not a number')
  if (typeof reservation.status !== 'string') problems.push('status is missing')
  if (typeof reservation.product_id !== 'string' || !UUID.test(reservation.product_id)) problems.push('product_id is not a UUID')
  if (typeof reservation.reserved_at !== 'string' || Number.isNaN(Date.parse(reservation.reserved_at))) {
    problems.push('reserved_at is not a timestamp')
  }
  for (const field of ['reference', 'reserved_for', 'notes', 'expires_at', 'cancelled_at'] as const) {
    if (reservation[field] !== null && typeof reservation[field] !== 'string') problems.push(`${field} is neither a string nor null`)
  }
  return problems
}
