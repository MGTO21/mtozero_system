'use client';

import { collection, query, where } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { useLiveQuery } from '@/lib/hooks/useFirestore';
import type { BranchId, BranchInventory, BranchProduct, SizeStock } from '@/lib/types';
import { COL } from './collections';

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
 * Read-only branch-scoped subscriptions. These are intentionally not wired into
 * existing sales screens until branch-aware transactions and Firestore rules
 * land together; querying the new collections before rules are deployed would
 * correctly be denied by the current production rules.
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
