import { elobeidStock, isStockMoved } from '@/lib/db/stock-source';
import { adminConfigured, queryAdminDocuments, readDocument } from '@/lib/social/admin';
import { fetchCatalog } from '@/lib/store/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const branchId = new URL(req.url).searchParams.get('branchId');
  if (branchId !== 'elobeid' && branchId !== 'omdurman') return Response.json({ error: 'فرع غير صحيح.' }, { status: 400 });
  if (!adminConfigured()) return Response.json({ error: 'الكتالوج غير متاح حالياً.' }, { status: 503 });
  try {
    const catalog = await fetchCatalog(true);
    const [products, inventories] = await Promise.all([queryAdminDocuments('branchProducts', 'branchId', 'EQUAL', branchId, 500), branchId === 'elobeid' ? Promise.all(catalog.map(async (item) => {
      const central = await readDocument('products', item.id);
      const stock = elobeidStock(central, isStockMoved(central) ? await readDocument('inventory', `elobeid__${item.id}`) : null);
      // The El Obeid price stays on the product even after its stock moves.
      const data: Record<string, unknown> = stock ? { ...stock, sellPrice: central?.sellPrice } : {};
      return { id: item.id, data };
    })) : queryAdminDocuments('inventory', 'branchId', 'EQUAL', branchId, 500)]);
    const productMap = new Map(products.map((row) => [row.data.productId, row.data]));
    const inventoryMap = new Map(inventories.map((row) => [branchId === 'elobeid' ? row.id : row.data.productId, row.data]));
    const items = catalog.flatMap((item) => {
      const commercial = productMap.get(item.id), inventory = inventoryMap.get(item.id);
      const effectiveCommercial = commercial ?? (branchId === 'elobeid' ? inventory : undefined);
      if (!effectiveCommercial || effectiveCommercial.isAvailable === false || !inventory) return [];
      const reserved = (inventory.reservedBySize && typeof inventory.reservedBySize === 'object' ? inventory.reservedBySize : {}) as Record<string, number>;
      const price = Number(effectiveCommercial.sellPrice ?? item.price);
      if (!Number.isFinite(price) || price <= 0) return [];
      const sizes = (Array.isArray(inventory.sizes) ? inventory.sizes : []).map((raw) => {
        const stock = raw as Record<string, unknown>;
        const qty = Math.max(0, Math.floor(Number(stock.qty ?? 0)) - Math.max(0, Math.floor(Number(reserved[String(stock.size)] ?? 0))));
        return { size: String(stock.size ?? ''), state: qty <= 0 ? 'out' : qty === 1 ? 'last' : 'in' };
      });
      return [{ id: item.id, price, sizes }];
    });
    return Response.json({ branchId, items }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (error) {
    console.error('branch catalog failed', error);
    return Response.json({ error: 'تعذر تحميل أسعار ومخزون الفرع.' }, { status: 502 });
  }
}
