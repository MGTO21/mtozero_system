import { adminConfigured, readDocument } from '@/lib/social/admin';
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
