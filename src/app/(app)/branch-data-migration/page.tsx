'use client';

import { useState } from 'react';
import { useActor, useAuth } from '@/components/providers/AuthProvider';
import { useToast } from '@/components/providers/ToastProvider';
import { Button } from '@/components/ui/Button';
import { ErrorBlock } from '@/components/ui/Feedback';
import { IconAlert, IconCheck, IconSync } from '@/components/ui/Icons';
import { PageHeader, SectionTitle } from '@/components/ui/PageHeader';
import { errorMessage } from '@/lib/db/collections';
import {
  previewBranchDataMigration,
  type BranchDataMigrationPreview,
} from '@/lib/db/branch-data-migration';
import { num } from '@/lib/format';

export default function BranchDataMigrationPage() {
  const { isOwner, profile } = useAuth();
  const actor = useActor();
  const toast = useToast();
  const [preview, setPreview] = useState<BranchDataMigrationPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  async function runPreview() {
    setLoading(true);
    setError('');
    try {
      const result = await previewBranchDataMigration({ uid: actor.uid, role: profile?.role ?? '' });
      setPreview(result);
      toast.success('اكتمل فحص بيانات الفروع — لم يتم تعديل أي بيانات');
    } catch (err) {
      setError(errorMessage(err));
      toast.error(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }

  if (!isOwner) return <p className="py-10 text-center font-bold text-fg-3">للمالك فقط.</p>;

  const branchFieldIssues = preview?.collections.reduce(
    (sum, row) => sum + row.missingBranchId + row.invalidBranchId,
    0,
  ) ?? 0;
  const relationshipIssues = preview
    ? preview.salesMissingCustomer + preview.salesCustomerBranchMismatch
      + preview.paymentsMissingSale + preview.paymentsBranchMismatch
      + preview.returnsMissingSale + preview.returnsBranchMismatch
      + preview.referralsMissingReferrer + preview.referralsMissingReferred
      + preview.referralsMissingBranchAttribution + preview.referralsBranchMismatch
      + preview.transfersInvalidBranchReferences + preview.transferEventsInvalidBranchReferences
      + preview.missingCoreBranches.length
      + preview.inventoryIdentityMismatches + preview.inventoryMissingProducts
      + preview.inventoryLotQuantityMismatches + preview.branchProductIdentityMismatches
      + preview.branchProductsMissingProducts
    : 0;
  const identityIssues = preview
    ? preview.duplicatePhonesAcrossBranches.length
      + preview.duplicatePhonesWithinBranch.length
      + preview.duplicateReferralCodes.length
    : 0;
  const issueCount = branchFieldIssues + relationshipIssues + identityIssues;

  return (
    <>
      <PageHeader
        title="فحص جاهزية بيانات الفروع"
        subtitle="مراجعة العملاء والدفاتر المالية والإحالات قبل عزل القراءة — قراءة فقط"
        action={
          <Button variant="ink" size="sm" loading={loading} icon={<IconSync className="h-4 w-4" />} onClick={() => void runPreview()}>
            فحص البيانات
          </Button>
        }
      />

      <div className="surface mb-4 flex items-start gap-3 border border-warn/50 p-3.5">
        <IconAlert className="mt-0.5 h-5 w-5 shrink-0 text-warn" />
        <div className="text-[0.88rem] leading-relaxed text-fg-2">
          <p className="font-extrabold text-fg">الفحص لا يكتب ولا يصلح ولا يحذف أي مستند.</p>
          <p>السجلات القديمة التي لا تحمل branchId تُحسب ضمن الأبيض. لا يتم تشغيل ترحيل أو تغيير قواعد Firestore من هذه الشاشة.</p>
        </div>
      </div>

      {error ? <ErrorBlock message={error} /> : null}

      {!preview ? (
        <div className="surface p-5 text-center">
          <p className="mb-3 text-sm font-semibold text-fg-2">اضغط «فحص البيانات» لقراءة سجلات الفروع واكتشاف التعارضات قبل أي ترحيل.</p>
          <Button loading={loading} onClick={() => void runPreview()}>ابدأ الفحص</Button>
        </div>
      ) : (
        <>
          <section className="mb-5">
            <SectionTitle>ملخص الفحص</SectionTitle>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              <Metric label="مستندات مفحوصة" value={preview.collections.reduce((sum, row) => sum + row.scanned, 0)} />
              <Metric label="حقول فرع ناقصة/غير صالحة" value={branchFieldIssues} danger={branchFieldIssues > 0} />
              <Metric label="تعارضات العلاقات" value={relationshipIssues} danger={relationshipIssues > 0} />
              <Metric label="تعارضات الهوية" value={identityIssues} danger={identityIssues > 0} />
            </div>
            <p className="mt-2 text-xs font-semibold text-fg-3">
              {num(preview.branches.length)} فرع معروف · {num(issueCount)} ملاحظة تحتاج مراجعة · وقت الفحص {new Date(preview.generatedAt).toLocaleString('ar')}
            </p>
            <div className={`mt-3 flex items-center gap-2 rounded-card border p-3 text-sm font-bold ${issueCount ? 'border-warn/50 bg-warn/5 text-warn' : 'border-good/40 bg-good/5 text-good'}`}>
              {issueCount ? <IconAlert className="h-5 w-5" /> : <IconCheck className="h-5 w-5" />}
              {issueCount ? 'لا تنتقل إلى عزل القراءة قبل مراجعة الملاحظات وإصلاحها.' : 'لم تظهر تعارضات في الفحوصات التي تغطيها هذه الشاشة.'}
            </div>
          </section>

          <section className="mb-5">
            <SectionTitle>توزيع الحقول حسب المجموعة</SectionTitle>
            <div className="surface overflow-hidden">
              <div className="grid grid-cols-[1.2fr_repeat(3,0.8fr)] gap-2 border-b border-line px-3 py-2 text-[0.72rem] font-bold text-fg-3">
                <span>المجموعة</span><span>المفحوص</span><span>بلا فرع</span><span>فرع غير صالح</span>
              </div>
              {preview.collections.map((row) => (
                <div key={row.name} className="grid grid-cols-[1.2fr_repeat(3,0.8fr)] gap-2 border-b border-line px-3 py-2.5 text-[0.8rem] last:border-0">
                  <span className="font-bold">{row.name}</span>
                  <span className="tnum">{num(row.scanned)}</span>
                  <span className={row.missingBranchId ? 'tnum font-bold text-warn' : 'tnum'}>{num(row.missingBranchId)}</span>
                  <span className={row.invalidBranchId ? 'tnum font-bold text-bad' : 'tnum'}>{num(row.invalidBranchId)}</span>
                </div>
              ))}
            </div>
          </section>

          <section className="mb-5">
            <SectionTitle>سلامة العلاقات</SectionTitle>
            <div className="surface divide-y divide-line">
              <AuditRow label="مبيعات تشير إلى عميل غير موجود" value={preview.salesMissingCustomer} />
              <AuditRow label="عميل وفرعه لا يطابق فرع البيع" value={preview.salesCustomerBranchMismatch} />
              <AuditRow label="تسديدات تشير إلى فاتورة غير موجودة" value={preview.paymentsMissingSale} />
              <AuditRow label="فرع التسديد لا يطابق فرع الفاتورة" value={preview.paymentsBranchMismatch} />
              <AuditRow label="مرتجعات تشير إلى فاتورة غير موجودة" value={preview.returnsMissingSale} />
              <AuditRow label="فرع المرتجع لا يطابق فرع الفاتورة" value={preview.returnsBranchMismatch} />
              <AuditRow label="إحالات بلا صاحب كود موجود" value={preview.referralsMissingReferrer} />
              <AuditRow label="إحالات بلا عميل مُحال موجود" value={preview.referralsMissingReferred} />
              <AuditRow label="إحالات ينقصها إسناد الفرعين" value={preview.referralsMissingBranchAttribution} />
              <AuditRow label="إسناد فرع الإحالة لا يطابق العميل" value={preview.referralsBranchMismatch} />
              {preview.referralAttributionIssues.length ? (
                <div className="border-t border-line px-3 py-3">
                  <p className="mb-2 text-sm font-extrabold text-warn">تفاصيل الإحالات التي تحتاج إسناداً أو تصحيحاً</p>
                  <div className="space-y-2">
                    {preview.referralAttributionIssues.map((issue) => (
                      <div key={issue.id} className="rounded-lg border border-line bg-panel p-2 text-xs">
                        <p className="break-all font-mono font-bold">ID: {issue.id}</p>
                        <p className="mt-1 break-all">صاحب الكود: {issue.referrerId} · فرعه الفعلي: {issue.referrerBranchId}</p>
                        <p className="mt-1 break-all">العميل المُحال: {issue.referredId} · فرعه الفعلي: {issue.referredBranchId}</p>
                        <p className="mt-1 text-warn">
                          {[
                            issue.missingReferrerBranchId ? 'فرع صاحب الكود ناقص' : '',
                            issue.missingReferredBranchId ? 'فرع العميل المُحال ناقص' : '',
                          ].filter(Boolean).join(' · ') || 'يوجد اختلاف بين فرع الإحالة وفرع العميل'}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              <AuditRow label="تحويلات بفروع مصدر/وجهة غير صالحة" value={preview.transfersInvalidBranchReferences} />
              <AuditRow label="فروع أساسية لا توجد وثائقها" value={preview.missingCoreBranches.length} />
              <AuditRow label="أحداث تحويل بفروع غير صالحة" value={preview.transferEventsInvalidBranchReferences} />
              <AuditRow label="وثائق مخزون بمفتاح أو فرع غير مطابق" value={preview.inventoryIdentityMismatches} />
              <AuditRow label="وثائق مخزون تشير إلى منتجات مفقودة" value={preview.inventoryMissingProducts} />
              <AuditRow label="اختلاف كمية المقاس عن مجموع الدفعات" value={preview.inventoryLotQuantityMismatches} />
              <AuditRow label="أسعار الفروع بمفتاح أو فرع غير مطابق" value={preview.branchProductIdentityMismatches} />
              <AuditRow label="أسعار فروع تشير إلى منتجات مفقودة" value={preview.branchProductsMissingProducts} />
            </div>
          </section>

          {preview.duplicatePhonesAcrossBranches.length || preview.duplicatePhonesWithinBranch.length ? (
            <section className="mb-5">
              <SectionTitle>مراجعة أرقام العملاء</SectionTitle>
              <div className="surface divide-y divide-line">
                {preview.duplicatePhonesAcrossBranches.map((row, index) => (
                  <div key={`cross-${index}`} className="px-3 py-2.5 text-[0.8rem]">
                    <p className="font-bold text-fg">آخر الرقم {row.phoneSuffix} — عميل مستقل في أكثر من فرع (مسموح)</p>
                    <p className="mt-1 text-fg-3">{row.branchIds.join('، ')} · {num(row.customerIds.length)} سجلات</p>
                    <div className="mt-2 space-y-2">
                      {row.customers.map((customer) => (
                        <div key={customer.id} className="rounded-lg border border-line bg-panel p-2">
                          <p className="font-bold text-fg">{customer.name} · {customer.phone}</p>
                          <p className="mt-1 break-all font-mono text-[0.68rem] text-fg-3">ID: {customer.id}</p>
                          <p className="mt-1 text-fg-3">كود: {customer.referralCode || '—'} · الطلبات: {num(customer.totalOrders)} · المشتريات: {num(customer.totalSpent)} ج · الرصيد: {num(customer.creditBalance)} ج</p>
                          <p className="mt-1 break-all text-fg-3">أحيل بواسطة: {customer.referredBy || 'لا يوجد'}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
                {preview.duplicatePhonesWithinBranch.map((row, index) => (
                  <div key={`same-${index}`} className="px-3 py-2.5 text-[0.8rem]">
                    <p className="font-bold">آخر الرقم {row.phoneSuffix} — مكرر داخل نفس الفرع</p>
                    <p className="mt-1 text-fg-3">{row.branchIds.join('، ')} · {num(row.customerIds.length)} سجلات</p>
                    <div className="mt-2 space-y-2">
                      {row.customers.map((customer) => (
                        <div key={customer.id} className="rounded-lg border border-line bg-panel p-2">
                          <p className="font-bold text-fg">{customer.name} · {customer.phone}</p>
                          <p className="mt-1 break-all font-mono text-[0.68rem] text-fg-3">ID: {customer.id}</p>
                          <p className="mt-1 text-fg-3">الطلبات المسجلة: {num(customer.totalOrders)} · المبيعات المرتبطة: {num(customer.linkedSales)} · المشتريات: {num(customer.totalSpent)} ج · الرصيد: {num(customer.creditBalance)} ج</p>
                          <p className="mt-1 text-fg-3">إحالات كصاحب كود: {num(customer.linkedReferralsAsReferrer)} · إحالات كعميل مُحال: {num(customer.linkedReferralsAsReferred)}</p>
                          <p className="mt-1 text-fg-3">كود: {customer.referralCode || '—'} · أحيل بواسطة: {customer.referredBy || 'لا يوجد'}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}

          {preview.duplicateReferralCodes.length ? (
            <section className="mb-5">
              <SectionTitle>أكواد إحالة مكررة عالمياً</SectionTitle>
              <div className="surface divide-y divide-line">
                {preview.duplicateReferralCodes.map((row) => (
                  <div key={row.code} className="flex items-center justify-between gap-3 px-3 py-2.5 text-[0.8rem]">
                    <span dir="ltr" className="font-mono font-bold">{row.code}</span>
                    <span className="text-fg-3">{num(row.customerIds.length)} عملاء</span>
                    <div className="mt-2 w-full space-y-2">
                      {row.customers.map((customer) => (
                        <div key={customer.id} className="rounded-lg border border-line bg-panel p-2 text-right">
                          <p className="font-bold text-fg">{customer.name} · {customer.phone}</p>
                          <p className="mt-1 break-all font-mono text-[0.68rem] text-fg-3">ID: {customer.id}</p>
                          <p className="mt-1 text-fg-3">الفرع: {customer.branchId} · الطلبات: {num(customer.totalOrders)} · المبيعات المرتبطة: {num(customer.linkedSales)} · المشتريات: {num(customer.totalSpent)} ج · الرصيد: {num(customer.creditBalance)} ج</p>
                          <p className="mt-1 text-fg-3">إحالات كصاحب كود: {num(customer.linkedReferralsAsReferrer)} · إحالات كعميل مُحال: {num(customer.linkedReferralsAsReferred)}</p>
                          <p className="mt-1 text-fg-3">كود العميل: {customer.referralCode || '—'} · أحيل بواسطة: {customer.referredBy || 'لا يوجد'}</p>
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          ) : null}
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

function AuditRow({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-2.5 text-[0.8rem]">
      <span className="font-semibold text-fg-2">{label}</span>
      <span className={`tnum font-bold ${value ? 'text-warn' : 'text-good'}`}>{num(value)}</span>
    </div>
  );
}
