'use client';

import { useMemo, useState } from 'react';
import { useActor, useAuth } from '@/components/providers/AuthProvider';
import { useToast } from '@/components/providers/ToastProvider';
import { Button } from '@/components/ui/Button';
import { useConfirm } from '@/components/ui/Confirm';
import { ErrorBlock, SkeletonRows } from '@/components/ui/Feedback';
import { PageHeader } from '@/components/ui/PageHeader';
import { useBranches } from '@/lib/db/branches';
import { useBranchInventory } from '@/lib/db/branch-inventory';
import { AppError, errorMessage, COL } from '@/lib/db/collections';
import { useProducts } from '@/lib/db/products';
import {
  approveStockTransfer,
  cancelStockTransfer,
  receiveStockTransfer,
  rejectStockTransfer,
  requestStockTransfer,
  shipStockTransfer,
  useStockTransfers,
} from '@/lib/db/stock-transfers';
import { newDocId } from '@/lib/offline/outbox';
import type { BranchId } from '@/lib/types';

const STATUS: Record<string, string> = {
  pending: 'بانتظار الاعتماد',
  approved: 'معتمد — جاهز للإرسال',
  shipped: 'تم الإرسال — بانتظار الاستلام',
  partially_received: 'استلام جزئي',
  received: 'مكتمل',
  rejected: 'مرفوض',
  cancelled: 'ملغي',
};

function receiveOperationId(transferId: string, signature: string): string {
  let first = 2166136261;
  let second = 2246822519;
  const input = transferId + '|' + signature;
  for (let index = 0; index < input.length; index++) {
    const code = input.charCodeAt(index);
    first = Math.imul(first ^ code, 16777619);
    second = Math.imul(second ^ code, 3266489917);
  }
  return 'receive_' + (first >>> 0).toString(36) + (second >>> 0).toString(36);
}

export default function TransfersPage() {
  const { profile } = useAuth();
  const actor = useActor();
  const toast = useToast();
  const { confirm, dialog } = useConfirm();
  const { data: branches, loading: branchesLoading, error: branchesError } = useBranches();
  const { data: products, loading: productsLoading } = useProducts();
  const owner = profile?.role === 'owner';
  const [ownerSource, setOwnerSource] = useState<BranchId>('elobeid');
  const [destination, setDestination] = useState<BranchId>('omdurman');
  const source = owner ? ownerSource : (profile?.branchId ?? 'elobeid');
  const branchScope = owner ? null : (profile?.branchId ?? 'elobeid');
  const { data: inventory, loading: inventoryLoading, error: inventoryError } = useBranchInventory(source);
  const { data: transfers, loading: transfersLoading, error: transfersError } = useStockTransfers(branchScope);
  const [productId, setProductId] = useState('');
  const [size, setSize] = useState('');
  const [qty, setQty] = useState('1');
  const [lines, setLines] = useState<Array<{ productId: string; productName: string; size: string; qty: number }>>([]);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState('');
  const [receiveQuantities, setReceiveQuantities] = useState<Record<string, Record<string, string>>>({});

  const branchOptions = useMemo(() => branches.filter((branch) => branch.isActive), [branches]);

  const selectedInventory = inventory.find((row) => row.productId === productId);
  const selectedProduct = products.find((row) => row.id === productId);
  const availableSizes = selectedInventory?.sizes ?? [];
  const activeDestination = destination === source
    ? (branchOptions.find((branch) => branch.id !== source)?.id ?? destination)
    : destination;
  const sourceName = branches.find((branch) => branch.id === source)?.name ?? source;
  const destinationName = branches.find((branch) => branch.id === activeDestination)?.name ?? activeDestination;

  async function createRequest() {
    if (!lines.length) {
      toast.error('أضف صنفاً واحداً على الأقل.');
      return;
    }
    setBusy('create');
    try {
      const id = await requestStockTransfer(
        { sourceBranchId: source, destinationBranchId: activeDestination, lines, note },
        { uid: actor.uid, name: actor.name, role: profile?.role ?? 'employee', branchId: profile?.branchId ?? null },
      );
      toast.success('تم إنشاء طلب التحويل ' + id);
      setLines([]);
      setNote('');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy('');
    }
  }

  async function runAction(id: string, action: 'approve' | 'ship' | 'receive' | 'reject' | 'cancel') {
    setBusy(id);
    const transfer = transfers.find((row) => row.id === id);
    if (!transfer) {
      setBusy('');
      return;
    }
    const transferActor = {
      uid: actor.uid,
      name: actor.name,
      role: profile?.role ?? 'employee',
      branchId: profile?.branchId ?? null,
    };
    try {
      if (action === 'approve') await approveStockTransfer(id, transferActor);
      if (action === 'reject') await rejectStockTransfer(id, transferActor);
      if (action === 'cancel') await cancelStockTransfer(id, transferActor);
      if (action === 'ship') await shipStockTransfer(id, transferActor);
      if (action === 'receive') {
        const remaining = transfer.lines
          .map((line) => {
            const key = line.productId + '|' + line.size;
            const max = line.shippedQty - line.receivedQty;
            return {
              productId: line.productId,
              size: line.size,
              qty: Number(receiveQuantities[id]?.[key] ?? ''),
              max,
            };
          });
        if (remaining.some((line) => !Number.isInteger(line.qty) || line.qty < 0 || line.qty > line.max)
          || remaining.every((line) => line.qty === 0)) {
          throw new AppError('أدخل كميات صحيحة لا تتجاوز المتبقي، وبكمية واحدة على الأقل.');
        }
        // The operation key is derived from the transfer progress and submitted
        // quantities, so a retry after a lost response (even after page reload)
        // targets the same immutable event and cannot receive the same stock twice.
        const receiptLines = remaining
          .filter((line) => line.qty > 0)
          .map(({ productId, size, qty }) => ({ productId, size, qty }));
        const signature = transfer.lines
          .map((line) => line.productId + ':' + line.size + ':' + line.receivedQty)
          .join('|') + '::' + receiptLines
          .map((line) => line.productId + ':' + line.size + ':' + line.qty)
          .join('|');
        await receiveStockTransfer(
          id,
          receiveOperationId(id, signature),
          receiptLines,
          transferActor,
        );
        setReceiveQuantities((previous) => { const next = { ...previous }; delete next[id]; return next; });
      }
      toast.success(action === 'approve' ? 'تم اعتماد التحويل' : action === 'ship' ? 'تم إرسال التحويل' : action === 'receive' ? 'تم تأكيد استلام الكميات' : action === 'reject' ? 'تم رفض طلب التحويل' : 'تم إلغاء طلب التحويل');
    } catch (err) {
      toast.error(errorMessage(err));
    } finally {
      setBusy('');
    }
  }

  async function confirmTerminalAction(id: string, action: 'reject' | 'cancel') {
    const accepted = await confirm({
      title: action === 'reject' ? 'رفض طلب التحويل' : 'إلغاء طلب التحويل',
      message: action === 'reject'
        ? 'سيتم رفض الطلب ولن يتمكن الفرع المصدر من إرساله. هل تريد المتابعة؟'
        : 'سيتم إلغاء الطلب قبل الشحن. لن يتم تغيير المخزون. هل تريد المتابعة؟',
      confirmLabel: action === 'reject' ? 'رفض الطلب' : 'إلغاء الطلب',
      danger: true,
    });
    if (accepted) await runAction(id, action);
  }

  const canRequest = owner || Boolean(profile?.branchId);

  return (
    <>
      <PageHeader title="تحويلات الفروع" subtitle="طلب البضاعة وإرسالها واستلامها بين الفروع" />

      {branchesError ? <ErrorBlock message={branchesError} /> : null}
      {inventoryError ? <ErrorBlock message={inventoryError} /> : null}
      {transfersError ? <ErrorBlock message={transfersError} /> : null}

      {canRequest ? (
        <section className="surface mb-5 space-y-3 p-3.5">
          <h2 className="text-[0.98rem] font-extrabold">طلب تحويل مخزون</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-[0.8rem] font-bold">
              الفرع المرسل
              <select className="field mt-1" value={source} disabled={!owner} onChange={(event) => setOwnerSource(event.target.value as BranchId)}>
                {branchOptions.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
              </select>
            </label>
            <label className="block text-[0.8rem] font-bold">
              الفرع المستقبِل
              <select className="field mt-1" value={activeDestination} onChange={(event) => setDestination(event.target.value as BranchId)}>
                {branchOptions.filter((branch) => branch.id !== source).map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}
              </select>
            </label>
          </div>
          {inventoryLoading || productsLoading ? <SkeletonRows count={2} /> : (
            <div className="grid gap-3 sm:grid-cols-[1.4fr_1fr_0.6fr_auto] sm:items-end">
              <label className="block text-[0.8rem] font-bold">
                المنتج
                <select className="field mt-1" value={productId} onChange={(event) => { setProductId(event.target.value); setSize(''); }}>
                  <option value="">اختر المنتج</option>
                  {inventory.filter((row) => row.sizes.some((s) => s.qty > 0)).map((row) => (
                    <option key={row.productId} value={row.productId}>{products.find((product) => product.id === row.productId)?.name ?? row.productId}</option>
                  ))}
                </select>
              </label>
              <label className="block text-[0.8rem] font-bold">
                المقاس والمتاح
                <select className="field mt-1" value={size} onChange={(event) => setSize(event.target.value)}>
                  <option value="">اختر المقاس</option>
                  {availableSizes.filter((row) => row.qty > 0).map((row) => <option key={row.size} value={row.size}>{row.size} — {row.qty} متاح</option>)}
                </select>
              </label>
              <label className="block text-[0.8rem] font-bold">
                الكمية
                <input className="field mt-1" type="number" min="1" step="1" value={qty} onChange={(event) => setQty(event.target.value)} />
              </label>
              <Button
                variant="secondary"
                disabled={!productId || !size || !Number.isInteger(Number(qty)) || Number(qty) <= 0}
                onClick={() => {
                  const selected = availableSizes.find((row) => row.size === size);
                  if (!selected || Number(qty) > selected.qty) {
                    toast.error('الكمية أكبر من المتاح في الفرع المرسل.');
                    return;
                  }
                  const name = selectedProduct?.name ?? productId;
                  setLines((previous) => [...previous, { productId, productName: name, size, qty: Number(qty) }]);
                  setProductId('');
                  setSize('');
                  setQty('1');
                }}
              >
                إضافة الصنف
              </Button>
            </div>
          )}
          {lines.length ? (
            <div className="space-y-2 rounded-card border border-line p-3">
              {lines.map((line, index) => (
                <div key={line.productId + '|' + line.size + '|' + index} className="flex items-center gap-2 text-[0.82rem]">
                  <span className="min-w-0 flex-1">{line.productName} — {line.size} × {line.qty}</span>
                  <button className="text-bad" onClick={() => setLines((previous) => previous.filter((_, i) => i !== index))}>حذف</button>
                </div>
              ))}
            </div>
          ) : null}
          <label className="block text-[0.8rem] font-bold">
            ملاحظة (اختياري)
            <input className="field mt-1" value={note} onChange={(event) => setNote(event.target.value)} placeholder="سبب التحويل أو تفاصيل إضافية" />
          </label>
          <div className="flex items-center justify-between gap-3">
            <p className="text-[0.76rem] text-fg-3">{sourceName} → {destinationName}</p>
            <Button loading={busy === 'create'} disabled={busy !== '' || !lines.length || source === activeDestination || branchOptions.length < 2} onClick={() => void createRequest()}>
              إرسال طلب التحويل
            </Button>
          </div>
          <p className="text-[0.72rem] leading-relaxed text-fg-3">الطلب لا يخصم المخزون. الخصم يحدث عند إرسال التحويل بعد الاعتماد، والإضافة للفرع المستقبِل تحدث عند تأكيد الاستلام الفعلي.</p>
        </section>
      ) : null}

      <section className="space-y-3">
        <h2 className="text-[0.98rem] font-extrabold">طلبات التحويل</h2>
        {transfersLoading || branchesLoading ? <SkeletonRows count={3} /> : transfers.length === 0 ? (
          <div className="surface p-5 text-center text-[0.84rem] text-fg-3">ما في طلبات تحويل حالياً.</div>
        ) : transfers.map((transfer) => {
          const sourceBranch = branches.find((branch) => branch.id === transfer.sourceBranchId)?.name ?? transfer.sourceBranchId;
          const destinationBranch = branches.find((branch) => branch.id === transfer.destinationBranchId)?.name ?? transfer.destinationBranchId;
          const isManager = branches.find((branch) => branch.id === transfer.destinationBranchId)?.managerUid === actor.uid;
          const canApprove = owner || isManager;
          const canReject = owner || isManager;
          const canCancel = owner || profile?.branchId === transfer.sourceBranchId;
          const canShip = owner || profile?.branchId === transfer.sourceBranchId;
          const canReceive = owner || profile?.branchId === transfer.destinationBranchId;
          return (
            <article key={transfer.id} className="surface space-y-3 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-extrabold">{sourceBranch} ← {destinationBranch}</p>
                  <p className="text-[0.7rem] text-fg-3">رقم الطلب: {transfer.id}</p>
                </div>
                <span className="chip bg-sunken text-fg-2">{STATUS[transfer.status] ?? transfer.status}</span>
              </div>
              {transfer.rejectionReason ? <p className="text-[0.76rem] text-bad">سبب الرفض: {transfer.rejectionReason}</p> : null}
              <ul className="space-y-1 border-y border-line py-2 text-[0.8rem]">
                {transfer.lines.map((line) => (
                  <li key={line.productId + '|' + line.size}>
                    {line.productName} — {line.size}: مطلوب {line.requestedQty}، أُرسل {line.shippedQty}، استُلم {line.receivedQty}
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap gap-2">
                {transfer.status === 'pending' && canApprove ? <Button size="sm" loading={busy === transfer.id} disabled={busy !== ''} onClick={() => void runAction(transfer.id, 'approve')}>اعتماد التحويل</Button> : null}
                {transfer.status === 'pending' && canReject ? <Button size="sm" variant="secondary" disabled={busy !== ''} onClick={() => void confirmTerminalAction(transfer.id, 'reject')}>رفض الطلب</Button> : null}
                {(transfer.status === 'pending' || transfer.status === 'approved') && canCancel ? <Button size="sm" variant="ghost" disabled={busy !== ''} onClick={() => void confirmTerminalAction(transfer.id, 'cancel')}>إلغاء الطلب</Button> : null}
                {transfer.status === 'approved' && canShip ? <Button size="sm" loading={busy === transfer.id} disabled={busy !== ''} onClick={() => void runAction(transfer.id, 'ship')}>تأكيد الإرسال</Button> : null}
                {(transfer.status === 'shipped' || transfer.status === 'partially_received') && canReceive ? (
                  <div className="w-full space-y-2 rounded-card border border-line p-3">
                    <p className="text-[0.76rem] font-bold text-fg-2">أدخل الكمية المستلمة فعلياً لكل مقاس (يمكن الاستلام على دفعات)</p>
                    {transfer.lines.filter((line) => line.shippedQty > line.receivedQty).map((line) => {
                      const key = line.productId + '|' + line.size;
                      const remaining = line.shippedQty - line.receivedQty;
                      return (
                        <label key={key} className="flex items-center gap-3 text-[0.8rem]">
                          <span className="min-w-0 flex-1">{line.productName} — {line.size} (متبقي {remaining})</span>
                          <input
                            className="field w-24"
                            type="number"
                            min="0"
                            max={remaining}
                            step="1"
                            value={receiveQuantities[transfer.id]?.[key] ?? ''}
                            onChange={(event) => setReceiveQuantities((previous) => ({
                              ...previous,
                              [transfer.id]: { ...(previous[transfer.id] ?? {}), [key]: event.target.value },
                            }))}
                          />
                        </label>
                      );
                    })}
                    <Button size="sm" loading={busy === transfer.id} disabled={busy !== '' || transfer.lines.every((line) => line.receivedQty >= line.shippedQty)} onClick={() => void runAction(transfer.id, 'receive')}>تأكيد الكمية المستلمة</Button>
                  </div>
                ) : null}
              </div>
            </article>
          );
        })}
      </section>
      {dialog}
    </>
  );
}
