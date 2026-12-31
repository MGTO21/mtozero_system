'use client';

import { collection, getDocs } from 'firebase/firestore';
import { db } from '@/lib/firebase';
import { whatsappNumber } from '@/lib/format';
import { AppError, COL } from './collections';

type BranchRecord = { id: string; name: string; isActive: boolean };
type CollectionAudit = {
  name: string;
  scanned: number;
  missingBranchId: number;
  invalidBranchId: number;
};
type DuplicateCustomerSummary = {
  id: string;
  name: string;
  phone: string;
  branchId: string;
  referralCode: string;
  referredBy: string | null;
  totalOrders: number;
  totalSpent: number;
  creditBalance: number;
  linkedSales: number;
  linkedReferralsAsReferrer: number;
  linkedReferralsAsReferred: number;
};
type DuplicateIdentity = {
  phoneSuffix: string;
  branchIds: string[];
  customerIds: string[];
  customers: DuplicateCustomerSummary[];
};
type DuplicateCode = { code: string; customerIds: string[]; customers: DuplicateCustomerSummary[] };

export interface BranchDataMigrationPreview {
  generatedAt: number;
  branches: BranchRecord[];
  missingCoreBranches: string[];
  collections: CollectionAudit[];
  duplicatePhonesAcrossBranches: DuplicateIdentity[];
  duplicatePhonesWithinBranch: DuplicateIdentity[];
  duplicateReferralCodes: DuplicateCode[];
  salesMissingCustomer: number;
  salesCustomerBranchMismatch: number;
  paymentsMissingSale: number;
  paymentsBranchMismatch: number;
  returnsMissingSale: number;
  returnsBranchMismatch: number;
  referralsMissingReferrer: number;
  referralsMissingReferred: number;
  referralsMissingBranchAttribution: number;
  referralsBranchMismatch: number;
  referralAttributionIssues: Array<{
    id: string;
    referrerId: string;
    referredId: string;
    referrerBranchId: string;
    referredBranchId: string;
    missingReferrerBranchId: boolean;
    missingReferredBranchId: boolean;
  }>;
  transfersInvalidBranchReferences: number;
  transferEventsInvalidBranchReferences: number;
  inventoryIdentityMismatches: number;
  inventoryMissingProducts: number;
  inventoryLotQuantityMismatches: number;
  branchProductIdentityMismatches: number;
  branchProductsMissingProducts: number;
}

function branchOf(raw: Record<string, unknown>): string {
  return typeof raw.branchId === 'string' && raw.branchId ? raw.branchId : 'elobeid';
}

function auditCollection(name: string, rows: Array<{ data: () => Record<string, unknown> }>, knownBranches: Set<string>): CollectionAudit {
  let missingBranchId = 0;
  let invalidBranchId = 0;
  for (const row of rows) {
    const raw = row.data();
    if (!('branchId' in raw) || raw.branchId == null || raw.branchId === '') missingBranchId++;
    else if (typeof raw.branchId !== 'string' || !knownBranches.has(raw.branchId)) invalidBranchId++;
  }
  return { name, scanned: rows.length, missingBranchId, invalidBranchId };
}

/**
 * Read-only integrity scan before branch-scoped Firestore rules or data backfills.
 * Legacy documents without branchId are interpreted as El Obeid, never rewritten.
 */
export async function previewBranchDataMigration(
  actor: { uid: string; role: string },
): Promise<BranchDataMigrationPreview> {
  if (!actor.uid || actor.role !== 'owner') {
    throw new AppError('فحص جاهزية بيانات الفروع متاح للمالك فقط.');
  }

  const firestore = db();
  const [branchSnap, customerSnap, saleSnap, paymentSnap, returnSnap, expenseSnap, referralSnap, shipmentSnap, stockCountSnap, orderSnap, inventorySnap, branchProductSnap, transferSnap, transferEventSnap, productSnap, restockSnap, shipmentGroupSnap, branchAuditSnap, stockReceiptSnap] = await Promise.all([
    getDocs(collection(firestore, COL.branches)),
    getDocs(collection(firestore, COL.customers)),
    getDocs(collection(firestore, COL.sales)),
    getDocs(collection(firestore, COL.payments)),
    getDocs(collection(firestore, COL.returns)),
    getDocs(collection(firestore, COL.expenses)),
    getDocs(collection(firestore, COL.referrals)),
    getDocs(collection(firestore, COL.shipments)),
    getDocs(collection(firestore, COL.stockCounts)),
    getDocs(collection(firestore, COL.orders)),
    getDocs(collection(firestore, COL.inventory)),
    getDocs(collection(firestore, COL.branchProducts)),
    getDocs(collection(firestore, COL.stockTransfers)),
    getDocs(collection(firestore, COL.stockTransferEvents)),
    getDocs(collection(firestore, COL.products)),
    getDocs(collection(firestore, COL.restockRequests)),
    getDocs(collection(firestore, COL.shipmentGroups)),
    getDocs(collection(firestore, COL.branchAuditLogs)),
    getDocs(collection(firestore, COL.stockOperationReceipts)),
  ]);

  const branches: BranchRecord[] = branchSnap.docs.map((doc) => ({
    id: doc.id,
    name: String(doc.data().name ?? doc.id),
    isActive: doc.data().isActive !== false,
  })).sort((a, b) => a.id.localeCompare(b.id));
  const knownBranches = new Set(branches.map((branch) => branch.id));
  const missingCoreBranches = ['elobeid', 'omdurman'].filter((id) => !knownBranches.has(id));

  const customers = new Map(customerSnap.docs.map((doc) => [doc.id, doc.data()]));
  const sales = new Map(saleSnap.docs.map((doc) => [doc.id, doc.data()]));
  const branchByCustomer = new Map([...customers.entries()].map(([id, raw]) => [id, branchOf(raw)]));
  const branchBySale = new Map([...sales.entries()].map(([id, raw]) => [id, branchOf(raw)]));

  const linkedSales = new Map<string, number>();
  for (const raw of saleSnap.docs.map((doc) => doc.data())) {
    const customerId = typeof raw.customerId === 'string' ? raw.customerId : '';
    if (customerId) linkedSales.set(customerId, (linkedSales.get(customerId) ?? 0) + 1);
  }
  const linkedReferralsAsReferrer = new Map<string, number>();
  const linkedReferralsAsReferred = new Map<string, number>();
  for (const raw of referralSnap.docs.map((doc) => doc.data())) {
    const referrerId = typeof raw.referrerId === 'string' ? raw.referrerId : '';
    const referredId = typeof raw.referredId === 'string' ? raw.referredId : '';
    if (referrerId) linkedReferralsAsReferrer.set(referrerId, (linkedReferralsAsReferrer.get(referrerId) ?? 0) + 1);
    if (referredId) linkedReferralsAsReferred.set(referredId, (linkedReferralsAsReferred.get(referredId) ?? 0) + 1);
  }

  const customerSummaries = new Map<string, DuplicateCustomerSummary>();
  const phoneGroups = new Map<string, Array<{ id: string; branchId: string }>>();
  const codeGroups = new Map<string, string[]>();
  for (const doc of customerSnap.docs) {
    const raw = doc.data();
    const branchId = branchOf(raw);
    customerSummaries.set(doc.id, {
      id: doc.id,
      name: String(raw.name ?? 'عميل'),
      phone: String(raw.phone ?? ''),
      branchId,
      referralCode: String(raw.referralCode ?? ''),
      referredBy: typeof raw.referredBy === 'string' ? raw.referredBy : null,
      totalOrders: Number(raw.totalOrders ?? 0),
      totalSpent: Number(raw.totalSpent ?? 0),
      creditBalance: Number(raw.creditBalance ?? 0),
      linkedSales: linkedSales.get(doc.id) ?? 0,
      linkedReferralsAsReferrer: linkedReferralsAsReferrer.get(doc.id) ?? 0,
      linkedReferralsAsReferred: linkedReferralsAsReferred.get(doc.id) ?? 0,
    });
    const phone = whatsappNumber(String(raw.phone ?? ''));
    if (phone) phoneGroups.set(phone, [...(phoneGroups.get(phone) ?? []), { id: doc.id, branchId }]);
    const code = String(raw.referralCode ?? '').trim().toUpperCase();
    if (code) codeGroups.set(code, [...(codeGroups.get(code) ?? []), doc.id]);
  }

  const duplicatePhonesAcrossBranches: DuplicateIdentity[] = [];
  const duplicatePhonesWithinBranch: DuplicateIdentity[] = [];
  for (const [phone, entries] of phoneGroups) {
    if (entries.length < 2) continue;
    const branchIds = [...new Set(entries.map((entry) => entry.branchId))].sort();
    const customerIds = entries.map((entry) => entry.id);
    const item = {
      phoneSuffix: phone.slice(-4),
      branchIds,
      customerIds,
      customers: customerIds.map((id) => customerSummaries.get(id)!).filter(Boolean),
    };
    if (branchIds.length > 1) duplicatePhonesAcrossBranches.push(item);
    else duplicatePhonesWithinBranch.push(item);
  }

  const duplicateReferralCodes: DuplicateCode[] = [...codeGroups.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([code, customerIds]) => ({
      code,
      customerIds,
      customers: customerIds.map((id) => customerSummaries.get(id)!).filter(Boolean),
    }));

  let salesMissingCustomer = 0;
  let salesCustomerBranchMismatch = 0;
  for (const raw of saleSnap.docs.map((doc) => doc.data())) {
    const customerId = typeof raw.customerId === 'string' ? raw.customerId : '';
    if (!customerId) continue;
    const customerBranch = branchByCustomer.get(customerId);
    if (!customerBranch) salesMissingCustomer++;
    else if (customerBranch !== branchOf(raw)) salesCustomerBranchMismatch++;
  }

  let paymentsMissingSale = 0;
  let paymentsBranchMismatch = 0;
  for (const raw of paymentSnap.docs.map((doc) => doc.data())) {
    const saleId = String(raw.saleId ?? '');
    const saleBranch = branchBySale.get(saleId);
    if (!saleBranch) paymentsMissingSale++;
    else if (branchOf(raw) !== saleBranch) paymentsBranchMismatch++;
  }

  let returnsMissingSale = 0;
  let returnsBranchMismatch = 0;
  for (const raw of returnSnap.docs.map((doc) => doc.data())) {
    const saleId = String(raw.saleId ?? '');
    const saleBranch = branchBySale.get(saleId);
    if (!saleBranch) returnsMissingSale++;
    else if (branchOf(raw) !== saleBranch) returnsBranchMismatch++;
  }

  let referralsMissingReferrer = 0;
  let referralsMissingReferred = 0;
  let referralsMissingBranchAttribution = 0;
  let referralsBranchMismatch = 0;
  const referralAttributionIssues: BranchDataMigrationPreview['referralAttributionIssues'] = [];
  let transfersInvalidBranchReferences = 0;
  let transferEventsInvalidBranchReferences = 0;
  let inventoryIdentityMismatches = 0;
  let inventoryMissingProducts = 0;
  let inventoryLotQuantityMismatches = 0;
  let branchProductIdentityMismatches = 0;
  let branchProductsMissingProducts = 0;
  const productIds = new Set(productSnap.docs.map((doc) => doc.id));
  for (const doc of referralSnap.docs) {
    const raw = doc.data();
    const referrerId = String(raw.referrerId ?? '');
    const referredId = String(raw.referredId ?? '');
    const referrerBranch = branchByCustomer.get(referrerId);
    const referredBranch = branchByCustomer.get(referredId);
    if (!referrerBranch) referralsMissingReferrer++;
    if (!referredBranch) referralsMissingReferred++;
    const missingReferrerBranchId = !('referrerBranchId' in raw) || !raw.referrerBranchId;
    const missingReferredBranchId = !('referredBranchId' in raw) || !raw.referredBranchId;
    if (missingReferrerBranchId || missingReferredBranchId) {
      referralsMissingBranchAttribution++;
      referralAttributionIssues.push({
        id: doc.id,
        referrerId,
        referredId,
        referrerBranchId: referrerBranch ?? 'غير موجود',
        referredBranchId: referredBranch ?? 'غير موجود',
        missingReferrerBranchId,
        missingReferredBranchId,
      });
    }
    if ((referrerBranch && raw.referrerBranchId && raw.referrerBranchId !== referrerBranch)
      || (referredBranch && raw.referredBranchId && raw.referredBranchId !== referredBranch)) {
      referralsBranchMismatch++;
      if (!referralAttributionIssues.some((issue) => issue.id === doc.id)) {
        referralAttributionIssues.push({
          id: doc.id,
          referrerId,
          referredId,
          referrerBranchId: referrerBranch ?? 'غير موجود',
          referredBranchId: referredBranch ?? 'غير موجود',
          missingReferrerBranchId: false,
          missingReferredBranchId: false,
        });
      }
    }
  }

  for (const doc of inventorySnap.docs) {
    const raw = doc.data();
    const branchId = String(raw.branchId ?? '');
    const productId = String(raw.productId ?? '');
    if (!knownBranches.has(branchId) || !productId || doc.id !== branchId + '__' + productId) {
      inventoryIdentityMismatches++;
    }
    if (productId && !productIds.has(productId)) inventoryMissingProducts++;
    if (Array.isArray(raw.sizes)) {
      for (const sizeRow of raw.sizes) {
        if (!sizeRow || typeof sizeRow !== 'object' || Array.isArray(sizeRow)) {
          inventoryLotQuantityMismatches++;
          continue;
        }
        const row = sizeRow as Record<string, unknown>;
        if (Array.isArray(row.lots)) {
          let invalidLotQuantity = false;
          const lotQty = row.lots.reduce((sum, lot) => {
            if (!lot || typeof lot !== 'object') {
              invalidLotQuantity = true;
              return sum;
            }
            const qty = Number((lot as Record<string, unknown>).qty);
            if (!Number.isInteger(qty) || qty <= 0) invalidLotQuantity = true;
            return sum + (Number.isFinite(qty) ? qty : 0);
          }, 0);
          if (invalidLotQuantity || !Number.isInteger(Number(row.qty)) || Number(row.qty) !== lotQty) {
            inventoryLotQuantityMismatches++;
          }
        }
      }
    } else {
      inventoryLotQuantityMismatches++;
    }
  }

  for (const doc of branchProductSnap.docs) {
    const raw = doc.data();
    const branchId = String(raw.branchId ?? '');
    const productId = String(raw.productId ?? '');
    if (!knownBranches.has(branchId) || !productId || doc.id !== branchId + '__' + productId) {
      branchProductIdentityMismatches++;
    }
    if (productId && !productIds.has(productId)) branchProductsMissingProducts++;
  }

  for (const doc of transferSnap.docs) {
    const raw = doc.data();
    const source = String(raw.sourceBranchId ?? '');
    const destination = String(raw.destinationBranchId ?? '');
    if (!knownBranches.has(source) || !knownBranches.has(destination) || source === destination) {
      transfersInvalidBranchReferences++;
    }
  }
  for (const doc of transferEventSnap.docs) {
    const raw = doc.data();
    if (!knownBranches.has(String(raw.sourceBranchId ?? ''))
      || !knownBranches.has(String(raw.destinationBranchId ?? ''))) {
      transferEventsInvalidBranchReferences++;
    }
  }

  return {
    generatedAt: Date.now(),
    branches,
    missingCoreBranches,
    collections: [
      auditCollection('customers', customerSnap.docs, knownBranches),
      auditCollection('sales', saleSnap.docs, knownBranches),
      auditCollection('debtPayments', paymentSnap.docs, knownBranches),
      auditCollection('returns', returnSnap.docs, knownBranches),
      auditCollection('expenses', expenseSnap.docs, knownBranches),
      auditCollection('shipments', shipmentSnap.docs, knownBranches),
      auditCollection('stockCounts', stockCountSnap.docs, knownBranches),
      auditCollection('orders', orderSnap.docs, knownBranches),
      auditCollection('inventory', inventorySnap.docs, knownBranches),
      auditCollection('branchProducts', branchProductSnap.docs, knownBranches),
      auditCollection('restockRequests', restockSnap.docs, knownBranches),
      auditCollection('shipmentGroups', shipmentGroupSnap.docs, knownBranches),
      auditCollection('branchAuditLogs', branchAuditSnap.docs, knownBranches),
      auditCollection('stockOperationReceipts', stockReceiptSnap.docs, knownBranches),
    ],
    duplicatePhonesAcrossBranches,
    duplicatePhonesWithinBranch,
    duplicateReferralCodes,
    salesMissingCustomer,
    salesCustomerBranchMismatch,
    paymentsMissingSale,
    paymentsBranchMismatch,
    returnsMissingSale,
    returnsBranchMismatch,
    referralsMissingReferrer,
    referralsMissingReferred,
    referralsMissingBranchAttribution,
    referralsBranchMismatch,
    referralAttributionIssues,
    transfersInvalidBranchReferences,
    transferEventsInvalidBranchReferences,
    inventoryIdentityMismatches,
    inventoryMissingProducts,
    inventoryLotQuantityMismatches,
    branchProductIdentityMismatches,
    branchProductsMissingProducts,
  };
}
