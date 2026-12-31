'use client';

import { useEffect, useMemo, useState } from 'react';
import { useActor, useAuth } from '@/components/providers/AuthProvider';
import { useToast } from '@/components/providers/ToastProvider';
import { Button } from '@/components/ui/Button';
import { ErrorBlock, SkeletonRows } from '@/components/ui/Feedback';
import { PageHeader } from '@/components/ui/PageHeader';
import { adjustBranchInventory, useBranchInventory } from '@/lib/db/branch-inventory';
import { useBranches } from '@/lib/db/branches';
import { errorMessage } from '@/lib/db/collections';
import { useProducts } from '@/lib/db/products';
import { newDocId } from '@/lib/offline/outbox';
import { num } from '@/lib/format';
import type { BranchId, BranchInventory, Product } from '@/lib/types';

export default function BranchInventoryPage() {
  const { isOwner } = useAuth();
  const actor = useActor();
  const toast = useToast();
  const { data: branches, loading: branchesLoading, error: branchesError } = useBranches();
  const { data: products, loading: productsLoading, error: productsError } = useProducts();
  const [branchId, setBranchId] = useState<BranchId>('elobeid');
  const { data: inventory, loading: inventoryLoading, error: inventoryError } = useBranchInventory(branchId);

  if (!isOwner) return <ErrorBlock message="إدارة مخزون الفروع متاحة للمالك فقط." />;

  const activeBranches = branches.filter((branch) => branch.isActive);
  const loading = branchesLoading || productsLoading || inventoryLoading;
  const branchName = activeBranches.find((branch) => branch.id === branchId)?.name ?? branchId;

  return (
    <>
      <PageHeader title="مخزون الفروع" subtitle="كميات ودفعات مستقلة لكل فرع" />
      {branchesError ? <ErrorBlock message={branchesError} /> : null}
      {productsError ? <ErrorBlock message={productsError} /> : null}
      {inventoryError ? <ErrorBlock message={inventoryError} /> : null}

      <label className="mb-4 block text-[0.82rem] font-bold">
        الفرع الذي تدير مخزونه
        <select className="field mt-1" value={branchId} onChange={(event) => setBranchId(event.target.value as BranchId)}>
          {activeBranches.map((branch) => (
            <option key={branch.id} value={branch.id}>{branch.name}</option>
          ))}
        </select>
      </label>

      {loading ? <SkeletonRows count={5} /> : activeBranches.length === 0 ? (
        <ErrorBlock message="لم تُهيأ الفروع بعد. جهّز الأبيض وأم درمان من صفحة الفريق." />
      ) : (
        <>
          <div className="surface mb-3 p-3">
            <p className="text-[0.86rem] font-extrabold">{branchName}</p>
            <p className="mt-1 text-[0.75rem] leading-relaxed text-fg-3">
              التعديل هنا يخص هذا الفرع فقط. الزيادة تُسجّل كدفعة جديدة بتكلفتها، والنقص يستهلك من الكميات الموجودة دون تغيير تكلفة الدفعات المتبقية.
            </p>
          </div>
          <div className="space-y-2">
            {products.filter((product) => !product.isArchived).map((product) => (
              <BranchInventoryRow
                key={product.id}
                product={product}
                inventory={inventory.find((row) => row.productId === product.id)}
                branchId={branchId}
                actorUid={actor.uid}
                onSaved={() => toast.success('تم تحديث مخزون ' + product.name + ' في ' + branchName)}
                onError={(message) => toast.error(message)}
              />
            ))}
          </div>
        </>
      )}
    </>
  );
}

function BranchInventoryRow({
  product,
  inventory,
  branchId,
  actorUid,
  onSaved,
  onError,
}: {
  product: Product;
  inventory?: BranchInventory;
  branchId: BranchId;
  actorUid: string;
  onSaved: () => void;
  onError: (message: string) => void;
}) {
  const rows = useMemo(() => {
    const sizes = new Set([...product.sizes.map((row) => row.size), ...(inventory?.sizes ?? []).map((row) => row.size)]);
    return [...sizes].sort((a, b) => {
      const na = Number(a);
      const nb = Number(b);
      if (!Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
      return a.localeCompare(b, 'ar');
    });
  }, [product.sizes, inventory?.sizes]);

  const [values, setValues] = useState<Record<string, { qty: string; cost: string }>>({});
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const next: Record<string, { qty: string; cost: string }> = {};
    for (const size of rows) {
      const stock = inventory?.sizes.find((row) => row.size === size);
      const qty = stock?.qty ?? 0;
      const lotValue = stock?.lots.reduce((sum, lot) => sum + lot.qty * lot.costPrice, 0) ?? 0;
      const average = qty > 0 ? lotValue / qty : product.costPrice;
      next[size] = { qty: String(qty), cost: String(Math.round(average)) };
    }
    setValues(next);
  }, [rows, inventory?.sizes, product.costPrice]);

  const currentUnits = inventory?.sizes.reduce((sum, row) => sum + row.qty, 0) ?? 0;

  async function save() {
    const moves: Array<{ size: string; delta: number; costPrice: number; remove?: boolean }> = [];
    for (const size of rows) {
      const current = inventory?.sizes.find((row) => row.size === size)?.qty ?? 0;
      const target = Number(values[size]?.qty ?? current);
      const costPrice = Number(values[size]?.cost ?? product.costPrice);
      if (!Number.isInteger(target) || target < 0 || !Number.isFinite(costPrice) || costPrice < 0) {
        onError('أدخل كمية صحيحة غير سالبة وتكلفة صحيحة لكل مقاس.');
        return;
      }
      if (target !== current) moves.push({ size, delta: target - current, costPrice, remove: target === 0 });
    }
    if (moves.length === 0) {
      onError('ما في تغيير جديد لحفظه.');
      return;
    }

    setBusy(true);
    try {
      await adjustBranchInventory(branchId, product.id, newDocId('inventory'), actorUid, moves);
      onSaved();
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="surface overflow-hidden">
      <div className="flex items-center justify-between gap-3 border-b border-line px-3.5 py-3">
        <div className="min-w-0">
          <p className="truncate text-[0.9rem] font-extrabold">{product.name}</p>
          <p className="text-[0.72rem] text-fg-3">{product.brand ?? product.category} · {num(currentUnits)} قطعة في الفرع</p>
        </div>
        <Button size="sm" loading={busy} disabled={busy} onClick={() => void save()}>حفظ</Button>
      </div>
      <div className="grid grid-cols-[0.55fr_0.8fr_1fr] gap-2 px-3.5 py-2 text-[0.7rem] font-bold text-fg-3">
        <span>المقاس</span><span>الكمية</span><span>تكلفة القطعة للزيادة</span>
      </div>
      {rows.length === 0 ? (
        <p className="px-3.5 pb-3 text-[0.78rem] text-fg-3">لا توجد مقاسات لهذا المنتج.</p>
      ) : rows.map((size) => (
        <div key={size} className="grid grid-cols-[0.55fr_0.8fr_1fr] items-center gap-2 border-t border-line px-3.5 py-2">
          <span className="tnum font-display font-black">{size}</span>
          <input
            className="field !h-9 !py-1 text-center"
            type="number"
            min="0"
            step="1"
            value={values[size]?.qty ?? '0'}
            onChange={(event) => setValues((current) => ({ ...current, [size]: { ...(current[size] ?? { qty: '0', cost: String(product.costPrice) }), qty: event.target.value } }))}
            aria-label={`كمية مقاس ${size} من ${product.name}`}
          />
          <input
            className="field !h-9 !py-1 text-center"
            type="number"
            min="0"
            step="1"
            value={values[size]?.cost ?? String(product.costPrice)}
            onChange={(event) => setValues((current) => ({ ...current, [size]: { ...(current[size] ?? { qty: '0', cost: String(product.costPrice) }), cost: event.target.value } }))}
            aria-label={`تكلفة قطعة مقاس ${size} من ${product.name}`}
          />
        </div>
      ))}
    </article>
  );
}
