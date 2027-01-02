'use client';

import { useEffect, useState } from 'react';
import { useActor, useAuth } from '@/components/providers/AuthProvider';
import { useToast } from '@/components/providers/ToastProvider';
import { Button } from '@/components/ui/Button';
import { ErrorBlock, SkeletonRows } from '@/components/ui/Feedback';
import { PageHeader } from '@/components/ui/PageHeader';
import { useBranches } from '@/lib/db/branches';
import { saveBranchProduct, useBranchProducts } from '@/lib/db/branch-inventory';
import { errorMessage } from '@/lib/db/collections';
import { useProducts } from '@/lib/db/products';
import type { BranchProduct, Product, BranchId } from '@/lib/types';

export default function BranchPricingPage() {
  const actor = useActor();
  const { profile } = useAuth();
  const toast = useToast();
  const { data: branches, loading: branchesLoading, error: branchesError } = useBranches();
  const { data: products, loading: productsLoading, error: productsError } = useProducts();
  const [branchId, setBranchId] = useState<BranchId>('elobeid');
  const { data: settings, loading: settingsLoading, error: settingsError } = useBranchProducts(branchId);

  return (
    <>
      <PageHeader title="أسعار الفروع" subtitle="كل فرع عنده سعر بيع وتوفر مستقلين" />
      {branchesError ? <ErrorBlock message={branchesError} /> : null}
      {productsError ? <ErrorBlock message={productsError} /> : null}
      {settingsError ? <ErrorBlock message={settingsError} /> : null}
      <label className="mb-4 block text-[0.82rem] font-bold">
        الفرع
        <select className="field mt-1" value={branchId} onChange={(event) => setBranchId(event.target.value as BranchId)}>
          {branches.filter((branch) => branch.isActive).map((branch) => (
            <option key={branch.id} value={branch.id}>{branch.name}</option>
          ))}
        </select>
      </label>
      {branchesLoading || productsLoading || settingsLoading ? <SkeletonRows count={5} /> : branches.length === 0 ? (
        <ErrorBlock message="ما في سجلات للفروع. جهّز الأبيض وأم درمان من صفحة الفريق أولاً." />
      ) : (
        <div className="space-y-2">
          {products.filter((product) => !product.isArchived).map((product) => (
            <BranchPriceRow
              key={product.id}
              product={product}
              setting={settings.find((row) => row.productId === product.id)}
              branchId={branchId}
              actor={{ uid: actor.uid, role: profile?.role ?? '' }}
              onSaved={() => toast.success('تم حفظ إعدادات ' + product.name)}
              onError={(message) => toast.error(message)}
            />
          ))}
        </div>
      )}
    </>
  );
}

function BranchPriceRow({
  product,
  setting,
  branchId,
  actor,
  onSaved,
  onError,
}: {
  product: Product;
  setting?: BranchProduct;
  branchId: BranchId;
  actor: { uid: string; role: string };
  onSaved: () => void;
  onError: (message: string) => void;
}) {
  const [price, setPrice] = useState(String(setting?.sellPrice ?? product.sellPrice));
  const [threshold, setThreshold] = useState(String(setting?.lowStockThreshold ?? product.lowStockThreshold));
  const [available, setAvailable] = useState(setting?.isAvailable ?? true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setPrice(String(setting?.sellPrice ?? product.sellPrice));
    setThreshold(String(setting?.lowStockThreshold ?? product.lowStockThreshold));
    setAvailable(setting?.isAvailable ?? true);
  }, [setting?.sellPrice, setting?.lowStockThreshold, setting?.isAvailable, product.sellPrice, product.lowStockThreshold]);

  async function save() {
    const sellPrice = Number(price);
    const lowStockThreshold = Number(threshold);
    if (!Number.isFinite(sellPrice) || sellPrice < 0 || !Number.isInteger(lowStockThreshold) || lowStockThreshold < 0) {
      onError('راجع سعر البيع وحد التنبيه.');
      return;
    }
    setBusy(true);
    try {
      await saveBranchProduct(
        { uid: actor.uid, role: 'owner' },
        { branchId, productId: product.id, sellPrice, lowStockThreshold, isAvailable: available },
      );
      onSaved();
    } catch (err) {
      onError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <article className="surface grid gap-3 p-3 sm:grid-cols-[1.2fr_0.7fr_0.7fr_auto] sm:items-center">
      <div className="min-w-0">
        <p className="truncate text-[0.9rem] font-extrabold">{product.name}</p>
        <p className="text-[0.72rem] text-fg-3">{product.brand ?? product.category} · {setting ? 'إعداد فرعي محفوظ' : product.intakeBranch && (product.costPrice <= 0 || product.sellPrice <= 0) ? 'منتج جديد من الفرع — حدد التكلفة والسعر من تعديل المنتج' : 'يستخدم سعر المنتج كقيمة ابتدائية'}</p>
      </div>
      <label className="text-[0.76rem] font-bold">
        سعر البيع
        <input className="field mt-1" type="number" min="0" step="1" value={price} onChange={(event) => setPrice(event.target.value)} />
      </label>
      <label className="text-[0.76rem] font-bold">
        حد التنبيه
        <input className="field mt-1" type="number" min="0" step="1" value={threshold} onChange={(event) => setThreshold(event.target.value)} />
      </label>
      <div className="flex items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-[0.76rem] font-bold">
          <input type="checkbox" checked={available} onChange={(event) => setAvailable(event.target.checked)} />
          متاح للبيع
        </label>
        <Button size="sm" loading={busy} disabled={busy} onClick={() => void save()}>حفظ</Button>
      </div>
    </article>
  );
}
