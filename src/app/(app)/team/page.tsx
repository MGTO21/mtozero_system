'use client';

import { useState } from 'react';
import { useActor, useAuth } from '@/components/providers/AuthProvider';
import { useToast } from '@/components/providers/ToastProvider';
import { Button } from '@/components/ui/Button';
import { ErrorBlock, SkeletonRows } from '@/components/ui/Feedback';
import { IconPlus } from '@/components/ui/Icons';
import { PageHeader } from '@/components/ui/PageHeader';
import { Sheet } from '@/components/ui/Sheet';
import { errorMessage } from '@/lib/db/collections';
import { createEmployee, updateUser, useUsers } from '@/lib/db/users';
import { initializeBranches, setBranchManager, useBranches } from '@/lib/db/branches';
import { formatDate } from '@/lib/format';
import { ROLE_LABEL, type AppUser, type BranchId, type Role } from '@/lib/types';

export default function TeamPage() {
  const { data: users, loading, error } = useUsers();
  const { data: branches, loading: branchesLoading, error: branchesError } = useBranches();
  const { profile } = useAuth();
  const actor = useActor();
  const toast = useToast();
  const [open, setOpen] = useState(false);

  async function setupBranches() {
    try {
      await initializeBranches({ uid: actor.uid });
      toast.success('تم تجهيز سجلات الفرعين');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function assignManager(branchId: BranchId, managerUid: string) {
    try {
      await setBranchManager({ uid: actor.uid, role: profile?.role ?? 'employee' }, branchId, managerUid || null);
      toast.success('تم تحديث مدير الفرع');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  async function toggle(user: AppUser, patch: Partial<AppUser>) {
    try {
      await updateUser(user, patch, actor);
      toast.success('تم تحديث الصلاحيات');
    } catch (err) {
      toast.error(errorMessage(err));
    }
  }

  return (
    <>
      <PageHeader
        title="الفريق"
        subtitle="من يدخل النظام وماذا يرى"
        action={
          <Button icon={<IconPlus className="h-4 w-4" />} onClick={() => setOpen(true)}>
            مستخدم جديد
          </Button>
        }
      />

      <section className="surface mb-4 p-3.5">
        <h2 className="text-[0.95rem] font-extrabold">مديرو الفروع</h2>
        <p className="mt-1 text-[0.76rem] leading-relaxed text-fg-3">
          مدير الفرع المستقبِل يستطيع اعتماد طلبات التحويل الواردة إليه، والمالك يستطيع الاعتماد أيضاً.
        </p>
        {branchesError ? <ErrorBlock message={branchesError} /> : null}
        {branchesLoading ? <SkeletonRows count={2} /> : branches.length === 0 ? (
          <div className="mt-3">
            <p className="text-[0.78rem] text-fg-3">لم تُنشأ سجلات الفروع بعد.</p>
            <Button size="sm" variant="secondary" onClick={() => void setupBranches()}>تهيئة فرعي الأبيض وأم درمان</Button>
          </div>
        ) : branches.map((branch) => {
          const eligible = users.filter((user) => user.role === 'employee' && user.isActive && user.branchId === branch.id);
          return (
            <label key={branch.id} className="mt-3 flex flex-wrap items-center gap-2 text-[0.82rem] font-bold">
              <span className="min-w-24">{branch.name}</span>
              <select
                className="field !h-9 min-w-0 flex-1 !py-1 text-[0.8rem]"
                value={branch.managerUid ?? ''}
                onChange={(event) => void assignManager(branch.id, event.target.value)}
                aria-label={`مدير ${branch.name}`}
              >
                <option value="">بدون مدير محدد</option>
                {eligible.map((user) => <option key={user.uid} value={user.uid}>{user.name}</option>)}
              </select>
            </label>
          );
        })}
      </section>

      {error ? <ErrorBlock message={error} /> : null}

      {loading ? (
        <SkeletonRows count={3} />
      ) : (
        <ul className="space-y-2">
          {users.map((u) => {
            const isSelf = u.uid === profile?.uid;
            return (
              <li key={u.uid} className="surface p-3.5">
                <div className="flex items-center gap-3">
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand-500/15 font-display text-base font-black text-brand-500">
                    {u.name.trim().charAt(0)}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[0.98rem] font-bold">
                      {u.name}
                      {isSelf ? <span className="mr-2 text-[0.72rem] text-fg-3">(أنت)</span> : null}
                    </p>
                    <p dir="ltr" className="truncate text-right text-[0.76rem] font-semibold text-fg-3">
                      {u.email}
                    </p>
                  </div>
                  <span
                    className={`chip shrink-0 ${
                      u.role === 'owner' ? 'bg-brand-500/15 text-brand-500' : 'bg-sunken text-fg-2'
                    }`}
                  >
                    {ROLE_LABEL[u.role]}
                  </span>
                </div>

                <div className="mt-2 text-[0.76rem] font-semibold text-fg-3">{u.role === 'owner' ? 'إدارة مركزية' : `الفرع: ${u.branchId === 'omdurman' ? 'أم درمان' : 'الأبيض'}`}</div>

                <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-line pt-3 ">
                  {u.role === 'employee' ? (
                    <label className="inline-flex items-center gap-2 text-[0.8rem] font-bold">
                      <span>الفرع</span>
                      <select
                        className="field !h-9 !w-auto !py-1 text-[0.78rem]"
                        value={u.branchId === 'omdurman' ? 'omdurman' : 'elobeid'}
                        onChange={(e) => void toggle(u, { branchId: e.target.value as BranchId })}
                        disabled={isSelf}
                        aria-label={`فرع ${u.name}`}
                      >
                        <option value="elobeid">الأبيض</option>
                        <option value="omdurman">أم درمان</option>
                      </select>
                    </label>
                  ) : null}
                  {u.role === 'employee' ? (
                    <Toggle
                      label="يرى الأرباح"
                      checked={u.canSeeProfit}
                      onChange={(v) => void toggle(u, { canSeeProfit: v })}
                    />
                  ) : null}
                  <Toggle
                    label="حساب مفعّل"
                    checked={u.isActive}
                    disabled={isSelf}
                    onChange={(v) => void toggle(u, { isActive: v })}
                  />
                  {!isSelf ? (
                    <button
                      onClick={() => void toggle(u, { role: u.role === 'owner' ? 'employee' : 'owner' })}
                      className="rounded-card border border-line px-2.5 py-1.5 text-[0.76rem] font-bold text-fg-2 transition hover:border-fg hover:text-fg"
                    >
                      {u.role === 'owner' ? 'تحويل إلى موظف' : 'ترقية إلى مالك'}
                    </button>
                  ) : null}
                  <span className="flex-1" />
                  <span className="tnum text-[0.72rem] font-semibold text-fg-3">
                    منذ {formatDate(u.createdAt)}
                  </span>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <p className="mt-4 rounded-card border border-line px-3.5 py-3 text-[0.78rem] leading-relaxed text-fg-2">
        <span className="font-bold">الموظف</span> يسجّل المبيعات ويرى المخزون والديون، ولا يرى التقارير
        ولا سجل النشاط. تفعيل «يرى الأرباح» يُظهر له هامش الربح داخل المخزون والمبيعات فقط.
      </p>

      <NewUserSheet open={open} onClose={() => setOpen(false)} />
    </>
  );
}

function Toggle({
  label,
  checked,
  onChange,
  disabled,
}: {
  label: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className={`inline-flex items-center gap-2 text-[0.8rem] font-bold ${disabled ? 'opacity-50' : ''}`}>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative h-6 w-11 rounded-full transition-colors ${
          checked ? 'bg-brand-500' : 'bg-line-strong'
        }`}
      >
        <span
          className={`absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all ${
            checked ? 'right-0.5' : 'right-[1.375rem]'
          }`}
        />
      </button>
      {label}
    </label>
  );
}

function NewUserSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const actor = useActor();
  const toast = useToast();
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [phone, setPhone] = useState('');
  const [role, setRole] = useState<Role>('employee');
  const [branchId, setBranchId] = useState<BranchId>('elobeid');
  const [canSeeProfit, setCanSeeProfit] = useState(false);
  const [busy, setBusy] = useState(false);

  async function save() {
    setBusy(true);
    try {
      await createEmployee({ name, email, password, phone, role, canSeeProfit, branchId }, actor);
      toast.success('تم إنشاء الحساب');
      setName('');
      setEmail('');
      setPassword('');
      setPhone('');
      onClose();
    } catch (err) {
      toast.error(errorMessage(err, 'تعذّر إنشاء الحساب.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="إضافة مستخدم"
      subtitle="ستبقى أنت مسجّلاً للدخول بعد الإنشاء"
      footer={
        <Button block size="lg" loading={busy} onClick={() => void save()}>
          إنشاء الحساب
        </Button>
      }
    >
      <div className="space-y-4">
        <div>
          <label className="label" htmlFor="u-name">
            الاسم *
          </label>
          <input id="u-name" className="field" value={name} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <label className="label" htmlFor="u-email">
            البريد الإلكتروني *
          </label>
          <input
            id="u-email"
            type="email"
            dir="ltr"
            className="field text-left"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="name@example.com"
          />
        </div>
        <div>
          <label className="label" htmlFor="u-pass">
            كلمة مرور مؤقتة * (6 أحرف على الأقل)
          </label>
          <input
            id="u-pass"
            type="text"
            dir="ltr"
            className="field text-left"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <p className="mt-1 text-[0.72rem] text-fg-3">
            سلّمها للموظف ليدخل بها — يمكنه تغييرها لاحقاً من صفحة نسيت كلمة المرور.
          </p>
        </div>
        <div>
          <label className="label" htmlFor="u-phone">
            رقم الهاتف
          </label>
          <input
            id="u-phone"
            className="field text-left"
            dir="ltr"
            inputMode="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="09xxxxxxxx"
          />
        </div>

        <div>
          <label className="label">الدور</label>
          <div className="grid grid-cols-2 gap-2">
            {(['employee', 'owner'] as Role[]).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setRole(r)}
                className={`h-11 rounded-card border text-[0.9rem] font-bold transition
                  ${role === r
                    ? 'border-brand-500 bg-brand-500/12 text-brand-500'
                    : 'border-line-strong bg-surface text-fg-2'}`}
              >
                {ROLE_LABEL[r]}
              </button>
            ))}
          </div>
        </div>

        {role === 'employee' ? (
          <>
            <div>
              <label className="label" htmlFor="u-branch">الفرع التابع له</label>
              <select id="u-branch" className="field" value={branchId} onChange={(e) => setBranchId(e.target.value as BranchId)}>
                <option value="elobeid">الأبيض</option>
                <option value="omdurman">أم درمان</option>
              </select>
            </div>
            <Toggle label="يسمح له برؤية الأرباح" checked={canSeeProfit} onChange={setCanSeeProfit} />
          </>
        ) : null}
      </div>
    </Sheet>
  );
}
