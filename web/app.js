// The console page. It asks the local console server to make requests; the
// API key never reaches the browser.

const $ = (id) => document.getElementById(id)

/** Builds an element: h('td', { class: 'num' }, 'text', childNode). */
function h(tag, attributes = {}, ...children) {
  const element = document.createElement(tag)
  for (const [name, value] of Object.entries(attributes)) {
    if (name.startsWith('on')) element.addEventListener(name.slice(2), value)
    else if (value !== false && value != null) element.setAttribute(name, value === true ? '' : value)
  }
  element.append(...children.filter((child) => child != null))
  return element
}

/** Replaces an element's content, leaving out the children that are null. */
function fill(element, ...children) {
  element.replaceChildren(...children.filter((child) => child != null))
}

/** Asks the console server. Resolves with its JSON only for a 2xx answer; otherwise throws with the console's own text. */
export async function server(method, path, body) {
  let response
  try {
    response = await fetch(path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Deux-Console': '1' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    // The browser only says "Failed to fetch". The usual cause is that the console was stopped.
    throw Object.assign(new Error('The console did not answer. Is it still running in the terminal?'), { unreached: true })
  }
  let answer
  try {
    answer = await response.json()
  } catch {
    answer = undefined
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(typeof answer?.error === 'string' ? answer.error : `The console answered ${response.status}.`)
  }
  if (answer === undefined) throw new Error(`The console answered ${response.status} without JSON.`)
  return answer
}

// --- Requests and the inspector ----------------------------------------------

export const history = []

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Whether a console answer is an exchange: what the API did, whatever its status. Anything else is not the API's. */
function isExchange(value) {
  const { request, response } = value ?? {}
  return (
    isObject(request) && typeof request.method === 'string' && typeof request.url === 'string' && isObject(request.headers) &&
    isObject(response) && typeof response.status === 'number' && isObject(response.headers)
  )
}

/** The text an exchange has in the history list. */
export function historyLabel(exchange) {
  return `${exchange.response.status || 'ERR'} ${exchange.request.method} ${new URL(exchange.request.url).pathname}`
}

/**
 * Sends one API request through the console server and returns the exchange. It throws when the console
 * refuses or answers with anything that is not an exchange. A quiet request is for refreshing a view: it
 * stays out of the history.
 */
export async function ask(method, path, { query, body, quiet = false } = {}) {
  const exchange = await server('POST', '/api/request', { method, path, query, body })
  if (!isExchange(exchange)) throw new Error('The console answered with something that is not an exchange.')
  if (!quiet) {
    history.unshift(exchange)
    history.length = Math.min(history.length, 50)
  }
  return exchange
}

/** Like ask, and shows the exchange in the history list and the inspector. */
async function api(method, path, options = {}) {
  const exchange = await ask(method, path, options)
  if (!options.quiet) {
    renderHistory()
    showExchange(exchange)
  }
  return exchange
}

function renderHistory() {
  $('history').replaceChildren(...history.map((exchange, index) => h('option', { value: index }, historyLabel(exchange))))
}

/**
 * Says in the inspector that the console gave no exchange, with its reason. History is left alone. The
 * heading claims nothing about the API: when the console itself could not be reached, the request may
 * still have gone out.
 */
function showNotice(error) {
  fill($('exchange'), h('h3', {}, noticeHeading(error)), h('div', { class: 'line' }, messageOf(error)))
}

/** "No answer" is only for a console that was not reached; a refusal or an unusable answer is still an answer. */
export function noticeHeading(error) {
  return error?.unreached === true ? 'No answer from the console' : 'Answer from the console'
}
const messageOf = (error) => (error instanceof Error ? error.message : String(error))

function showExchange(exchange) {
  const { request, response } = exchange
  const headerLines = (headers) => Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\n')
  const pretty = (value) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2))

  fill(
    $('exchange'),
    h('h3', {}, 'Request'),
    h('div', { class: 'line' }, `${request.method} ${request.url}`),
    h('pre', { class: 'headers' }, headerLines(request.headers)),
    request.body === null ? null : h('pre', {}, pretty(request.body)),
    h('h3', {}, 'Response'),
    h('div', { class: 'line' }, statusPill(response.status), ` ${response.durationMs} ms`),
    h('pre', { class: 'headers' }, headerLines(response.headers) || '(no headers)'),
    response.body === null ? null : h('pre', {}, pretty(response.body)),
  )
}

function statusPill(status) {
  const tone = status >= 200 && status < 300 ? 'success' : status >= 400 && status < 500 ? 'warning' : 'danger'
  return h('span', { class: `pill ${tone}` }, status ? String(status) : 'no response')
}

function pill(text, tone = '') {
  return h('span', { class: `pill ${tone}` }, text)
}

const failed = (exchange) => exchange.response.status < 200 || exchange.response.status >= 300
const errorText = (exchange) => exchange.response.body?.error?.message ?? `The API answered ${exchange.response.status || 'nothing'}.`
const formValues = (form) => Object.fromEntries([...new FormData(form)].filter(([, value]) => value !== ''))
const emptyRow = (columns, text) => h('tr', {}, h('td', { colspan: columns, class: 'empty' }, text))
const shortTime = (iso) => (iso ? new Date(iso).toLocaleString() : '—')
const dayFormat = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })
const shortDay = (date) => (date ? dayFormat.format(new Date(`${date}T00:00:00Z`)) : '?')

// --- Products ----------------------------------------------------------------

const PRODUCT_TONE = { tagged: 'success', confirmed: 'info', sold: '', initial: 'warning' }
let nextCursor = null

// What the list on screen was asked with: its cursor, its filters and the cursors
// of the pages before it (the API pages forward only, so Previous replays them).
let shownCursor
let shownFilters = {}
let earlierCursors = []

// The filters that get a pill, in the order they are shown. The limit is not one.
const FILTER_LABELS = {
  scope: 'Scope',
  status: 'Status',
  reserved: 'Reserved',
  since: 'Changed since',
  seller_id: 'Seller',
  sales_period_id: 'Sales period',
  store_id: 'Store',
  product_number: 'Number',
}
const DEFAULT_SCOPE = 'current_unsold'

/** The value of an active filter as a pill shows it. */
function filterText(name, value) {
  if (name === 'reserved') return value === 'true' ? 'yes' : 'no'
  if (name === 'scope') return [...$('product-filters').elements.scope.options].find((option) => option.value === value)?.text ?? value
  if (name !== 'since' || Number.isNaN(Date.parse(value))) return value
  const date = new Date(value)
  return date.toDateString() === new Date().toDateString() ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : shortTime(value)
}

/** Shows one dismissable pill for each filter the list on screen was asked with. */
function renderActiveFilters() {
  const active = Object.entries(FILTER_LABELS).filter(([name]) => shownFilters[name] && !(name === 'scope' && shownFilters.scope === DEFAULT_SCOPE))
  const pills = active.map(([name, label]) => {
    const text = `${label} ${filterText(name, shownFilters[name])}`
    return h(
      'span',
      { class: 'pill removable' },
      text,
      h('button', { type: 'button', 'aria-label': `Remove filter: ${text}`, onclick: () => removeFilter(name) }, '×'),
    )
  })
  if (pills.length > 1) pills.push(h('button', { type: 'button', class: 'small', onclick: () => removeFilter(...active.map(([name]) => name)) }, 'Clear all'))
  $('active-filters').hidden = pills.length === 0
  fill($('active-filters'), ...pills)
}

/** Empties the named filters in the form and loads the list again from the first page. */
function removeFilter(...names) {
  const { elements } = $('product-filters')
  for (const name of names) elements[name].value = name === 'scope' ? DEFAULT_SCOPE : ''
  loadFirstPage()
}

// Product numbers by product id, kept for the page's lifetime so each product is looked up once.
// A number is a string; null means the API answered 404, so the product is known to be unavailable.
// A lookup that failed in any other way is not kept: it is tried again, and later.
const productNumbers = new Map()

const LOOKUP_CONCURRENCY = 3
const LOOKUP_ATTEMPTS = 3
const DEFAULT_RETRY_SECONDS = 30
const MAX_RETRY_SECONDS = 120
const lookupQueue = []
// The elements waiting for each queued product's number.
const waiting = new Map()
const attempts = new Map()
let lookupsRunning = 0
let lookupsResumeAt = 0
let lookupTimer = null

/** Puts the product's number into an element once it is known. Lookups run a few at a time, never all at once. */
function showProductNumber(element, id) {
  if (productNumbers.has(id)) {
    const number = productNumbers.get(id)
    if (number) element.textContent = number
    return
  }
  if (!waiting.has(id)) {
    waiting.set(id, [])
    lookupQueue.push(id)
  }
  waiting.get(id).push(element)
  // The caller starts the queue with pumpLookups() once the element is in the page: a lookup started
  // for an element that is not attached yet would find nobody waiting and be dropped.
}

function pumpLookups() {
  const pause = lookupsResumeAt - Date.now()
  if (pause > 0) {
    lookupTimer ??= setTimeout(() => {
      lookupTimer = null
      pumpLookups()
    }, pause)
    return
  }
  while (lookupsRunning < LOOKUP_CONCURRENCY && lookupQueue.length) {
    const id = lookupQueue.shift()
    // The list was replaced while this was queued: nobody is waiting for it any more.
    if (!waiting.get(id).some((element) => element.isConnected)) {
      waiting.delete(id)
      continue
    }
    lookupsRunning++
    lookupProductNumber(id).finally(() => {
      lookupsRunning--
      pumpLookups()
    })
  }
}

async function lookupProductNumber(id) {
  // A console that refuses is no answer about the product either: it is retried like a failed lookup.
  const exchange = await ask('GET', `/v1/products/${id}`, { quiet: true }).catch(() => ({ response: { status: 0, headers: {} } }))
  const { status, headers } = exchange.response
  if (status === 200 || status === 404) {
    const number = status === 200 ? exchange.response.body.data.product_number : null
    productNumbers.set(id, number)
    if (number) for (const element of waiting.get(id)) element.textContent = number
    waiting.delete(id)
    attempts.delete(id)
    return
  }

  // Not an answer about the product: try again later, and wait as the API says when it is the rate limit.
  let delaySeconds = 2 * ((attempts.get(id) ?? 0) + 1)
  if (status === 429) {
    const retryAfter = Number(headers['retry-after'])
    delaySeconds = Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : DEFAULT_RETRY_SECONDS, MAX_RETRY_SECONDS)
  } else {
    attempts.set(id, (attempts.get(id) ?? 0) + 1)
  }
  lookupsResumeAt = Math.max(lookupsResumeAt, Date.now() + delaySeconds * 1000)
  if ((attempts.get(id) ?? 0) < LOOKUP_ATTEMPTS) {
    lookupQueue.push(id)
  } else {
    // Given up for now. Nothing is cached, so showing the list again tries once more.
    waiting.delete(id)
    attempts.delete(id)
  }
}

/** Loads the first page with the filters as they are in the form, and forgets the pages visited before. */
function loadFirstPage() {
  return loadProducts(undefined, formValues($('product-filters')), [])
}

/** Loads one page. The earlier cursors are those of the pages before it, nearest last. */
async function loadProducts(cursor, filters, earlier, quiet = false) {
  let exchange
  let refusal = null
  try {
    exchange = await api('GET', '/v1/products', { query: { ...filters, cursor }, quiet })
  } catch (error) {
    refusal = messageOf(error)
  }
  const rows = $('product-rows')
  if ((refusal !== null || failed(exchange)) && quiet) return
  shownCursor = cursor
  shownFilters = filters
  earlierCursors = earlier
  renderActiveFilters()
  $('product-previous').hidden = earlier.length === 0
  if (refusal !== null || failed(exchange)) {
    rows.replaceChildren(emptyRow(7, refusal ?? errorText(exchange)))
    $('product-summary').textContent = ''
    $('product-next').hidden = true
    return
  }

  const { data, pagination } = exchange.response.body
  for (const product of data) productNumbers.set(product.id, product.product_number)
  nextCursor = pagination.has_more ? pagination.next_cursor : null
  $('product-next').hidden = !nextCursor
  $('product-summary').textContent = `${data.length} product${data.length === 1 ? '' : 's'}${earlier.length ? ` on page ${earlier.length + 1}` : ''}`
  rows.replaceChildren(...(data.length ? data.map(productRow) : [emptyRow(7, 'No products match.')]))
}

// Set from the session at start: the origin of the merchant's own Deux site, or null.
let merchantUrl = null

/** The text as a link to a page of the merchant's own site, or as plain text when that site is not set. */
function merchantLink(text, path, id) {
  if (!merchantUrl) return text
  const href = `${merchantUrl}/${path}/${encodeURIComponent(String(id))}`
  return h('a', { href, target: '_blank', rel: 'noopener noreferrer' }, text)
}

function productRow(product) {
  const details = [product.brand, product.type, product.size, product.color].filter(Boolean).join(' · ')
  const period = product.sales_period ? `${shortDay(product.sales_period.from)} – ${shortDay(product.sales_period.to)}` : '—'
  // The seller and the sales period are how a merchant's own screens name a product's place.
  const periodId = product.sales_period ? merchantLink(`Period ${product.sales_period.id}`, 'period', product.sales_period.id) : null
  const periodStore = product.sales_period?.store ? ` · ${product.sales_period.store}` : ''
  const reservation = product.reservation
  const reservable = !reservation && (product.status === 'confirmed' || product.status === 'tagged')

  return h(
    'tr',
    {},
    h('td', { class: 'two-line' }, h('div', { class: 'mono' }, product.product_number), h('div', { class: 'muted' }, merchantLink(`Seller ${product.seller_id}`, 'seller', product.seller_id))),
    h('td', { class: 'two-line' }, h('div', {}, product.description || '—'), h('div', { class: 'muted' }, details)),
    h('td', {}, pill(product.status, PRODUCT_TONE[product.status] ?? '')),
    h('td', { class: 'num' }, product.price ?? '—'),
    h('td', { class: 'two-line' }, h('div', {}, period), h('div', { class: 'muted' }, periodId, periodStore)),
    h(
      'td',
      { class: 'two-line' },
      reservation ? h('div', {}, reservation.reserved_for || 'Reserved') : null,
      reservation?.reference ? h('div', { class: 'muted' }, reservation.reference) : null,
    ),
    h(
      'td',
      {},
      reservable ? h('button', { type: 'button', class: 'small', onclick: () => startReservation(product) }, 'Reserve') : null,
      reservation ? h('button', { type: 'button', class: 'small', onclick: () => cancelReservation(reservation.id) }, 'Cancel') : null,
    ),
  )
}

function startReservation(product) {
  showView('reservations')
  $('reserve-form').elements.product_id.value = product.id
  $('reserve-form').elements.reference.focus()
}

// --- Reservations ------------------------------------------------------------

const RESERVATION_TONE = { active: 'success', cancelled: '', expired: 'warning', fulfilled: 'info' }

async function loadReservations(quiet = false) {
  let exchange
  let refusal = null
  try {
    exchange = await api('GET', '/v1/reservations', { query: formValues($('reservation-filters')), quiet })
  } catch (error) {
    refusal = messageOf(error)
  }
  const rows = $('reservation-rows')
  if ((refusal !== null || failed(exchange)) && quiet) return
  if (refusal !== null || failed(exchange)) return rows.replaceChildren(emptyRow(7, refusal ?? errorText(exchange)))
  const { data } = exchange.response.body
  rows.replaceChildren(...(data.length ? data.map(reservationRow) : [emptyRow(7, 'No reservations match.')]))
  pumpLookups()
}

function reservationRow(reservation) {
  const productNumber = h('div', {})
  showProductNumber(productNumber, reservation.product_id)
  return h(
    'tr',
    {},
    h('td', { class: 'mono' }, String(reservation.id)),
    h('td', {}, pill(reservation.status, RESERVATION_TONE[reservation.status] ?? '')),
    h('td', { class: 'mono' }, productNumber, h('div', { class: 'muted' }, reservation.product_id)),
    h('td', {}, reservation.reference ?? '—'),
    h('td', {}, reservation.reserved_for ?? '—'),
    h('td', {}, reservation.expires_at ? shortTime(reservation.expires_at) : 'No expiry'),
    h(
      'td',
      {},
      reservation.status === 'active'
        ? h('button', { type: 'button', class: 'small', onclick: () => cancelReservation(reservation.id) }, 'Cancel')
        : null,
    ),
  )
}

async function createReservation(event) {
  event.preventDefault()
  const body = formValues(event.target)
  if (body.expires_in) body.expires_in = Number(body.expires_in)
  let exchange
  try {
    exchange = await api('POST', '/v1/reservations', { body })
  } catch (error) {
    return showNotice(error)
  }
  if (!failed(exchange)) {
    event.target.reset()
    await loadReservations()
    showExchange(exchange)
  }
}

async function cancelReservation(id) {
  let exchange
  try {
    exchange = await api('DELETE', `/v1/reservations/${id}`)
  } catch (error) {
    return showNotice(error)
  }
  await Promise.all([loadReservations(), loadProducts(shownCursor, shownFilters, earlierCursors)])
  showExchange(exchange)
}

// --- Webhooks ----------------------------------------------------------------

const deliveries = []
let receiverUrl = ''
// The newest deliveries only, so a long session does not grow the page without end.
const MAX_DELIVERIES = 200

function renderCount() {
  $('webhook-count').hidden = deliveries.length === 0
  $('webhook-count').textContent = String(deliveries.length)
}

/** What a delivery is about, read from its parsed body. Every part may be missing. */
function describeDelivery(delivery) {
  const body = delivery.body ?? {}
  const data = body.data ?? {}
  const reservation = data.reservation ?? null
  const product = data.product ?? null
  const changes = data.changes && typeof data.changes === 'object' ? data.changes : null
  const arrow = (change) => `${change?.from ?? '—'} → ${change?.to ?? '—'}`
  let change = ''
  if (delivery.event === 'product.status_changed' && changes?.status) change = arrow(changes.status)
  else if (delivery.event === 'product.price_changed' && changes) change = Object.entries(changes).map(([field, value]) => `${field} ${arrow(value)}`).join(', ')
  else if (delivery.event === 'product.updated' && changes) change = Object.keys(changes).join(', ')
  else if (reservation) change = reservation.status ?? ''
  const reservationText = reservation ? [reservation.id != null ? `#${reservation.id}` : null, reservation.reference].filter(Boolean).join(' · ') : ''
  return { occurred: body.created_at ?? null, reservation, reservationText, productNumber: product?.product_number ?? '', change }
}

/** The text the filter looks in: event name, reservation id and reference, product number, event id. */
function deliverySearchText(delivery) {
  const { reservation, productNumber } = describeDelivery(delivery)
  return [delivery.event, reservation?.id, reservation?.reference, productNumber, delivery.eventId].filter((part) => part != null).join('\n').toLowerCase()
}

let webhookFilter = ''
const matchesFilter = (delivery) => webhookFilter === '' || deliverySearchText(delivery).includes(webhookFilter)

/** Builds the whole list: for the first load, after Clear and when the filter changes. */
function renderWebhooks() {
  renderCount()
  const shown = deliveries.filter(matchesFilter)
  $('webhook-filter-count').textContent = webhookFilter === '' ? '' : `${shown.length} of ${deliveries.length}`
  $('webhook-rows').replaceChildren(
    ...(shown.length ? shown.map(deliveryRow) : [emptyRow(8, deliveries.length ? 'No deliveries match the filter.' : 'No deliveries yet.')]),
  )
}

/** Adds one delivery at the top and drops the oldest beyond the cap. With a filter on, the list is built again. */
function addDelivery(delivery) {
  deliveries.unshift(delivery)
  while (deliveries.length > MAX_DELIVERIES) deliveries.pop()
  if (webhookFilter !== '') return renderWebhooks()
  const rows = $('webhook-rows')
  if (deliveries.length === 1) rows.replaceChildren()
  rows.prepend(deliveryRow(delivery))
  while (rows.childElementCount > MAX_DELIVERIES) rows.lastElementChild.remove()
  renderCount()
}

function deliveryRow(delivery) {
  const verdict = delivery.verified === null ? pill('not checked') : pill('verified', 'success')
  const { occurred, reservationText, productNumber, change } = describeDelivery(delivery)
  const show = () =>
    showExchange({
      request: { method: 'POST', url: receiverUrl, headers: delivery.headers, body: delivery.body },
      // Only the timestamp and the body are signed: the delivery and event headers above can be replaced by anyone.
      response: { status: 200, headers: {}, body: 'The delivery and event headers are not covered by the signature; the event id and name come from the body.', durationMs: 0 },
    })
  const eventId = delivery.eventId ?? '—'
  return h(
    'tr',
    { class: 'clickable', onclick: show },
    h('td', {}, shortTime(delivery.receivedAt)),
    h('td', {}, shortTime(occurred)),
    h('td', { class: 'mono' }, ...String(delivery.event).split('.').flatMap((part, index) => (index ? ['.', document.createElement('wbr'), part] : [part]))),
    h('td', {}, reservationText),
    h('td', { class: 'mono' }, productNumber),
    h('td', {}, change),
    h('td', { class: 'keep' }, verdict, delivery.repeat ? ' ' : null, delivery.repeat ? pill('repeat') : null),
    h('td', { class: 'mono cut', title: eventId }, eventId),
  )
}

// Requests the receiver refused since the tester started. Only a count and the latest one are shown.
let missCount = 0
let lastMiss = null

function renderMisses() {
  const box = $('webhook-misses')
  box.hidden = missCount === 0
  if (missCount === 0) return
  fill(
    box,
    h(
      'p',
      {},
      h('strong', {}, missCount === 1 ? '1 request was refused' : `${missCount} requests were refused`),
      ` since the tester started. The latest, at ${shortTime(lastMiss.at)}: ${lastMiss.method} ${lastMiss.path}, ${lastMiss.reason.replaceAll('_', ' ')}.`,
    ),
    lastMiss.hint ? h('p', {}, lastMiss.hint) : null,
  )
}

/** Loads the refused requests. A tester without this route, or any failure, leaves the notice out and says nothing. */
async function loadMisses() {
  try {
    const response = await fetch('/api/webhooks/misses', { headers: { 'X-Deux-Console': '1' } })
    if (!response.ok) return
    const misses = await response.json()
    if (!Array.isArray(misses) || misses.length === 0) return
    missCount = Math.max(missCount, misses.length)
    lastMiss = misses[0]
    renderMisses()
  } catch {
    // Nothing to show.
  }
}

async function startWebhooks(session) {
  const setup = $('webhook-setup')
  if (!session.webhookUrl) {
    setup.replaceChildren(
      h('p', {}, 'Not listening. Set ', h('code', {}, 'DEUX_WEBHOOK_SECRET'), ' to the secret of a webhook endpoint and restart the console.'),
    )
    return
  }
  receiverUrl = session.webhookUrl
  fill(
    setup,
    h('p', {}, 'Listening on ', h('code', {}, session.webhookUrl), session.mock ? '. The mock API sends its webhooks here.' : '.'),
    session.mock
      ? null
      : h('p', {}, 'Register that address as a webhook endpoint in the merchant admin. If the API cannot reach this machine directly, put a tunnel in front of it and register the tunnel address instead.'),
  )
  try {
    deliveries.push(...(await server('GET', '/api/webhooks')).slice(0, MAX_DELIVERIES))
  } catch (error) {
    setup.append(h('p', {}, `The deliveries could not be loaded: ${messageOf(error)}`))
  }
  renderWebhooks()
  await loadMisses()
  const stream = new EventSource('/api/webhooks/stream')
  stream.addEventListener('miss', (message) => {
    missCount += 1
    lastMiss = JSON.parse(message.data)
    renderMisses()
  })
  stream.onmessage = (message) => {
    const delivery = JSON.parse(message.data)
    addDelivery(delivery)
    if (!delivery.repeat && (delivery.body?.data?.reservation || delivery.body?.data?.product)) refreshSoon()
  }
}

// A webhook is only a signal that something changed; the API holds the truth.
// So the views are fetched again, once for a burst of deliveries, and the
// inspector and the forms are left alone.
let refreshTimer

function refreshSoon() {
  clearTimeout(refreshTimer)
  refreshTimer = setTimeout(() => {
    loadProducts(shownCursor, shownFilters, earlierCursors, true)
    if (reservationsLoaded) loadReservations(true)
  }, 300)
}

// --- API check -----------------------------------------------------------------

// Set from the session at start. Until it is known, the API is taken to be a real one.
let mockApi = false
let apiUrl = 'the configured API'
// Whether the console is new enough to take a named product. An older console has no such key in its session.
let productOffered = false

/** The reservation checks hold a real product unless the API is the mock: the page says so before the run. */
export function warnsBeforeWrite(mock, writeTicked) {
  return writeTicked && !mock
}

/**
 * Which warning applies before the reservation checks run against a real API: the product is named, it is
 * still to be named, or this console is too old to take a named product and has to be restarted.
 */
export function warningVariant(productField, productOffered) {
  if (!productOffered) return 'restart'
  return typeof productField === 'string' && productField.trim() !== '' ? 'named' : 'missing'
}

const CONSOLE_TOO_OLD = 'This console was started before the tool was updated and cannot be told which product to reserve.'

/**
 * Why a check run cannot start, or null. Against a real API the reservation checks reserve only a product the
 * operator named; only the mock lets the check pick one.
 */
export function checkRefusal({ mock, write, product, productOffered }) {
  if (!write || mock) return null
  if (!productOffered) return `${CONSOLE_TOO_OLD} Stop it (Ctrl+C) and start it again to run the reservation checks against a real API.`
  if (typeof product !== 'string' || product.trim() === '') {
    return "Name the product to reserve. Against a real API the reservation checks reserve only a product you name: one of the shop's own test products, not a seller's item."
  }
  return null
}

/** Whether the console takes a product to reserve. Only a console that sends `checkProductId` (even as null) does. */
export function offersProduct(session) {
  return isObject(session) && 'checkProductId' in session
}

/**
 * The body of the check request. The product is sent only with the reservation checks, and only when it holds something.
 * It is sent in lower case, as the API writes ids, so that the hold can later be compared with what was named.
 */
export function checkBody(values) {
  const body = { write: values.write === 'on' }
  const product = typeof values.product === 'string' ? values.product.trim().toLowerCase() : ''
  if (body.write && product !== '') body.productId = product
  return body
}

/** Whether a value has the shape of a check's hold. */
export function isHold(value) {
  return (
    isObject(value) && typeof value.reference === 'string' && typeof value.productId === 'string' &&
    typeof value.productNumber === 'string' && typeof value.named === 'boolean'
  )
}

/** The two lines that identify a hold: the run's reference, and the product it reserves and how it was chosen. */
export function holdLines(hold) {
  return [
    `This run's reference: ${hold.reference}`,
    `Product it reserves: ${hold.productId}, number ${hold.productNumber} (${hold.named ? 'the product you named' : 'picked by the check'})`,
  ]
}

/**
 * Asks the console for the hold of the running check. It answers the hold, or null for anything else: no
 * hold yet, a console that has no such route, an unreachable console or an answer of another shape. It is
 * quiet: nothing is shown or recorded, and it never throws.
 */
export async function fetchHold() {
  try {
    const answer = await server('GET', '/api/check/hold')
    return isHold(answer?.hold) ? answer.hold : null
  } catch {
    return null
  }
}

/** Polls for the hold until the returned function is called; after that no request is made and nothing is reported. */
export function pollHold(onHold, intervalMs = 200) {
  let stopped = false
  let timer
  const tick = async () => {
    const hold = await fetchHold()
    if (stopped) return
    if (hold) onHold(hold)
    timer = setTimeout(tick, intervalMs)
  }
  timer = setTimeout(tick, intervalMs)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}

function syncWriteWarning() {
  const form = $('check-form')
  const ticked = form.elements.write.checked
  $('check-product').hidden = !(ticked && productOffered)
  const warning = $('check-write-warning')
  warning.hidden = !warnsBeforeWrite(mockApi, ticked)
  const address = h('code', { id: 'check-write-target' }, apiUrl)
  const variant = warningVariant(form.elements.product.value, productOffered)
  const text = {
    named: [
      h('strong', {}, 'This puts a hold on a real product.'),
      ' The product you named at ',
      address,
      " shows as reserved at the shop's till while the check runs, and is released when it ends.",
    ],
    missing: [
      h('strong', {}, 'Name the product to reserve.'),
      " Against a real API the check reserves only a product you name: one of the shop's own test products at ",
      address,
      ", not a seller's item. It shows as reserved at the shop's till while the check runs.",
    ],
    restart: [h('strong', {}, 'Restart this console to run the reservation checks.'), ` ${CONSOLE_TOO_OLD}`],
  }[variant]
  warning.replaceChildren(h('p', {}, ...text))
}

/** Whether the hold is on another product than the one named. Nothing named, nothing to compare. */
export function heldAnother(hold, namedProduct) {
  return typeof namedProduct === 'string' && namedProduct !== '' && hold.productId !== namedProduct
}

/** Shows a hold in the page: its two lines in code, and what to do with them. */
function showHold(hold, namedProduct) {
  const [reference, product] = holdLines(hold)
  const withCode = (line, value) => {
    const [before, after] = line.split(value)
    return h('p', {}, before, h('code', {}, value), after)
  }
  const mismatch =
    heldAnother(hold, namedProduct)
      ? h('p', { class: 'error' }, `The check held ${hold.productId}, not the product you named. Restart the console so that the page and the tool are the same version.`)
      : null
  fill(
    $('check-hold'),
    withCode(reference, hold.reference),
    withCode(product, hold.productId),
    h('p', {}, 'If the run is stopped, these identify the hold it may have left.'),
    mismatch,
  )
  $('check-hold').hidden = false
}

function clearHold() {
  $('check-hold').replaceChildren()
  $('check-hold').hidden = true
}

async function runCheck(event) {
  event.preventDefault()
  const button = event.target.querySelector('button')
  const results = $('check-results')
  const values = formValues(event.target)
  const body = checkBody(values)
  // Asked before anything is sent: an older console would pick a product itself, and against a real API that is a seller's item.
  const refusal = checkRefusal({ mock: mockApi, write: body.write, product: values.product, productOffered })
  if (refusal) {
    clearHold()
    results.replaceChildren(h('p', { class: 'empty' }, refusal))
    return
  }
  button.disabled = true
  clearHold()
  results.replaceChildren(h('p', { class: 'empty' }, 'Running…'))
  const named = body.productId
  // The run knows its reference and product before it reserves anything; show them as soon as it does.
  const stopPolling = body.write ? pollHold((hold) => showHold(hold, named)) : () => {}
  try {
    const report = await server('POST', '/api/check', body)
    stopPolling()
    if (isHold(report.hold)) showHold(report.hold, named)
    else clearHold()

    const groups = new Map()
    for (const result of report.results) groups.set(result.group, [...(groups.get(result.group) ?? []), result])
    results.replaceChildren(
      ...[...groups].flatMap(([name, steps]) => [
        h('h3', {}, name),
        h('ul', {}, ...steps.map((step) => h('li', { class: step.outcome }, h('span', {}, step.name), step.detail ? h('span', { class: 'detail' }, step.detail) : null))),
      ]),
      h('p', { class: 'verdict' }, `${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped`),
    )
    const firstFailure = report.results.find((result) => result.outcome === 'fail' && result.exchange)
    if (firstFailure) showExchange(firstFailure.exchange)
  } catch (error) {
    results.replaceChildren(h('p', { class: 'empty' }, messageOf(error)))
  } finally {
    stopPolling()
    button.disabled = false
  }
}

// --- Request -----------------------------------------------------------------

const PRODUCT_PARAMETERS = 'scope, status, reserved, since, seller_id, sales_period_id, store_id, product_number, limit, cursor'
const ENDPOINTS = [
  { method: 'GET', path: '/v1/products', does: 'List products', parameters: PRODUCT_PARAMETERS, scope: 'products.read' },
  { method: 'GET', path: '/v1/products/<product-id>', does: 'One product', parameters: '', scope: 'products.read' },
  {
    method: 'POST',
    path: '/v1/reservations',
    does: 'Create a reservation',
    parameters: 'product_id (required), reference, reserved_for, notes, expires_in (seconds)',
    scope: 'reservations.write',
    body: JSON.stringify({ product_id: '<product-id>', reference: 'order-1001', expires_in: 600 }, null, 2),
  },
  { method: 'GET', path: '/v1/reservations/<reservation-id>', does: 'One reservation', parameters: '', scope: 'reservations.write' },
  { method: 'GET', path: '/v1/reservations', does: 'Find reservations', parameters: 'reference, status, product_id, limit', scope: 'reservations.write' },
  { method: 'DELETE', path: '/v1/reservations/<reservation-id>', does: 'Cancel a reservation', parameters: '', scope: 'reservations.write' },
]

function renderEndpoints() {
  $('endpoint-rows').replaceChildren(
    ...ENDPOINTS.map((endpoint) =>
      h(
        'tr',
        {},
        h('td', { class: 'mono keep' }, endpoint.method),
        h('td', { class: 'mono break' }, endpoint.path),
        h('td', {}, endpoint.does),
        h('td', { class: 'muted break' }, endpoint.parameters || '—'),
        h('td', { class: 'mono break' }, endpoint.scope),
        h('td', {}, h('button', { type: 'button', class: 'small', 'aria-label': `Use ${endpoint.method} ${endpoint.path}`, onclick: () => fillRequest(endpoint) }, 'Use')),
      ),
    ),
  )
}

function syncRequestBody() {
  const form = $('request-form')
  form.elements.body.disabled = form.elements.method.value !== 'POST'
}

/** Puts an endpoint into the form. It sends nothing. */
function fillRequest(endpoint) {
  const form = $('request-form')
  form.elements.method.value = endpoint.method
  form.elements.path.value = endpoint.path
  form.elements.body.value = endpoint.body ?? ''
  syncRequestBody()
  form.elements.path.focus()
}

async function sendRequest(event) {
  event.preventDefault()
  const form = $('request-form')
  const result = $('request-result')
  const say = (text, isError) => {
    result.textContent = text
    result.classList.toggle('error', isError)
  }
  const { method, path, body } = form.elements
  const target = path.value.trim()
  if (!target.startsWith('/v1/')) return say('The path must start with /v1/.', true)

  let json
  if (method.value === 'POST' && body.value.trim() !== '') {
    try {
      json = JSON.parse(body.value)
    } catch {
      return say('The body is not valid JSON.', true)
    }
  }

  // The same split the request command makes: the query string travels apart from the path.
  const url = new URL(target, 'http://placeholder')
  const button = form.querySelector('button[type="submit"]')
  button.disabled = true
  say('Sending...', false)
  try {
    const exchange = await api(method.value, url.pathname, { query: Object.fromEntries(url.searchParams), body: json })
    say(`${exchange.response.status || 'No response'}, ${exchange.response.durationMs} ms`, failed(exchange))
  } catch (error) {
    say(error instanceof Error ? error.message : String(error), true)
  } finally {
    button.disabled = false
  }
}

// --- Shell -------------------------------------------------------------------

let reservationsLoaded = false
let siteTitle = ''

// The open view lives in the address fragment (#webhooks), so a reload keeps it,
// it can be bookmarked and Back and Forward move between views. `how` is how the
// address changes: 'push' adds a history entry, 'replace' rewrites the current one.
function showView(name, how = 'push') {
  // The list is fetched the first time the view is opened, then only on request.
  if (name === 'reservations' && !reservationsLoaded) {
    reservationsLoaded = true
    loadReservations()
  }
  for (const view of document.querySelectorAll('.view')) view.hidden = view.id !== `view-${name}`
  for (const button of $('nav').querySelectorAll('button')) {
    if (button.dataset.view === name) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
  }
  const label = $('nav').querySelector(`[data-view="${name}"]`).firstChild.textContent.trim()
  document.title = `${label} · ${siteTitle}`
  if (location.hash !== `#${name}`) window.history[how === 'push' ? 'pushState' : 'replaceState'](null, '', `#${name}`)
}

// The view the address names; Products when it names none.
// The names are plain words, so the fragment is compared as it is, never decoded.
export function viewNamed(hash, names) {
  const name = hash.slice(1)
  return names.includes(name) ? name : 'products'
}

function viewFromAddress() {
  return viewNamed(location.hash, [...$('nav').querySelectorAll('button')].map((button) => button.dataset.view))
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme
  $('theme').textContent = theme === 'dark' ? 'Light theme' : 'Dark theme'
  localStorage.setItem('deux-api-tester.theme', theme)
}

async function start() {
  siteTitle = document.title
  applyTheme(localStorage.getItem('deux-api-tester.theme') ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'))
  $('theme').addEventListener('click', () => applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'))
  $('nav').addEventListener('click', (event) => {
    const view = event.target.closest('button')?.dataset.view
    if (view) showView(view)
  })
  window.addEventListener('hashchange', () => showView(viewFromAddress(), 'replace'))
  showView(viewFromAddress(), 'replace')

  $('product-filters').addEventListener('submit', (event) => {
    event.preventDefault()
    loadFirstPage()
  })
  $('recent').addEventListener('click', () => {
    $('product-filters').elements.since.value = new Date(Date.now() - 60 * 60 * 1000).toISOString().replace(/\.\d+Z$/, 'Z')
    loadFirstPage()
  })
  $('product-next').addEventListener('click', () => loadProducts(nextCursor, shownFilters, [...earlierCursors, shownCursor]))
  $('product-previous').addEventListener('click', () => loadProducts(earlierCursors.at(-1), shownFilters, earlierCursors.slice(0, -1)))
  $('reserve-form').addEventListener('submit', createReservation)
  $('reservation-filters').addEventListener('submit', (event) => {
    event.preventDefault()
    loadReservations()
  })
  $('webhook-clear').addEventListener('click', async () => {
    try {
      await server('DELETE', '/api/webhooks')
    } catch (error) {
      return showNotice(error)
    }
    deliveries.length = 0
    renderWebhooks()
  })
  $('check-form').addEventListener('submit', runCheck)
  $('check-form').elements.write.addEventListener('change', syncWriteWarning)
  $('check-form').elements.product.addEventListener('input', syncWriteWarning)
  syncWriteWarning()
  $('request-form').addEventListener('submit', sendRequest)
  $('request-form').elements.method.addEventListener('change', syncRequestBody)
  renderEndpoints()
  $('webhook-filter').addEventListener('input', (event) => {
    webhookFilter = event.target.value.trim().toLowerCase()
    renderWebhooks()
  })
  syncRequestBody()
  $('history').addEventListener('change', (event) => showExchange(history[Number(event.target.value)]))

  let session
  try {
    session = await server('GET', '/api/session')
  } catch (error) {
    $('session').replaceChildren(h('dd', {}, messageOf(error)))
    return loadFirstPage()
  }
  merchantUrl = session.merchantUrl
  mockApi = session.mock
  apiUrl = session.apiUrl
  productOffered = offersProduct(session)
  if (session.mock) $('check-form').elements.product.placeholder = 'Empty: the check picks one'
  if (productOffered && typeof session.checkProductId === 'string' && session.checkProductId !== '') {
    $('check-form').elements.product.value = session.checkProductId
  }
  syncWriteWarning()
  $('session').replaceChildren(
    h('dt', {}, session.mock ? 'Mock API' : 'API'),
    h('dd', {}, session.apiUrl),
    h('dt', {}, 'Key'),
    h('dd', {}, session.keyLabel),
  )
  await startWebhooks(session)
  await loadFirstPage()
}

// Only a browser starts the page; a module imported elsewhere has no document.
if (typeof document !== 'undefined') start()
