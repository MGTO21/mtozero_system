'use client';

import {
  collection,
  doc,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  type Timestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import { useMemo } from 'react';
import { db } from '@/lib/firebase';
import { cloudinaryEnabled, uploadFullImage } from '@/lib/cloudinary';
import { makeThumbnail } from '@/lib/image';
import { hashString, mapGallery } from '@/lib/store/model';
import { MAX_GALLERY, type Product, type ProductPhoto, type SizeInput, type SizeStock } from '@/lib/types';
import { useLiveQuery } from '@/lib/hooks/useFirestore';
import { useOutbox } from '@/lib/offline/outbox';
import { applyPendingToProducts } from '@/lib/offline/overlay';
import { probablyOnline, settle, withTimeout } from '@/lib/offline/write';
import { useAuth } from '@/components/providers/AuthProvider';
import { elobeidStockPath, isStockMoved } from './stock-source';
import { AppError, COL } from './collections';
import { logActivity } from './activity';
import { applyManualQty, reconcileSize } from './sale-math';

// The lot arithmetic lives in sale-math.ts so the offline overlay can share it;
// it is re-exported here because this is where stock code has always looked.
export { applyManualQty, reconcileSize, sizeAverageCost } from './sale-math';

/**
 * Turns a stored product document's `sizes` into guaranteed lot form.
 *
 * Products created before lot tracking carry a bare `qty` with no `lots`. Passing
 * such a row straight to `reconcileSize` rebuilds `qty` from an empty lot list and
 * so silently deletes the stock. Every path that reads `sizes` out of Firestore and
 * writes them back — selling, returning, receiving a shipment, a stock-take — must
 * come through here first, including for the sizes it is not touching, because the
 * whole array is rewritten on every update.
 */
export function normalizeStoredSizes(raw: Record<string, unknown>): SizeStock[] {
  const sizes = Array.isArray(raw.sizes) ? (raw.sizes as SizeStock[]) : [];
  const fallbackCost = Math.max(0, Number(raw.costPrice ?? 0));
  const createdMillis = (raw.createdAt as Timestamp)?.toMillis?.() ?? 0;

  return sizes
    .filter((s) => s && typeof s.size === 'string')
    .map((s) => {
      const qty = Math.max(0, Math.floor(Number(s.qty ?? 0)));
      // No lots recorded: treat the whole on-hand count as one unattributed batch
      // so the stock survives the round trip and stays sellable.
      const lots =
        Array.isArray(s.lots) && s.lots.length > 0
          ? s.lots
          : qty > 0
            ? [{ shipmentId: null, qty, costPrice: fallbackCost, receivedAt: createdMillis }]
            : [];
      return reconcileSize({ size: String(s.size), qty, lots });
    });
}

/**
 * Receiving, stock-takes and quantity edits append to a product rather than
 * creating a document of their own, so they cannot use "does the record exist"
 * to detect a repeat. Instead each product remembers the last few operation ids
 * applied to it. A replay from the offline queue that finds its id here has
 * already landed and is skipped — without this, a retry after a lost
 * acknowledgement would add the same delivery twice.
 */
const APPLIED_LIMIT = 40;

export function wasApplied(raw: Record<string, unknown>, opId: string): boolean {
  return Array.isArray(raw.appliedOps) && (raw.appliedOps as unknown[]).includes(opId);
}

export function markApplied(raw: Record<string, unknown>, opId: string): string[] {
  const previous = Array.isArray(raw.appliedOps) ? (raw.appliedOps as string[]) : [];
  return [...previous.filter((id) => id !== opId), opId].slice(-APPLIED_LIMIT);
}

/** Atomically mutate one product and persist a permanent replay receipt. */
export async function applyStockOperation(
  opId: string,
  productId: string,
  operationType: 'shipment_receive' | 'stock_adjust' | 'stock_count',
  actorUid: string,
  mutate: (data: Record<string, unknown>) => Record<string, unknown>,
): Promise<boolean> {
  const receiptId = encodeURIComponent(productId) + '__' + encodeURIComponent(opId);
  return runTransaction(db(), async (tx) => {
    const receiptRef = doc(db(), COL.stockOperationReceipts, receiptId);
    const productRef = doc(db(), COL.products, productId);
    const receipt = await tx.get(receiptRef);
    const product = await tx.get(productRef);
    if (!product.exists()) throw new AppError('المنتج غير موجود.');
    const moved = isStockMoved(product.data());
    const inventoryRef = doc(db(), elobeidStockPath(productId));
    const inventory = moved ? await tx.get(inventoryRef) : null;
    if (inventory && !inventory.exists()) throw new AppError('مخزون الأبيض لهذا المنتج غير موجود.');
    if (receipt.exists()) return false;
    const data = (inventory ?? product).data()!;
    const receiptData = {
      ...(moved ? { branchId: 'elobeid' } : {}),
      productId, opId, operationType, createdBy: actorUid, createdAt: serverTimestamp(),
    };
    if (wasApplied(data, opId)) {
      tx.set(receiptRef, receiptData);
      return false;
    }
    // The product's cost stays the fallback for stock that predates lots.
    const changed = mutate({ ...product.data(), ...data });
    const reservedBySize = (data.reservedBySize && typeof data.reservedBySize === 'object'
      ? data.reservedBySize : {}) as Record<string, number>;
    const nextSizes = Array.isArray(changed.sizes) ? changed.sizes as SizeStock[] : [];
    for (const [size, reservedRaw] of Object.entries(reservedBySize)) {
      const reserved = Math.max(0, Number(reservedRaw ?? 0));
      const physical = nextSizes.find((row) => row.size === size)?.qty ?? 0;
      if (physical < reserved) throw new AppError('لا يمكن خفض مخزون مقاس عليه حجوزات طلبات إلكترونية.');
    }
    tx.update(moved ? inventoryRef : productRef, {
      ...changed,
      // Receipts for moved stock are checked against the inventory document.
      ...(moved ? { appliedOps: markApplied(data, opId) } : {}),
      updatedAt: serverTimestamp(),
    });
    tx.set(receiptRef, receiptData);
    return true;
  });
}

export function mapProduct(id: string, raw: Record<string, unknown>): Product {
  const fallbackCost = Number(raw.costPrice ?? 0);

  return {
    id,
    name: String(raw.name ?? ''),
    category: typeof raw.category === 'string' && raw.category ? raw.category : 'shoes',
    brand: (raw.brand as string) || undefined,
    costPrice: fallbackCost,
    sellPrice: Number(raw.sellPrice ?? 0),
    sizes: normalizeStoredSizes(raw),
    thumbData: (raw.thumbData as string) || undefined,
    imageUrl: (raw.imageUrl as string) || undefined,
    imagePublicId: (raw.imagePublicId as string) || undefined,
    sku: (raw.sku as string) || undefined,
    supplier: (raw.supplier as string) || undefined,
    lowStockThreshold: Number(raw.lowStockThreshold ?? 2),
    createdAt: (raw.createdAt as Timestamp) ?? null,
    updatedAt: (raw.updatedAt as Timestamp) ?? null,
    isArchived: raw.isArchived === true,
    lastSoldAt: (raw.lastSoldAt as Timestamp) ?? null,
    description: (raw.description as string) || undefined,
    onStore: raw.onStore !== false,
    compareAtPrice: Number(raw.compareAtPrice ?? 0) || undefined,
    featured: raw.featured === true,
    storeBadge: (raw.storeBadge as string) || undefined,
    socialExclude: raw.socialExclude === true,
    ...(raw.branchOffered === true ? { branchOffered: true } : {}),
    ...(typeof raw.intakeBranch === 'string' ? { intakeBranch: raw.intakeBranch } : {}),
    gallery: mapGallery(raw.gallery),
    hdHash: (raw.hdHash as string) || undefined,
    // A moved product's own `sizes` are a stale snapshot; never show them.
    ...(isStockMoved(raw) ? { stockMoved: true, stockUnknown: true, sizes: [] } : {}),
  };
}

/** Puts each moved product's live El Obeid stock back on it, so screens read one shape. */
export function withElobeidStock(
  products: Product[],
  rows: { productId: string; sizes: SizeStock[] }[],
): Product[] {
  const stock = new Map(rows.map((row) => [row.productId, row.sizes]));
  return products.map((p) => {
    const sizes = p.stockMoved ? stock.get(p.id) : undefined;
    return sizes ? { ...p, sizes, stockUnknown: false } : p;
  });
}

function useStoredProducts() {
  const { profile, isOwner } = useAuth();
  const branchId = profile?.branchId ?? 'elobeid';
  // Owners keep the central El Obeid view; employees load only their branch's
  // inventory so the product list never displays another branch's quantities.
  const elobeid = !!profile && (isOwner || branchId === 'elobeid');
  const scopedBranch = !!profile && !isOwner ? branchId : null;
  const stockBranch = elobeid ? 'elobeid' : scopedBranch;
  const products = useLiveQuery<Product>(
    () => query(collection(db(), COL.products), orderBy('name')),
    [],
    mapProduct,
  );
  const stock = useLiveQuery<{ productId: string; sizes: SizeStock[] }>(
    () => (stockBranch ? query(collection(db(), COL.inventory), where('branchId', '==', stockBranch)) : null),
    [stockBranch],
    (_id, raw) => ({ productId: String(raw.productId ?? ''), sizes: normalizeStoredSizes(raw) }),
  );
  const data = useMemo(() => {
    if (elobeid) return withElobeidStock(products.data, stock.data);
    if (!scopedBranch) return products.data;
    const byProduct = new Map(stock.data.map((row) => [row.productId, row.sizes]));
    return products.data.map((product) => ({
      ...product,
      sizes: byProduct.get(product.id) ?? [],
      stockUnknown: false,
    }));
  }, [products.data, stock.data, elobeid, scopedBranch]);
  // El Obeid only needs the new collection once a product has moved. Other
  // branches always use their own inventory collection as the live stock source.
  const needsStock = Boolean(scopedBranch) || (elobeid && products.data.some((p) => p.stockMoved));
  return {
    ...products,
    data,
    loading: products.loading || (needsStock && stock.loading),
    fromCache: products.fromCache || (needsStock && stock.fromCache),
    error: products.error ?? (needsStock ? stock.error : null),
  };
}

/**
 * The catalogue of a single shop is small (hundreds of rows at most), so we keep
 * the whole collection live in memory. Search, size filtering and the low-stock
 * scan then run instantly and keep working with no connection.
 *
 * Stock shown here already accounts for work queued on this device and not yet
 * sent — a size sold offline reads as sold, so the same last piece cannot be
 * sold twice from one phone while the network is down.
 */
export function useProducts() {
  const state = useStoredProducts();
  const outbox = useOutbox();
  const { profile, isOwner } = useAuth();
  // Apply only queued work of the branch whose stock these rows carry.
  const stockBranch = isOwner ? 'elobeid' : profile?.branchId ?? 'elobeid';
  const data = useMemo(
    () => applyPendingToProducts(state.data, outbox.filter((e) => (e.branchId ?? 'elobeid') === stockBranch)),
    [state.data, outbox, stockBranch],
  );
  return { ...state, data };
}

/** The server's view only, for code that must not count queued work twice. */
export function useServerProducts() {
  return useStoredProducts();
}

export function totalStock(p: Product): number {
  return p.sizes.reduce((sum, s) => sum + s.qty, 0);
}

export function availableSizes(p: Product): SizeStock[] {
  return p.sizes.filter((s) => s.qty > 0);
}

/** Size rows at or below the alert threshold — including the ones already at zero. */
export function lowSizes(p: Product): SizeStock[] {
  return p.sizes.filter((s) => s.qty <= p.lowStockThreshold);
}

export interface ProductInput {
  name: string;
  category: Product['category'];
  brand?: string;
  costPrice: number;
  sellPrice: number;
  sizes: SizeInput[];
  sku?: string;
  supplier?: string;
  lowStockThreshold: number;
  /** Shipment the opening stock came from; only used when creating. */
  shipmentId?: string | null;
  /** Shown on the online store's product page. */
  description?: string;
  /** Listed on the online store (still needs stock and a picture). */
  onStore?: boolean;
  /** Price before the discount on the store; 0 = not on sale. */
  compareAtPrice?: number;
  featured?: boolean;
  storeBadge?: string;
  socialExclude?: boolean;
  /**
   * Extra store pictures, in order. `data` is set on pictures picked in this
   * edit (already compressed); kept ones carry only id and hash.
   */
  gallery?: GalleryInput[];
  /** Ids of pictures that were on the product and were removed in this edit. */
  galleryRemoved?: string[];
}

export interface GalleryInput {
  id: string;
  hash: string;
  data?: string;
}

/** Wide enough for a full-screen phone view, small enough to stay a cheap read. */
export const GALLERY_IMAGE = { maxDim: 1100, maxBytes: 130 * 1024 };

/**
 * Writes the new extra pictures and empties removed ones, then returns what the
 * product document should list. Pictures go to catalogThumbs — public like the
 * main store picture — one document each, so the product stays small.
 */
async function writeGallery(productId: string, input: ProductInput): Promise<ProductPhoto[]> {
  const list = (input.gallery ?? []).slice(0, MAX_GALLERY);
  await Promise.all([
    ...list
      .filter((g) => g.data)
      .map((g) => settle(setDoc(doc(db(), COL.catalogThumbs, `${productId}_g${g.id}`), { data: g.data }))),
    ...(input.galleryRemoved ?? []).map((id) =>
      settle(setDoc(doc(db(), COL.catalogThumbs, `${productId}_g${id}`), { data: '' })),
    ),
  ]);
  return list.map((g) => ({ id: g.id, hash: g.hash }));
}

/**
 * `intake`: another branch's staff, who record goods but never price them.
 * `noSizes`: a product whose stock lives in inventory may have none in El Obeid.
 */
function validate(input: ProductInput, { intake = false, noSizes = false } = {}) {
  if (!input.name.trim()) throw new AppError('اسم المنتج مطلوب.');
  if (!intake) {
    if (input.sellPrice <= 0) throw new AppError('سعر البيع يجب أن يكون أكبر من صفر.');
    if (input.costPrice < 0) throw new AppError('سعر التكلفة غير صحيح.');
    if (input.sellPrice < input.costPrice)
      throw new AppError('سعر البيع أقل من التكلفة — تأكد من الأسعار.');
    if (input.compareAtPrice && input.compareAtPrice <= input.sellPrice)
      throw new AppError('السعر قبل الخصم لازم يكون أكبر من سعر البيع — أو خلّيه فاضي.');
  }
  const cleaned = input.sizes.filter((s) => s.size.trim());
  if (cleaned.length === 0 && !noSizes) throw new AppError('أضف مقاساً واحداً على الأقل.');
  const seen = new Set<string>();
  for (const s of cleaned) {
    const key = s.size.trim();
    if (seen.has(key)) throw new AppError(`المقاس ${key} مُكرَّر.`);
    seen.add(key);
    if (s.qty < 0) throw new AppError('الكمية لا يمكن أن تكون سالبة.');
  }
}

function normalizeSizes(
  sizes: SizeInput[],
  costPrice: number,
  previous: SizeStock[] = [],
  shipmentId: string | null = null,
): SizeStock[] {
  const before = new Map(previous.map((s) => [s.size, s]));
  return sizes
    .filter((s) => s.size.trim())
    .map((s) => {
      const size = s.size.trim();
      const existing = before.get(size) ?? { size, qty: 0, lots: [] };
      return applyManualQty({ ...existing, size }, s.qty, costPrice, shipmentId);
    })
    // Numeric sizes sort numerically (40, 41, 42), letter sizes alphabetically.
    .sort((a, b) => {
      const na = Number(a.size);
      const nb = Number(b.size);
      if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
      return a.size.localeCompare(b.size, 'ar');
    });
}

/**
 * Result of handling a picked image. `warning` is set when the thumbnail saved
 * fine but the full-resolution upload did not — the product is still complete.
 */
export interface ImageOutcome {
  thumbData: string | null;
  /** Sharp store copy, written to catalogThumbs/{id}_hd by the caller. */
  hdData: string | null;
  imageUrl: string | null;
  imagePublicId: string | null;
  warning: string | null;
}

/**
 * The thumbnail is generated locally and always succeeds offline. The Cloudinary
 * copy is best-effort: losing it must never block saving a product.
 */
async function processImage(file: File, productId: string): Promise<ImageOutcome> {
  const thumb = await makeThumbnail(file);
  // Same compression as the gallery; made from the original file, not the thumbnail.
  const hd = await makeThumbnail(file, GALLERY_IMAGE).catch(() => null);
  const outcome: ImageOutcome = {
    thumbData: thumb.dataUrl,
    hdData: hd?.dataUrl ?? null,
    imageUrl: null,
    imagePublicId: null,
    warning: null,
  };

  if (!cloudinaryEnabled || !probablyOnline()) {
    if (cloudinaryEnabled) outcome.warning = 'حُفظت الصورة المصغّرة — النسخة الكاملة تحتاج اتصال، ارفعها لاحقاً من تعديل المنتج.';
    return outcome;
  }

  try {
    // A weak connection must not hold the save hostage: the thumbnail is
    // already enough to sell with.
    const uploaded = await withTimeout(uploadFullImage(file, productId), 15000);
    outcome.imageUrl = uploaded.url;
    outcome.imagePublicId = uploaded.publicId;
  } catch {
    outcome.warning = 'حُفظت الصورة المصغّرة، لكن رفع النسخة الكاملة فشل (تحقّق من الاتصال).';
  }

  return outcome;
}

export async function createProduct(
  input: ProductInput,
  image: File | null,
  actor: { uid: string; name: string; branchId?: string },
): Promise<{ id: string; warning: string | null }> {
  const intake = (actor.branchId ?? 'elobeid') !== 'elobeid';
  // Another branch records what arrived; only the owner sets cost and price.
  if (intake) input = { ...input, costPrice: 0, sellPrice: 0, compareAtPrice: 0 };
  validate(input, { intake });
  const payload = {
    name: input.name.trim(),
    category: input.category,
    brand: input.brand?.trim() || null,
    costPrice: input.costPrice,
    sellPrice: input.sellPrice,
    // Opening stock is attributed to the shipment it arrived with, if one was picked.
    sizes: normalizeSizes(input.sizes, input.costPrice, [], input.shipmentId ?? null),
    sku: input.sku?.trim() || null,
    supplier: input.supplier?.trim() || null,
    lowStockThreshold: Math.max(0, Math.floor(input.lowStockThreshold)),
    description: input.description?.trim() || null,
    onStore: input.onStore !== false,
    compareAtPrice: input.compareAtPrice && input.compareAtPrice > input.sellPrice ? Math.round(input.compareAtPrice) : null,
    featured: input.featured === true,
    storeBadge: input.storeBadge?.trim().slice(0, 18) || null,
    socialExclude: input.socialExclude === true,
    thumbData: null as string | null,
    hdHash: null as string | null,
    imageUrl: null as string | null,
    imagePublicId: null as string | null,
    isArchived: false,
    lastSoldAt: null,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  // The id is chosen on the device so the image can be processed first and the
  // product written once — one write that lands in the local cache instantly,
  // with or without a connection.
  const ref = doc(collection(db(), COL.products));

  let warning: string | null = null;
  if (image) {
    const outcome = await processImage(image, ref.id);
    warning = outcome.warning;
    payload.thumbData = outcome.thumbData;
    payload.imageUrl = outcome.imageUrl;
    payload.imagePublicId = outcome.imagePublicId;
    if (outcome.hdData) {
      await settle(setDoc(doc(db(), COL.catalogThumbs, `${ref.id}_hd`), { data: outcome.hdData }));
      payload.hdHash = hashString(outcome.hdData);
    }
  }

  const gallery = await writeGallery(ref.id, input);
  const branchId = actor.branchId ?? 'elobeid';
  const batch = writeBatch(db());
  if (branchId === 'elobeid') {
    batch.set(ref, { ...payload, sizes: [], stockMoved: true, gallery });
    batch.set(doc(db(), elobeidStockPath(ref.id)), {
      branchId: 'elobeid', productId: ref.id, sizes: payload.sizes, reservedBySize: {},
      appliedOps: [], updatedAt: serverTimestamp(),
    });
  } else {
    // Product identity and cost are central; opening quantities belong only to
    // the branch whose employee created the product. Never seed products.sizes
    // with a non-El Obeid branch's stock.
    batch.set(ref, { ...payload, sizes: [], stockMoved: true, intakeBranch: branchId, gallery });
    batch.set(doc(db(), COL.inventory, `${branchId}__${ref.id}`), {
      branchId, productId: ref.id, sizes: payload.sizes, reservedBySize: {},
      appliedOps: [], updatedAt: serverTimestamp(),
    });
  }
  await settle(batch.commit());
  await logActivity(actor, 'added_product', `أضاف المنتج "${payload.name}"`);
  return { id: ref.id, warning };
}

/**
 * Saves a product's description, prices and picture.
 *
 * Quantities are deliberately NOT written here. Writing the whole `sizes` array
 * from what the form shows was a lost-update race even online — a sale on
 * another phone between opening the form and saving was silently undone — and
 * offline it is worse, because the form shows stock already reduced by sales
 * still waiting in the queue, so the sync would deduct them a second time.
 * Quantity changes go through `submitStockAdjust` instead, which applies them as
 * differences inside a transaction against the server's current stock.
 */
export async function updateProduct(
  id: string,
  input: ProductInput,
  image: File | null,
  /** True when the user cleared an existing picture without choosing a new one. */
  removeExistingImage: boolean,
  actor: { uid: string; name: string; branchId?: string },
  /** True once stock lives in inventory: the product may then have none in El Obeid. */
  stockMoved = false,
): Promise<{ warning: string | null }> {
  validate(input, { intake: (actor.branchId ?? 'elobeid') !== 'elobeid', noSizes: stockMoved });
  const ref = doc(db(), COL.products, id);
  const canEditCentralPrice = (actor.branchId ?? 'elobeid') === 'elobeid';
  const patch: Record<string, unknown> = {
    name: input.name.trim(),
    category: input.category,
    brand: input.brand?.trim() || null,
    ...(canEditCentralPrice ? { costPrice: input.costPrice, sellPrice: input.sellPrice } : {}),
    sku: input.sku?.trim() || null,
    supplier: input.supplier?.trim() || null,
    lowStockThreshold: Math.max(0, Math.floor(input.lowStockThreshold)),
    description: input.description?.trim() || null,
    onStore: input.onStore !== false,
    compareAtPrice: input.compareAtPrice && input.compareAtPrice > input.sellPrice ? Math.round(input.compareAtPrice) : null,
    featured: input.featured === true,
    storeBadge: input.storeBadge?.trim().slice(0, 18) || null,
    socialExclude: input.socialExclude === true,
    updatedAt: serverTimestamp(),
  };

  let warning: string | null = null;
  if (image) {
    const outcome = await processImage(image, id);
    warning = outcome.warning;
    patch.thumbData = outcome.thumbData;
    patch.imageUrl = outcome.imageUrl;
    patch.imagePublicId = outcome.imagePublicId;
    if (outcome.hdData) {
      await settle(setDoc(doc(db(), COL.catalogThumbs, `${id}_hd`), { data: outcome.hdData }));
      patch.hdHash = hashString(outcome.hdData);
    } else {
      patch.hdHash = null;
    }
  } else if (removeExistingImage) {
    patch.hdHash = null;
    void settle(setDoc(doc(db(), COL.catalogThumbs, `${id}_hd`), { data: '' })).catch(() => undefined);
    patch.thumbData = null;
    patch.imageUrl = null;
    patch.imagePublicId = null;
  }

  patch.gallery = await writeGallery(id, input);
  await settle(updateDoc(ref, patch));
  await logActivity(actor, 'edited_product', `عدّل المنتج "${input.name.trim()}"`);
  return { warning };
}

/** Archiving keeps the product out of the way while preserving its sales history. */
export async function setArchived(
  product: Product,
  archived: boolean,
  actor: { uid: string; name: string },
): Promise<void> {
  await settle(
    updateDoc(doc(db(), COL.products, product.id), {
      isArchived: archived,
      updatedAt: serverTimestamp(),
    }),
  );
  await logActivity(
    actor,
    archived ? 'archived_product' : 'restored_product',
    `${archived ? 'أرشف' : 'استرجع'} المنتج "${product.name}"`,
  );
}

/** What every screen should render for a product, thumbnail first. */
export function productImage(p: Product): string | null {
  return p.thumbData ?? p.imageUrl ?? null;
}
