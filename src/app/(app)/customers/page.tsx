'use client';

import { useEffect, useMemo, useState } from 'react';
import { useAuth } from '@/components/providers/AuthProvider';
import { useToast } from '@/components/providers/ToastProvider';
import { Button } from '@/components/ui/Button';
import { EmptyState, ErrorBlock, PermissionNotice, SkeletonRows } from '@/components/ui/Feedback';
import {
  IconCopy,
  IconDownload,
  IconGift,
  IconSearch,
  IconShare,
  IconUserCircle,
  IconWhatsApp,
} from '@/components/ui/Icons';
import { PageHeader } from '@/components/ui/PageHeader';
import { Sheet } from '@/components/ui/Sheet';
import { downloadCsv, stamp } from '@/lib/csv';
import { backfillLegacyCustomersToElobeid, updateCustomer, useCustomers, useReferrals } from '@/lib/db/customers';
import { errorMessage } from '@/lib/db/collections';
import { grantCredit, publishAllCards } from '@/lib/db/promos';
import { cardUrlFor } from '@/lib/hooks/useInvoice';
import { useActor } from '@/components/providers/AuthProvider';
import { useSettings } from '@/lib/db/settings';
import { formatDate, money, num, whatsappNumber } from '@/lib/format';
import { copyText } from '@/lib/invoice';
import type { Customer } from '@/lib/types';

type Sort = 'recent' | 'spent' | 'credit';

export default function CustomersPage() {
  const { data: customers, loading, error, denied } = useCustomers();
  const referrals = useReferrals();
  const { settings } = useSettings();
  const { isOwner, profile } = useAuth();
  const branchId = profile?.branchId ?? 'elobeid';
  const branchCustomers = useMemo(() => customers.filter((customer) => isOwner || customer.branchId === branchId), [customers, isOwner, branchId]);
  const branchReferrals = useMemo(() => referrals.data.filter((referral) => isOwner || referral.referrerBranchId === branchId || referral.referredBranchId === branchId), [referrals.data, isOwner, branchId]);
  const toast = useToast();

  const [search, setSearch] = useState('');
  const [sort, setSort] = useState<Sort>('recent');
  const [broadcast, setBroadcast] = useState(false);
  const [gifting, setGifting] = useState<Customer | null>(null);
  const [editing, setEditing] = useState<Customer | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [assigningLegacy, setAssigningLegacy] = useState(false);

  /** Writes a card for every existing customer so they can all look themselves up. */
  async function publishCards() {
    setPublishing(true);
    try {
      const count = await publishAllCards(branchCustomers);
      toast.success(`جهزت بطاقات ${num(count)} عميل`);
    } catch (err) {
      toast.error(errorMessage(err, 'تعذّر تجهيز البطاقات.'));
    } finally {
      setPublishing(false);
    }
  }

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = q
      ? branchCustomers.filter((c) => `${c.name} ${c.phone} ${c.address ?? ''} ${c.referralCode}`.toLowerCase().includes(q))
      : branchCustomers;
    return [...filtered].sort((a, b) => {
      if (sort === 'spent') return b.totalSpent - a.totalSpent;
      if (sort === 'credit') return b.creditBalance - a.creditBalance;
      return (b.lastPurchaseAt?.toMillis() ?? 0) - (a.lastPurchaseAt?.toMillis() ?? 0);
    });
  }, [branchCustomers, search, sort]);

  const totalCredit = branchCustomers.reduce((sum, c) => sum + c.creditBalance, 0);

  function exportCsv() {
    downloadCsv(
      `mtozero-customers-${stamp()}`,
      ['الاسم', 'الهاتف', 'عدد العمليات', 'إجمالي الشراء', 'رصيد الإحالة', 'كود الإحالة', 'أحاله', 'آخر شراء'],
      visible.map((c) => [
        c.name,
        c.phone,
        c.totalOrders,
        c.totalSpent,
        c.creditBalance,
        c.referralCode,
        c.referredByName ?? '',
        formatDate(c.lastPurchaseAt),
      ]),
    );
    toast.success('تم تصدير قائمة العملاء');
  }

  return (
    <>
      <PageHeader
        title="العملاء"
        subtitle={loading ? undefined : `${num(branchCustomers.length)} عميل · أرصدة عند العملاء ${money(totalCredit)}`}
        action={
          branchCustomers.length > 0 ? (
            <div className="flex gap-2">
              <Button variant="secondary" icon={<IconWhatsApp className="h-4 w-4" />} onClick={() => setBroadcast(true)}>
                عرض جديد
              </Button>
              <Button variant="secondary" icon={<IconDownload className="h-4 w-4" />} onClick={exportCsv}>
                تصدير
              </Button>
            </div>
          ) : null
        }
      />

      <div className="mb-3 space-y-2.5">
        <div className="relative">
          <IconSearch className="pointer-events-none absolute right-3 top-1/2 h-[1.1rem] w-[1.1rem] -translate-y-1/2 text-fg-3" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="field pr-10"
            placeholder="ابحث بالاسم أو الرقم أو كود الإحالة…"
            type="search"
          />
        </div>
        <div className="flex gap-1.5">
          {(
            [
              ['recent', 'الأحدث شراءً'],
              ['spent', 'الأكثر إنفاقاً'],
              ['credit', 'أصحاب رصيد'],
            ] as [Sort, string][]
          ).map(([key, label]) => (
            <button
              key={key}
              onClick={() => setSort(key)}
              className={`rounded-card border px-3 py-1.5 text-[0.8rem] font-bold transition
                ${sort === key
                  ? 'border-fg bg-fg text-page'
                  : 'border-line-strong bg-surface text-fg-2'}`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {isOwner && branchCustomers.length > 0 ? (
        <div className="surface-sunken mb-3 flex flex-wrap items-center gap-3 px-3.5 py-3">
          <p className="min-w-0 flex-1 text-[0.84rem] font-semibold text-fg-2">
            العملاء يشوفوا رصيدهم وكودهم برقم الهاتف في صفحة{' '}
            <a href="/card" target="_blank" rel="noopener noreferrer" className="font-bold text-fg underline">
              البطاقة
            </a>
            . العملاء القدام محتاجين تجهيز مرة واحدة.
          </p>
          <Button variant="secondary" size="sm" loading={assigningLegacy} onClick={async () => {
            setAssigningLegacy(true);
            try {
              const count = await backfillLegacyCustomersToElobeid();
              toast.success(count ? `تم تثبيت تبعية ${num(count)} عميل للأبيض` : 'كل العملاء لديهم فرع محدد بالفعل.');
            } catch (err) {
              toast.error(errorMessage(err, 'تعذّر تثبيت تبعية العملاء للأبيض.'));
            } finally {
              setAssigningLegacy(false);
            }
          }}>
            ثبّت العملاء القدامى للأبيض
          </Button>
          <Button variant="secondary" size="sm" loading={publishing} onClick={() => void publishCards()}>
            جهّز كل البطاقات
          </Button>
        </div>
      ) : null}

      {denied ? (
        <PermissionNotice collection="customers" isOwner={isOwner} />
      ) : error ? (
        <ErrorBlock message={error} />
      ) : loading ? (
        <SkeletonRows count={4} />
      ) : branchCustomers.length === 0 ? (
        <div className="surface">
          <EmptyState
            icon={<IconUserCircle className="h-7 w-7" />}
            title="لا يوجد عملاء بعد"
            hint="أدخل رقم هاتف العميل عند تسجيل البيع، وسيُحفظ هنا تلقائياً — بدون أي خطوة إضافية."
          />
        </div>
      ) : visible.length === 0 ? (
        <div className="surface">
          <EmptyState title="لا توجد نتائج" hint="جرّب اسماً أو رقماً آخر." />
        </div>
      ) : (
        <ul className="space-y-2">
          {visible.map((c) => (
            <CustomerRow
              key={c.id}
              customer={c}
              reward={settings.referralReward}
              canGift={isOwner}
              canEdit={true}
              onEdit={() => setEditing(c)}
              onGift={() => setGifting(c)}
            />
          ))}
        </ul>
      )}

      {branchReferrals.length > 0 ? (
        <section className="surface mt-4 p-4">
          <h2 className="mb-2.5 flex items-center gap-2 text-[1.05rem]">
            <IconShare className="h-[1.1rem] w-[1.1rem] text-fg-3" />
            آخر الإحالات
          </h2>
          <ul className="divide-y divide-line ">
            {branchReferrals.slice(0, 8).map((r) => (
              <li key={r.id} className="flex items-center gap-3 py-2.5">
                <span className="min-w-0 flex-1 text-[0.86rem] font-semibold">
                  <span className="font-bold">{r.referrerName}</span> جلب{' '}
                  <span className="font-bold">{r.referredName}</span>
                </span>
                <span className="tnum shrink-0 text-[0.8rem] font-black text-good">+{money(r.reward)}</span>
                <span className="tnum shrink-0 text-[0.72rem] font-semibold text-fg-3">
                  {formatDate(r.createdAt)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <BroadcastSheet open={broadcast} onClose={() => setBroadcast(false)} customers={visible} />
      <CustomerEditSheet customer={editing} onClose={() => setEditing(null)} />
      <GiftSheet customer={gifting} onClose={() => setGifting(null)} />
    </>
  );
}

function CustomerRow({
  customer,
  reward,
  canGift,
  canEdit,
  onEdit,
  onGift,
}: {
  customer: Customer;
  reward: number;
  canGift: boolean;
  canEdit: boolean;
  onEdit: () => void;
  onGift: () => void;
}) {
  const toast = useToast();
  const wa = whatsappNumber(customer.phone);
  const inviteText = `السلام عليكم\nاستخدم كودي ${customer.referralCode} عند الشراء من MTOZERO.\nكل صاحب يشتري بيه = ${money(reward)} رصيد خصم.`;
  const cardText = `أهلاً ${customer.name.trim().split(/\s+/)[0]}\nرصيدك عندنا ${money(customer.creditBalance)}، وكود الإحالة حقك ${customer.referralCode}.\nتقدر تشوفهم في أي وقت هنا:\n${wa ? cardUrlFor(wa, customer.branchId) : ''}`;

  return (
    <li className="surface p-3.5">
      <div className="flex items-center gap-3">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-accent-500/15 font-display text-base font-black text-accent-500">
          {customer.name.trim().charAt(0)}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[0.98rem] font-bold">{customer.name}</p>
          <p dir="ltr" className="tnum truncate text-right text-[0.76rem] font-semibold text-fg-3">
            {customer.phone}
          </p>
          {customer.address ? <p className="mt-0.5 truncate text-[0.76rem] font-medium text-fg-2">العنوان: {customer.address}</p> : null}
        </div>
        <div className="shrink-0 text-left">
          <p className="tnum font-display text-num font-black text-brand-500">{money(customer.totalSpent)}</p>
          <p className="tnum text-[0.72rem] font-bold text-fg-3">
            {num(customer.totalOrders)} عملية
          </p>
        </div>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-line pt-2.5 ">
        <span className="tnum chip bg-accent-500/15 text-accent-500">كود {customer.referralCode}</span>
        {customer.creditBalance > 0 ? (
          <span className="tnum chip bg-good/15 text-good">رصيد {money(customer.creditBalance)}</span>
        ) : null}
        {customer.referralCount > 0 ? (
          <span className="tnum chip bg-sunken text-fg-2">
            أحال {num(customer.referralCount)}
          </span>
        ) : null}
        {customer.referredByName ? (
          <span className="chip bg-sunken text-fg-2">
            جاء عبر {customer.referredByName}
          </span>
        ) : null}

        <span className="flex-1" />

        <button
          onClick={async () => {
            const ok = await copyText(inviteText);
            toast[ok ? 'success' : 'error'](ok ? 'تم نسخ رسالة الإحالة' : 'تعذّر النسخ');
          }}
          className="inline-flex items-center gap-1.5 rounded-card px-2.5 py-1.5 text-[0.76rem] font-bold text-fg-2 transition hover:bg-sunken"
        >
          <IconCopy className="h-4 w-4" />
          رسالة الإحالة
        </button>
        {canEdit ? (
          <button type="button" onClick={onEdit} className="inline-flex items-center gap-1.5 rounded-card px-2.5 py-1.5 text-[0.76rem] font-bold text-fg-2 transition hover:bg-sunken">
            تعديل البيانات
          </button>
        ) : null}
        {canGift ? (
          <button
            type="button"
            onClick={onGift}
            className="inline-flex items-center gap-1.5 rounded-card px-2.5 py-1.5 text-[0.76rem] font-bold text-fg-2 transition hover:bg-sunken"
          >
            <IconGift className="h-4 w-4" />
            هدية رصيد
          </button>
        ) : null}
        {wa ? (
          <a
            href={`https://wa.me/${wa}?text=${encodeURIComponent(cardText)}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 rounded-card px-2.5 py-1.5 text-[0.76rem] font-bold text-good transition hover:bg-good/10"
          >
            <IconWhatsApp className="h-4 w-4" />
            أرسل بطاقته
          </a>
        ) : null}
      </div>
    </li>
  );
}

function CustomerEditSheet({ customer, onClose }: { customer: Customer | null; onClose: () => void }) {
  const actor = useActor();
  const toast = useToast();
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  // Re-seed the form whenever a different customer is selected.
  useEffect(() => {
    setName(customer?.name ?? '');
    setAddress(customer?.address ?? '');
    setNote(customer?.note ?? '');
  }, [customer?.id]);

  if (!customer) return null;

  async function save() {
    if (!customer) return;
    if (!name.trim()) {
      toast.error('أدخل اسم العميل.');
      return;
    }
    setBusy(true);
    try {
      await updateCustomer(customer, { name, address, note }, actor);
      toast.success('تم تحديث بيانات العميل وعنوانه.');
      onClose();
    } catch (err) {
      toast.error(errorMessage(err, 'تعذّر حفظ بيانات العميل.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet
      open
      onClose={onClose}
      title="تعديل بيانات العميل"
      subtitle={customer.name}
      footer={<Button block size="lg" variant="ink" loading={busy} disabled={!name.trim()} onClick={() => void save()}>حفظ التعديلات</Button>}
    >
      <div className="space-y-3.5">
        <div>
          <label className="label" htmlFor="customer-edit-name">اسم العميل</label>
          <input id="customer-edit-name" className="field" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="customer-edit-address">عنوان العميل</label>
          <textarea id="customer-edit-address" rows={3} className="field resize-y" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="الحي، الشارع، أقرب معلم، تفاصيل الوصول…" />
          <p className="mt-1 text-[0.75rem] text-fg-3">سيظهر العنوان المحفوظ عند فتح سجل العميل لتسهيل تجهيز التوصيل.</p>
        </div>
        <div>
          <label className="label" htmlFor="customer-edit-note">ملاحظات داخلية (اختياري)</label>
          <textarea id="customer-edit-note" rows={2} className="field resize-y" value={note} onChange={(e) => setNote(e.target.value)} placeholder="ملاحظات عن العميل…" />
        </div>
      </div>
    </Sheet>
  );
}

/**
 * WhatsApp has no bulk-send API for personal accounts, so this composes the message
 * once and opens each chat in turn — honest about the manual step instead of
 * pretending to blast messages.
 */
function BroadcastSheet({
  open,
  onClose,
  customers,
}: {
  open: boolean;
  onClose: () => void;
  customers: Customer[];
}) {
  const toast = useToast();
  const [message, setMessage] = useState(
    'وصلنا جديد في MTOZERO 🔥\nمقاسات كاملة وأسعار مميزة.\nتواصل معنا للحجز قبل النفاد.',
  );

  const reachable = customers.filter((c) => whatsappNumber(c.phone));

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="إرسال عرض عبر واتساب"
      subtitle={`${num(reachable.length)} عميل لديه رقم صالح`}
      footer={
        <Button
          block
          size="lg"
          icon={<IconCopy className="h-4 w-4" />}
          onClick={async () => {
            const ok = await copyText(message);
            toast[ok ? 'success' : 'error'](ok ? 'تم نسخ الرسالة' : 'تعذّر النسخ');
          }}
        >
          نسخ الرسالة
        </Button>
      }
    >
      <div className="space-y-4">
        <div>
          <label className="label" htmlFor="bc-msg">
            نص العرض
          </label>
          <textarea
            id="bc-msg"
            rows={5}
            className="field resize-none leading-relaxed"
            value={message}
            onChange={(e) => setMessage(e.target.value)}
          />
        </div>

        <p className="rounded-card border border-warn/40 bg-warn/8 px-3 py-2.5 text-[0.78rem] leading-relaxed text-warn">
          واتساب لا يسمح بالإرسال الجماعي من الحسابات العادية. انسخ الرسالة، ثم افتح محادثة كل عميل
          من القائمة أدناه والصقها. الإرسال لأعداد كبيرة دفعة واحدة قد يعرّض رقمك للحظر.
        </p>

        <ul className="max-h-64 space-y-1 overflow-y-auto">
          {reachable.map((c) => (
            <li key={c.id}>
              <a
                href={`https://wa.me/${whatsappNumber(c.phone)}?text=${encodeURIComponent(message)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-2 rounded-card px-2.5 py-2 transition hover:bg-sunken"
              >
                <IconWhatsApp className="h-4 w-4 shrink-0 text-good" />
                <span className="min-w-0 flex-1 truncate text-[0.85rem] font-bold">{c.name}</span>
                <span dir="ltr" className="tnum shrink-0 text-[0.74rem] font-semibold text-fg-3">
                  {c.phone}
                </span>
              </a>
            </li>
          ))}
        </ul>
      </div>
    </Sheet>
  );
}

/**
 * Adds credit to one customer's wallet: a birthday gift, an apology for a late
 * order, a prize. Lands in the same balance as referral rewards and is spent
 * the same way at the counter. Needs a connection — it is money given away, so
 * it is written straight to the server with its reason, never queued.
 */
function GiftSheet({ customer, onClose }: { customer: Customer | null; onClose: () => void }) {
  const actor = useActor();
  const toast = useToast();
  const [amount, setAmount] = useState(0);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);

  if (!customer) return null;

  async function save() {
    if (!customer) return;
    setBusy(true);
    try {
      await grantCredit(customer, amount, reason, actor);
      toast.success(`أُضيف ${money(amount)} لرصيد ${customer.name}`);
      setAmount(0);
      setReason('');
      onClose();
    } catch (err) {
      toast.error(errorMessage(err, 'تعذّر إضافة الرصيد — تحتاج اتصال.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet
      open
      onClose={onClose}
      title="هدية رصيد"
      subtitle={`${customer.name} · رصيده الحالي ${money(customer.creditBalance)}`}
      footer={
        <Button block size="lg" variant="ink" loading={busy} disabled={amount <= 0 || !reason.trim()} onClick={() => void save()}>
          إضافة {amount > 0 ? money(amount) : ''}
        </Button>
      }
    >
      <div className="space-y-4">
        <div>
          <label className="label" htmlFor="g-amount">
            المبلغ
          </label>
          <input
            id="g-amount"
            type="number"
            inputMode="numeric"
            min={1}
            className="field tnum text-center font-display text-num-lg font-black text-good"
            value={amount || ''}
            onChange={(e) => setAmount(Math.max(0, Math.floor(Number(e.target.value) || 0)))}
          />
          <div className="scroller mt-2 sm:mx-0 sm:px-0">
            {[1000, 2000, 5000, 10000].map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => setAmount(v)}
                className="press tnum h-9 shrink-0 rounded-card border border-line-strong bg-surface px-3 text-[0.84rem] font-bold"
              >
                {money(v)}
              </button>
            ))}
          </div>
        </div>
        <div>
          <label className="label" htmlFor="g-reason">
            السبب
          </label>
          <input
            id="g-reason"
            className="field"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="هدية عيد ميلاد، تعويض تأخير، عميل مميز…"
          />
        </div>
        <p className="text-[0.8rem] leading-relaxed text-fg-3">
          الرصيد يظهر في بطاقة العميل فوراً، ويتخصم من فاتورته الجاية لما يقول للبائع «استخدم رصيدي». الهدية
          تتسجّل باسمك وسببها في سجل النشاط.
        </p>
      </div>
    </Sheet>
  );
}
