import { elobeidStockPath, isStockMoved } from '@/lib/db/stock-source';
import { adminConfigured, queryAdminDocuments, transactDocuments, type TransactionWrite } from '@/lib/social/admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return json({ error: 'Unauthorized' }, 401);
  if (!adminConfigured()) return json({ error: 'Reservation cleanup is not configured.' }, 503);
  // Query by status, not by date: finished reservations keep their old date and
  // would otherwise fill the batch forever and starve the ones still holding stock.
  const active = await queryAdminDocuments('websiteReservations', 'status', 'EQUAL', 'active', 1000);
  let released = 0, deferred = 0;
  for (const row of active) {
    if (row.data.status !== 'active' || typeof row.data.branchId !== 'string' || !Array.isArray(row.data.lines)) continue;
    const branchId = row.data.branchId;
    const lines = row.data.lines.filter((line): line is { productId: string; size: string; qty: number } => !!line && typeof line === 'object' && typeof (line as Record<string, unknown>).productId === 'string' && typeof (line as Record<string, unknown>).size === 'string' && Number.isSafeInteger((line as Record<string, unknown>).qty) && Number((line as Record<string, unknown>).qty) > 0);
    const productIds = [...new Set(lines.map((line) => line.productId))];
    const inventoryPaths = productIds.flatMap((id) => branchId === 'elobeid'
      ? [`products/${id}`, elobeidStockPath(id)]
      : [`inventory/${branchId}__${id}`]);
    const reservationPath = `websiteReservations/${row.id}`, orderPath = `orders/${row.id}`;
    const outcome = await transactDocuments([reservationPath, orderPath, ...inventoryPaths], (docs) => {
      const reservation = docs.get(reservationPath)?.data, order = docs.get(orderPath)?.data;
      if (!reservation || reservation.status !== 'active') return { result: 'noop' as const, writes: [] };
      const cancelled = order?.status === 'cancelled';
      // Not due yet, unless the branch cancelled the order.
      if (!cancelled && Number(reservation.expiresAtMs) > Date.now()) return { result: 'noop' as const, writes: [] };
      // The branch accepted the order: keep its stock until it is delivered or cancelled.
      if (order?.status === 'confirmed' || order?.status === 'out') return { result: 'noop' as const, writes: [] };
      // A delivered order may still be queued on an offline device. Its sale transaction
      // consumes the reservation when sync reaches Firestore; never release it here.
      if (order?.status === 'delivered') return { result: 'deferred' as const, writes: [{ path: reservationPath, data: { expiresAtMs: Date.now() + 15 * 60 * 1000, updatedAt: new Date() }, updateMask: ['expiresAtMs', 'updatedAt'] }] };
      const writes: TransactionWrite[] = productIds.flatMap((productId) => {
        // The hold lives wherever the stock lives now (migration carries it over).
        const path = branchId !== 'elobeid' ? `inventory/${branchId}__${productId}`
          : isStockMoved(docs.get(`products/${productId}`)?.data) ? elobeidStockPath(productId) : `products/${productId}`;
        const current = docs.get(path)?.data;
        if (!current) return [];
        const reservedBySize = { ...((current.reservedBySize as Record<string, number> | undefined) ?? {}) };
        for (const line of lines.filter((item) => item.productId === productId)) {
          reservedBySize[line.size] = Math.max(0, Number(reservedBySize[line.size] ?? 0) - line.qty);
          if (reservedBySize[line.size] === 0) delete reservedBySize[line.size];
        }
        return [{ path, data: { reservedBySize, updatedAt: new Date() }, updateMask: ['reservedBySize', 'updatedAt'] }];
      });
      writes.push({ path: reservationPath, data: { status: 'expired', updatedAt: new Date() }, updateMask: ['status', 'updatedAt'] });
      if (order) writes.push({ path: orderPath, data: { reservationStatus: 'expired', updatedAt: new Date() }, updateMask: ['reservationStatus', 'updatedAt'] });
      return { result: 'released' as const, writes };
    });
    if (outcome === 'released') released++;
    if (outcome === 'deferred') deferred++;
  }
  return json({ scanned: active.length, released, deferred });
}
