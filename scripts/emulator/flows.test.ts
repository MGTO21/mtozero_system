/**
 * Behaviour tests against the real Firestore emulator and the real rules:
 * website holds, concurrent orders, expiry, delivery and branch permissions.
 * Run: npm run test:emulator (needs Java; CI runs it on every push).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { connectFirestoreEmulator, doc, getDoc, serverTimestamp, setDoc, updateDoc, writeBatch } from 'firebase/firestore';

const PROJECT = 'demo-mtozero';
const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080').split(':') as [string, string];
Object.assign(process.env, {
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: PROJECT,
  NEXT_PUBLIC_FIREBASE_API_KEY: 'demo-key',
  NEXT_PUBLIC_FIREBASE_APP_ID: 'demo-app',
  FIREBASE_SERVICE_ACCOUNT: JSON.stringify({ project_id: PROJECT, client_email: 'test@demo', private_key: 'unused' }),
  CRON_SECRET: 'test-secret',
});

let env: RulesTestEnvironment;
let placeOrder: (req: Request) => Promise<Response>;
let expire: (req: Request) => Promise<Response>;

before(async () => {
  env = await initializeTestEnvironment({
    projectId: PROJECT,
    firestore: { host, port: Number(port), rules: readFileSync('firestore.rules', 'utf8') },
  });
  placeOrder = (await import('../../src/app/api/orders/route')).POST;
  expire = (await import('../../src/app/api/store/reservations/expire/route')).GET;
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

const size = (name: string, qty: number) => ({ size: name, qty, lots: [{ shipmentId: null, qty, costPrice: 50, receivedAt: 1 }] });
const staff = (uid: string, extra: object = {}) => ({ uid, name: uid, role: 'employee', isActive: true, canSeeProfit: false, ...extra });

beforeEach(async () => {
  await env.clearFirestore();
  await seed({
    // 'obeid' has no branchId, like every account created before branches.
    'users/obeid': staff('obeid'),
    'users/omd': staff('omd', { branchId: 'omdurman' }),
    'branches/elobeid': { id: 'elobeid', name: 'الأبيض', city: 'الأبيض', isActive: true },
    'branches/omdurman': { id: 'omdurman', name: 'أم درمان', city: 'أم درمان', isActive: true },
    'storefront/config': { acceptingOrders: true, pickupEnabled: true },
    'catalog/shoe': { name: 'جزمة', price: 100, listed: true, sizes: [] },
    'products/shoe': { name: 'جزمة', sellPrice: 100, sizes: [size('42', 1), size('43', 5)], isArchived: false },
    'branchProducts/omdurman__shoe': { branchId: 'omdurman', productId: 'shoe', sellPrice: 130, lowStockThreshold: 1, isAvailable: true },
    'inventory/omdurman__shoe': { branchId: 'omdurman', productId: 'shoe', sizes: [size('42', 2)], appliedOps: [] },
  });
});

const order = (id: string, branchId: string, sizeName = '42') => placeOrder(new Request('http://test/api/orders', {
  method: 'POST',
  body: JSON.stringify({
    id, branchId, fulfilment: 'pickup', promoCode: '',
    customer: { name: 'محمد', phone: '0912345678' },
    items: [{ productId: 'shoe', size: sizeName, qty: 1 }],
  }),
}));

const runExpiry = () => expire(new Request('http://test/expire', { headers: { authorization: 'Bearer test-secret' } }));
const orderId = (n: number) => `testorder${String(n).padStart(11, '0')}`;
const lapse = (id: string) => env.withSecurityRulesDisabled((ctx) => updateDoc(doc(ctx.firestore(), `websiteReservations/${id}`), { expiresAtMs: 1 }));
const setStatus = (id: string, status: string) => env.withSecurityRulesDisabled((ctx) => updateDoc(doc(ctx.firestore(), `orders/${id}`), { status }));

test('each branch charges its own price and holds its own stock', async () => {
  const response = await order(orderId(1), 'omdurman');
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal((await response.json()).total, 130);
  assert.deepEqual((await read('inventory/omdurman__shoe'))?.reservedBySize, { '42': 1 });
  assert.equal((await read('products/shoe'))?.reservedBySize, undefined);
});

test('two simultaneous orders cannot both take the last piece', async () => {
  const [a, b] = await Promise.all([order(orderId(1), 'elobeid'), order(orderId(2), 'elobeid')]);
  assert.deepEqual([a.status, b.status].sort(), [201, 422]);
  assert.deepEqual((await read('products/shoe'))?.reservedBySize, { '42': 1 });
});

test('a lapsed hold is released once, a confirmed or delivered order keeps its hold, a cancelled one frees it', async () => {
  for (const n of [1, 2]) assert.equal((await order(orderId(n), 'elobeid', '43')).status, 201);
  assert.equal((await order(orderId(3), 'omdurman')).status, 201);
  assert.equal((await order(orderId(4), 'omdurman')).status, 201);
  await lapse(orderId(1));
  await lapse(orderId(2));
  await setStatus(orderId(2), 'confirmed');
  await lapse(orderId(3));
  await setStatus(orderId(3), 'delivered');
  await setStatus(orderId(4), 'cancelled'); // not lapsed yet

  assert.equal((await (await runExpiry()).json()).released, 2);
  assert.equal((await (await runExpiry()).json()).released, 0);
  assert.deepEqual((await read('products/shoe'))?.reservedBySize, { '43': 1 });
  assert.deepEqual((await read('inventory/omdurman__shoe'))?.reservedBySize, { '42': 1 });
  assert.equal((await read(`orders/${orderId(1)}`))?.reservationStatus, 'expired');
});

test('delivery sales consume exactly their own hold', async () => {
  const { db } = await import('../../src/lib/firebase');
  const { recordSale } = await import('../../src/lib/db/sales');
  connectFirestoreEmulator(db(), host, Number(port), { mockUserToken: { sub: 'obeid' } });
  const actor = { uid: 'obeid', name: 'obeid', branchId: 'elobeid' as const };
  const sell = (id: string, saleId: string, sizeName: string) => recordSale(
    { lines: [{ productId: 'shoe', productName: 'جزمة', size: sizeName, qty: 1, sellPrice: 100 }], paymentStatus: 'paid', channel: 'website', reservationId: id },
    actor,
    { id: saleId, at: Date.now(), replay: false },
  );

  assert.equal((await order(orderId(1), 'elobeid', '43')).status, 201);
  assert.equal((await order(orderId(2), 'elobeid', '43')).status, 201);
  await sell(orderId(1), 'sale1', '43');
  assert.deepEqual((await read('products/shoe'))?.reservedBySize, { '43': 1 });
  assert.equal((await read(`websiteReservations/${orderId(1)}`))?.status, 'consumed');
  await assert.rejects(sell(orderId(1), 'sale1again', '43'));

  // A lapsed hold still delivers from free stock, but never from someone else's.
  assert.equal((await order(orderId(3), 'elobeid')).status, 201);
  await lapse(orderId(3));
  await runExpiry();
  assert.equal((await order(orderId(4), 'elobeid')).status, 201);
  await assert.rejects(sell(orderId(3), 'sale3', '42'));
  // An order placed before holds existed has no reservation document at all.
  await sell(orderId(9), 'sale9', '43');
});

test('staff cannot touch another branch', async () => {
  const omd = env.authenticatedContext('omd').firestore();
  const obeid = env.authenticatedContext('obeid').firestore();

  await assertSucceeds(getDoc(doc(omd, 'inventory/omdurman__shoe')));
  await assertSucceeds(getDoc(doc(omd, 'inventory/omdurman__new')));
  await assertFails(getDoc(doc(obeid, 'inventory/omdurman__shoe')));
  await assertFails(updateDoc(doc(obeid, 'inventory/omdurman__shoe'), { sizes: [] }));
  await assertFails(updateDoc(doc(omd, 'products/shoe'), { sizes: [] }));
  await assertSucceeds(updateDoc(doc(omd, 'products/shoe'), { description: 'وصف' }));
  await assertFails(updateDoc(doc(omd, 'users/omd'), { branchId: 'elobeid' }));
  await assertSucceeds(updateDoc(doc(omd, 'users/omd'), { name: 'اسم' }));
  await assertFails(setDoc(doc(omd, 'sales/x'), { soldBy: 'omd', branchId: 'elobeid', items: [] }));
  await assertSucceeds(setDoc(doc(omd, 'sales/y'), { soldBy: 'omd', branchId: 'omdurman', items: [] }));
});

test('an old account without branchId still works as El Obeid', async () => {
  const obeid = env.authenticatedContext('obeid').firestore();
  await assertSucceeds(getDoc(doc(obeid, 'sales/not-there-yet')));
  await assertSucceeds(setDoc(doc(obeid, 'sales/new'), { soldBy: 'obeid', branchId: 'elobeid', items: [], createdAt: serverTimestamp() }));
});

test('a hold cannot be consumed without its sale', async () => {
  assert.equal((await order(orderId(1), 'omdurman')).status, 201);
  const omd = env.authenticatedContext('omd').firestore();
  const hold = doc(omd, `websiteReservations/${orderId(1)}`);
  await assertFails(updateDoc(hold, { status: 'consumed', consumedAt: serverTimestamp(), saleId: 'none' }));
  const batch = writeBatch(omd);
  batch.set(doc(omd, 'sales/s1'), { soldBy: 'omd', branchId: 'omdurman', channel: 'website', websiteOrderId: orderId(1), items: [] });
  batch.update(hold, { status: 'consumed', consumedAt: serverTimestamp(), saleId: 's1' });
  await assertSucceeds(batch.commit());
});
