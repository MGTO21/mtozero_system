'use client';

import { useState } from 'react';
import { useActor, useAuth } from '@/components/providers/AuthProvider';
import { useToast } from '@/components/providers/ToastProvider';
import { Button } from '@/components/ui/Button';
import { ErrorBlock } from '@/components/ui/Feedback';
import { IconAlert, IconCheck, IconSync } from '@/components/ui/Icons';
import { PageHeader, SectionTitle } from '@/components/ui/PageHeader';
import { errorMessage } from '@/lib/db/collections';
import { outboxEntries } from '@/lib/offline/outbox';
import {
  migrateElobeidProduct,
  previewElobeidInventoryMigration,
  type InventoryMigrationPreview,
  type MigrationResolution,
} from '@/lib/db/inventory-migration';
import { num } from '@/lib/format';

const ISSUE_LABEL: Record<string, string> = {
  invalid_legacy_size_row: 'صف مقاس قديم غير صالح',
  invalid_legacy_sizes: 'قائمة المقاسات القديمة ليست في صيغة صحيحة',
  invalid_legacy_applied_ops: 'سجل منع تكرار العمليات القديمة غير صالح',
  invalid_legacy_reservations: 'بيانات حجوزات المخزون القديم غير صالحة',
  legacy_reservations_exceed_stock: 'حجوزات المخزون القديم أكبر من الكمية الموجودة',
  legacy_quantity_lot_mismatch: 'كمية المقاس القديم لا تساوي مجموع دفعاته',
  target_quantity_lot_mismatch: 'كمية المقاس المستهدف لا تساوي مجموع دفعاته',
  invalid_target_sizes: 'قائمة المقاسات المستهدفة ليست في صيغة صحيحة',
  migration_marker_missing_or_unknown: 'علامة الترحيل غير معروفة',
  target_migration_marker_missing_or_unknown: 'مستند المخزون موجود لكن علامة الترحيل غير مطابقة',
  migrated_target_missing: 'المنتج معلّم كمرحّل لكن مستند مخزون الأبيض غير موجود',
  migrated_target_identity_mismatch: 'هوية مخزون المنتج المرحّل غير مطابقة',
  reservation_mismatch: 'الحجوزات الإلكترونية بين المصدر والهدف مختلفة',
  invalid_target_reservations: 'حجوزات المخزون المستهدف غير صالحة',
  target_reservations_exceed_stock: 'الحجوزات المستهدفة أكبر من الكمية الموجودة',
  target_branch_mismatch: 'الفرع المستهدف غير مطابق',
  target_product_id_mismatch: 'معرّف المنتج المستهدف غير مطابق',
  invalid_target_size_row: 'صف مقاس مستهدف غير صالح',
  invalid_legacy_lots: 'دفعات المنتج القديم ليست في صيغة صحيحة',
  invalid_target_lots: 'دفعات المخزون المستهدف ليست في صيغة صحيحة',
};

function issueLabel(issue: string) {
  const exact = ISSUE_LABEL[issue];
  if (exact) return exact;
  if (issue.startsWith('invalid_legacy_quantity:')) return `كمية قديمة غير صالحة للمقاس: ${issue.split(':').slice(1).join(':')}`;
  if (issue.startsWith('invalid_target_quantity:')) return `كمية مستهدفة غير صالحة للمقاس: ${issue.split(':').slice(1).join(':')}`;
  if (issue.startsWith('invalid_legacy_lot:')) return `دفعة قديمة غير صالحة: ${issue.split(':').slice(1).join(':')}`;
  if (issue.startsWith('invalid_target_lot:')) return `دفعة مستهدفة غير صالحة: ${issue.split(':').slice(1).join(':')}`;
  if (issue.startsWith('duplicate_legacy_size:')) return `مقاس قديم مكرر: ${issue.split(':').slice(1).join(':')}`;
  if (issue.startsWith('duplicate_target_size:')) return `مقاس مستهدف مكرر: ${issue.split(':').slice(1).join(':')}`;
  if (issue.startsWith('missing_target_size:')) return `مقاس غير موجود في الهدف: ${issue.split(':').slice(1).join(':')}`;
  if (issue.startsWith('unexpected_target_size:')) return `مقاس زائد في الهدف: ${issue.split(':').slice(1).join(':')}`;
  if (issue.startsWith('quantity_mismatch:')) return `اختلاف كمية المقاس: ${issue.split(':').slice(1).join(':')}`;
  if (issue.startsWith('lot_count_mismatch:')) return `اختلاف عدد الدفعات: ${issue.split(':').slice(1).join(':')}`;
  if (issue.startsWith('lot_mismatch:')) return `اختلاف بيانات دفعة: ${issue.split(':').slice(1).join(':')}`;
  return issue;
}

export default function InventoryMigrationPage() {
  const { isOwner, profile } = useAuth();
  const actor = useActor();
  const toast = useToast();
  const [preview, setPreview] = useState<InventoryMigrationPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function runPreview() {
    setLoading(true);
    setError('');
    try {
      const result = await previewElobeidInventoryMigration({ uid: actor.uid, role: profile?.role ?? '' });
      setPreview(result);
      toast.success('اكتملت المعاينة — لم يتم تعديل أي بيانات');
    } catch (err) {
      setError(errorMessage(err));
      toast.error(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  async function migrate(ids: string[], resolution?: MigrationResolution) {
    if (outboxEntries().length > 0) {
      toast.error('في عمليات على الجهاز دا لسه ما اترسلت. زامنها أولاً.');
      return;
    }
    const question = `حيتنقل مخزون ${num(ids.length)} منتج للنظام الجديد وما بيرجع للقديم. زامنت كل الأجهزة وحدّثت التطبيق فيها؟`;
    if (!window.confirm(question)) return;
    setLoading(true);
    let moved = 0;
    const failed: string[] = [];
    for (const id of ids) {
      try {
        const result = await migrateElobeidProduct({ uid: actor.uid, role: profile?.role ?? '' }, id, resolution);
        if (result === 'conflict') failed.push(id);
        else moved += 1;
      } catch (err) {
        failed.push(`${id}: ${errorMessage(err)}`);
      }
    }
    if (failed.length) toast.error(`اترحّل ${num(moved)}، وما اترحّل ${num(failed.length)} — راجع القائمة.`);
    else toast.success(`اترحّل ${num(moved)} منتج`);
    await runPreview();
  }

  if (!isOwner) return <p className="py-10 text-center font-bold text-fg-3">للمالك فقط.</p>;

  return (
    <>
      <PageHeader
        title="ترحيل مخزون الأبيض"
        subtitle="افحص أولاً، بعدها رحّل"
        action={
          <Button variant="ink" size="sm" loading={loading} icon={<IconSync className="h-4 w-4" />} onClick={() => void runPreview()}>
            فحص المخزون
          </Button>
        }
      />

      <div className="surface mb-4 flex items-start gap-3 border border-warn/50 p-3.5">
        <IconAlert className="mt-0.5 h-5 w-5 shrink-0 text-warn" />
        <div className="text-[0.88rem] leading-relaxed text-fg-2">
          <p className="font-extrabold text-fg">الفحص ما بيعدّل أي بيانات. الترحيل بيعدّل.</p>
          <p>قبل الترحيل: حدّث التطبيق في كل الأجهزة وأرسل العمليات المعلّقة، وأوقف البيع لدقائق. النسخة القديمة من التطبيق ما بتقدر تعدّل منتجاً بعد ترحيله. المخزون القديم ما بيتمسح.</p>
        </div>
      </div>

      {error ? <ErrorBlock message={error} /> : null}

      {!preview ? (
        <div className="surface p-5 text-center">
          <p className="mb-3 text-sm font-semibold text-fg-2">اضغط «فحص المخزون» لقراءة المنتجات والمخزون المستهدف ومقارنة الاثنين.</p>
          <Button loading={loading} onClick={() => void runPreview()}>ابدأ المعاينة</Button>
        </div>
      ) : (
        <>
          <section className="mb-5">
            <SectionTitle>ملخص الأبيض</SectionTitle>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Metric label="المنتجات" value={preview.scannedProducts} />
              <Metric label="الوحدات" value={preview.totalUnits} />
              <Metric label="جاهز للترحيل" value={preview.ready} />
              <Metric label="تعارضات" value={preview.conflicts} danger={preview.conflicts > 0} />
            </div>
            <p className="mt-2 text-xs font-semibold text-fg-3">
              {num(preview.productsWithStock)} منتج بمخزون · {num(preview.totalSizes)} مقاس · {num(preview.totalLots)} دفعة · {num(preview.alreadyMigrated)} مرحّل مسبقاً
            </p>
          </section>

          {preview.orphanTargetCount > 0 ? (
            <section className="surface mb-4 border border-bad/50 p-3.5">
              <p className="font-extrabold text-bad">مستندات مخزون يتيمة ({num(preview.orphanTargetCount)})</p>
              <p className="mt-1 text-sm text-fg-2">موجودة في مخزون الأبيض لكن لا يوجد لها منتج مقابل في المجموعة القديمة. لا تحذفها قبل مراجعتها.</p>
              <ul className="mt-2 space-y-1 font-mono text-xs text-fg-3">
                {preview.orphanTargets.map((id) => <li key={id}>{id}</li>)}
              </ul>
            </section>
          ) : null}

          {preview.ready > 0 ? (
            <Button block className="mb-4" loading={loading} onClick={() => void migrate(preview.products.filter((p) => p.status === 'ready').map((p) => p.productId))}>
              رحّل الجاهز ({num(preview.ready)})
            </Button>
          ) : null}

          <section>
            <SectionTitle>تفاصيل المنتجات</SectionTitle>
            <ul className="space-y-2">
              {preview.products.map((product) => (
                <li key={product.productId} className="surface p-3">
                  <div className="flex items-start gap-2">
                    {product.status === 'conflict' ? <IconAlert className="mt-0.5 h-5 w-5 shrink-0 text-bad" /> : <IconCheck className="mt-0.5 h-5 w-5 shrink-0 text-good" />}
                    <div className="min-w-0 flex-1">
                      <p className="font-bold">{product.productName}</p>
                      <p className="mt-0.5 text-xs font-semibold text-fg-3">
                        {num(product.unitCount)} وحدة · {num(product.sizeCount)} مقاس · {num(product.lotCount)} دفعة
                      </p>
                    </div>
                    <span className={`chip shrink-0 ${product.status === 'conflict' ? 'bg-bad/10 text-bad' : product.status === 'ready' ? 'bg-warn/10 text-warn' : 'bg-good/10 text-good'}`}>
                      {product.status === 'conflict' ? 'تعارض' : product.status === 'ready' ? 'جاهز' : 'مرحّل'}
                    </span>
                  </div>
                  {product.issues.length > 0 ? (
                    <ul className="mt-2 border-t border-line pt-2 text-xs font-semibold leading-relaxed text-bad">
                      {product.issues.map((issue, index) => <li key={`${issue}-${index}`}>• {issueLabel(issue)}</li>)}
                    </ul>
                  ) : null}
                  {product.resolvable ? (
                    <div className="mt-2 grid grid-cols-2 gap-2">
                      <Button size="sm" variant="secondary" disabled={loading} onClick={() => void migrate([product.productId], 'use_products')}>
                        اعتمد كمية المحل القديمة
                      </Button>
                      <Button size="sm" variant="secondary" disabled={loading} onClick={() => void migrate([product.productId], 'add')}>
                        اجمع الكميتين
                      </Button>
                    </div>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
          <p className="mt-4 text-xs font-semibold text-fg-3">وقت الفحص: {new Date(preview.generatedAt).toLocaleString('ar')}</p>
        </>
      )}
    </>
  );
}

function Metric({ label, value, danger = false }: { label: string; value: number; danger?: boolean }) {
  return (
    <div className="surface p-3">
      <p className="text-xs font-bold text-fg-3">{label}</p>
      <p className={`tnum mt-1 text-xl font-black ${danger ? 'text-bad' : 'text-fg'}`}>{num(value)}</p>
    </div>
  );
}
