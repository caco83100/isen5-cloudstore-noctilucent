import { ConfirmRequest, ConfirmResponse, RouteResult } from '../types';
import { reservations, totalUnits } from '../models/catalog';
import { logInfo, logWarn } from '../midlewares/logger';
import { countReservationEvent } from '../businessMetrics';

const ROUTE = '/inventory/confirm';

/**
 * Settles a reservation once the order is paid (last step of C's saga).
 * The stock stays out (it is sold) and the reservation is deleted.
 * Peer review of B, dimension 4: before this route, successful checkouts were never
 * settled, so the reservations map grew forever (~10 MB/hour at 10 orders/s).
 */
export function confirmInventory(body: ConfirmRequest): RouteResult<ConfirmResponse> {
  if (typeof body?.reservation_id !== 'string' || body.reservation_id === '') {
    logWarn('Confirm rejected: missing reservation_id', { route: ROUTE, status_code: 400, reason: 'invalid_body' });
    return {
      status: 400,
      reason: 'invalid_body',
      body: { error: 'Bad Request', message: 'Body must contain a "reservation_id" string', status_code: 400 },
    };
  }

  const { reservation_id } = body;
  const reservation = reservations.get(reservation_id);
  if (!reservation) {
    // Already confirmed, released or expired: the stock must not be touched twice.
    logWarn('Confirm rejected: reservation not found', {
      route: ROUTE,
      status_code: 404,
      reason: 'reservation_not_found',
      reservation_id,
    });
    return {
      status: 404,
      reason: 'reservation_not_found',
      body: {
        error: 'Not Found',
        message: `Reservation ${reservation_id} does not exist or was already confirmed, released or expired`,
        status_code: 404,
      },
    };
  }

  reservations.delete(reservation_id);
  countReservationEvent('confirmed');
  logInfo('Reservation confirmed', {
    route: ROUTE,
    status_code: 200,
    reservation_id,
    items_count: reservation.items.length,
    units: totalUnits(reservation.items),
    held_ms: Date.now() - reservation.created_at,
  });

  return { status: 200, body: { reservation_id, status: 'confirmed' } };
}
