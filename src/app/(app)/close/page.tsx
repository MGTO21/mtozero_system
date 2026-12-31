'use client';

import { useMemo, useState } from 'react';
import { useAuth } from '@/components/providers/AuthProvider';
import { useToast } from '@/components/providers/ToastProvider';
import { Button } from '@/components/ui/Button';
import { LoadingBlock } from '@/components/ui/Feedback';
import { IconCopy, IconDownload, IconWhatsApp } from '@/components/ui/Icons';
import { PageHeader, SectionTitle } from '@/components/ui/PageHeader';
import { summarize, sumExpenses } from '@/lib/analytics';
import { useExpensesBetween } from '@/lib/db/expenses';
import {
  netQty,
  saleDue,
  saleTotal,
  usePaymentsBetween,
  useReturnsBetween,
  useSalesBetween,
} from '@/lib/db/sales';
import {
  addDays,
  dateKey,
  endOfDay,
  formatDate,
  money,
  num,
  parseDateKey,
  startOfDay,
} from '@/lib/format';
import { copyText } from '@/lib/invoice';
import { CHANNEL_LABEL, type Channel } from '@/lib/types';

/**
 * End-of-day close.
 *
 * The dashboard answers "how are we doing"; this answers a different and more
 * concrete question the owner asks every single evening: how much cash should be
 * in the drawer right now, and what did we give away on credit. Sales revenue
 * alone cannot answer it — money collected today includes repayments of older
 * debts, and excludes today's sales that went out unpaid.
 */
export default function DailyClosePage() {
  const { canSeeProfit, isOwner, profile } = useAuth();
  const branchId = profile?.branchId ?? 'elobeid';
  const toast = useToast();
  const [day, setDay] = useState(dateKey(new Date()));

  const { from, to } = useMemo(() => {
    const d = parseDateKey(day) ?? new Date();
    return { from: startOfDay(d), to: endOfDay(d) };
  }, [day]);

  const sales = useSalesBetween(from, to);
  const payments = usePaymentsBetween(from, to);
  const returns = useReturnsBetween(from, to);
  const expenses = useExpensesBetween(from, to);
  // Employees reconcile only their assigned branch; owners retain the consolidated view.
  const branchSales = useMemo(() => isOwner ? sales.data : sales.data.filter((row) => row.branchId === branchId), [sales.data, isOwner, branchId]);
  const branchPayments = useMemo(() => isOwner ? payments.data : payments.data.filter((row) => row.branchId === branchId), [payments.data, isOwner, branchId]);
  const branchReturns = useMemo(() => isOwner ? returns.data : returns.data.filter((row) => row.branchId === branchId), [returns.data, isOwner, branchId]);
  const branchExpenses = useMemo(() => isOwner ? expenses.data : expenses.data.filter((row) => row.branchId === branchId), [expenses.data, isOwner, branchId]);

  const totals = useMemo(() => summarize(branchSales), [branchSales]);
  const repaid = branchPayments.reduce((sum, p) => sum + p.amount, 0);
  const expenseTotal = sumExpenses(branchExpenses);

  // Only the paid-for part of a return leaves the drawer; the rest cancelled debt.
  const refunded = branchReturns.reduce((sum, r) => sum + r.cashRefunded, 0);
  // Goods that came back today, valued at what they were sold for — not cash.
  const returnedValue = branchReturns.reduce((sum, r) => sum + r.refundAmount, 0);

  // Cash that physically changed hands today, whenever the goods were sold.
  const cashFromSales = branchSales.reduce((sum, s) => sum + Math.min(s.amountPaid, saleTotal(s)), 0);
  const cashIn = cashFromSales + repaid;
  const newDebt = branchSales.reduce((sum, s) => sum + saleDue(s), 0);
  const drawer = cashIn - refunded - expenseTotal;

  const byChannel = useMemo(() => {
    const map = new Map<Channel, { count: number; revenue: number }>();
    for (const s of branchSales) {
      if (netQty(s) <= 0) continue;
      const entry = map.get(s.channel) ?? { count: 0, revenue: 0 };
      entry.count += 1;
      entry.revenue += saleTotal(s);
      map.set(s.channel, entry);
    }
    return [...map.entries()].sort((a, b) => b[1].revenue - a[1].revenue);
  }, [branchSales]);

  const bySeller = useMemo(() => {
    const map = new Map<string, { count: number; revenue: number }>();
    for (const s of branchSales) {
      if (netQty(s) <= 0) continue;
      const entry = map.get(s.soldByName) ?? { count: 0, revenue: 0 };
      entry.count += 1;
      entry.revenue += saleTotal(s);
      map.set(s.soldByName, entry);
    }
    return [...map.entries()].sort((a, b) => b[1].revenue - a[1].revenue);
  }, [branchSales]);

  const isToday = day === dateKey(new Date());
  const loading = sales.loading || payments.loading || returns.loading || expenses.loading;

  /** Plain-text summary, sized to paste into WhatsApp without wrapping badly. */
  function summaryText(): string {
    const lines = [
      `📋 تقفيل ${formatDate(from)}`,
      '',
      `المبيعات: ${money(totals.revenue)} (${num(totals.transactions)} عملية · ${num(totals.units)} قطعة)`,
      `النقد المستلم: ${money(cashIn)}`,
      `  • من مبيعات اليوم: ${money(cashFromSales)}`,
      `  • تسديد ديون سابقة: ${money(repaid)}`,
    ];
    if (branchReturns.length > 0) {
      lines.push(
        `مرتجعات: ${num(branchReturns.length)} قطعة بقيمة ${money(returnedValue)}`,
        `  • نقد مرجّع للعميل: ${money(refunded)}`,
      );
    }
    lines.push(
      `ديون جديدة: ${money(newDebt)}`,
      `المصروفات: ${money(expenseTotal)}`,
      '',
      `صافي الصندوق: ${money(drawer)}`,
    );
    if (canSeeProfit) lines.push(`الربح الإجمالي: ${money(totals.grossProfit)}`);
    return lines.join('\n');
  }

  return (
    <>
      <PageHeader
        title="تقفيل اليوم"
        subtitle={isToday ? 'اليوم' : formatDate(from)}
        action={
          <input
            type="date"
            value={day}
            max={dateKey(new Date())}
            onChange={(e) => setDay(e.target.value)}
            className="field tnum w-auto"
            aria-label="اختر اليوم"
          />
        }
      />

      <div className="mb-3 flex gap-1.5">
        <button
          onClick={() => setDay(dateKey(new Date()))}
          className={`rounded-card border px-3 py-1.5 text-[0.8rem] font-bold transition
            ${isToday ? 'border-fg bg-fg text-page' : 'border-line-strong bg-surface text-fg-2'}`}
        >
          اليوم
        </button>
        <button
          onClick={() => setDay(dateKey(addDays(new Date(), -1)))}
          className={`rounded-card border px-3 py-1.5 text-[0.8rem] font-bold transition
            ${day === dateKey(addDays(new Date(), -1))
              ? 'border-fg bg-fg text-page'
              : 'border-line-strong bg-surface text-fg-2'}`}
        >
          أمس
        </button>
      </div>

      {loading ? (
        <LoadingBlock label="جاري حساب اليوم…" />
      ) : (
        <div className="space-y-3">
          {/* The drawer figure is what gets counted against physical cash. */}
          <section className="surface overflow-hidden">
            <div className="border-b border-line px-4 py-4 ">
              <p className="text-[0.8rem] font-bold text-fg-3">
                المفروض في الصندوق آخر اليوم
              </p>
              <p
                className={`tnum mt-1 font-display text-num-xl font-black ${
                  drawer >= 0 ? 'text-brand-500' : 'text-bad'
                }`}
              >
                {money(drawer)}
              </p>
              <p className="mt-1 text-[0.78rem] font-semibold text-fg-2">
                النقد المستلم ناقص المصروفات — قارنه بما في يدك فعلاً
              </p>
            </div>

            <dl className="divide-y divide-line ">
              <Row label="مبيعات اليوم" value={money(totals.revenue)} hint={`${num(totals.transactions)} عملية · ${num(totals.units)} قطعة`} />
              <Row label="+ نقد من مبيعات اليوم" value={money(cashFromSales)} tone="good" />
              <Row label="+ تسديد ديون سابقة" value={money(repaid)} tone="good" hint={branchPayments.length ? `${num(branchPayments.length)} تسديد` : 'لا يوجد'} />
              {branchReturns.length > 0 ? (
                <Row
                  label="− نقد مرجّع (مرتجعات)"
                  value={money(refunded)}
                  tone="bad"
                  hint={
                    refunded < returnedValue
                      ? `${num(branchReturns.length)} مرتجع بقيمة ${money(returnedValue)} — الباقي خُصم من الدين`
                      : `${num(branchReturns.length)} مرتجع`
                  }
                />
              ) : null}
              <Row label="− مصروفات" value={money(expenseTotal)} tone="bad" hint={branchExpenses.length ? `${num(branchExpenses.length)} مصروف` : 'لا يوجد'} />
              <Row label="= صافي الصندوق" value={money(drawer)} big />
            </dl>
          </section>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="surface px-4 py-3.5">
              <p className="text-[0.78rem] font-bold text-fg-3">ديون جديدة اليوم</p>
              <p className={`tnum mt-1 font-display text-num-lg font-black ${newDebt > 0 ? 'text-warn' : ''}`}>
                {money(newDebt)}
              </p>
              <p className="mt-1 text-[0.72rem] font-semibold text-fg-3">
                بضاعة خرجت ولم يُدفع ثمنها بعد
              </p>
            </div>

            {canSeeProfit ? (
              <div className="surface px-4 py-3.5">
                <p className="text-[0.78rem] font-bold text-fg-3">ربح اليوم الإجمالي</p>
                <p className="tnum mt-1 font-display text-num-lg font-black text-good">
                  {money(totals.grossProfit)}
                </p>
                <p className="mt-1 text-[0.72rem] font-semibold text-fg-3">
                  قبل خصم المصروفات — صافي اليوم {money(totals.grossProfit - expenseTotal)}
                </p>
              </div>
            ) : null}
          </div>

          {byChannel.length > 0 ? (
            <section className="surface p-4">
              <SectionTitle>من أين جاءت المبيعات</SectionTitle>
              <ul className="space-y-2">
                {byChannel.map(([channel, stat]) => {
                  const share = totals.revenue > 0 ? (stat.revenue / totals.revenue) * 100 : 0;
                  return (
                    <li key={channel}>
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-[0.86rem] font-bold">{CHANNEL_LABEL[channel]}</span>
                        <span className="tnum text-[0.82rem] font-bold text-fg-2">
                          {num(stat.count)} عملية
                        </span>
                        <span className="tnum text-[0.9rem] font-black text-brand-500">
                          {money(stat.revenue)}
                        </span>
                      </div>
                      <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-sunken">
                        <div className="h-full rounded-full bg-brand-500" style={{ width: `${share}%` }} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}

          {bySeller.length > 1 ? (
            <section className="surface p-4">
              <SectionTitle>من باع اليوم</SectionTitle>
              <ul className="divide-y divide-line ">
                {bySeller.map(([name, stat]) => (
                  <li key={name} className="flex items-center justify-between py-2">
                    <span className="text-[0.88rem] font-bold">{name}</span>
                    <span className="tnum text-[0.8rem] font-semibold text-fg-2">
                      {num(stat.count)} عملية
                    </span>
                    <span className="tnum text-[0.88rem] font-black text-brand-500">{money(stat.revenue)}</span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          <section className="surface p-4">
            <SectionTitle>تسليم الوردية</SectionTitle>
            <pre className="max-h-52 overflow-y-auto whitespace-pre-wrap break-words rounded-card bg-sunken p-3 font-sans text-[0.82rem] leading-relaxed text-fg">
              {summaryText()}
            </pre>
            <div className="mt-3 grid grid-cols-2 gap-2">
              <Button
                variant="secondary"
                icon={<IconCopy className="h-4 w-4" />}
                onClick={async () => {
                  const ok = await copyText(summaryText());
                  toast[ok ? 'success' : 'error'](ok ? 'تم نسخ الملخص' : 'تعذّر النسخ');
                }}
              >
                نسخ الملخص
              </Button>
              <a
                href={`https://wa.me/?text=${encodeURIComponent(summaryText())}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex h-11 items-center justify-center gap-2 rounded-card bg-good font-bold text-ink-950 transition hover:brightness-110"
              >
                <IconWhatsApp className="h-4 w-4" />
                إرسال واتساب
              </a>
            </div>
          </section>
        </div>
      )}
    </>
  );
}

function Row({
  label,
  value,
  hint,
  tone,
  big,
}: {
  label: string;
  value: string;
  hint?: string;
  tone?: 'good' | 'bad';
  big?: boolean;
}) {
  const color = tone === 'good' ? 'text-good' : tone === 'bad' ? 'text-bad' : '';
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-2.5">
      <div className="min-w-0">
        <dt className={`text-[0.88rem] font-bold ${big ? '' : 'text-fg-2'}`}>{label}</dt>
        {hint ? <p className="text-[0.72rem] font-semibold text-fg-3">{hint}</p> : null}
      </div>
      <dd className={`tnum shrink-0 font-display font-black ${big ? 'text-num-lg' : 'text-num'} ${color}`}>
        {value}
      </dd>
    </div>
  );
}
