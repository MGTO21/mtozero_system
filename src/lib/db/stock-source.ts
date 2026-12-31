/**
 * Where El Obeid's stock lives. A product still on the legacy model keeps
 * `sizes` / `reservedBySize` on products/{id}. Once it is migrated the product
 * carries `stockMoved: true` and inventory/elobeid__{id} is the only source;
 * the arrays left on the product are a frozen snapshot, never read or written.
 *
 * Every writer must decide from the product document read in the SAME
 * transaction. Pure module: used by the browser and by server routes.
 */
export const elobeidStockPath = (productId: string) => `inventory/elobeid__${productId}`;

export const isStockMoved = (product: Record<string, unknown> | null | undefined) => product?.stockMoved === true;

/** The document that holds the sellable stock: the product itself, or its El Obeid inventory. */
export function elobeidStock(
  product: Record<string, unknown> | null | undefined,
  inventory: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!product) return null;
  return isStockMoved(product) ? inventory ?? null : product;
}
