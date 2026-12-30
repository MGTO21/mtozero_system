import { adminConfigured, queryAdminDocuments, transactDocuments } from '@/lib/social/admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return json({ error: 'Unauthorized' }, 401);
  if (!adminConfigured()) return json({ error: 'Reservation cleanup is not configured.' }, 503);
  const expired = await queryAdminDocuments('websiteReservations', 'expiresAtMs', 'LESS_THAN_OR_EQUAL', Date.now(), 100);
  let released = 0, consumed = 0, review = 0;
  for (const row of expired) {
    if (row.data.status !== 'active' || typeof row.data.branchId !== 'string' || !Array.isArray(row.data.lines)) continue;
    const branchId = row.data.branchId;
    const lines = row.data.lines.filter((line): line is { productId: string; size: string; qty: number } => !!line && typeof line === 'object' && typeof (line as Record<string, unknown>).productId === 'string' && typeof (line as Record<string, unknown>).size === 'string' && Number.isSafeInteger((line as Record<string, unknown>).qty) && Number((line as Record<string, unknown>).qty) > 0);
    const inventoryPaths = [...new Set(lines.map((line) => `inventory/${branchId}__${line.productId}`))];
    const reservationPath = `websiteReservations/${row.id}`, orderPath = `orders/${row.id}`;
    const outcome = await transactDocuments([reservationPath, orderPath, ...inventoryPaths], (docs) => {
      const reservation = docs.get(reservationPath)?.data, order = docs.get(orderPath)?.data;
      if (!reservation || reservation.status !== 'active') return { result: 'noop' as const, writes: [] };
      const delivered = order?.status === 'delivered';
      let invalidDeliveredStock = false;
      const writes = inventoryPaths.flatMap((path) => {
        const current = docs.get(path)?.data;
        if (!current) { if (delivered) invalidDeliveredStock = true; return []; }
        const productId = path.slice(`inventory/${branchId}__`.length);
        const reservedBySize = { ...((current.reservedBySize as Record<string, number> | undefined) ?? {}) };
        const sizes = (Array.isArray(current.sizes) ? current.sizes : []).map((raw) => {
          if (!raw || typeof raw !== 'object') return raw;
          const size = raw as Record<string, unknown>;
          const matching = lines.filter((line) => line.productId === productId && line.size === size.size);
          if (!matching.length) return raw;
          let qty = Math.max(0, Math.floor(Number(size.qty ?? 0)));
          let lots = Array.isArray(size.lots) ? size.lots.map((lot) => ({ ...(lot as Record<string, unknown>) })) : [];
          for (const line of matching) {
            reservedBySize[line.size] = Math.max(0, Number(reservedBySize[line.size] ?? 0) - line.qty);
            if (delivered) {
              if (qty < line.qty || lots.reduce((sum, lot) => sum + Math.max(0, Number(lot.qty ?? 0)), 0) < line.qty) { invalidDeliveredStock = true; continue; }
              let remaining = line.qty;
              lots = lots.map((lot) => {
                const available = Math.max(0, Math.floor(Number(lot.qty ?? 0)));
                const take = Math.min(available, remaining);
                remaining -= take;
                return { ...lot, qty: available - take };
              }).filter((lot) => Number(lot.qty) > 0);
              qty -= line.qty;
            }
          }
          if (reservedBySize[String(size.size)] === 0) delete reservedBySize[String(size.size)];
          return { ...size, qty, lots };
        });
        return [{ path, data: { ...current, sizes, reservedBySize, updatedAt: new Date() } }];
      });
      if (invalidDeliveredStock) return { result: 'review' as const, writes: [] };
      writes.push({ path: reservationPath, data: { ...reservation, status: delivered ? 'consumed' : 'expired', updatedAt: new Date() } });
      if (order) writes.push({ path: orderPath, data: { ...order, reservationStatus: delivered ? 'consumed' : 'expired', updatedAt: new Date() } });
      return { result: delivered ? 'consumed' as const : 'released' as const, writes };
    });
    if (outcome === 'released') released++;
    if (outcome === 'consumed') consumed++;
    if (outcome === 'review') review++;
  }
  return json({ scanned: expired.length, released, consumed, needsReview: review });
}
