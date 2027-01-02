/**
 * An ordinary day in El Obeid, run as an account created before branches
 * existed, through the app's own functions and the new rules. Nothing here may
 * be refused.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import { initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { connectFirestoreEmulator, doc, getDoc, setDoc } from 'firebase/firestore';

const PROJECT = 'demo-mtozero';
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080').split(':') as [string, string];
Object.assign(process.env, {
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: PROJECT,
  NEXT_PUBLIC_FIREBASE_API_KEY: 'demo-key',
  NEXT_PUBLIC_FIREBASE_APP_ID: 'demo-app',
});

let env: RulesTestEnvironment;
let app: Awaited<ReturnType<typeof load>>;

async function load() {
  const { db } = await import('../../src/lib/firebase');
  connectFirestoreEmulator(db(), host, Number(port), { mockUserToken: { sub: 'staff' } });
  return {
    ...(await import('../../src/lib/db/sales')),
    ...(await import('../../src/lib/db/customers')),
    ...(await import('../../src/lib/db/expenses')),
    ...(await import('../../src/lib/db/shipments')),
    ...(await import('../../src/lib/db/stocktake')),
  };
}

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT,
    firestore: { host, port: Number(port), rules: readFileSync('firestore.rules', 'utf8') },
  });
  app = await load();
});
after(async () => { await env.cleanup(); });

const seed = (writes: Record<string, object>) =>
  env.withSecurityRulesDisabled(async (ctx) => {
    for (const [path, data] of Object.entries(writes)) await setDoc(doc(ctx.firestore(), path), data);
  });
async function read(path: string): Promise<Record<string, any> | undefined> {
  let data: Record<string, any> | undefined;
  await env.withSecurityRulesDisabled(async (ctx) => { data = (await getDoc(doc(ctx.firestore(), path))).data(); });
  return data;
}

// No branchId anywhere: exactly what production holds today.
const customer = (name: string, phone: string, extra: object = {}) => ({
  name, phone, referralCode: `${name.toUpperCase()}-CODE`, referredBy: null, creditBalance: 0, creditEarned: 0,
  referralCount: 0, totalSpent: 0, totalOrders: 0, lastPurchaseAt: null, createdAt: new Date(), ...extra,
});
const actor = { uid: 'staff', name: 'staff', branchId: 'elobeid' };
const once = (id: string) => ({ id, at: Date.now(), replay: false });

beforeEach(async () => {
  await env.clearFirestore();
  await seed({
    'users/staff': { uid: 'staff', name: 'staff', role: 'employee', isActive: true, canSeeProfit: false },
    'settings/shop': { referralReward: 10 },
    'products/shoe': { name: 'جزمة', sellPrice: 100, costPrice: 40, isArchived: false, sizes: [{ size: '42', qty: 5, lots: [{ shipmentId: null, qty: 5, costPrice: 40, receivedAt: 1 }] }] },
    'customers/old': customer('old', '249911111111'),
    'customers/friend': customer('friend', '249922222222', { referredBy: 'old' }),
  });
});

const sell = (id: string, extra: object = {}) => app.recordSale(
  { lines: [{ productId: 'shoe', productName: 'جزمة', size: '42', qty: 1, sellPrice: 100 }], paymentStatus: 'paid', channel: 'in_person', ...extra },
  actor, once(id),
);

test('sale on credit, partial payment and return', async () => {
  await sell('s1', { paymentStatus: 'debt', customerId: 'old', customerName: 'old', customerPhone: '249911111111' });
  await app.recordPayment('s1', 40, actor, once('p1'));
  await app.recordReturn('s1', 0, 1, 'مقاس', actor, once('r1'));
  assert.equal((await read('products/shoe'))?.sizes[0].qty, 5);
});

test('a referral reward between two El Obeid customers is paid once', async () => {
  await sell('s2', { customerId: 'friend', customerName: 'friend', customerPhone: '249922222222' });
  await app.awardReferralIfDue('friend', 's2', 10, actor);
  await app.awardReferralIfDue('friend', 's2', 10, actor);
  assert.equal((await read('customers/old'))?.creditBalance, 10);
});

test('new customer, code lookup, expense, shipment and stock count', async () => {
  const made = await app.ensureCustomer({ name: 'سارة', phone: '0933333333', referredByCode: 'OLD-CODE' }, actor);
  assert.ok(made);
  assert.equal((await app.findCustomerByCode('OLD-CODE'))?.id, 'old');
  await app.addExpense({ title: 'كهرباء', amount: 5, category: 'other', date: new Date() }, actor);
  const shipmentId = await app.createShipment({ name: 'شحنة', extraCost: 0, arrivedAt: new Date() }, [], actor);
  await app.applyReceive('rec1', { kind: 'receive', shipmentId, shipmentName: 'شحنة', shipmentCode: 'A', receivedAt: Date.now(), lines: [{ productId: 'shoe', productName: 'جزمة', size: '42', qty: 2, costPrice: 45 }] }, actor);
  await app.applyCount('c1', { kind: 'count', note: '', lines: [{ productId: 'shoe', productName: 'جزمة', size: '42', systemQty: 7, countedQty: 6, costPrice: 40 }] }, actor, Date.now());
  assert.equal((await read('products/shoe'))?.sizes[0].qty, 6);
});
