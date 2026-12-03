import { Product, RouteResult } from '../types';
import { products } from '../models/catalog';
import { logDebug } from '../midlewares/logger';

/**
 * Returns the product list with current stock levels.
 */
export function getProducts(): RouteResult<Product[]> {
  // DEBUG, not INFO (peer review of B, dimension 3): C calls GET /products on every
  // checkout, so this line was high volume with no diagnostic value. The access log
  // ("HTTP request completed") still records every call with its duration.
  logDebug('Products listed', {
    route: '/products',
    status_code: 200,
    products_count: products.length,
    out_of_stock_count: products.filter((p) => p.stock === 0).length,
  });
  // Return copies so callers cannot mutate the store.
  return { status: 200, body: products.map((p) => ({ ...p })) };
}
