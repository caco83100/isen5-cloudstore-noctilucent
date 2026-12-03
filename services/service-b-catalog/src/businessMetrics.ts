import { metrics } from '@opentelemetry/api';
import { products, reservations } from './models/catalog';

// ==========================================
// Business metrics (peer review of B, dimension 1 & 4)
// ==========================================
// "No stock level per product and no count of active reservations: stock depletion
// and the growth of reservations are not visible anywhere."
// Labels stay bounded: 5 products, 4 events -> no cardinality explosion.

const meter = metrics.getMeter('service-b-catalog');
const STARTED_AT = Date.now();

/** Stock left per product (catalog_stock_units{product_id}). */
meter
  .createObservableGauge('catalog_stock_units', { description: 'Units in stock per product' })
  .addCallback((result) => {
    for (const p of products) result.observe(p.stock, { product_id: p.id });
  });

/** Reservations still open (neither confirmed, released nor expired). */
meter
  .createObservableGauge('inventory_reservations_active', { description: 'Reservations currently held (not yet confirmed, released or expired)' })
  .addCallback((result) => result.observe(reservations.size));

/** Start time: a restart changes it -> changes(process_start_time_seconds[1h]) counts restarts (same metric as service C). */
meter
  .createObservableGauge('process_start_time_seconds', { description: 'Start time of the process since unix epoch in seconds' })
  .addCallback((result) => result.observe(STARTED_AT / 1000));

export type ReservationEvent = 'reserved' | 'confirmed' | 'released' | 'expired';

/** Lifecycle of reservations (inventory_reservation_events_total{event}). */
const reservationEvents = meter.createCounter('inventory_reservation_events', {
  description: 'Reservation lifecycle events: reserved | confirmed | released | expired',
});
// Series created at 0 on start-up, otherwise rate()/increase() miss the first event.
for (const event of ['reserved', 'confirmed', 'released', 'expired'] as ReservationEvent[]) {
  reservationEvents.add(0, { event });
}

export function countReservationEvent(event: ReservationEvent, count = 1): void {
  reservationEvents.add(count, { event });
}
