export interface Product {
  id: string;
  name: string;
  price_cents: number;
  stock: number;
}

export interface ReservationItem {
  product_id: string;
  quantity: number;
}

export interface ReserveRequest {
  items: ReservationItem[];
}

export interface ReserveResponse {
  reservation_id: string;
  status: 'reserved' | 'conflict';
  message?: string;
}

export interface ReleaseRequest {
  reservation_id: string;
}

export interface ReleaseResponse {
  reservation_id: string;
  status: 'released';
}

/** POST /inventory/confirm: the order is paid, the reservation is settled (stock stays out). */
export interface ConfirmRequest {
  reservation_id: string;
}

export interface ConfirmResponse {
  reservation_id: string;
  status: 'confirmed';
}

/** A reservation held in memory until it is confirmed, released or expired. */
export interface Reservation {
  items: ReservationItem[];
  created_at: number; // epoch ms
}

export interface ErrorResponse {
  error: string;
  message: string;
  status_code: number;
}

/** What a route function returns: the HTTP status and the JSON body to send. */
export interface RouteResult<T> {
  status: number;
  body: T | ErrorResponse;
  /** Machine-readable reason of a refusal (invalid_body, product_not_found...), copied into the trace. */
  reason?: string;
}
