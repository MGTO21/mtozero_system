'use client';

import {
  collection,
  doc,
  getDocs,
  limit,
  orderBy,
  or,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type Timestamp,
  getDoc,
} from 'firebase/firestore';
import { db } from '@/lib/firebase';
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
  const match = snap.docs.find((item) => mapCustomer(item.id, item.data()).branchId === branchId);
  return match ? mapCustomer(match.id, match.data()) : null;
}

/**
 * Codes work across branches, but staff may not list another branch's
 * customers, so a code resolves through its own index document.
 */
export async function findCustomerByCode(code: string): Promise<Customer | null> {
  const trimmed = code.trim().toUpperCase();
  if (!trimmed || trimmed.includes('/')) return null;
  const index = await getDoc(doc(db(), COL.referralCodes, trimmed));
  if (index.exists()) {
    const snap = await getDoc(doc(db(), COL.customers, String(index.data().customerId)));
    return snap.exists() ? mapCustomer(snap.id, snap.data()) : null;
  }
  // Customers created before the index. Only El Obeid staff and the owner may
  // run this query; what they find is indexed for the other branches.
  const snap = await getDocs(
    query(collection(db(), COL.customers), where('referralCode', '==', trimmed), limit(1)),
  ).catch(() => null);
  const first = snap?.docs[0];
  if (!first) return null;
  const found = mapCustomer(first.id, first.data());
  void setDoc(doc(db(), COL.referralCodes, trimmed), { customerId: found.id, branchId: found.branchId })
    .catch(() => undefined);
  return found;
}

/**
 * Finds or creates the customer record for a sale. Called before recordSale so the
 * sale can deduct referral credit atomically against a document that exists.
 */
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
  batch.set(doc(db(), COL.referralCodes, referralCode), { customerId: created.id, branchId: actor.branchId });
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

export async function updateCustomer(
  customer: Customer,
  patch: Partial<Pick<Customer, 'name' | 'note'>>,
  actor: { uid: string; name: string },
): Promise<void> {
  await settle(updateDoc(doc(db(), COL.customers, customer.id), patch));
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
  reward: number,
  actor: { uid: string; name: string },
): Promise<void> {
  if (reward <= 0) return;

  // Keyed by the sale, so granting twice for the same purchase is impossible —
  // the offline queue may run this again after a dropped acknowledgement.
  const referralRef = doc(db(), COL.referrals, saleId);

  const result = await runTransaction(db(), async (tx) => {
    const already = await tx.get(referralRef);
    if (already.exists()) return null;

    const customerRef = doc(db(), COL.customers, customerId);
    const snap = await tx.get(customerRef);
    if (!snap.exists()) return null;

    const customer = mapCustomer(snap.id, snap.data());
    if (!customer.referredBy) return null;
    // The reward is for bringing someone in, so it is paid once — on their first order.
    if (customer.totalOrders > 1) return null;

    const referrerRef = doc(db(), COL.customers, customer.referredBy);
    const referrerSnap = await tx.get(referrerRef);
    if (!referrerSnap.exists()) return null;
    const referrer = mapCustomer(referrerSnap.id, referrerSnap.data());

    const next = {
      creditBalance: referrer.creditBalance + reward,
      creditEarned: referrer.creditEarned + reward,
      referralCount: referrer.referralCount + 1,
      // Rules use this marker to require a matching new referral document in
      // the same transaction before accepting a cross-branch wallet mutation.
      lastReferralSaleId: saleId,
    };
    tx.update(referrerRef, next);

    tx.set(referralRef, {
      referrerId: referrer.id,
      referrerName: referrer.name,
      referrerBranchId: referrer.branchId,
      referredId: customer.id,
      referredName: customer.name,
      referredBranchId: customer.branchId,
      saleId,
      reward,
      createdAt: serverTimestamp(),
    });

    return { referrer: referrer.name, referred: customer.name, card: { phone: referrer.phone, branchId: referrer.branchId, fields: { ...referrer, ...next } } };
  });

  if (result) {
    // The referrer sees the reward on their card — best-effort, outside the transaction.
    publishCard(result.card.phone, result.card.fields, result.card.branchId);
    await logActivity(
      actor,
      'awarded_referral',
      `منح ${result.referrer} رصيد ${reward} ج لإحالته ${result.referred}`,
    );
  }
}
