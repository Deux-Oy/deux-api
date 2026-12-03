// The shapes the Deux public API sends and accepts, version 1.

/** A product's place in the sales process. Only `confirmed` and `tagged` products can be reserved. */
export type ProductStatus = 'initial' | 'confirmed' | 'tagged' | 'sold'

export type ReservationStatus = 'active' | 'cancelled' | 'expired' | 'fulfilled'

export interface Product {
  /** Stable identifier (a UUID). Use this, not `product_number`, to refer to the product. */
  id: string
  /** The number printed on the price tag. For display. */
  product_number: string
  // `(string & {})` keeps autocomplete for the known values while accepting any value the API may add.
  status: ProductStatus | (string & {})
  /** Decimal string in euros, for example "12.00". */
  price: string | null
  sale_price: string | null
  description: string | null
  brand: string | null
  type: string | null
  size: string | null
  color: string | null
  condition: string | null
  note: string | null
  /** The active reservation, or null. */
  reservation: ProductReservationSummary | null
  sales_period: {
    id: number
    /** First and last day on sale, as YYYY-MM-DD. */
    from: string | null
    to: string | null
    store: string | null
    /** The id of the store named in `store`; null when `store` is null. */
    store_id: number | null
  } | null
  seller_id: number | null
  /** ISO 8601, UTC. */
  updated_at: string
}

export interface ProductReservationSummary {
  id: number
  status: ReservationStatus
  reserved_for: string | null
  reserved_at: string | null
  expires_at: string | null
  reference: string | null
}

export interface Reservation {
  id: number
  status: ReservationStatus
  /** The reserved product's id. */
  product_id: string
  /** Your own identifier for the reservation, for example an order number. */
  reference: string | null
  reserved_for: string | null
  notes: string | null
  reserved_at: string | null
  /** Null means the reservation holds until it is cancelled or the product is sold. */
  expires_at: string | null
  cancelled_at: string | null
}

export interface Page<T> {
  data: T[]
  pagination: {
    next_cursor: string | null
    has_more: boolean
  }
}

export interface ApiErrorBody {
  error: {
    /** Machine-readable, for example "not_found" or "rate_limited". */
    code: string
    message: string
    status: number
  }
}

export type ProductScope = 'current_unsold' | 'current_all' | 'upcoming'

export interface ListProductsParams {
  /**
   * Which products to list. Default `current_unsold`: products on sale today that are not sold.
   * Unless `status` is given, only `tagged` products (those with a price tag, in the shop) are listed.
   */
  scope?: ProductScope
  /**
   * One status, or several separated by commas. Without it, `current_unsold` lists tagged products only;
   * with it, the statuses asked for (sold products stay excluded under that scope).
   */
  status?: string
  /** true: only reserved products. false: only unreserved ones. */
  reserved?: boolean
  /** Only products changed after this moment (ISO 8601). */
  since?: string
  /** Only this seller's products: the `seller_id` of a product. A positive integer. */
  seller_id?: number
  /** Only the products of this sales period: the `sales_period.id` of a product. A positive integer. */
  sales_period_id?: number
  /** Only products whose sales period is in this store: the `sales_period.store_id` of a product. A positive integer. */
  store_id?: number
  /**
   * The number on the price tag, six digits, a hyphen, six digits: `003037-006208`. Finds the one product with
   * that number. The scope still applies, so a sold product is found by number only with `scope: 'current_all'`.
   */
  product_number?: string
  /** 1 to 200. Default 50. */
  limit?: number
  /** `pagination.next_cursor` of the previous page. */
  cursor?: string
}

export interface CreateReservationInput {
  product_id: string
  reference?: string
  reserved_for?: string
  notes?: string
  /** Seconds until the reservation lapses on its own. At most 48 hours. Omit for no expiry. */
  expires_in?: number
}

export interface ListReservationsParams {
  reference?: string
  status?: ReservationStatus
  product_id?: string
  limit?: number
}

export type WebhookEventName =
  | 'product.created'
  | 'product.updated'
  | 'product.price_changed'
  | 'product.status_changed'
  | 'reservation.created'
  | 'reservation.cancelled'
  | 'reservation.expired'
  | 'reservation.fulfilled'
  | 'reservation.reinstated'
  | 'ping'

/** The JSON body of a webhook delivery. */
export interface WebhookEvent {
  /** Identifies the event. The same event sent to two endpoints has the same id. */
  id: string
  // The API may add event names; `(string & {})` keeps autocomplete for the known ones.
  event: WebhookEventName | (string & {})
  created_at: string
  data: {
    product?: Product
    reservation?: Reservation
    /** For product events: what changed, as `{ field: { from, to } }`. */
    changes?: Record<string, { from: unknown; to: unknown }>
  }
}
