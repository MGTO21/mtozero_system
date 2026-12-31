'use client';

import { collection, doc, or, query, runTransaction, serverTimestamp, where } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { useLiveQuery } from '@/lib/hooks/useFirestore';
import type { BranchId, ConsumedLot, SizeStock, StockTransfer, StockTransferLine } from '@/lib/types';
import { AppError, COL } from './collections';
import { branchInventoryId, requireMoved } from './branch-inventory';
import { consumeFifo, reconcileSize } from './sale-math';
import { normalizeStoredSizes } from './products';

type TransferActor = { uid: string; name: string; role: string; branchId: BranchId | null };
type RequestLine = { productId: string; productName: string; size: string; qty: number };

function mapTransfer(id: string, raw: Record<string, unknown>): StockTransfer {
  return {
    id,
    sourceBranchId: String(raw.sourceBranchId ?? '') as BranchId,
    destinationBranchId: String(raw.destinationBranchId ?? '') as BranchId,
    status: raw.status as StockTransfer['status'],
    lines: Array.isArray(raw.lines) ? raw.lines as StockTransferLine[] : [],
    requestedBy: String(raw.requestedBy ?? ''),
    requestedByName: String(raw.requestedByName ?? ''),
    approvedBy: (raw.approvedBy as string) ?? null,
    approvedByName: (raw.approvedByName as string) ?? null,
    shippedBy: (raw.shippedBy as string) ?? null,
    receivedBy: (raw.receivedBy as string) ?? null,
    rejectedBy: (raw.rejectedBy as string) ?? null,
    rejectedByName: (raw.rejectedByName as string) ?? null,
    rejectionReason: (raw.rejectionReason as string) || undefined,
    cancelledBy: (raw.cancelledBy as string) ?? null,
    cancelledByName: (raw.cancelledByName as string) ?? null,
    note: (raw.note as string) || undefined,
    createdAt: (raw.createdAt as StockTransfer['createdAt']) ?? null,
    updatedAt: (raw.updatedAt as StockTransfer['updatedAt']) ?? null,
  };
}

/** Transfers visible to one branch (incoming and outgoing), or all for the owner. */
export function useStockTransfers(branchId: BranchId | null) {
  return useLiveQuery<StockTransfer>(
    () => branchId
      ? query(
          collection(db(), COL.stockTransfers),
          or(
            where('sourceBranchId', '==', branchId),
            where('destinationBranchId', '==', branchId),
          ),
        )
      : query(collection(db(), COL.stockTransfers)),
    [branchId],
    mapTransfer,
  );
}

function requireActor(actor: TransferActor) {
  if (!actor.uid) throw new AppError('تعذّر التحقق من حساب المستخدم.');
}

function requireBranch(actor: TransferActor, branchId: BranchId) {
  if (actor.role !== 'owner' && actor.branchId !== branchId) {
    throw new AppError('ما عندك صلاحية للعمل على مخزون الفرع المحدد.');
  }
}

/** Creates a request only; source stock remains untouched until dispatch. */
export async function requestStockTransfer(
  input: { sourceBranchId: BranchId; destinationBranchId: BranchId; lines: RequestLine[]; note?: string },
  actor: TransferActor,
): Promise<string> {
  requireActor(actor);
  requireBranch(actor, input.sourceBranchId);
  if (input.sourceBranchId === input.destinationBranchId) throw new AppError('اختر فرعاً مختلفاً للتحويل.');
  if (input.lines.length === 0) throw new AppError('أضف صنفاً واحداً على الأقل للتحويل.');
  const merged = new Map<string, RequestLine>();
  for (const line of input.lines) {
    const qty = line.qty;
    if (!line.productId || !line.size.trim() || !Number.isInteger(qty) || qty <= 0) throw new AppError('راجع الصنف والمقاس والكمية في طلب التحويل.');
    const key = line.productId + '|' + line.size.trim();
    const previous = merged.get(key);
    merged.set(key, previous
      ? { ...previous, qty: previous.qty + qty }
      : { ...line, size: line.size.trim(), qty });
  }
  const lines: StockTransferLine[] = [...merged.values()].map((line) => ({
    productId: line.productId,
    productName: line.productName,
    size: line.size,
    requestedQty: line.qty,
    approvedQty: 0,
    shippedQty: 0,
    receivedQty: 0,
    lots: [],
  }));
  const transferRef = doc(collection(db(), COL.stockTransfers));
  const eventRef = doc(db(), COL.stockTransferEvents, transferRef.id + '_requested');
  await runTransaction(db(), async (tx) => {
    const sourceBranch = await tx.get(doc(db(), COL.branches, input.sourceBranchId));
    const destinationBranch = await tx.get(doc(db(), COL.branches, input.destinationBranchId));
    if (!sourceBranch.exists() || sourceBranch.data().isActive === false) {
      throw new AppError('الفرع المرسل غير موجود أو غير نشط.');
    }
    if (!destinationBranch.exists() || destinationBranch.data().isActive === false) {
      throw new AppError('الفرع المستقبِل غير موجود أو غير نشط.');
    }
    tx.set(transferRef, {
      sourceBranchId: input.sourceBranchId,
      destinationBranchId: input.destinationBranchId,
      status: 'pending',
      lines,
      requestedBy: actor.uid,
      requestedByName: actor.name,
      note: input.note?.trim() || null,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    tx.set(eventRef, {
      transferId: transferRef.id,
      sourceBranchId: input.sourceBranchId,
      destinationBranchId: input.destinationBranchId,
      action: 'requested',
      actorUid: actor.uid,
      actorName: actor.name,
      createdAt: serverTimestamp(),
    });
  });
  return transferRef.id;
}

/** Approval is granted by the owner or the destination branch's designated manager. */
export async function approveStockTransfer(transferId: string, actor: TransferActor): Promise<void> {
  requireActor(actor);
  const transferRef = doc(db(), COL.stockTransfers, transferId);
  const eventRef = doc(db(), COL.stockTransferEvents, transferId + '_approved');
  await runTransaction(db(), async (tx) => {
    const transferSnap = await tx.get(transferRef);
    if (!transferSnap.exists()) throw new AppError('طلب التحويل غير موجود.');
    const transfer = mapTransfer(transferSnap.id, transferSnap.data());
    if (transfer.status !== 'pending') throw new AppError('طلب التحويل لم يعد بانتظار الاعتماد.');
    const branchSnap = await tx.get(doc(db(), COL.branches, transfer.destinationBranchId));
    const managerUid = branchSnap.exists() ? String(branchSnap.data().managerUid ?? '') : '';
    if (actor.role !== 'owner' && (!managerUid || managerUid !== actor.uid)) {
      throw new AppError('اعتماد التحويل متاح للمالك أو مدير الفرع المستقبِل فقط.');
    }
    const approvedLines = transfer.lines.map((line) => ({ ...line, approvedQty: line.requestedQty }));
    tx.update(transferRef, {
      status: 'approved',
      lines: approvedLines,
      approvedBy: actor.uid,
      approvedByName: actor.name,
      updatedAt: serverTimestamp(),
    });
    tx.set(eventRef, {
      transferId,
      sourceBranchId: transfer.sourceBranchId,
      destinationBranchId: transfer.destinationBranchId,
      action: 'approved',
      actorUid: actor.uid,
      actorName: actor.name,
      createdAt: serverTimestamp(),
    });
  });
}

/** Rejects a pending request; only the owner or destination manager may do this. */
export async function rejectStockTransfer(
  transferId: string,
  actor: TransferActor,
  reason = '',
): Promise<void> {
  requireActor(actor);
  const transferRef = doc(db(), COL.stockTransfers, transferId);
  const eventRef = doc(db(), COL.stockTransferEvents, transferId + '_rejected');
  await runTransaction(db(), async (tx) => {
    const transferSnap = await tx.get(transferRef);
    if (!transferSnap.exists()) throw new AppError('طلب التحويل غير موجود.');
    const transfer = mapTransfer(transferSnap.id, transferSnap.data());
    if (transfer.status !== 'pending') throw new AppError('لا يمكن رفض طلب بعد اعتماده أو إرساله.');
    const branchSnap = await tx.get(doc(db(), COL.branches, transfer.destinationBranchId));
    const managerUid = branchSnap.exists() ? String(branchSnap.data().managerUid ?? '') : '';
    if (actor.role !== 'owner' && managerUid !== actor.uid) {
      throw new AppError('رفض التحويل متاح للمالك أو مدير الفرع المستقبِل فقط.');
    }
    tx.update(transferRef, {
      status: 'rejected',
      rejectedBy: actor.uid,
      rejectedByName: actor.name,
      rejectionReason: reason.trim() || null,
      updatedAt: serverTimestamp(),
    });
    tx.set(eventRef, {
      transferId,
      sourceBranchId: transfer.sourceBranchId,
      destinationBranchId: transfer.destinationBranchId,
      action: 'rejected',
      actorUid: actor.uid,
      actorName: actor.name,
      reason: reason.trim() || null,
      createdAt: serverTimestamp(),
    });
  });
}

/** Cancels a request before dispatch; source branch staff or owner may cancel it. */
export async function cancelStockTransfer(transferId: string, actor: TransferActor): Promise<void> {
  requireActor(actor);
  const transferRef = doc(db(), COL.stockTransfers, transferId);
  const eventRef = doc(db(), COL.stockTransferEvents, transferId + '_cancelled');
  await runTransaction(db(), async (tx) => {
    const transferSnap = await tx.get(transferRef);
    if (!transferSnap.exists()) throw new AppError('طلب التحويل غير موجود.');
    const transfer = mapTransfer(transferSnap.id, transferSnap.data());
    requireBranch(actor, transfer.sourceBranchId);
    if (transfer.status !== 'pending' && transfer.status !== 'approved') {
      throw new AppError('لا يمكن إلغاء تحويل بعد إرساله.');
    }
    tx.update(transferRef, {
      status: 'cancelled',
      cancelledBy: actor.uid,
      cancelledByName: actor.name,
      updatedAt: serverTimestamp(),
    });
    tx.set(eventRef, {
      transferId,
      sourceBranchId: transfer.sourceBranchId,
      destinationBranchId: transfer.destinationBranchId,
      action: 'cancelled',
      actorUid: actor.uid,
      actorName: actor.name,
      createdAt: serverTimestamp(),
    });
  });
}

/** Deducts FIFO lots from the source and marks the transfer shipped atomically. */
export async function shipStockTransfer(transferId: string, actor: TransferActor): Promise<void> {
  requireActor(actor);
  const transferRef = doc(db(), COL.stockTransfers, transferId);
  const eventRef = doc(db(), COL.stockTransferEvents, transferId + '_shipped');
  await runTransaction(db(), async (tx) => {
    const transferSnap = await tx.get(transferRef);
    if (!transferSnap.exists()) throw new AppError('طلب التحويل غير موجود.');
    const transfer = mapTransfer(transferSnap.id, transferSnap.data());
    requireBranch(actor, transfer.sourceBranchId);
    if (transfer.status !== 'approved') throw new AppError('لا يمكن إرسال تحويل غير معتمد.');
    const productIds = [...new Set(transfer.lines.map((line) => line.productId))];
    const refs = productIds.map((id) => doc(db(), COL.inventory, branchInventoryId(transfer.sourceBranchId, id)));
    const snapshots = await Promise.all(refs.map((ref) => tx.get(ref)));
    if (transfer.sourceBranchId === 'elobeid') await Promise.all(productIds.map((id) => requireMoved(tx, id)));
    const nextByProduct = new Map<string, SizeStock[]>();
    const lines = transfer.lines.map((line) => {
      const index = productIds.indexOf(line.productId);
      const snap = snapshots[index]!;
      if (!snap.exists()) throw new AppError('مخزون أحد المنتجات غير موجود في الفرع المرسل.');
      const raw = snap.data();
      const sizes = normalizeStoredSizes(raw);
      const sizeIndex = sizes.findIndex((row) => row.size === line.size);
      if (sizeIndex < 0) throw new AppError('المقاس ' + line.size + ' غير موجود في مخزون ' + line.productName + '.');
      const currentSizes = nextByProduct.get(line.productId) ?? sizes;
      const currentIndex = currentSizes.findIndex((row) => row.size === line.size);
      const current = currentSizes[currentIndex]!;
      const held = Math.max(0, Number((raw.reservedBySize as Record<string, number> | undefined)?.[line.size] ?? 0));
      if (current.qty - held < line.approvedQty) {
        throw new AppError('المتوفر (بدون حجوزات الموقع) من ' + line.productName + ' مقاس ' + line.size + ' هو ' + Math.max(0, current.qty - held) + ' فقط.');
      }
      const consumed = consumeFifo(current, line.approvedQty);
      const updated = currentSizes.map((row, i) => i === currentIndex ? reconcileSize({ ...row, lots: consumed.lots }) : row);
      nextByProduct.set(line.productId, updated);
      return { ...line, shippedQty: line.approvedQty, receivedQty: 0, lots: consumed.taken };
    });
    for (let i = 0; i < productIds.length; i++) {
      const id = productIds[i]!;
      tx.update(refs[i]!, { sizes: nextByProduct.get(id), updatedAt: serverTimestamp() });
    }
    tx.update(transferRef, { status: 'shipped', lines, shippedBy: actor.uid, updatedAt: serverTimestamp() });
    tx.set(eventRef, {
      transferId,
      sourceBranchId: transfer.sourceBranchId,
      destinationBranchId: transfer.destinationBranchId,
      action: 'shipped',
      actorUid: actor.uid,
      actorName: actor.name,
      createdAt: serverTimestamp(),
    });
  });
}

/**
 * Records physical receipt, including partial receipts. The destination only
 * gains the lots corresponding to quantities physically confirmed in this call.
 */
export async function receiveStockTransfer(
  transferId: string,
  operationId: string,
  quantities: Array<{ productId: string; size: string; qty: number }>,
  actor: TransferActor,
): Promise<void> {
  requireActor(actor);
  const transferRef = doc(db(), COL.stockTransfers, transferId);
  if (!operationId) throw new AppError('معرّف عملية الاستلام غير صالح.');
  const eventRef = doc(db(), COL.stockTransferEvents, transferId + '_receive_' + encodeURIComponent(operationId));
  await runTransaction(db(), async (tx) => {
    const eventSnap = await tx.get(eventRef);
    if (eventSnap.exists()) return;
    const transferSnap = await tx.get(transferRef);
    if (!transferSnap.exists()) throw new AppError('طلب التحويل غير موجود.');
    const transfer = mapTransfer(transferSnap.id, transferSnap.data());
    requireBranch(actor, transfer.destinationBranchId);
    if (transfer.status !== 'shipped' && transfer.status !== 'partially_received') {
      throw new AppError('التحويل غير جاهز للاستلام.');
    }
    const requested = new Map<string, number>();
    let totalReceived = 0;
    for (const item of quantities) {
      const qty = item.qty;
      if (!Number.isInteger(qty) || qty < 0) throw new AppError('كمية الاستلام لا يمكن أن تكون سالبة.');
      const key = item.productId + '|' + item.size;
      requested.set(key, (requested.get(key) ?? 0) + qty);
      totalReceived += qty;
    }
    if (totalReceived <= 0) throw new AppError('أدخل كمية واحدة على الأقل للاستلام.');
    const changedLines = transfer.lines.map((line) => {
      const key = line.productId + '|' + line.size;
      const qty = requested.get(key) ?? 0;
      if (qty > line.shippedQty - line.receivedQty) {
        throw new AppError('كمية الاستلام أكبر من المتبقي في التحويل.');
      }
      return { ...line, receivedQty: line.receivedQty + qty };
    });
    for (const key of requested.keys()) {
      if (!transfer.lines.some((line) => line.productId + '|' + line.size === key)) {
        throw new AppError('يوجد مقاس في الاستلام غير موجود في التحويل.');
      }
    }
    const productIds = [...new Set(transfer.lines.filter((line) => (requested.get(line.productId + '|' + line.size) ?? 0) > 0).map((line) => line.productId))];
    const refs = productIds.map((id) => doc(db(), COL.inventory, branchInventoryId(transfer.destinationBranchId, id)));
    const snapshots = await Promise.all(refs.map((ref) => tx.get(ref)));
    if (transfer.destinationBranchId === 'elobeid') await Promise.all(productIds.map((id) => requireMoved(tx, id)));
    const nextByProduct = new Map<string, SizeStock[]>();
    for (const id of productIds) {
      const snap = snapshots[productIds.indexOf(id)]!;
      const sizes: SizeStock[] = snap.exists() ? normalizeStoredSizes(snap.data()) : [];
      nextByProduct.set(id, sizes);
    }
    for (const line of transfer.lines) {
      const key = line.productId + '|' + line.size;
      const qty = requested.get(key) ?? 0;
      if (qty === 0) continue;
      let remaining = qty;
      let skip = line.receivedQty;
      const incoming: ConsumedLot[] = [];
      for (const lot of line.lots) {
        if (skip >= lot.qty) { skip -= lot.qty; continue; }
        const available = lot.qty - skip;
        const take = Math.min(remaining, available);
        if (take > 0) incoming.push({ ...lot, qty: take });
        remaining -= take;
        skip = 0;
        if (remaining === 0) break;
      }
      if (remaining !== 0) throw new AppError('تفاصيل دفعات التحويل لا تطابق الكمية المرسلة.');
      const sizes = nextByProduct.get(line.productId)!;
      const sizeIndex = sizes.findIndex((row) => row.size === line.size);
      const lots = incoming.map((lot) => ({
        shipmentId: lot.shipmentId,
        qty: lot.qty,
        costPrice: lot.costPrice,
        receivedAt: lot.receivedAt,
      }));
      if (sizeIndex < 0) sizes.push(reconcileSize({ size: line.size, qty: 0, lots }));
      else sizes[sizeIndex] = reconcileSize({ ...sizes[sizeIndex]!, lots: [...sizes[sizeIndex]!.lots, ...lots] });
    }
    for (let i = 0; i < productIds.length; i++) {
      const id = productIds[i]!;
      const snap = snapshots[i]!;
      tx.set(refs[i]!, {
        branchId: transfer.destinationBranchId,
        productId: id,
        sizes: nextByProduct.get(id),
        reservedBySize: snap.exists() ? (snap.data().reservedBySize ?? {}) : {},
        appliedOps: snap.exists() && Array.isArray(snap.data().appliedOps) ? snap.data().appliedOps : [],
        updatedAt: serverTimestamp(),
      });
    }
    const complete = changedLines.every((line) => line.receivedQty === line.shippedQty);
    tx.update(transferRef, {
      status: complete ? 'received' : 'partially_received',
      lines: changedLines,
      receivedBy: actor.uid,
      updatedAt: serverTimestamp(),
    });
    tx.set(eventRef, {
      transferId,
      sourceBranchId: transfer.sourceBranchId,
      destinationBranchId: transfer.destinationBranchId,
      action: complete ? 'received' : 'partially_received',
      operationId,
      actorUid: actor.uid,
      actorName: actor.name,
      createdAt: serverTimestamp(),
    });
  });
}
