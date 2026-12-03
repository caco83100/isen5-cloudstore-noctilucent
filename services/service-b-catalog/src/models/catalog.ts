import { Product, Reservation, ReservationItem } from '../types';

/**
 * In-memory mock data store for the catalog.
 * Data is reset every time the service restarts.
 */
export const products: Product[] = [
  // Large stock so continuous load-generator traffic does not empty it
  // (peak ~10 orders/s x 2 units: > 1 hour before running out)
  { id: 'p-001', name: 'Mechanical Keyboard', price_cents: 8999, stock: 100000 },
  { id: 'p-002', name: 'Wireless Mouse', price_cents: 3499, stock: 100000 },
  { id: 'p-003', name: '27" Monitor', price_cents: 24999, stock: 100000 },
  { id: 'p-004', name: 'USB-C Hub', price_cents: 2999, stock: 100000 },
  // Intentionally out of stock: used by the "Out-of-Stock (409)" scenario
  { id: 'p-005', name: 'Noise Cancelling Headphones', price_cents: 19999, stock: 0 },
];

/**
 * Active reservations: reservation_id -> items held out of stock.
 * A reservation ends in exactly one way:
 *   - confirmed (POST /inventory/confirm, the order is paid: the stock stays out),
 *   - released  (POST /inventory/release, saga compensation: the stock comes back),
 *   - expired   (nobody confirmed nor released it within RESERVATION_TTL_MS: the stock comes back).
 * Before the peer review, successful checkouts were never settled: the map grew forever.
 */
export const reservations = new Map<string, Reservation>();

/** How long a reservation may stay open. C's whole saga takes a few seconds (2 s timeout per call). */
export const RESERVATION_TTL_MS = Number(process.env.RESERVATION_TTL_MS) > 0 ? Number(process.env.RESERVATION_TTL_MS) : 120_000;

export function findProduct(id: string): Product | undefined {
  return products.find((p) => p.id === id);
}

/** Puts the items of a reservation back in stock. */
export function restock(items: ReservationItem[]): void {
  for (const item of items) {
    const product = findProduct(item.product_id);
    if (product) {
      product.stock += item.quantity;
    }
  }
}

/** Removes and returns the reservations older than the TTL (the caller restocks and reports them). */
export function takeExpiredReservations(now: number): Array<{ reservation_id: string; reservation: Reservation }> {
  const expired: Array<{ reservation_id: string; reservation: Reservation }> = [];
  for (const [reservation_id, reservation] of reservations) {
    if (now - reservation.created_at >= RESERVATION_TTL_MS) {
      expired.push({ reservation_id, reservation });
      reservations.delete(reservation_id);
    }
  }
  return expired;
}

export const totalUnits = (items: ReservationItem[]): number => items.reduce((sum, i) => sum + i.quantity, 0);
