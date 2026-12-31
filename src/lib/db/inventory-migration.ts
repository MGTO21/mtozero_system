/**
 * Moves El Obeid stock from products/{id} to inventory/elobeid__{id}, one
 * product per transaction. The product keeps its old `sizes` untouched as a
 * snapshot and gets `stockMoved: true`, which every writer and reader obeys
 * (db/stock-source). Re-running is safe: moved products are skipped.
 */
'use client';

import { collection, doc, getDocs, runTransaction, serverTimestamp } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import type { SizeStock, StockLot } from '@/lib/types';
import { AppError, COL } from './collections';
import { normalizeStoredSizes, reconcileSize } from './products';
import { isStockMoved } from './stock-source';
import { branchInventoryId } from './branch-inventory';

export interface InventoryMigrationProductPreview {
  productId: string;
  productName: string;
  targetId: string;
  sizeCount: number;
  unitCount: number;
  lotCount: number;
  hasStock: boolean;
  targetExists: boolean;
  targetBranchId: string | null;
  targetProductId: string | null;
  status: 'ready' | 'already_migrated' | 'conflict';
  issues: string[];
  resolvable: boolean;
}

export interface InventoryMigrationPreview {
  branchId: 'elobeid';
  scannedProducts: number;
  productsWithStock: number;
  totalSizes: number;
  totalUnits: number;
  totalLots: number;
  ready: number;
  alreadyMigrated: number;
  conflicts: number;
  /** El Obeid inventory documents whose product no longer exists in legacy products. */
  orphanTargetCount: number;
  orphanTargets: string[];
  products: InventoryMigrationProductPreview[];
  generatedAt: number;
}

/**
 * Builds the exact El Obeid target payload that a future approved migration
 * writer may persist. Kept separate from Firestore so it can be tested without
 * touching production data.
 */
export function buildElobeidInventoryCandidate(
  productId: string,
  rawProduct: Record<string, unknown>,
) {
  if (!productId) throw new AppError('معرّف المنتج غير صالح.');
  return {
    branchId: 'elobeid' as const,
    productId,
    sizes: normalizeStoredSizes(rawProduct),
    // Preserve legacy idempotency keys so an already-applied offline operation
    // cannot be replayed as a second stock movement after cutover.
    appliedOps: Array.isArray(rawProduct.appliedOps)
      ? rawProduct.appliedOps.filter((id): id is string => typeof id === 'string')
      : [],
    migrationVersion: 1,
    migrationSource: 'legacy-products-v1' as const,
    updatedAt: rawProduct.updatedAt ?? null,
  };
}

function countSizes(sizes: SizeStock[]) {
  return {
    sizeCount: sizes.length,
    unitCount: sizes.reduce((sum, row) => sum + row.qty, 0),
    lotCount: sizes.reduce((sum, row) => sum + row.lots.length, 0),
  };
}

function reservationMap(raw: Record<string, unknown>): Record<string, number> {
  const value = raw.reservedBySize;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .map(([size, qty]) => [size, typeof qty === 'number' && Number.isFinite(qty) ? qty : -1]));
}

function hasActiveReservations(raw: Record<string, unknown>): boolean {
  return Object.values(reservationMap(raw)).some((qty) => qty > 0);
}

function sameReservations(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  const a = reservationMap(left), b = reservationMap(right);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys].every((key) => (a[key] ?? 0) === (b[key] ?? 0));
}

/** Validate a target independently of the frozen legacy snapshot. */
function movedTargetIssues(productId: string, target: Record<string, unknown> | undefined): string[] {
  if (!target) return ['migrated_target_missing'];
  const issues: string[] = [];
  if (target.branchId !== 'elobeid' || target.productId !== productId) issues.push('migrated_target_identity_mismatch');
  if (target.reservedBySize !== undefined
    && (!target.reservedBySize || typeof target.reservedBySize !== 'object' || Array.isArray(target.reservedBySize))) {
    issues.push('invalid_target_reservations');
  }
  if (!Array.isArray(target.sizes)) return [...issues, 'invalid_target_sizes'];
  const bySize = new Map<string, number>();
  for (const row of target.sizes) {
    if (!row || typeof row !== 'object') { issues.push('invalid_target_size_row'); continue; }
    const value = row as Record<string, unknown>;
    const size = value.size;
    if (typeof size !== 'string' || !size || bySize.has(size)) { issues.push('invalid_target_size_row'); continue; }
    if (typeof value.qty !== 'number' || !Number.isSafeInteger(value.qty) || value.qty < 0) {
      issues.push(`invalid_target_quantity:${size}`);
      continue;
    }
    if (!Array.isArray(value.lots)) { issues.push(`invalid_target_lots:${size}`); continue; }
    let lotTotal = 0;
    for (let index = 0; index < value.lots.length; index++) {
      const lot = value.lots[index];
      if (!lot || typeof lot !== 'object') { issues.push(`invalid_target_lot:${size}:${index}`); continue; }
      const item = lot as Record<string, unknown>;
      const valid = typeof item.qty === 'number' && Number.isSafeInteger(item.qty) && item.qty > 0
        && typeof item.costPrice === 'number' && Number.isFinite(item.costPrice) && item.costPrice >= 0
        && typeof item.receivedAt === 'number' && Number.isFinite(item.receivedAt) && item.receivedAt >= 0
        && (item.shipmentId === null || typeof item.shipmentId === 'string');
      if (!valid) issues.push(`invalid_target_lot:${size}:${index}`);
      else lotTotal += item.qty as number;
    }
    if (lotTotal !== value.qty) issues.push(`target_quantity_lot_mismatch:${size}`);
    bySize.set(size, value.qty);
  }
  const reserved = reservationMap(target);
  for (const [size, qty] of Object.entries(reserved)) {
    if (!Number.isSafeInteger(qty) || qty < 0) issues.push('invalid_target_reservations');
    else if (qty > (bySize.get(size) ?? 0)) issues.push('target_reservations_exceed_stock');
  }
  if (target.appliedOps !== undefined && (!Array.isArray(target.appliedOps)
    || target.appliedOps.some((id) => typeof id !== 'string' || id.length === 0))) {
    issues.push('invalid_target_applied_ops');
  }
  return issues;
}

/** Compare normalized legacy stock to an existing target without changing either. */
function compareExisting(
  productId: string,
  expected: SizeStock[],
  legacy: Record<string, unknown>,
  existing: Record<string, unknown>,
): string[] {
  const issues = movedTargetIssues(productId, existing);
  if (existing.branchId !== 'elobeid') issues.push('target_branch_mismatch');
  if (existing.productId !== productId) issues.push('target_product_id_mismatch');
  if (existing.migrationVersion !== 1 || existing.migrationSource !== 'legacy-products-v1') {
    issues.push('target_migration_marker_missing_or_unknown');
  }
  if (existing.reservedBySize !== undefined
    && (!existing.reservedBySize || typeof existing.reservedBySize !== 'object' || Array.isArray(existing.reservedBySize))) {
    issues.push('invalid_target_reservations');
  }
  if (!sameReservations(legacy, existing)) issues.push('reservation_mismatch');

  const rawSizes = Array.isArray(existing.sizes) ? existing.sizes : [];
  if (!Array.isArray(existing.sizes)) issues.push('invalid_target_sizes');
  const actualBySize = new Map<string, Record<string, unknown>>();
  for (const row of rawSizes) {
    if (!row || typeof row !== 'object' || typeof (row as Record<string, unknown>).size !== 'string') {
      issues.push('invalid_target_size_row');
      continue;
    }
    const targetRow = row as Record<string, unknown>;
    const size = targetRow.size as string;
    if (actualBySize.has(size)) issues.push(`duplicate_target_size:${size}`);
    actualBySize.set(size, targetRow);
    if (typeof targetRow.qty !== 'number' || !Number.isFinite(targetRow.qty) || targetRow.qty < 0 || !Number.isInteger(targetRow.qty)) {
      issues.push(`invalid_target_quantity:${size}`);
    }
    if (!Array.isArray(targetRow.lots)) {
      issues.push(`invalid_target_lots:${size}`);
    } else {
      const targetLotQty = targetRow.lots.reduce((sum, lot) => {
        if (!lot || typeof lot !== 'object') return sum;
        const qty = (lot as Record<string, unknown>).qty;
        return typeof qty === 'number' && Number.isFinite(qty) ? sum + qty : sum;
      }, 0);
      if (typeof targetRow.qty === 'number' && targetLotQty !== targetRow.qty) {
        issues.push(`target_quantity_lot_mismatch:${size}`);
      }
      targetRow.lots.forEach((lot, index) => {
        if (!lot || typeof lot !== 'object') {
          issues.push(`invalid_target_lot:${size}:${index}`);
          return;
        }
        const value = lot as Record<string, unknown>;
        const validQty = typeof value.qty === 'number' && Number.isFinite(value.qty) && value.qty > 0 && Number.isInteger(value.qty);
        const validCost = typeof value.costPrice === 'number' && Number.isFinite(value.costPrice) && value.costPrice >= 0;
        const validReceivedAt = typeof value.receivedAt === 'number' && Number.isFinite(value.receivedAt) && value.receivedAt >= 0;
        const validShipment = value.shipmentId === null || typeof value.shipmentId === 'string';
        if (!validQty || !validCost || !validReceivedAt || !validShipment) {
          issues.push(`invalid_target_lot:${size}:${index}`);
        }
      });
    }
  }

  const expectedBySize = new Map(expected.map((row) => [row.size, row]));
  for (const [size, row] of expectedBySize) {
    const actual = actualBySize.get(size);
    if (!actual) {
      issues.push(`missing_target_size:${size}`);
      continue;
    }
    const actualQty = Math.max(0, Math.floor(Number(actual.qty ?? 0)));
    if (actualQty !== row.qty) issues.push(`quantity_mismatch:${size}`);
    const actualLots = Array.isArray(actual.lots) ? actual.lots : [];
    if (actualLots.length !== row.lots.length) {
      issues.push(`lot_count_mismatch:${size}`);
      continue;
    }
    row.lots.forEach((lot, index) => {
      const other = actualLots[index] as Record<string, unknown> | undefined;
      if (!other
        || (typeof other.shipmentId === 'string' ? other.shipmentId : null) !== lot.shipmentId
        || Number(other.qty ?? 0) !== lot.qty
        || Number(other.costPrice ?? 0) !== lot.costPrice
        || Number(other.receivedAt ?? 0) !== lot.receivedAt) {
        issues.push(`lot_mismatch:${size}:${index}`);
      }
    });
  }
  for (const size of actualBySize.keys()) {
    if (!expectedBySize.has(size)) issues.push(`unexpected_target_size:${size}`);
  }
  return [...new Set(issues)];
}

/** Problems in the legacy product itself; such a product is never moved automatically. */
function legacyIssues(raw: Record<string, unknown>): string[] {
  const rawSizes = Array.isArray(raw.sizes) ? raw.sizes : [];
  const sourceIssues: string[] = [];
  if (raw.sizes !== undefined && !Array.isArray(raw.sizes)) {
    sourceIssues.push('invalid_legacy_sizes');
  }

  if (raw.appliedOps !== undefined && (!Array.isArray(raw.appliedOps)
    || raw.appliedOps.some((id) => typeof id !== 'string' || id.length === 0))) {
    sourceIssues.push('invalid_legacy_applied_ops');
  }
  if (raw.reservedBySize !== undefined
    && (!raw.reservedBySize || typeof raw.reservedBySize !== 'object' || Array.isArray(raw.reservedBySize))) {
    sourceIssues.push('invalid_legacy_reservations');
  }
  const seenSizes = new Set<string>();
  for (const row of rawSizes) {
    if (!row || typeof row !== 'object' || typeof (row as Record<string, unknown>).size !== 'string') {
      sourceIssues.push('invalid_legacy_size_row');
      continue;
    }
    const sourceRow = row as Record<string, unknown>;
    const size = sourceRow.size as string;
    if (seenSizes.has(size)) sourceIssues.push(`duplicate_legacy_size:${size}`);
    seenSizes.add(size);
    if (typeof sourceRow.qty !== 'number' || !Number.isFinite(sourceRow.qty) || sourceRow.qty < 0 || !Number.isInteger(sourceRow.qty)) {
      sourceIssues.push(`invalid_legacy_quantity:${size}`);
    }
    if (sourceRow.lots !== undefined && !Array.isArray(sourceRow.lots)) {
      sourceIssues.push(`invalid_legacy_lots:${size}`);
    } else if (Array.isArray(sourceRow.lots)) {
      const sourceLotQty = sourceRow.lots.reduce((sum, lot) => {
        if (!lot || typeof lot !== 'object') return sum;
        const qty = (lot as Record<string, unknown>).qty;
        return typeof qty === 'number' && Number.isFinite(qty) ? sum + qty : sum;
      }, 0);
      // Empty legacy lot arrays are supported by normalizeStoredSizes:
      // they mean "pre-lot stock" and are rebuilt as one fallback lot.
      // Only compare totals when explicit lot history actually exists.
      if (sourceRow.lots.length > 0 && typeof sourceRow.qty === 'number' && sourceLotQty !== sourceRow.qty) {
        sourceIssues.push(`legacy_quantity_lot_mismatch:${size}`);
      }
      sourceRow.lots.forEach((lot, index) => {
        if (!lot || typeof lot !== 'object') {
          sourceIssues.push(`invalid_legacy_lot:${size}:${index}`);
          return;
        }
        const value = lot as Record<string, unknown>;
        // Match the target validator: Firestore lot fields are persisted as
        // numbers, not numeric strings/null/booleans. Coercion here would let
        // malformed legacy values pass preflight and then be normalized
        // differently by downstream stock arithmetic.
        const validQty = typeof value.qty === 'number'
          && Number.isFinite(value.qty)
          && value.qty > 0
          && Number.isInteger(value.qty);
        const validCost = typeof value.costPrice === 'number'
          && Number.isFinite(value.costPrice)
          && value.costPrice >= 0;
        const validReceivedAt = typeof value.receivedAt === 'number'
          && Number.isFinite(value.receivedAt)
          && value.receivedAt >= 0;
        const validShipment = value.shipmentId === null || typeof value.shipmentId === 'string';
        if (!validQty || !validCost || !validReceivedAt || !validShipment) {
          sourceIssues.push(`invalid_legacy_lot:${size}:${index}`);
        }
      });
    }
  }
  if (raw.reservedBySize && typeof raw.reservedBySize === 'object' && !Array.isArray(raw.reservedBySize)) {
    const quantities = new Map<string, number>(rawSizes
      .filter((row): row is Record<string, unknown> => !!row && typeof row === 'object' && typeof (row as Record<string, unknown>).size === 'string')
      .map((row) => [row.size as string, typeof row.qty === 'number' ? row.qty : -1]));
    for (const [size, qty] of Object.entries(raw.reservedBySize as Record<string, unknown>)) {
      if (typeof qty !== 'number' || !Number.isSafeInteger(qty) || qty < 0) {
        sourceIssues.push('invalid_legacy_reservations');
      } else if (qty > (quantities.get(size) ?? 0)) {
        sourceIssues.push('legacy_reservations_exceed_stock');
      }
    }
  }
  return [...new Set(sourceIssues)];
}

/**
 * Runs a read-only inventory migration preflight. Owner-only is checked here
 * for clear UX; Firestore rules remain the actual security boundary.
 */
export async function previewElobeidInventoryMigration(
  actor: { uid: string; role: string },
): Promise<InventoryMigrationPreview> {
  if (!actor.uid || actor.role !== 'owner') {
    throw new AppError('معاينة ترحيل المخزون متاحة للمالك فقط.');
  }

  const firestore = db();
  const [productSnapshot, inventorySnapshot] = await Promise.all([
    getDocs(collection(firestore, COL.products)),
    getDocs(collection(firestore, COL.inventory)),
  ]);
  const targets = new Map(inventorySnapshot.docs.map((snapshot) => [snapshot.id, snapshot.data()]));
  const legacyProductIds = new Set(productSnapshot.docs.map((snapshot) => snapshot.id));
  const orphanTargets = inventorySnapshot.docs
    .filter((snapshot) => snapshot.id.startsWith('elobeid__') && !legacyProductIds.has(snapshot.id.slice('elobeid__'.length)))
    .map((snapshot) => snapshot.id)
    .sort();
  const products: InventoryMigrationProductPreview[] = productSnapshot.docs.map((snapshot) => {
    const raw = snapshot.data();
    const sizes = normalizeStoredSizes(raw);
    const counts = countSizes(sizes);
    const sourceIssues = legacyIssues(raw);
    const targetId = branchInventoryId('elobeid', snapshot.id);
    const target = targets.get(targetId);
    const moved = isStockMoved(raw);
    const targetIssues = moved
      ? movedTargetIssues(snapshot.id, target)
      : target ? compareExisting(snapshot.id, sizes, raw, target) : [];
    const issues = moved ? targetIssues : [...sourceIssues, ...targetIssues];
    const status = issues.length > 0 ? 'conflict' : moved ? 'already_migrated' : 'ready';
    return {
      productId: snapshot.id,
      productName: String(raw.name ?? snapshot.id),
      targetId,
      ...counts,
      hasStock: counts.unitCount > 0,
      targetExists: Boolean(target),
      targetBranchId: target && typeof target.branchId === 'string' ? target.branchId : null,
      targetProductId: target && typeof target.productId === 'string' ? target.productId : null,
      status,
      issues,
      // The owner may choose only when the legacy data itself is sound.
      resolvable: status === 'conflict' && !moved && sourceIssues.length === 0
        && targetIssues.every((issue) => issue === 'target_migration_marker_missing_or_unknown'
          || issue.startsWith('quantity_mismatch:')
          || issue.startsWith('lot_count_mismatch:')
          || issue.startsWith('lot_mismatch:')
          || issue.startsWith('missing_target_size:')
          || issue.startsWith('unexpected_target_size:'))
        && !(target && hasActiveReservations(target) && !sameReservations(raw, target)),
    };
  });

  const sum = (key: 'sizeCount' | 'unitCount' | 'lotCount') =>
    products.reduce((total, product) => total + product[key], 0);
  return {
    branchId: 'elobeid',
    scannedProducts: products.length,
    productsWithStock: products.filter((product) => product.hasStock).length,
    totalSizes: sum('sizeCount'),
    totalUnits: sum('unitCount'),
    totalLots: sum('lotCount'),
    ready: products.filter((product) => product.status === 'ready').length,
    alreadyMigrated: products.filter((product) => product.status === 'already_migrated').length,
    conflicts: products.filter((product) => product.status === 'conflict').length + orphanTargets.length,
    orphanTargetCount: orphanTargets.length,
    orphanTargets,
    products,
    generatedAt: Date.now(),
  };
}

/** How to settle a product whose El Obeid inventory document already differs. */
export type MigrationResolution = 'use_products' | 'add';

export async function migrateElobeidProduct(
  actor: { uid: string; role: string },
  productId: string,
  resolution?: MigrationResolution,
): Promise<'moved' | 'already' | 'conflict'> {
  if (!actor.uid || actor.role !== 'owner') throw new AppError('ترحيل المخزون للمالك فقط.');
  const productRef = doc(db(), COL.products, productId);
  const targetRef = doc(db(), COL.inventory, branchInventoryId('elobeid', productId));
  return runTransaction(db(), async (tx) => {
    const product = await tx.get(productRef);
    if (!product.exists()) throw new AppError('المنتج غير موجود.');
    const raw = product.data();
    if (isStockMoved(raw)) return 'already';
    if (legacyIssues(raw).length > 0) throw new AppError('بيانات مقاسات المنتج غير سليمة — صحّحها بالجرد أولاً.');
    const target = await tx.get(targetRef);
    const existing = target.exists() ? target.data() : null;
    if (existing) {
      const integrityIssues = movedTargetIssues(productId, existing);
      if (integrityIssues.length > 0) {
        throw new AppError('مستند المخزون المستهدف غير سليم؛ أصلح التعارض قبل الترحيل ولا تستخدم الدمج التلقائي.');
      }
    }
    let sizes = normalizeStoredSizes(raw);
    const differs = !!existing && compareExisting(productId, sizes, raw, existing).length > 0;
    if (differs && !resolution) return 'conflict';
    // Never discard or merge a live target reservation against an unrelated
    // legacy hold. The owner must let those orders finish/expire, then retry.
    if (existing && hasActiveReservations(existing) && !sameReservations(raw, existing)) {
      throw new AppError('يوجد حجز إلكتروني نشط على المخزون المستهدف. أكمل الطلب أو ألغِه ثم أعد الفحص قبل الترحيل.');
    }

    const reserved: Record<string, number> = { ...((raw.reservedBySize as Record<string, number> | undefined) ?? {}) };
    if (differs && resolution === 'add') {
      const merged = new Map(sizes.map((row) => [row.size, row.lots]));
      for (const row of normalizeStoredSizes(existing!)) {
        merged.set(row.size, [...(merged.get(row.size) ?? []), ...(row.lots as StockLot[])]);
      }
      sizes = [...merged].map(([size, lots]) => reconcileSize({ size, qty: 0, lots }));
      for (const [size, qty] of Object.entries((existing!.reservedBySize as Record<string, number> | undefined) ?? {})) {
        reserved[size] = Number(reserved[size] ?? 0) + Number(qty);
      }
    }
    const ops = [...(Array.isArray(existing?.appliedOps) ? existing!.appliedOps : []), ...(Array.isArray(raw.appliedOps) ? raw.appliedOps : [])];
    tx.set(targetRef, {
      ...buildElobeidInventoryCandidate(productId, raw),
      sizes,
      reservedBySize: reserved,
      appliedOps: [...new Set(ops)],
      updatedAt: serverTimestamp(),
    });
    tx.update(productRef, {
      stockMoved: true,
      stockMovedAt: serverTimestamp(),
      // What the owner's choice replaced is kept here: later stock writes rewrite the inventory document.
      ...(differs ? { stockReplaced: { sizes: existing!.sizes ?? [], resolution } } : {}),
    });
    return 'moved';
  });
}
