import { ReleaseRequest, ReleaseResponse, RouteResult } from '../types';
import { reservations, restock, totalUnits } from '../models/catalog';
import { logInfo, logWarn } from '../midlewares/logger';
import { countReservationEvent } from '../businessMetrics';

const ROUTE = '/inventory/release';

/**
 * Releases a previous reservation: puts its items back in stock
 * and deletes the reservation so it cannot be released twice.
 */
export function releaseInventory(body: ReleaseRequest): RouteResult<ReleaseResponse> {
  if (typeof body?.reservation_id !== 'string' || body.reservation_id === '') {
    logWarn('Release rejected: missing reservation_id', { route: ROUTE, status_code: 400, reason: 'invalid_body' });
    return {
      status: 400,
      reason: 'invalid_body',
      body: { error: 'Bad Request', message: 'Body must contain a "reservation_id" string', status_code: 400 },
    };
  }

  const { reservation_id } = body;
  const reservation = reservations.get(reservation_id);
  if (!reservation) {
    logWarn('Release rejected: reservation not found', {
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

  restock(reservation.items);
  reservations.delete(reservation_id);
  countReservationEvent('released');
  logInfo('Stock released', {
    route: ROUTE,
    status_code: 200,
    reservation_id,
    items_count: reservation.items.length,
    units: totalUnits(reservation.items),
  });

  return { status: 200, body: { reservation_id, status: 'released' } };
}
