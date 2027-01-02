'use client';

import {
  collection,
  doc,
  getDocs,
  orderBy,
  or,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
  getDoc,
} from 'firebase/firestore';
import { auth, db } from '@/lib/firebase';
import { useAuth } from '@/components/providers/AuthProvider';
import { useLiveQuery } from '@/lib/hooks/useFirestore';
import { whatsappNumber } from '@/lib/format';
import { settle } from '@/lib/offline/write';
import type { Customer, Referral } from '@/lib/types';
import { AppError, COL } from './collections';
import { logActivity } from './activity';
import { publishCard } from './promos';

export function mapCustomer(id: string, raw: Record<string, unknown>): Customer {
  return {
    id,
    branchId: (raw.branchId as Customer['branchId']) ?? 'elobeid',
    name: String(raw.name ?? 'عميل'),
    phone: String(raw.phone ?? ''),
    address: String(raw.address ?? ''),
    note: (raw.note as string) || undefined,
    totalSpent: Number(raw.totalSpent ?? 0),
    totalOrders: Number(raw.totalOrders ?? 0),
    lastPurchaseAt: (raw.lastPurchaseAt as Timestamp) ?? null,
    referralCode: String(raw.referralCode ?? ''),
    referredBy: (raw.referredBy as string) ?? null,
    referredByName: (raw.referredByName as string) ?? null,
    creditBalance: Number(raw.creditBalance ?? 0),
    creditEarned: Number(raw.creditEarned ?? 0),
    referralCount: Number(raw.referralCount ?? 0),
    createdAt: (raw.createdAt as Timestamp) ?? null,
  };
}

export function useCustomers() {
  const { profile, isOwner } = useAuth();
  const scopedBranch = profile && !isOwner && profile.branchId !== 'elobeid' ? profile.branchId : null;
  return useLiveQuery<Customer>(
    () => profile
      ? query(
          collection(db(), COL.customers),
          ...(scopedBranch ? [where('branchId', '==', scopedBranch)] : []),
          orderBy('lastPurchaseAt', 'desc'),
        )
      : null,
    [profile?.uid, isOwner, scopedBranch],
    mapCustomer,
  );
}

export function mapReferral(id: string, raw: Record<string, unknown>): Referral {
  return {
    id,
    referrerId: String(raw.referrerId ?? ''),
    referrerName: String(raw.referrerName ?? ''),
    referrerBranchId: (raw.referrerBranchId as Referral['referrerBranchId']) ?? 'elobeid',
    referredId: String(raw.referredId ?? ''),
    referredName: String(raw.referredName ?? ''),
    referredBranchId: (raw.referredBranchId as Referral['referredBranchId']) ?? 'elobeid',
    saleId: String(raw.saleId ?? ''),
    reward: Number(raw.reward ?? 0),
    createdAt: (raw.createdAt as Timestamp) ?? null,
  };
}

export function useReferrals() {
  const { profile, isOwner } = useAuth();
  const scopedBranch = profile && !isOwner && profile.branchId !== 'elobeid' ? profile.branchId : null;
  return useLiveQuery<Referral>(
    () => {
      if (!profile) return null;
      return scopedBranch
        ? query(
            collection(db(), COL.referrals),
            or(
              where('referrerBranchId', '==', scopedBranch),
              where('referredBranchId', '==', scopedBranch),
            ),
            orderBy('createdAt', 'desc'),
          )
        : query(collection(db(), COL.referrals), orderBy('createdAt', 'desc'));
    },
    [profile?.uid, isOwner, scopedBranch],
    mapReferral,
  );
}

/**
 * Short, speakable code the customer can pass to a friend. Built from the name so
 * it is recognisable, with digits from the phone so it stays unique per person.
 */
export function makeReferralCode(
  name: string,
  phone: string,
  branchId: Customer['branchId'] = 'elobeid',
): string {
  const letters =
    name
      .replace(/[^\p{L}\p{N}]/gu, '')
      .slice(0, 4)
      .toUpperCase() || 'MTO';
  const digits = phone.replace(/\D/g, '').slice(-4) || String(Math.floor(1000 + Math.random() * 9000));
  if (branchId === 'elobeid') return `${letters}${digits}`;
  const branchTag = branchId.replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || 'BR';
  return `${letters.slice(0, 2)}${branchTag}${digits}`;
}

/**
 * Customer identity is scoped to a home branch. Read all matches for the phone
 * so legacy documents without branchId still map to El Obeid before filtering.
 */
export async function findCustomerByPhone(
  phone: string,
  branchId: Customer['branchId'],
): Promise<Customer | null> {
  const normalized = whatsappNumber(phone);
  if (!normalized) return null;
  const snap = await getDocs(
    query(
      collection(db(), COL.customers),
      where('phone', '==', normalized),
      ...(branchId !== 'elobeid' ? [where('branchId', '==', branchId)] : []),
    ),
  );
  const matches = snap.docs
    .map((item) => mapCustomer(item.id, item.data()))
    .filter((customer) => customer.branchId === branchId)
    .sort((a, b) => b.totalOrders - a.totalOrders || b.totalSpent - a.totalSpent);
  const bestMatch = matches[0];
  const secondMatch = matches[1];
  if (!bestMatch) return null;
  // Legacy duplicate phone records exist in some shops. Prefer the record with
  // the strongest purchase history; never silently choose between equal records.
  if (secondMatch
    && bestMatch.totalOrders === secondMatch.totalOrders
    && bestMatch.totalSpent === secondMatch.totalSpent) {
    throw new AppError('يوجد أكثر من سجل لهذا الرقم داخل الفرع، وبيانات المبيعات لا تحدد السجل الصحيح. راجع تكرار العميل قبل إكمال البيع.');
  }
  return bestMatch;
}

async function referralRequest<T>(body: Record<string, unknown>): Promise<T> {
  const user = auth().currentUser;
  if (!user) throw new AppError('سجّل الدخول أولاً لإكمال الإحالة.');
  const token = await user.getIdToken();
  for (let attempt = 0; attempt < 3; attempt++) {
    let response: Response;
    try {
      response = await fetch('/api/referrals', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
        cache: 'no-store',
      });
    } catch {
      if (attempt === 2) throw new AppError('تعذّر الاتصال بخدمة الإحالات. أعد المحاولة بعد استقرار الاتصال.');
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      continue;
    }
    const payload = await response.json() as { error?: string } & T;
    if (response.ok) return payload;
    if (response.status >= 500 && attempt < 2) {
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      continue;
    }
    throw new AppError(payload.error || 'تعذّر إكمال عملية الإحالة.');
  }
  throw new AppError('تعذّر إكمال عملية الإحالة. أعد المحاولة.');
}

/**
 * Codes work across branches, but staff may not list another branch's
 * customers, so a code resolves through its own index document.
 */
export async function findCustomerByCode(code: string): Promise<Customer | null> {
  const trimmed = code.trim().toUpperCase();
  if (!trimmed) return null;
  const result = await referralRequest<{ customer: (Record<string, unknown> & { id: string }) | null }>({
    action: 'lookup',
    code: trimmed,
  });
  return result.customer ? mapCustomer(result.customer.id, result.customer) : null;
}

export async function ensureCustomer(
  input: { name: string; phone: string; referredByCode?: string },
  actor: { uid: string; name: string; branchId: Customer['branchId'] },
): Promise<Customer | null> {
  const normalized = whatsappNumber(input.phone);
  if (!normalized) return null;

  const existing = await findCustomerByPhone(normalized, actor.branchId);
  if (existing) {
    // Keep the newest spelling of the name without touching money fields.
    if (input.name.trim() && input.name.trim() !== existing.name) {
      await settle(updateDoc(doc(db(), COL.customers, existing.id), { name: input.name.trim() }));
      return { ...existing, name: input.name.trim() };
    }
    return existing;
  }

  const name = input.name.trim() || 'عميل';
  let referredBy: Customer | null = null;
  if (input.referredByCode?.trim()) {
    referredBy = await findCustomerByCode(input.referredByCode);
    if (!referredBy) throw new AppError('كود الإحالة غير صحيح.');
  }

  const created = doc(collection(db(), COL.customers));
  const referralCode = makeReferralCode(name, normalized, actor.branchId);
  // The card goes out separately and best-effort: if it cannot be written, the
  // customer must still be created and the sale must still go through.
  const batch = writeBatch(db());
  batch.set(created, {
    branchId: actor.branchId,
    name,
    phone: normalized,
    note: null,
    totalSpent: 0,
    totalOrders: 0,
    lastPurchaseAt: null,
    referralCode,
    referredBy: referredBy?.id ?? null,
    referredByName: referredBy?.name ?? null,
    creditBalance: 0,
    creditEarned: 0,
    referralCount: 0,
    createdAt: serverTimestamp(),
  });
  await settle(batch.commit());
  publishCard(normalized, { name, referralCode, creditBalance: 0, creditEarned: 0, referralCount: 0 }, actor.branchId);

  await logActivity(actor, 'edited_user', `أضاف العميل "${name}" (${normalized})`);
  return mapCustomer(created.id, {
    branchId: actor.branchId,
    name,
    phone: normalized,
    referralCode: makeReferralCode(name, normalized, actor.branchId),
    referredBy: referredBy?.id ?? null,
    referredByName: referredBy?.name ?? null,
  });
}

/**
 * Backfills only customer records whose branchId is absent/blank.
 * The established legacy contract maps those records to El Obeid; explicitly
 * assigned customers in another branch are never moved by this operation.
 */
export async function backfillLegacyCustomersToElobeid(): Promise<number> {
  const snapshot = await getDocs(collection(db(), COL.customers));
  const legacy = snapshot.docs.filter((item) => {
    const branchId = item.data().branchId;
    return typeof branchId !== 'string' || !branchId.trim();
  });
  let migrated = 0;
  for (let offset = 0; offset < legacy.length; offset += 400) {
    const batch = writeBatch(db());
    const chunk = legacy.slice(offset, offset + 400);
    for (const item of chunk) batch.update(item.ref, { branchId: 'elobeid' });
    await settle(batch.commit());
    migrated += chunk.length;
  }
  return migrated;
}

export async function updateCustomer(
  customer: Customer,
  patch: Partial<Pick<Customer, 'name' | 'address' | 'note'>>,
  actor: { uid: string; name: string },
): Promise<void> {
  const safePatch = { ...patch };
  if (safePatch.name !== undefined) safePatch.name = safePatch.name.trim();
  if (safePatch.address !== undefined) safePatch.address = safePatch.address.trim();
  if (safePatch.note !== undefined) safePatch.note = safePatch.note.trim();
  await settle(updateDoc(doc(db(), COL.customers, customer.id), safePatch));
  await logActivity(actor, 'edited_user', `عدّل بيانات العميل "${customer.name}"`);
}

/**
 * Grants the referrer their credit once the referred customer has actually bought.
 *
 * Deliberately outside the sale transaction: a failure here costs a reward that can
 * be re-granted, whereas pulling a third document into the sale would widen the
 * window in which a stock deduction can fail.
 */
export async function awardReferralIfDue(
  customerId: string,
  saleId: string,
  actor: { uid: string; name: string },
): Promise<void> {
  // The server reads the configured reward and validates the sale, customer,
  // branch ownership and idempotency inside a privileged Firestore transaction.
  const result = await referralRequest<{
    awarded: boolean;
    details: null | {
      referrerName: string;
      referredName: string;
      reward: number;
      card: {
        phone: string;
        branchId: string;
        name: string;
        referralCode: string;
        creditBalance: number;
        creditEarned: number;
        referralCount: number;
      };
    };
  }>({ action: 'award', customerId, saleId });

  if (!result.awarded || !result.details) return;
  const { card, referrerName, referredName, reward: granted } = result.details;
  publishCard(card.phone, {
    name: card.name,
    referralCode: card.referralCode,
    creditBalance: card.creditBalance,
    creditEarned: card.creditEarned,
    referralCount: card.referralCount,
  }, card.branchId as Customer['branchId']);
  await logActivity(
    actor,
    'awarded_referral',
    `منح ${referrerName} رصيد ${granted} ج لإحالته ${referredName}`,
  );
}
