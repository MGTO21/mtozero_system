import { createHash } from 'node:crypto';
import { invoiceNumber } from '@/lib/db/sale-math';
import { elobeidStock, elobeidStockPath, isStockMoved } from '@/lib/db/stock-source';
import { adminConfigured, transactDocuments, type TransactionWrite } from '@/lib/social/admin';
import { cleanCustomer, deliveryFeeFor, isOrderId, OrderProblem, type OrderRequest } from '@/lib/store/order-model';
import { fetchCatalog, fetchStoreConfig } from '@/lib/store/server';

/**
 * POST /api/orders — places a website order.
 *
 * Orders used to be written from the visitor's browser over Firestore's
 * long-lived channel. On a weak connection or inside Facebook's in-app browser
 * that channel often stalls: the page gave up after 15 s and told the customer
 * the order failed, while the write sometimes landed later — so some customers
 * left and others tapped again and sent the same order four times.
 *
 * Here it is one plain HTTPS request. The server checks prices and sizes
 * against the live catalog and writes with the service account. The browser
 * chooses the order id, so retrying the same request never makes a copy.
 */

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

// Public checkout throttling: one hashed client-IP bucket, with no raw IP stored.
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const MAX_ORDERS_PER_WINDOW = 10;
const RATE_LIMIT_MESSAGE = 'وصلنا عدد طلبات كبير من نفس الاتصال — انتظر شوية وجرّب تاني.';

export async function POST(req: Request) {
  // Public guest checkout has no authenticated session. Bound the request before
  // parsing JSON so oversized bodies cannot consume unbounded server memory.
  const contentLength = Number(req.headers.get('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > 32 * 1024) {
    return json({ error: 'حجم الطلب كبير — قلّل البيانات وجرّب تاني.' }, 413);
  }
  if (!adminConfigured()) {
    console.error('orders: FIREBASE_SERVICE_ACCOUNT is not set');
    return json({ error: 'الطلبات ما شغالة من الموقع هسع — أرسل طلبك في واتساب.' }, 503);
  }

  let body: Partial<OrderRequest>;
  try {
    body = (await req.json()) as Partial<OrderRequest>;
  } catch {
    return json({ error: 'الطلب ما وصل كامل — جرّب تاني.' }, 400);
  }
  const orderId = body.id;
  if (!isOrderId(orderId)) return json({ error: 'الطلب ما وصل كامل — جرّب تاني.' }, 400);
  if (body.fulfilment !== 'delivery' && body.fulfilment !== 'pickup') {
    return json({ error: 'اختار طريقة استلام صحيحة.' }, 400);
  }
  if (body.branchId !== 'elobeid' && body.branchId !== 'omdurman') return json({ error: 'اختار الفرع قبل تأكيد الطلب.' }, 400);
  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 30) {
    return json({ error: 'عدد الأصناف في الطلب غير صحيح.' }, 400);
  }
  const fulfilment = body.fulfilment;
  const forwardedFor = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const clientIp = forwardedFor || req.headers.get('x-real-ip')?.trim() || 'unknown';
  const rateKey = createHash('sha256').update(clientIp).digest('hex');
  const rateLimitPath = `websiteOrderRateLimits/${rateKey}`;

  try {
    const [config, catalog] = await Promise.all([fetchStoreConfig(), fetchCatalog(true)]);
    if (!config.acceptingOrders) throw new OrderProblem('الطلبات متوقفة مؤقتاً — تواصل معانا واتساب.');
    if (fulfilment === 'pickup' && !config.pickupEnabled) throw new OrderProblem('الاستلام من المحل متوقف هسع — اختار التوصيل.');
    const branchId = body.branchId;
    const grouped = new Map<string, number>();
    for (const line of body.items) {
      if (!line || typeof line.productId !== 'string' || typeof line.size !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(line.productId.trim()) || line.size.trim().length < 1 || line.size.trim().length > 12 || !Number.isSafeInteger(line.qty) || line.qty < 1 || line.qty > 20) throw new OrderProblem('بيانات صنف في السلة غير صحيحة.');
      const key = JSON.stringify([line.productId.trim(), line.size.trim()]);
      const qty = (grouped.get(key) ?? 0) + line.qty;
      if (qty > 20) throw new OrderProblem('الكمية المطلوبة من نفس المقاس أكبر من الحد المسموح.');
      grouped.set(key, qty);
    }
    const lines = [...grouped.entries()].map(([key, qty]) => { const [productId, size] = JSON.parse(key) as [string, string]; return { productId, size, qty }; });
    const catalogById = new Map(catalog.map((item) => [item.id, item]));
    // El Obeid may hold stock on the product or in inventory: read both, decide inside.
    const inventoryPaths = [...new Set(lines.flatMap((line) => branchId === 'elobeid'
      ? [`products/${line.productId}`, elobeidStockPath(line.productId)]
      : [`inventory/${branchId}__${line.productId}`]))];
    const productPaths = [...new Set(lines.map((line) => `branchProducts/${branchId}__${line.productId}`))];
    const orderPath = `orders/${orderId}`, reservationPath = `websiteReservations/${orderId}`;
    const customer = cleanCustomer(body.customer ?? {}, fulfilment);
    const expiresAtMs = Date.now() + 30 * 60 * 1000;
    const saved = await transactDocuments<{ existing?: Record<string, unknown>; order?: Record<string, unknown> }>([orderPath, reservationPath, rateLimitPath, ...inventoryPaths, ...productPaths], (docs) => {
      const existing = docs.get(orderPath)?.data;
      if (existing) return { result: { existing }, writes: [] };

      const now = Date.now();
      const windowStartMs = Math.floor(now / RATE_LIMIT_WINDOW_MS) * RATE_LIMIT_WINDOW_MS;
      const previousLimit = docs.get(rateLimitPath)?.data;
      const previousCount = Number(previousLimit?.windowStartMs) === windowStartMs
        ? Math.max(0, Math.floor(Number(previousLimit?.count ?? 0)))
        : 0;
      if (previousCount >= MAX_ORDERS_PER_WINDOW) {
        throw new OrderProblem(RATE_LIMIT_MESSAGE);
      }

      const priced = lines.map((line) => {
        const product = catalogById.get(line.productId);
        const commercial = docs.get(`branchProducts/${branchId}__${line.productId}`)?.data;
        const central = branchId === 'elobeid' ? docs.get(`products/${line.productId}`)?.data : undefined;
        const inventory = branchId === 'elobeid'
          ? elobeidStock(central, docs.get(elobeidStockPath(line.productId))?.data)
          : docs.get(`inventory/${branchId}__${line.productId}`)?.data;
        const validCommercial = commercial && commercial.branchId === branchId && commercial.isAvailable !== false;
        const legacyElObeidPrice = branchId === 'elobeid' ? Number(central?.sellPrice ?? product?.price) : NaN;
        if (!product || (!validCommercial && branchId !== 'elobeid') || (commercial && commercial.isAvailable === false) || !inventory || (branchId !== 'elobeid' && inventory.branchId !== branchId)) throw new OrderProblem('المنتج غير متوفر في الفرع المختار حالياً.');
        const size = (Array.isArray(inventory.sizes) ? inventory.sizes : []).find((row) => row && typeof row === 'object' && (row as Record<string, unknown>).size === line.size) as Record<string, unknown> | undefined;
        const physical = Math.max(0, Math.floor(Number(size?.qty ?? 0)));
        const reservedMap = (inventory.reservedBySize && typeof inventory.reservedBySize === 'object' ? inventory.reservedBySize : {}) as Record<string, number>;
        const reserved = Math.max(0, Math.floor(Number(reservedMap[line.size] ?? 0)));
        if (!size || physical - reserved < line.qty) throw new OrderProblem(`${product.name}: مقاس ${line.size} ما متوفر بالكمية المطلوبة في الفرع المختار.`);
        const price = commercial && commercial.branchId === branchId && commercial.isAvailable !== false ? Number(commercial.sellPrice) : legacyElObeidPrice;
        if (!Number.isFinite(price) || price <= 0) throw new OrderProblem('سعر المنتج في الفرع غير مضبوط.');
        return { ...line, name: product.name, price };
      });
      const subtotal = priced.reduce((sum, line) => sum + line.price * line.qty, 0);
      const deliveryFee = deliveryFeeFor(config, subtotal, fulfilment);
      const order = { branchId, number: invoiceNumber(orderId), status: 'new', items: priced, subtotal, deliveryFee, total: subtotal + deliveryFee,
        promoCode: typeof body.promoCode === 'string' ? body.promoCode.trim().toUpperCase().slice(0, 40) : '', fulfilment, customer,
        reservationExpiresAtMs: expiresAtMs, reservationStatus: 'active' };
      const writes: TransactionWrite[] = [{
        path: rateLimitPath,
        data: { windowStartMs, count: previousCount + 1, updatedAt: new Date() },
        ...(previousLimit ? { updateMask: ['windowStartMs', 'count', 'updatedAt'] } : { createOnly: true }),
      }, ...[...new Set(priced.map((line) => line.productId))].map((productId) => {
        const path = branchId !== 'elobeid' ? `inventory/${branchId}__${productId}`
          : isStockMoved(docs.get(`products/${productId}`)?.data) ? elobeidStockPath(productId) : `products/${productId}`;
        const current = docs.get(path)?.data ?? {};
        const reservedBySize = { ...((current.reservedBySize as Record<string, number> | undefined) ?? {}) };
        for (const line of priced.filter((x) => x.productId === productId)) reservedBySize[line.size] = Number(reservedBySize[line.size] ?? 0) + line.qty;
        return { path, data: { reservedBySize, updatedAt: new Date() }, updateMask: ['reservedBySize', 'updatedAt'] };
      })];
      writes.push({ path: orderPath, data: { ...order, createdAt: new Date() }, createOnly: true });
      writes.push({ path: reservationPath, data: { orderId, branchId, status: 'active', expiresAtMs,
        lines: priced.map(({ productId, size, qty }) => ({ productId, size, qty })), createdAt: new Date() }, createOnly: true });
      return { result: { order }, writes };
    });
    if ('existing' in saved) return json({ id: orderId, ...saved.existing, createdAtMs: Date.now() }, 200);
    return json({ id: orderId, ...saved.order, createdAtMs: Date.now() }, 201);
  } catch (err) {
    if (err instanceof OrderProblem) return json({ error: err.message }, err.message === RATE_LIMIT_MESSAGE ? 429 : 422);
    console.error('orders: failed to place', orderId, err);
    return json({ error: 'حصلت مشكلة في السيرفر وما اتحفظ الطلب.' }, 502);
  }
}
