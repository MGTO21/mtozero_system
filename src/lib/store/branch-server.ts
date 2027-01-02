import { adminConfigured, queryAdminDocuments, readDocument } from '@/lib/social/admin';
import { fetchCatalog } from '@/lib/store/server';
import { elobeidStock, isStockMoved } from '@/lib/db/stock-source';
import type { CatalogItem } from '@/lib/types';

/** Node-only: uses the service account, so edge routes must never import this. */

/** Branch-aware price and available sizes for one public product page. */
export async function fetchBranchProduct(productId: string, branchId: 'elobeid' | 'omdurman'): Promise<{ price: number; sizes: CatalogItem['sizes'] } | null> {
  if (!adminConfigured() || !/^[A-Za-z0-9_-]{1,64}$/.test(productId)) return null;
  const [commercial, own] = await Promise.all([
    readDocument('branchProducts', `${branchId}__${productId}`),
    readDocument(branchId === 'elobeid' ? 'products' : 'inventory', branchId === 'elobeid' ? productId : `${branchId}__${productId}`),
  ]);
  const inventory = branchId === 'elobeid'
    ? elobeidStock(own, isStockMoved(own) ? await readDocument('inventory', `elobeid__${productId}`) : null)
    : own;
  if (!inventory || commercial?.isAvailable === false || (commercial && commercial.branchId !== branchId)) return null;
  if (branchId !== 'elobeid' && (!commercial || commercial.branchId !== branchId || inventory.branchId !== branchId)) return null;
  const price = Number(commercial?.sellPrice ?? (branchId === 'elobeid' ? own?.sellPrice : NaN));
  if (!Number.isFinite(price) || price <= 0) return null;
  const reserved = (inventory.reservedBySize && typeof inventory.reservedBySize === 'object' ? inventory.reservedBySize : {}) as Record<string, number>;
  const sizes = (Array.isArray(inventory.sizes) ? inventory.sizes : []).map((raw) => {
    const size = raw as Record<string, unknown>;
    const available = Math.max(0, Math.floor(Number(size.qty ?? 0)) - Math.max(0, Math.floor(Number(reserved[String(size.size)] ?? 0))));
    return { size: String(size.size ?? ''), state: available <= 0 ? 'out' as const : available === 1 ? 'last' as const : 'in' as const };
  });
  return { price, sizes };
}

/**
 * The catalogue as one branch sells it: its price, its sizes minus website
 * holds. Reads whole collections once instead of one document per product.
 */
export async function loadBranchCatalog(branchId: 'elobeid' | 'omdurman'): Promise<CatalogItem[]> {
  const elobeid = branchId === 'elobeid';
  const [catalog, commercialRows, inventoryRows, productRows] = await Promise.all([
    fetchCatalog(true),
    queryAdminDocuments('branchProducts', 'branchId', 'EQUAL', branchId, 1000),
    queryAdminDocuments('inventory', 'branchId', 'EQUAL', branchId, 1000),
    elobeid ? queryAdminDocuments('products', 'isArchived', 'EQUAL', false, 1000) : Promise.resolve([]),
  ]);
  const commercials = new Map(commercialRows.map((row) => [String(row.data.productId), row.data]));
  const inventories = new Map(inventoryRows.map((row) => [String(row.data.productId), row.data]));
  const products = new Map(productRows.map((row) => [row.id, row.data]));

  return catalog.flatMap((item) => {
    const commercial = commercials.get(item.id);
    const central = products.get(item.id);
    const inventory = elobeid ? elobeidStock(central, inventories.get(item.id)) : inventories.get(item.id);
    if (!inventory || commercial?.isAvailable === false || (!elobeid && !commercial)) return [];
    // El Obeid's list price stays on the product even after its stock moves.
    const price = Number(commercial?.sellPrice ?? central?.sellPrice ?? item.price);
    if (!Number.isFinite(price) || price <= 0) return [];
    const reserved = (inventory.reservedBySize && typeof inventory.reservedBySize === 'object' ? inventory.reservedBySize : {}) as Record<string, number>;
    const sizes = (Array.isArray(inventory.sizes) ? inventory.sizes : []).map((raw) => {
      const row = raw as Record<string, unknown>;
      const qty = Math.max(0, Math.floor(Number(row.qty ?? 0)) - Math.max(0, Math.floor(Number(reserved[String(row.size)] ?? 0))));
      return { size: String(row.size ?? ''), state: qty <= 0 ? 'out' as const : qty === 1 ? 'last' as const : 'in' as const };
    });
    // Listed for another branch only: nothing to show this branch's customers.
    if (sizes.length === 0) return [];
    return [{ ...item, price, compareAtPrice: price < item.compareAtPrice ? item.compareAtPrice : 0, sizes }];
  });
}
