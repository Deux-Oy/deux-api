// Sample products for the mock API: a shop's worth of second-hand clothing,
// dated around today so that "on sale now" and "upcoming" both have content.

import type { Product } from '../types.ts'

export interface StoredProduct extends Product {
  /** Position in the list order, after `updated_at`. */
  sequence: number
}

type Row = [
  period: 'current' | 'upcoming',
  seller: number,
  status: string,
  /** Empty when the seller has not set a price. */
  price: string,
  brand: string,
  type: string,
  size: string,
  color: string,
  condition: string,
  description: string,
]

const ROWS: Row[] = [
  ['current', 35284, 'tagged', '24.00', 'Marimekko', 'Mekko', 'M', 'Sininen', 'Hyvä', 'Unikko-mekko'],
  ['current', 35284, 'tagged', '12.00', 'Nanso', 'Paita', 'S', 'Valkoinen', 'Erinomainen', 'Raitapaita'],
  ['current', 35284, 'confirmed', '45.00', 'Fjällräven', 'Takki', 'L', 'Vihreä', 'Hyvä', 'Kuoritakki'],
  ['current', 35284, 'sold', '8.00', 'Reima', 'Pipo', '52', 'Punainen', 'Hyvä', 'Villapipo'],
  ['current', 41077, 'tagged', '18.50', "Levi's", 'Farkut', '32/32', 'Sininen', 'Tyydyttävä', '501-farkut'],
  ['current', 41077, 'tagged', '30.00', 'Samsøe Samsøe', 'Neule', 'M', 'Harmaa', 'Erinomainen', 'Merinovillaneule'],
  ['current', 41077, 'confirmed', '15.00', 'Vagabond', 'Kengät', '39', 'Musta', 'Hyvä', 'Nahkanilkkurit'],
  ['current', 41077, 'initial', '', '', 'Huivi', '', 'Keltainen', '', 'Silkkihuivi'],
  ['current', 52310, 'tagged', '60.00', 'Acne Studios', 'Takki', 'S', 'Musta', 'Hyvä', 'Villakangastakki'],
  ['upcoming', 52310, 'confirmed', '22.00', 'Arela', 'Neule', 'L', 'Beige', 'Erinomainen', 'Kashmirneule'],
  ['upcoming', 52310, 'confirmed', '9.00', 'Papu', 'Housut', '110', 'Ruskea', 'Hyvä', 'Lasten trikoohousut'],
  ['upcoming', 52310, 'initial', '', '', 'Laukku', '', 'Musta', '', 'Olkalaukku'],
]

export function sampleProducts(now: Date = new Date()): StoredProduct[] {
  const periods = {
    current: { id: 11723, from: day(now, -4), to: day(now, 10) },
    upcoming: { id: 11790, from: day(now, 12), to: day(now, 26) },
  }
  const numberBySeller = new Map<number, number>()

  return ROWS.map(([period, seller, status, price, brand, type, size, color, condition, description], index) => {
    const number = (numberBySeller.get(seller) ?? 0) + 1
    numberBySeller.set(seller, number)
    return {
      sequence: index + 1,
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      product_number: `${String(seller).padStart(6, '0')}-${String(number).padStart(6, '0')}`,
      status,
      price: price || null,
      sale_price: null,
      description,
      brand: brand || null,
      type,
      size: size || null,
      color,
      condition: condition || null,
      note: null,
      reservation: null,
      sales_period: { ...periods[period], ...storeOf(period) },
      seller_id: seller,
      // Staggered, oldest first, so that paging by `updated_at` has an order to follow.
      updated_at: new Date(now.getTime() - (ROWS.length - index) * 3_600_000).toISOString(),
    }
  })
}

/** The upcoming period is in a second store, so that the store filter has something to tell apart. */
function storeOf(period: 'current' | 'upcoming'): { store: string; store_id: number } {
  return period === 'current' ? { store: 'Keskusta', store_id: 1 } : { store: 'Itäkeskus', store_id: 2 }
}

function day(from: Date, offset: number): string {
  return new Date(from.getTime() + offset * 86_400_000).toISOString().slice(0, 10)
}
