'use client';

import {
  collection,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { useEffect, useMemo, useRef, useState } from 'react';
import { db, isFirebaseConfigured } from '@/lib/firebase';
import { useAuth } from '@/components/providers/AuthProvider';
import { whatsappNumber } from '@/lib/format';
import { useLiveQuery } from '@/lib/hooks/useFirestore';
import { submitSale } from '@/lib/offline/operations';
import { settle } from '@/lib/offline/write';
import {
  DEFAULT_STORE,
  ORDER_STATUS_LABEL,
  type BranchId,
  type CatalogItem,
  type OrderItem,
  type OrderStatus,
  type Product,
  type StoreConfig,
  type StoreOrder,
  type StoreSizeState,
} from '@/lib/types';
import { makeThumbnail } from '@/lib/image';
import { hashString, mapCatalog, mapStoreConfig, safeHref } from '@/lib/store/model';
import { AppError, COL } from './collections';
import { logActivity } from './activity';
import { totalStock, useServerProducts } from './products';

export { hashString, mapCatalog, mapStoreConfig };
import { invoiceNumber } from './sale-math';

/* ---------- the public catalog ---------- */

/** Pieces at or below this read as "last pieces" to customers. */
const LAST_PIECES = 2;

function sizeState(qty: number): StoreSizeState {
  if (qty <= 0) return 'out';
  if (qty <= LAST_PIECES) return 'last';
  return 'in';
}

/**
 * What the public may know about a product. Built from the private record and
 * nothing else: no cost, supplier, lots, SKU or exact quantities ever leave
 * this function.
 */
export function toCatalog(p: Product): Omit<CatalogItem, 'id'> {
  const hasPicture = Boolean(p.thumbData || p.imageUrl);
  return {
    name: p.name,
    ...(p.brand ? { brand: p.brand } : {}),
    category: p.category,
    price: p.sellPrice,
    sizes: p.sizes.map((s) => ({ size: s.size, state: sizeState(s.qty) })),
    ...(p.description ? { description: p.description } : {}),
    imageUrl: p.imageUrl ?? null,
    thumbHash: p.thumbData ? hashString(p.thumbData) : '',
    listed: !p.isArchived && p.onStore !== false && hasPicture && p.sellPrice > 0 && (totalStock(p) > 0 || p.branchOffered === true),
    createdAtMs: p.createdAt?.toMillis?.() ?? 0,
    lastSoldAtMs: p.lastSoldAt?.toMillis?.() ?? 0,
    compareAtPrice: p.compareAtPrice && p.compareAtPrice > p.sellPrice ? p.compareAtPrice : 0,
    featured: p.featured === true,
    badge: (p.storeBadge ?? '').trim().slice(0, 18),
    gallery: (p.gallery ?? []).map((g) => ({ id: g.id, hash: g.hash })),
    hdHash: p.hdHash ?? '',
    // Only written when set, so adding the flag did not rewrite every catalog document.
    ...(p.socialExclude ? { socialExclude: true } : {}),
    // Shown on the store but every size sold: the product page stays up (marked
    // out of stock, with «نبّهني») instead of turning into a 404 that loses its
    // place in Google until the next delivery.
    ...(!p.isArchived && p.onStore !== false && hasPicture && p.sellPrice > 0 && totalStock(p) <= 0 && !p.branchOffered ? { soldOut: true } : {}),
  };
}

function sameCatalog(a: Omit<CatalogItem, 'id'>, b: CatalogItem): boolean {
  const { id: _id, ...rest } = b;
  void _id;
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(rest));
}

function normalize(item: Omit<CatalogItem, 'id'>) {
  return {
    name: item.name,
    brand: item.brand ?? '',
    category: item.category,
    price: item.price,
    sizes: item.sizes,
    description: item.description ?? '',
    imageUrl: item.imageUrl ?? null,
    thumbHash: item.thumbHash,
    listed: item.listed,
    createdAtMs: item.createdAtMs,
    lastSoldAtMs: item.lastSoldAtMs,
    compareAtPrice: item.compareAtPrice,
    featured: item.featured,
    badge: item.badge,
    gallery: item.gallery,
    hdHash: item.hdHash,
    socialExclude: item.socialExclude === true,
    soldOut: item.soldOut === true,
  };
}

/**
 * Keeps the public catalog in step with the stock, from any signed-in device.
 *
 * The store reads a public copy of each product because the real record holds
 * cost prices. There are no server functions on the free plan, so the copy is
 * maintained here: whenever a staff device has the app open, it compares the
 * products with the published catalog and writes only what differs. Every sale,
 * delivery and price edit shows on the website within seconds, and an idle day
 * costs no writes at all. It only acts on data confirmed by the server, never on
 * the offline cache, so a stale phone cannot publish stale stock.
 */
/**
 * Guards against the publisher rewriting the same documents in a loop.
 *
 * On 2026-10-15 something made a staff device rewrite unchanged catalog
 * documents every few seconds: ~19,000 writes in 90 minutes, the whole free
 * daily quota, after which every save in the shop silently failed until the
 * quota reset. Two guards, whatever the cause:
 *   - a document is never written twice with the same content from a device
 *     (the server copy not matching after a write is reported, not retried);
 *   - more than PUBLISH_BUDGET writes in an hour stops the publisher for this
 *     session and leaves one entry in the activity log naming the fields that
 *     would not match, so the cause can be found.
 */
const PUBLISH_BUDGET = 400;
const lastWritten = new Map<string, string>();
const recentWrites: number[] = [];
let halted = false;
let reported = false;

function mismatchedFields(a: Omit<CatalogItem, 'id'>, b: CatalogItem): string[] {
  const na = normalize(a) as Record<string, unknown>;
  const { id: _id, ...rest } = b;
  void _id;
  const nb = normalize(rest) as Record<string, unknown>;
  return Object.keys(na).filter((k) => JSON.stringify(na[k]) !== JSON.stringify(nb[k]));
}

export function useCatalogPublisher(enabled: boolean, actor?: { uid: string; name: string }) {
  const products = useServerProducts();
  const catalog = useLiveQuery<CatalogItem>(
    () => (enabled ? collection(db(), COL.catalog) : null),
    [enabled],
    mapCatalog,
  );
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!enabled || halted || products.loading || catalog.loading) return;
    if (products.fromCache || catalog.fromCache || products.error || catalog.error) return;

    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const published = new Map(catalog.data.map((c) => [c.id, c]));
      const batch = writeBatch(db());
      let writes = 0;
      const repeats: string[] = [];

      for (const product of products.data) {
        if (product.stockUnknown) continue;
        const next = toCatalog(product);
        const current = published.get(product.id);
        // Never-listed products that still cannot be listed need no document.
        if (!current && !next.listed) continue;
        if (current && sameCatalog(next, current)) {
          lastWritten.delete(product.id);
          continue;
        }
        const json = JSON.stringify(normalize(next));
        if (lastWritten.get(product.id) === json) {
          // Already written exactly this; the server copy still reads different.
          if (current) repeats.push(`${product.name}: ${mismatchedFields(next, current).join('، ')}`);
          continue;
        }
        lastWritten.set(product.id, json);
        batch.set(doc(db(), COL.catalog, product.id), next);
        writes++;
        if (product.thumbData && next.thumbHash !== current?.thumbHash) {
          batch.set(doc(db(), COL.catalogThumbs, product.id), { data: product.thumbData });
          writes++;
        }
        if (writes >= 400) break; // under Firestore's batch limit; the rest goes next round
      }

      const now = Date.now();
      while (recentWrites.length && now - recentWrites[0]! > 3_600_000) recentWrites.shift();
      if (recentWrites.length + writes > PUBLISH_BUDGET) {
        halted = true;
        console.warn('[catalog] publisher stopped: write budget exceeded', repeats);
        if (actor && !reported) {
          reported = true;
          void logActivity(actor, 'sync_conflict', `توقف نشر الكتالوج تلقائياً — كتابات أكتر من المسموح في الساعة. ${repeats.slice(0, 5).join(' | ')}`);
        }
        return;
      }
      if (repeats.length && actor && !reported) {
        reported = true;
        console.warn('[catalog] documents that do not match after writing', repeats);
        void logActivity(actor, 'sync_conflict', `الكتالوج: منتجات ما بتتطابق بعد النشر — ${repeats.slice(0, 5).join(' | ')}`);
      }
      if (writes > 0) {
        for (let i = 0; i < writes; i++) recentWrites.push(now);
        void batch.commit().catch(() => undefined);
      }
    }, 2500);

    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [enabled, actor, products.data, products.loading, products.fromCache, products.error, catalog.data, catalog.loading, catalog.fromCache, catalog.error]);
}

/* ---------- the shop logo, in public ---------- */

/**
 * The logo the owner uploaded for invoices lives in settings, which only staff
 * can read. The website, search engines and link previews need it too, so the
 * owner's device keeps a public copy in storefront/logo — the same "publish
 * from a signed-in device" approach as the catalog, with no server functions.
 */
let logoWrittenFor: string | null = null;

export function useLogoPublisher(enabled: boolean, logoData: string | null, settingsLoading: boolean) {
  useEffect(() => {
    if (!enabled || settingsLoading || !isFirebaseConfigured) return;
    const ref = doc(db(), COL.storefront, 'logo');
    const unsubscribe = onSnapshot(
      ref,
      { includeMetadataChanges: true },
      (snap) => {
        // Only compare against what the server holds, never the offline cache.
        if (snap.metadata.fromCache) return;
        const want = logoData ? hashString(logoData) : '';
        const have = snap.exists() ? String(snap.data().hash ?? '') : '';
        if (want === have) return;
        // Once per logo per session: never a write loop if the server copy lags.
        if (logoWrittenFor === want) return;
        logoWrittenFor = want;
        void setDoc(ref, { data: logoData ?? '', hash: want, updatedAt: serverTimestamp() }).catch(() => undefined);
      },
      () => undefined,
    );
    return unsubscribe;
  }, [enabled, logoData, settingsLoading]);
}

/** The public logo for screens anyone can open (login, customer card…). */
export function useShopLogo(): string | null {
  const [logo, setLogo] = useState<string | null>(null);
  useEffect(() => {
    if (!isFirebaseConfigured) return;
    return onSnapshot(
      doc(db(), COL.storefront, 'logo'),
      (snap) => setLogo(snap.exists() && snap.data().data ? String(snap.data().data) : null),
      () => undefined,
    );
  }, []);
  return logo;
}

/* ---------- store settings ---------- */

export function useStoreConfig(): { config: StoreConfig; loading: boolean } {
  const [config, setConfig] = useState<StoreConfig>(DEFAULT_STORE);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    if (!isFirebaseConfigured) {
      setLoading(false);
      return;
    }
    return onSnapshot(
      doc(db(), COL.storefront, 'config'),
      (snap) => {
        setConfig(mapStoreConfig(snap.exists() ? snap.data() : undefined));
        setLoading(false);
      },
      () => setLoading(false),
    );
  }, []);
  return { config, loading };
}

export async function saveStoreConfig(config: StoreConfig, actor: { uid: string; name: string }): Promise<void> {
  const phone = whatsappNumber(config.whatsapp);
  if (!phone) throw new AppError('رقم واتساب المتجر مطلوب — الطلبات بتجي عليهو.');
  if (config.deliveryFee < 0 || config.freeDeliveryOver < 0) throw new AppError('الأرقام لا تكون سالبة.');
  for (const b of config.banners) {
    if (!b.imageHash) throw new AppError('في بانر بدون صورة — أضف صورة أو احذفه.');
  }
  // Round-trip through the mapper so only known fields, in sane sizes, are stored.
  const clean = mapStoreConfig({
    ...config,
    whatsapp: phone,
    announcements: config.announcements.map((a) => a.trim()).filter(Boolean),
    banners: config.banners.map((b) => ({ ...b, href: safeHref(b.href) })),
  });
  await settle(setDoc(doc(db(), COL.storefront, 'config'), { ...clean, updatedAt: serverTimestamp() }));
  await logActivity(actor, 'edited_settings', 'حدّث واجهة المتجر الإلكتروني');
}

/** Wide, sharp enough for a full-width phone banner, small enough for one document. */
const BANNER_IMAGE = { maxDim: 1600, maxBytes: 260 * 1024 };

/**
 * Stores a banner picture. Pictures live in their own storefront/banner_{id}
 * document — publicly readable like the rest of storefront, and kept out of the
 * config document so the settings stay small. Returns the hash for the URL.
 */
export async function saveBannerImage(bannerId: string, file: File): Promise<string> {
  const { dataUrl } = await makeThumbnail(file, BANNER_IMAGE);
  await settle(setDoc(doc(db(), COL.storefront, `banner_${bannerId}`), { data: dataUrl, updatedAt: serverTimestamp() }));
  return hashString(dataUrl);
}

/** Empties a removed banner's picture document so it stops taking space. */
export async function clearBannerImage(bannerId: string): Promise<void> {
  await settle(setDoc(doc(db(), COL.storefront, `banner_${bannerId}`), { data: '' }));
}

/** Delivery charge for a basket, by the store's rule. */
export { deliveryFeeFor } from '@/lib/store/order-model';

/* ---------- orders ---------- */

export function mapOrder(id: string, raw: Record<string, unknown>): StoreOrder {
  const customer = (raw.customer ?? {}) as Record<string, unknown>;
  return {
    id,
    branchId: (raw.branchId as BranchId) ?? 'elobeid',
    number: String(raw.number ?? invoiceNumber(id)),
    status: (raw.status as OrderStatus) ?? 'new',
    items: Array.isArray(raw.items) ? (raw.items as OrderItem[]) : [],
    subtotal: Number(raw.subtotal ?? 0),
    deliveryFee: Number(raw.deliveryFee ?? 0),
    total: Number(raw.total ?? 0),
    promoCode: String(raw.promoCode ?? ''),
    fulfilment: raw.fulfilment === 'pickup' ? 'pickup' : 'delivery',
    customer: {
      name: String(customer.name ?? ''),
      phone: String(customer.phone ?? ''),
      area: String(customer.area ?? ''),
      address: String(customer.address ?? ''),
      notes: String(customer.notes ?? ''),
    },
    createdAt: (raw.createdAt as Timestamp) ?? null,
    statusAt: (raw.statusAt as Timestamp) ?? null,
    handledByName: (raw.handledByName as string) || undefined,
    saleId: (raw.saleId as string) || undefined,
    cancelReason: (raw.cancelReason as string) || undefined,
  };
}

// The website side (placing orders, the WhatsApp text) lives in lib/store/order-client,
// free of the Firebase SDK. Re-exported here for the staff screens.
export { OrderNotSentError, orderWhatsappText, placeOrder, type OrderInput } from "@/lib/store/order-client";

/** One order, live — the customer's tracking page and the staff detail sheet. */
export function useOrder(id: string | null): { order: StoreOrder | null; loading: boolean } {
  const [order, setOrder] = useState<StoreOrder | null>(null);
  const [loading, setLoading] = useState(Boolean(id));
  useEffect(() => {
    if (!id || !isFirebaseConfigured) {
      setLoading(false);
      return;
    }
    return onSnapshot(
      doc(db(), COL.orders, id),
      (snap) => {
        setOrder(snap.exists() ? mapOrder(snap.id, snap.data()) : null);
        setLoading(false);
      },
      () => setLoading(false),
    );
  }, [id]);
  return { order, loading };
}

export function useOrders(branchId: BranchId | null) {
  const state = useLiveQuery<StoreOrder>(
    () => query(
      collection(db(), COL.orders),
      ...(branchId && branchId !== 'elobeid' ? [where('branchId', '==', branchId)] : []),
      orderBy('createdAt', 'desc'),
      limit(300),
    ),
    [branchId],
    mapOrder,
  );
  // The El Obeid query is unfiltered so old orders without branchId still load.
  const data = useMemo(
    () => (branchId === 'elobeid' ? state.data.filter((o) => (o.branchId ?? 'elobeid') === 'elobeid') : state.data),
    [branchId, state.data],
  );
  return { ...state, data };
}

/** New orders waiting for someone — scoped to the signed-in employee's branch. */
export function useNewOrderCount(): number {
  const { profile, isOwner } = useAuth();
  const scopedBranch = profile && !isOwner && profile.branchId !== 'elobeid' ? profile.branchId : null;
  const state = useLiveQuery<StoreOrder>(
    () => profile
      ? query(collection(db(), COL.orders), ...(scopedBranch ? [where('branchId', '==', scopedBranch)] : []), where('status', '==', 'new'))
      : null,
    [profile?.uid, isOwner, scopedBranch],
    mapOrder,
  );
  return useMemo(() => state.data.length, [state.data]);
}

/** The same count with its loading state — the order alert waits for the first real number. */
export function useNewOrderState(): { count: number; loading: boolean } {
  const { profile, isOwner } = useAuth();
  const scopedBranch = profile && !isOwner && profile.branchId !== 'elobeid' ? profile.branchId : null;
  const state = useLiveQuery<StoreOrder>(
    () => profile
      ? query(collection(db(), COL.orders), ...(scopedBranch ? [where('branchId', '==', scopedBranch)] : []), where('status', '==', 'new'))
      : null,
    [profile?.uid, isOwner, scopedBranch],
    mapOrder,
  );
  return { count: state.data.length, loading: state.loading };
}

export async function setOrderStatus(
  order: StoreOrder,
  status: OrderStatus,
  actor: { uid: string; name: string },
  extra: { cancelReason?: string; saleId?: string } = {},
): Promise<void> {
  await settle(
    updateDoc(doc(db(), COL.orders, order.id), {
      status,
      statusAt: serverTimestamp(),
      handledByName: actor.name,
      ...(extra.cancelReason ? { cancelReason: extra.cancelReason } : {}),
      ...(extra.saleId ? { saleId: extra.saleId } : {}),
    }),
  );
  await logActivity(
    actor,
    'store_order',
    `الطلب ${order.number} — ${order.customer.name}: ${ORDER_STATUS_LABEL[status]}` +
      (extra.cancelReason ? ` (${extra.cancelReason})` : ''),
  );
}

/**
 * Hands an order over: records the sale through the normal sale path — stock
 * leaves in the same transaction, the customer joins the customer list — then
 * marks the order delivered with the sale it became. Works offline like any
 * sale; the order is marked once the sale is recorded or queued.
 */
export async function deliverOrder(
  order: StoreOrder,
  products: Product[],
  payment: { status: 'paid' | 'debt'; referralReward: number },
  actor: { uid: string; name: string; branchId: BranchId },
  isOwner = false,
): Promise<{ saleId: string; queued: boolean }> {
  if (!isOwner && actor.branchId !== order.branchId) throw new AppError('الطلب تابع لفرع مختلف. افتح الطلب من حساب الفرع المسؤول عنه.');
  const saleActor = { ...actor, branchId: order.branchId };
  const cart = order.items.map((item) => {
    const product = products.find((p) => p.id === item.productId);
    if (!product) throw new AppError(`المنتج "${item.name}" ما موجود في المخزون.`);
    return { product, size: item.size, qty: item.qty, sellPrice: item.price };
  });

  const result = await submitSale(
    {
      cart,
      customerName: order.customer.name,
      customerPhone: order.customer.phone,
      referredByCode: '',
      creditUsed: 0,
      promoCode: order.promoCode,
      // The transaction re-checks the code; the screen does not pre-compute it here.
      promoDiscount: 0,
      paymentStatus: payment.status,
      amountPaid: 0,
      channel: 'website',
      note: `طلب الموقع ${order.number}${order.deliveryFee > 0 ? ` — رسوم توصيل ${order.deliveryFee} ج` : ''}`,
      referralReward: payment.referralReward,
      reservationId: order.id,
    },
    saleActor,
  );

  await setOrderStatus(order, 'delivered', actor, { saleId: result.id });
  return { saleId: result.id, queued: result.queued };
}
