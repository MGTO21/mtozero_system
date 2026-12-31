'use client';

import {
  collection,
  doc,
  getDoc,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  Timestamp,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { useAuth } from '@/components/providers/AuthProvider';
import { useLiveQuery } from '@/lib/hooks/useFirestore';
import type { BranchId, Shipment, ShipmentGroup, StockLot } from '@/lib/types';
import { AppError, COL } from './collections';
import { logActivity } from './activity';
import { applyStockOperation, markApplied, normalizeStoredSizes, reconcileSize } from './products';
import { settle } from '@/lib/offline/write';
import { receiveBranchInventory } from './branch-inventory';
import type { ReceiveLineOp, ReceiveOp } from '@/lib/offline/outbox';

export function mapShipment(id: string, raw: Record<string, unknown>): Shipment {
  return {
    id,
    branchId: (raw.branchId as BranchId) ?? 'elobeid',
    code: String(raw.code ?? ''),
    name: String(raw.name ?? ''),
    supplier: (raw.supplier as string) || undefined,
    extraCost: Number(raw.extraCost ?? 0),
    arrivedAt: (raw.arrivedAt as Timestamp) ?? null,
    note: (raw.note as string) || undefined,
    groupId: (raw.groupId as string) ?? null,
    createdBy: String(raw.createdBy ?? ''),
    createdByName: String(raw.createdByName ?? ''),
    createdAt: (raw.createdAt as Timestamp) ?? null,
  };
}

export function mapShipmentGroup(id: string, raw: Record<string, unknown>): ShipmentGroup {
  return {
    id,
    branchId: (raw.branchId as BranchId) ?? 'elobeid',
    name: String(raw.name ?? ''),
    note: (raw.note as string) || undefined,
    createdAt: (raw.createdAt as Timestamp) ?? null,
  };
}

export function useShipments() {
  const { profile, isOwner } = useAuth();
  const scopedBranch = profile && !isOwner && profile.branchId !== 'elobeid' ? profile.branchId : null;
  return useLiveQuery<Shipment>(
    () => profile
      ? query(
          collection(db(), COL.shipments),
          ...(scopedBranch ? [where('branchId', '==', scopedBranch)] : []),
          orderBy('arrivedAt', 'desc'),
        )
      : null,
    [profile?.uid, isOwner, scopedBranch],
    mapShipment,
  );
}

export function useShipmentGroups() {
  const { profile, isOwner } = useAuth();
  const scopedBranch = profile && !isOwner && profile.branchId !== 'elobeid' ? profile.branchId : null;
  return useLiveQuery<ShipmentGroup>(
    () => profile
      ? query(
          collection(db(), COL.shipmentGroups),
          ...(scopedBranch ? [where('branchId', '==', scopedBranch)] : []),
          orderBy('name'),
        )
      : null,
    [profile?.uid, isOwner, scopedBranch],
    mapShipmentGroup,
  );
}

/**
 * SH-2026-07 style code, unique enough for a single shop.
 *
 * Takes the highest number already used in that year rather than counting the rows:
 * a count repeats a code as soon as the list it is given is incomplete — and it is,
 * since the shipments query orders by `arrivedAt` and so omits any document missing
 * that field.
 */
function nextCode(existing: Shipment[], arrivedAt: Date, branchId: BranchId): string {
  const year = arrivedAt.getFullYear();
  // Preserve El Obeid's existing codes; other branches receive a stable prefix
  // so their locally scoped history cannot generate a duplicate shop-wide code.
  const branchPrefix = branchId === 'elobeid' ? '' : `${branchId.toUpperCase()}-`;
  const prefix = `SH-${branchPrefix}${year}-`;
  const highest = existing
    .filter((s) => s.code.startsWith(prefix))
    .reduce((max, s) => Math.max(max, Number(s.code.slice(prefix.length)) || 0), 0);
  return `${prefix}${String(highest + 1).padStart(2, '0')}`;
}

export async function createShipment(
  input: { name: string; supplier?: string; extraCost: number; arrivedAt: Date; note?: string },
  existing: Shipment[],
  actor: { uid: string; name: string; branchId: BranchId },
): Promise<string> {
  if (!input.name.trim()) throw new AppError('اسم الشحنة مطلوب.');
  if (input.extraCost < 0) throw new AppError('تكاليف الشحن لا يمكن أن تكون سالبة.');

  const code = nextCode(existing, input.arrivedAt, actor.branchId);
  const created = doc(collection(db(), COL.shipments));
  await settle(setDoc(created, {
    code,
    branchId: actor.branchId,
    name: input.name.trim(),
    supplier: input.supplier?.trim() || null,
    extraCost: input.extraCost,
    arrivedAt: Timestamp.fromDate(input.arrivedAt),
    note: input.note?.trim() || null,
    groupId: null,
    createdBy: actor.uid,
    createdByName: actor.name,
    createdAt: serverTimestamp(),
  }));

  await logActivity(actor, 'added_shipment', `أضاف الشحنة "${input.name.trim()}" (${code})`);
  return created.id;
}

export async function updateShipment(
  shipment: Shipment,
  patch: { name: string; supplier?: string; extraCost: number; note?: string },
  actor: { uid: string; name: string; branchId: BranchId },
): Promise<void> {
  if (shipment.branchId !== actor.branchId) throw new AppError('لا يمكن تعديل شحنة تابعة لفرع آخر.');
  // Same guards as creating: an edit must not be able to leave a shipment nameless
  // or with negative freight, which it could before.
  if (!patch.name.trim()) throw new AppError('اسم الشحنة مطلوب.');
  if (patch.extraCost < 0) throw new AppError('تكاليف الشحن لا يمكن أن تكون سالبة.');

  await settle(updateDoc(doc(db(), COL.shipments, shipment.id), {
    name: patch.name.trim(),
    // Blank becomes null, matching what createShipment writes, so the two paths
    // cannot leave the same field as '' in one document and null in another.
    supplier: patch.supplier?.trim() || null,
    extraCost: patch.extraCost,
    note: patch.note?.trim() || null,
  }));
  await logActivity(actor, 'added_shipment', `عدّل بيانات الشحنة "${patch.name.trim()}"`);
}

/**
 * Merges shipments under one name for combined reporting. Members keep their own
 * code and their own lots, so "how much came from SH-2026-03" is still answerable
 * after the merge — that is the whole point of grouping instead of rewriting.
 */
export async function groupShipments(
  name: string,
  shipmentIds: string[],
  actor: { uid: string; name: string; branchId: BranchId },
): Promise<void> {
  if (!name.trim()) throw new AppError('اسم المجموعة مطلوب.');
  if (shipmentIds.length < 2) throw new AppError('اختر شحنتين على الأقل للدمج.');

  if (new Set(shipmentIds).size !== shipmentIds.length) {
    throw new AppError('يوجد تكرار في الشحنات المختارة.');
  }
  // Preserve the existing offline-first batch behavior. Firestore rules validate
  // that every linked shipment and the new group belong to the same branch.
  const group = doc(collection(db(), COL.shipmentGroups));
  const batch = writeBatch(db());
  batch.set(group, { branchId: actor.branchId, name: name.trim(), createdAt: serverTimestamp() });
  for (const id of shipmentIds) {
    batch.update(doc(db(), COL.shipments, id), { groupId: group.id });
  }
  await settle(batch.commit());

  await logActivity(actor, 'grouped_shipments', `دمج ${shipmentIds.length} شحنات في "${name.trim()}"`);
}

export async function ungroupShipment(shipment: Shipment, actor: { uid: string; name: string; branchId: BranchId }): Promise<void> {
  if (shipment.branchId !== actor.branchId) throw new AppError('لا يمكن تعديل شحنة تابعة لفرع آخر.');
  await settle(updateDoc(doc(db(), COL.shipments, shipment.id), { groupId: null }));
  await logActivity(actor, 'grouped_shipments', `أخرج الشحنة "${shipment.name}" من مجموعتها`);
}

/** A line typed on the receiving screen. Same shape the offline queue stores. */
export type ReceiveLine = ReceiveLineOp;

/**
 * Checks and tidies a delivery before it is queued or applied: no line may lack a
 * size, and the same product, size and cost entered twice becomes one lot so the
 * shipment reads as one batch instead of a pile of fragments.
 */
export function prepareReceiveLines(lines: ReceiveLine[]): ReceiveLine[] {
  // A line with no size would be dropped silently and the delivery would look
  // smaller than what arrived, so it is an error rather than a filter.
  const missingSize = lines.filter((l) => l.qty > 0 && !l.size.trim());
  if (missingSize.length > 0)
    throw new AppError(`أدخل المقاس لـ "${missingSize[0]!.productName}" — السطر بدون مقاس لا يُحفظ.`);

  const merged = new Map<string, ReceiveLine>();
  for (const line of lines) {
    if (line.qty <= 0 || !line.size.trim()) continue;
    const size = line.size.trim();
    const qty = Math.floor(line.qty);
    const key = `${line.productId}|${size}|${line.costPrice}`;
    const existing = merged.get(key);
    merged.set(key, existing ? { ...existing, qty: existing.qty + qty } : { ...line, size, qty });
  }
  const valid = [...merged.values()];
  if (valid.length === 0) throw new AppError('أضف صنفاً واحداً بكمية أكبر من صفر.');
  return valid;
}

/**
 * Books goods from a shipment into stock as new lots.
 *
 * Each product is updated in its own transaction: a receiving run touches many
 * products, and Firestore transactions are per-document-set — keeping them small
 * means one bad row cannot roll back the whole delivery. Each product records
 * the operation id it applied, so running this again after a partial failure
 * only finishes the products that were missed.
 */
export async function applyReceive(
  opId: string,
  op: ReceiveOp,
  actor: { uid: string; name: string; branchId: BranchId },
): Promise<{ received: number }> {
  const shipmentSnap = await getDoc(doc(db(), COL.shipments, op.shipmentId));
  if (!shipmentSnap.exists()) throw new AppError('الشحنة المرتبطة بالاستلام غير موجودة.');
  const shipmentBranchId = (shipmentSnap.data().branchId as BranchId) ?? 'elobeid';
  if (shipmentBranchId !== actor.branchId) {
    throw new AppError('لا يمكن استلام شحنة تابعة لفرع آخر.');
  }

  const byProduct = new Map<string, ReceiveLine[]>();
  for (const line of op.lines) {
    byProduct.set(line.productId, [...(byProduct.get(line.productId) ?? []), line]);
  }

  let received = 0;
  let firstError: unknown = null;

  if (actor.branchId !== 'elobeid') {
    received = await receiveBranchInventory(
      actor.branchId,
      opId,
      op.shipmentId,
      op.receivedAt,
      actor.uid,
      op.lines.map((line) => ({
        productId: line.productId,
        size: line.size,
        qty: line.qty,
        costPrice: line.costPrice,
      })),
    );
    for (const [productId, productLines] of byProduct) {
      const productReceived = productLines.reduce((sum, line) => sum + line.qty, 0);
      await logActivity(
        actor,
        'received_stock',
        `استلم ${productReceived} قطعة من "${productLines[0]!.productName}" ضمن الشحنة "${op.shipmentName}" (${op.shipmentCode})`,
        `receive_${opId}_${productId}`,
      );
    }
    return { received };
  }

  for (const [productId, productLines] of byProduct) {
    try {
      const applied = await applyStockOperation(
        opId, productId, 'shipment_receive', actor.uid, (data) => {
          const next = normalizeStoredSizes(data);
          for (const line of productLines) {
            const index = next.findIndex((s) => s.size === line.size);
            const lot: StockLot = {
              shipmentId: op.shipmentId,
              qty: line.qty,
              costPrice: line.costPrice,
              receivedAt: op.receivedAt,
            };
            if (index === -1) next.push(reconcileSize({ size: line.size, qty: 0, lots: [lot] }));
            else next[index] = reconcileSize({ ...next[index]!, lots: [...next[index]!.lots, lot] });
          }
          return { sizes: next, appliedOps: markApplied(data, opId) };
        },
      );

      // Count and log outside the transaction body: Firestore may retry the
      // callback. A stable per-product activity id also prevents duplicate
      // audit entries when two devices replay the same receive operation.
      const productReceived = productLines.reduce((sum, l) => sum + l.qty, 0);
      if (applied) received += productReceived;
      // Re-issue the deterministic best-effort audit write on replay. Activity
      // logging is fire-and-forget and is not part of stock transaction atomicity.
      await logActivity(
        actor,
        'received_stock',
        `استلم ${productReceived} قطعة من "${productLines[0]!.productName}" ضمن الشحنة "${op.shipmentName}" (${op.shipmentCode})`,
        `receive_${opId}_${productId}`,
      );
    } catch (err) {
      // Keep going: the other products of the delivery still land, and the
      // operation stays queued so the failed one is retried.
      firstError ??= err;
    }
  }

  if (firstError) throw firstError;
  return { received };
}
