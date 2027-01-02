'use client';

import { collection, doc, query, runTransaction, serverTimestamp, setDoc, where, type Transaction,
} from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { useLiveQuery } from '@/lib/hooks/useFirestore';
import type { BranchId, BranchInventory, BranchProduct, SizeStock, StockLot } from '@/lib/types';
import { elobeidStockPath, isStockMoved } from './stock-source';
import { AppError, COL } from './collections';
import { applyManualQty, markApplied, normalizeStoredSizes, reconcileSize, wasApplied } from './products';

/**
 * Stable document keys make the branch/product relationship unique without a
 * composite index: one commercial row and one inventory row per pair.
 */
export function branchProductId(branchId: BranchId, productId: string): string {
  return `${branchId}__${productId}`;
}

export function branchInventoryId(branchId: BranchId, productId: string): string {
  return `${branchId}__${productId}`;
}

export function mapBranchProduct(id: string, raw: Record<string, unknown>): BranchProduct {
  return {
    id,
    branchId: String(raw.branchId ?? '') as BranchId,
    productId: String(raw.productId ?? ''),
    sellPrice: Math.max(0, Number(raw.sellPrice ?? 0)),
    lowStockThreshold: Math.max(0, Number(raw.lowStockThreshold ?? 2)),
    isAvailable: raw.isAvailable !== false,
    updatedAt: (raw.updatedAt as BranchProduct['updatedAt']) ?? null,
  };
}

function mapSizes(raw: unknown): SizeStock[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object')
    .map((row) => {
      const storedLots = Array.isArray(row.lots)
        ? row.lots.map((lot) => ({
            shipmentId: typeof lot?.shipmentId === 'string' ? lot.shipmentId : null,
            qty: Math.max(0, Math.floor(Number(lot?.qty ?? 0))),
            costPrice: Math.max(0, Number(lot?.costPrice ?? 0)),
            receivedAt: Math.max(0, Number(lot?.receivedAt ?? 0)),
          })).filter((lot) => lot.qty > 0)
        : [];
      // Legacy rows without lot detail must remain sellable and preserve the
      // invariant qty === sum(lots[].qty), even before migration enriches them.
      const legacyQty = Math.max(0, Math.floor(Number(row.qty ?? 0)));
      const lots = storedLots.length
        ? storedLots
        : legacyQty > 0
          ? [{ shipmentId: null, qty: legacyQty, costPrice: 0, receivedAt: 0 }]
          : [];
      const qty = lots.reduce((sum, lot) => sum + lot.qty, 0);
      return { size: String(row.size ?? ''), qty, lots };
    })
    .filter((row) => row.size.length > 0);
}

export function mapBranchInventory(id: string, raw: Record<string, unknown>): BranchInventory {
  return {
    id,
    branchId: String(raw.branchId ?? '') as BranchId,
    productId: String(raw.productId ?? ''),
    sizes: mapSizes(raw.sizes),
    updatedAt: (raw.updatedAt as BranchInventory['updatedAt']) ?? null,
    appliedOps: Array.isArray(raw.appliedOps) ? raw.appliedOps.filter((x): x is string => typeof x === 'string') : [],
  };
}

/**
 * Branch-scoped read subscriptions. They remain separate from legacy sales
 * screens until the complete inventory cutover is deployed and verified; the
 * presence of these queries does not migrate or replace products/{productId}.
 */
export function useBranchProducts(branchId: BranchId | null) {
  return useLiveQuery<BranchProduct>(
    () => branchId
      ? query(collection(db(), COL.branchProducts), where('branchId', '==', branchId))
      : null,
    [branchId],
    mapBranchProduct,
  );
}

export function useBranchInventory(branchId: BranchId | null) {
  return useLiveQuery<BranchInventory>(
    () => branchId
      ? query(collection(db(), COL.inventory), where('branchId', '==', branchId))
      : null,
    [branchId],
    mapBranchInventory,
  );
}


/** Until a product is migrated, its El Obeid inventory document must not move. */
export async function requireMoved(tx: Transaction, productId: string): Promise<void> {
  const product = await tx.get(doc(db(), COL.products, productId));
  if (!isStockMoved(product.data())) throw new AppError('رحّل مخزون الأبيض لهذا المنتج أولاً.');
}

/**
 * Branch-scoped atomic stock mutation. The inventory document and its permanent
 * receipt are committed together, so retries cannot apply a movement twice.
 * Branch sales, returns, physical counts, and shipment receiving now use this
 * transaction boundary; legacy El Obeid operations remain on products.
 */
export async function applyBranchInventoryOperation(
  branchId: BranchId,
  productId: string,
  opId: string,
  operationType: 'shipment_receive' | 'stock_adjust' | 'stock_count' | 'transfer_receive',
  actorUid: string,
  mutate: (current: Record<string, unknown>) => { sizes: SizeStock[] },
): Promise<boolean> {
  if (!branchId || !productId || !opId || !actorUid) {
    throw new AppError('بيانات عملية المخزون غير مكتملة.');
  }
  const targetId = branchInventoryId(branchId, productId);
  const receiptId = encodeURIComponent(branchId) + '__' + encodeURIComponent(productId) + '__' + encodeURIComponent(opId);
  return runTransaction(db(), async (tx) => {
    const inventoryRef = doc(db(), COL.inventory, targetId);
    const receiptRef = doc(db(), COL.stockOperationReceipts, receiptId);
    const [receipt, inventory] = await Promise.all([tx.get(receiptRef), tx.get(inventoryRef)]);
    if (receipt.exists()) return false;
    if (branchId === 'elobeid') await requireMoved(tx, productId);
    const current = inventory.exists() ? inventory.data() : {};
    if (inventory.exists() && wasApplied(current, opId)) {
      tx.set(receiptRef, {
        branchId, productId, opId, operationType,
        createdBy: actorUid, createdAt: serverTimestamp(),
      });
      return false;
    }
    const changed = mutate(current);
    const reservedBySize = (current.reservedBySize && typeof current.reservedBySize === 'object'
      ? current.reservedBySize : {}) as Record<string, number>;
    for (const reservedSize of Object.keys(reservedBySize)) {
      const reservedQty = Math.max(0, Number(reservedBySize[reservedSize] ?? 0));
      const physicalQty = changed.sizes.find((row) => row.size === reservedSize)?.qty ?? 0;
      if (physicalQty < reservedQty) {
        throw new AppError('لا يمكن خفض مخزون مقاس عليه حجوزات طلبات إلكترونية.');
      }
    }
    tx.set(inventoryRef, {
      branchId,
      productId,
      sizes: changed.sizes,
      reservedBySize,
      appliedOps: markApplied(current, opId),
      updatedAt: serverTimestamp(),
    }, { merge: false });
    tx.set(receiptRef, {
      branchId, productId, opId, operationType,
      createdBy: actorUid, createdAt: serverTimestamp(),
    });
    return true;
  });
}


/** Owner-managed commercial settings; prices are independent per branch. */
export async function saveBranchProduct(
  actor: { uid: string; role: string },
  input: {
    branchId: BranchId;
    productId: string;
    sellPrice: number;
    lowStockThreshold: number;
    isAvailable: boolean;
  },
): Promise<void> {
  if (actor.role !== 'owner' || !actor.uid) {
    throw new AppError('إعداد أسعار الفروع متاح للمالك فقط.');
  }
  if (!input.branchId || !input.productId
    || !Number.isFinite(input.sellPrice) || input.sellPrice < 0
    || !Number.isInteger(input.lowStockThreshold) || input.lowStockThreshold < 0) {
    throw new AppError('بيانات سعر أو حد التنبيه غير صالحة.');
  }
  const { branchId, productId } = input;
  const other = branchId !== 'elobeid';
  await runTransaction(db(), async (tx) => {
    const productRef = doc(db(), COL.products, productId);
    const product = await tx.get(productRef);
    if (!product.exists()) throw new AppError('المنتج غير موجود.');
    const data = product.data();
    const cost = Math.max(0, Number(data.costPrice ?? 0));
    if (data.intakeBranch && (cost <= 0 || input.sellPrice <= 0)) {
      throw new AppError('حدد التكلفة وسعر البيع من تعديل المنتج أولاً.');
    }
    const ownRef = doc(db(), COL.inventory, branchInventoryId(branchId, productId));
    const own = other ? await tx.get(ownRef) : null;
    const centralRef = doc(db(), elobeidStockPath(productId));
    const central = other && isStockMoved(data) ? await tx.get(centralRef) : null;

    tx.set(doc(db(), COL.branchProducts, branchProductId(branchId, productId)), {
      branchId,
      productId,
      sellPrice: input.sellPrice,
      lowStockThreshold: input.lowStockThreshold,
      isAvailable: input.isAvailable,
      updatedAt: serverTimestamp(),
    });
    if (!other) return;
    if (data.branchOffered !== true) tx.update(productRef, { branchOffered: true });
    // Pieces received before the owner set a cost take it now, so profit is real.
    const sizes = own?.exists() ? mapSizes(own.data().sizes) : [];
    if (cost > 0 && sizes.some((row) => row.lots.some((lot) => lot.costPrice <= 0))) {
      tx.update(ownRef, {
        sizes: sizes.map((row) => ({
          ...row,
          lots: row.lots.map((lot) => (lot.costPrice > 0 ? lot : { ...lot, costPrice: cost })),
        })),
        updatedAt: serverTimestamp(),
      });
    }
    // An empty El Obeid record tells the catalogue publisher "none here", not "unknown".
    if (central && !central.exists()) {
      tx.set(centralRef, {
        branchId: 'elobeid', productId, sizes: [], reservedBySize: {}, appliedOps: [],
        updatedAt: serverTimestamp(),
      });
    }
  });
}


/** Branch-scoped quantity adjustment, recorded as a replay-safe stock operation. */
export async function adjustBranchInventory(
  branchId: BranchId,
  productId: string,
  opId: string,
  actorUid: string,
  moves: Array<{ size: string; delta: number; costPrice: number; remove?: boolean }>,
  operationType: 'stock_adjust' | 'stock_count' = 'stock_adjust',
): Promise<boolean> {
  if (moves.length === 0) throw new AppError('لا توجد تعديلات مخزون لحفظها.');
  for (const move of moves) {
    if (!move.size.trim() || !Number.isInteger(move.delta)
      || !Number.isFinite(move.costPrice) || move.costPrice < 0) {
      throw new AppError('بيانات تعديل المقاس أو التكلفة غير صالحة.');
    }
  }
  return applyBranchInventoryOperation(
    branchId, productId, opId, operationType, actorUid,
    (current) => {
      let sizes = normalizeStoredSizes(current);
      for (const move of moves) {
        const index = sizes.findIndex((row) => row.size === move.size.trim());
        const row = index < 0
          ? { size: move.size.trim(), qty: 0, lots: [] }
          : sizes[index]!;
        const targetQty = row.qty + move.delta;
        if (targetQty < 0) throw new AppError('الكمية الجديدة لا يمكن أن تكون سالبة للمقاس ' + move.size + '.');
        const adjusted = applyManualQty(row, targetQty, move.costPrice, null);
        if (index < 0) {
          if (!move.remove && adjusted.qty > 0) sizes.push(adjusted);
        } else if (move.remove && adjusted.qty === 0) {
          sizes = sizes.filter((_, i) => i !== index);
        } else {
          sizes[index] = adjusted;
        }
      }
      sizes.sort((a, b) => {
        const na = Number(a.size);
        const nb = Number(b.size);
        if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
        return a.size.localeCompare(b.size, 'ar');
      });
      return { sizes };
    },
  );
}


/** Receives shipment lines into one branch, preserving per-line FIFO provenance. */
export async function receiveBranchInventory(
  branchId: BranchId,
  opId: string,
  shipmentId: string,
  receivedAt: number,
  actorUid: string,
  lines: Array<{ productId: string; size: string; qty: number; costPrice: number }>,
): Promise<number> {
  if (!shipmentId || !Number.isFinite(receivedAt) || receivedAt < 0 || lines.length === 0) {
    throw new AppError('بيانات استلام الشحنة غير مكتملة.');
  }
  const grouped = new Map<string, typeof lines>();
  for (const line of lines) {
    if (!line.productId || !line.size.trim() || !Number.isInteger(line.qty) || line.qty <= 0
      || !Number.isFinite(line.costPrice) || line.costPrice < 0) {
      throw new AppError('راجع المنتج والمقاس والكمية والتكلفة في تفاصيل الاستلام.');
    }
    grouped.set(line.productId, [...(grouped.get(line.productId) ?? []), { ...line, size: line.size.trim() }]);
  }
  let received = 0;
  let firstError: unknown = null;
  for (const [productId, productLines] of grouped) {
    try {
      const applied = await applyBranchInventoryOperation(
        branchId, productId, opId, 'shipment_receive', actorUid,
        (current) => {
          const sizes = normalizeStoredSizes(current);
          for (const line of productLines) {
            const lot: StockLot = {
              shipmentId,
              qty: line.qty,
              costPrice: line.costPrice,
              receivedAt,
            };
            const index = sizes.findIndex((row) => row.size === line.size);
            if (index < 0) sizes.push(reconcileSize({ size: line.size, qty: 0, lots: [lot] }));
            else sizes[index] = reconcileSize({ ...sizes[index]!, lots: [...sizes[index]!.lots, lot] });
          }
          return { sizes };
        },
      );
      if (applied) received += productLines.reduce((sum, line) => sum + line.qty, 0);
    } catch (err) {
      firstError ??= err;
    }
  }
  if (firstError) throw firstError;
  return received;
}
