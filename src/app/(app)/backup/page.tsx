'use client';

import { useState } from 'react';
import { collection, getDocs } from 'firebase/firestore';
import { useAuth } from '@/components/providers/AuthProvider';
import { db } from '@/lib/firebase';
import { Button } from '@/components/ui/Button';
import { PageHeader } from '@/components/ui/PageHeader';

const BACKUP_COLLECTIONS = [
  'branches', 'branchProducts', 'inventory', 'stockTransfers', 'stockTransferEvents',
  'branchAuditLogs', 'stockOperationReceipts', 'products', 'sales', 'expenses',
  'users', 'activityLog', 'debtPayments', 'returns', 'shipments', 'shipmentGroups',
  'customers', 'referrals', 'campaigns', 'stockCounts', 'promos', 'creditGrants',
  'catalog', 'catalogThumbs', 'restockRequests', 'storefront', 'orders',
  'socialPosts', 'settings',
] as const;

function encodeValue(value: unknown): unknown {
  if (value && typeof value === 'object') {
    const candidate = value as { toDate?: () => Date; seconds?: number; nanoseconds?: number };
    if (typeof candidate.toDate === 'function') return { __type: 'timestamp', iso: candidate.toDate().toISOString() };
    if (value instanceof Date) return { __type: 'date', iso: value.toISOString() };
    if (Array.isArray(value)) return value.map(encodeValue);
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, encodeValue(item)]));
  }
  return value;
}

export default function BackupPage() {
  const { isOwner, firebaseUser } = useAuth();
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [result, setResult] = useState<{ total: number; exported: number; failed: string[] } | null>(null);

  async function createBackup() {
    if (!isOwner || !firebaseUser) return;
    if (!window.confirm('ابدأ تصدير بيانات المتجر؟ يفضّل إيقاف البيع والتعديلات مؤقتاً حتى تنتهي العملية.')) return;
    setBusy(true);
    setStatus('جاري قراءة المجموعات…');
    setResult(null);
    const startedAt = new Date().toISOString();
    const data: Record<string, unknown[]> = {};
    const failed: string[] = [];
    let total = 0;
    let exported = 0;
    try {
      for (const name of BACKUP_COLLECTIONS) {
        setStatus(`جاري تصدير ${name}…`);
        try {
          const snapshot = await getDocs(collection(db(), name));
          data[name] = snapshot.docs.map((item) => ({ id: item.id, data: encodeValue(item.data()) }));
          total += snapshot.size;
          exported += 1;
        } catch (error) {
          failed.push(name);
          data[name] = [];
        }
      }
      const backup = {
        format: 'mtozero-firestore-logical-backup',
        version: 1,
        project: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? 'unknown',
        exportedAt: new Date().toISOString(),
        startedAt,
        exportedBy: firebaseUser.uid,
        collectionCount: exported,
        documentCount: total,
        failedCollections: failed,
        excludedCollections: [
          'cards (Firestore rules prohibit collection listing)',
          'websiteReservations (Firestore rules prohibit collection listing)',
          'document subcollections (not traversed by this exporter)',
        ],
        consistency: 'best-effort sequential client export; not an atomic Firestore snapshot',
        collections: data,
      };
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `mtozero-firestore-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // Keep the object URL alive long enough for mobile browsers to start the download.
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setResult({ total, exported, failed });
      setStatus(failed.length ? 'اكتمل التصدير جزئياً. راجع المجموعات التي تعذرت قراءتها.' : 'اكتمل تصدير كل المجموعات المدرجة.');
    } catch (error) {
      setStatus(error instanceof Error ? error.message : 'فشل إنشاء النسخة الاحتياطية.');
    } finally {
      setBusy(false);
    }
  }

  if (!isOwner) return <p className="py-10 text-center font-bold text-fg-3">هذه الأداة متاحة للمالك فقط.</p>;

  return (
    <>
      <PageHeader title="نسخة احتياطية يدوية" subtitle="تصدير بيانات Firestore إلى ملف JSON" />
      <div className="surface mb-4 space-y-2 border border-warn/50 p-4 text-sm leading-relaxed text-fg-2">
        <p className="font-extrabold text-fg">اقرأ قبل البدء</p>
        <p>أوقف البيع والتعديلات على جميع الأجهزة أثناء التصدير لتقليل اختلاف البيانات بين المجموعات.</p>
        <p>هذا تصدير منطقي متسلسل من حساب المالك، وليس لقطة ذرية أو نسخة مُدارة من Google. لا يشمل مجموعتي cards وwebsiteReservations لأن قواعد Firestore تمنع سردهما، ولا يشمل المجموعات الفرعية داخل المستندات.</p>
        <p>احتفظ بالملف في مكان آمن؛ فهو يحتوي بيانات عملاء وموظفين وعمليات مالية. لا ترسله في مجموعات أو تشاركه علناً.</p>
        <p>إن تعذرت قراءة أي مجموعة، سيُذكر اسمها في التقرير ولن نعتبر النسخة كاملة.</p>
      </div>
      <Button block loading={busy} disabled={!firebaseUser} onClick={() => void createBackup()}>
        تنزيل نسخة احتياطية JSON
      </Button>
      {status ? <p className="mt-4 rounded-xl border border-line bg-surface p-3 text-sm font-bold">{status}</p> : null}
      {result ? (
        <div className="surface mt-3 space-y-1 p-3 text-sm">
          <p>المجموعات المصدّرة: {result.exported} / {BACKUP_COLLECTIONS.length}</p>
          <p>المستندات المقروءة: {result.total}</p>
          {result.failed.length ? <p className="font-bold text-bad">تعذرت قراءة: {result.failed.join('، ')}</p> : <p className="font-bold text-good">كل المجموعات المدرجة قُرئت بنجاح.</p>}
        </div>
      ) : null}
    </>
  );
}
