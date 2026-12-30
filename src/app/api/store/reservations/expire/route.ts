import { adminConfigured, queryAdminDocuments, transactDocuments, type TransactionWrite } from '@/lib/social/admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return json({ error: 'Unauthorized' }, 401);
  if (!adminConfigured()) return json({ error: 'Reservation cleanup is not configured.' }, 503);
  const expired = await queryAdminDocuments('websiteReservations', 'expiresAtMs', 'LESS_THAN_OR_EQUAL', Date.now(), 100);
  let released = 0, deferred = 0;
  for (const row of expired) {
    if (row.data.status !== 'active' || typeof row.data.branchId !== 'string' || !Array.isArray(row.data.lines)) continue;
    const branchId = row.data.branchId;
    const lines = row.data.lines.filter((line): line is { productId: string; size: string; qty: number } => !!line && typeof line === 'object' && typeof (line as Record<string, unknown>).productId === 'string' && typeof (line as Record<string, unknown>).size === 'string' && Number.isSafeInteger((line as Record<string, unknown>).qty) && Number((line as Record<string, unknown>).qty) > 0);
    const inventoryPaths = [...new Set(lines.map((line) => branchId === 'elobeid' ? `products/${line.productId}` : `inventory/${branchId}__${line.productId}`))];
    const reservationPath = `websiteReservations/${row.id}`, orderPath = `orders/${row.id}`;
    const outcome = await transactDocuments([reservationPath, orderPath, ...inventoryPaths], (docs) => {
      const reservation = docs.get(reservationPath)?.data, order = docs.get(orderPath)?.data;
      if (!reservation || reservation.status !== 'active') return { result: 'noop' as const, writes: [] };
      // A delivered order may still be queued on an offline device. Its sale transaction
      // consumes the reservation when sync reaches Firestore; never release it here.
      if (order?.status === 'delivered') return { result: 'deferred' as const, writes: [{ path: reservationPath, data: { expiresAtMs: Date.now() + 15 * 60 * 1000, updatedAt: new Date() }, updateMask: ['expiresAtMs', 'updatedAt'] }] };
      const writes: TransactionWrite[] = inventoryPaths.flatMap((path) => {
        const current = docs.get(path)?.data;
        if (!current) return [];
        const productId = branchId === 'elobeid' ? path.slice('products/'.length) : path.slice(`inventory/${branchId}__`.length);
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
  return json({ scanned: expired.length, released, deferred });
}
