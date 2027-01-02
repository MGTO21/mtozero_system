/**
 * Moving El Obeid stock to inventory, and transfers between branches, run through
 * the app's own functions against the emulator and the real rules.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, beforeEach, test } from 'node:test';
import { assertFails, assertSucceeds, initializeTestEnvironment, type RulesTestEnvironment } from '@firebase/rules-unit-testing';
import { collection, connectFirestoreEmulator, doc, getDoc, getDocs, query, setDoc, updateDoc, where } from 'firebase/firestore';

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
let app: Awaited<ReturnType<typeof load>>;

async function load() {
  const { db } = await import('../../src/lib/firebase');
  connectFirestoreEmulator(db(), host, Number(port), { mockUserToken: { sub: 'boss' } });
  return {
    ...(await import('../../src/lib/db/inventory-migration')),
    ...(await import('../../src/lib/db/sales')),
    ...(await import('../../src/lib/db/stock-transfers')),
    ...(await import('../../src/lib/db/stocktake')),
    ...(await import('../../src/lib/db/shipments')),
    ...(await import('../../src/lib/db/products')),
    saveBranchProduct: (await import('../../src/lib/db/branch-inventory')).saveBranchProduct,
    order: (await import('../../src/app/api/orders/route')).POST,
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

const lot = (qty: number, costPrice: number, receivedAt: number) => ({ shipmentId: 's1', qty, costPrice, receivedAt });
const row = (size: string, ...lots: ReturnType<typeof lot>[]) => ({ size, qty: lots.reduce((n, l) => n + l.qty, 0), lots });
const units = (data: Record<string, any> | undefined, size: string): number => data?.sizes.find((s: any) => s.size === size)?.qty ?? 0;
const product = (sizes: object[], extra: object = {}) => ({ name: 'جزمة', sellPrice: 100, costPrice: 40, sizes, isArchived: false, ...extra });

const owner = { uid: 'boss', name: 'boss', role: 'owner' as const, branchId: null };
const seller = (branchId: 'elobeid' | 'omdurman' = 'elobeid') => ({ uid: 'boss', name: 'boss', branchId });

beforeEach(async () => {
  await env.clearFirestore();
  await seed({
    'users/boss': { uid: 'boss', name: 'boss', role: 'owner', isActive: true },
    'users/staff': { uid: 'staff', name: 'staff', role: 'employee', isActive: true, canSeeProfit: false },
    'branches/elobeid': { id: 'elobeid', name: 'الأبيض', city: 'الأبيض', isActive: true },
    'branches/omdurman': { id: 'omdurman', name: 'أم درمان', city: 'أم درمان', isActive: true },
    'storefront/config': { acceptingOrders: true, pickupEnabled: true },
    'catalog/shoe': { name: 'جزمة', price: 100, listed: true, sizes: [] },
    'shipments/shipment-1': { branchId: 'elobeid', code: 'SH-TEST-1', name: 'شحنة اختبار', createdBy: 'boss' },
    'products/shoe': product([row('42', lot(2, 30, 1), lot(1, 50, 2))], { appliedOps: ['old-op'] }),
    'branchProducts/omdurman__shoe': { branchId: 'omdurman', productId: 'shoe', sellPrice: 130, lowStockThreshold: 1, isAvailable: true },
  });
});

const sale = (id: string, extra: object = {}, branchId: 'elobeid' | 'omdurman' = 'elobeid') => app.recordSale(
  { lines: [{ productId: 'shoe', productName: 'جزمة', size: '42', qty: 1, sellPrice: 100 }], paymentStatus: 'paid', channel: 'in_person', ...extra },
  seller(branchId),
  { id, at: Date.now(), replay: false },
);
const webOrder = (id: string) => app.order(new Request('http://test/api/orders', {
  method: 'POST',
  body: JSON.stringify({ id, branchId: 'elobeid', fulfilment: 'pickup', customer: { name: 'محمد', phone: '0912345678' }, items: [{ productId: 'shoe', size: '42', qty: 1 }] }),
}));
const move = () => app.migrateElobeidProduct(owner, 'shoe');
const elobeid = () => read('inventory/elobeid__shoe');

async function transfer(qty: number, from: 'elobeid' | 'omdurman', to: 'elobeid' | 'omdurman') {
  const id = await app.requestStockTransfer(
    { sourceBranchId: from, destinationBranchId: to, lines: [{ productId: 'shoe', productName: 'جزمة', size: '42', qty }] },
    owner,
  );
  await app.approveStockTransfer(id, owner);
  return id;
}

test('migration carries lots, holds and applied operations, keeps the old copy, and is repeatable', async () => {
  assert.equal((await webOrder('weborder000000000001')).status, 201);
  assert.equal(await move(), 'moved');
  const moved = await elobeid();
  assert.deepEqual(moved?.sizes, [row('42', lot(2, 30, 1), lot(1, 50, 2))]);
  assert.deepEqual(moved?.reservedBySize, { '42': 1 });
  assert.deepEqual(moved?.appliedOps, ['old-op']);
  const old = await read('products/shoe');
  assert.equal(old?.stockMoved, true);
  assert.equal(units(old, '42'), 3);
  assert.equal(await move(), 'already');
  // The hold placed before the move is consumed by its delivery after it.
  await sale('delivery', { channel: 'website', reservationId: 'weborder000000000001' });
  assert.equal(units(await elobeid(), '42'), 2);
  assert.deepEqual((await elobeid())?.reservedBySize, {});
});

test('a different existing inventory document is never overwritten without a choice', async () => {
  const other = { branchId: 'elobeid', productId: 'shoe', sizes: [row('42', lot(5, 45, 3))], appliedOps: [] };
  await seed({ 'inventory/elobeid__shoe': other });
  assert.equal(await move(), 'conflict');
  assert.deepEqual(await elobeid(), other);
  assert.equal((await read('products/shoe'))?.stockMoved, undefined);
  assert.equal(await app.migrateElobeidProduct(owner, 'shoe', 'add'), 'moved');
  assert.equal(units(await elobeid(), '42'), 8);
  assert.equal((await read('products/shoe'))?.stockReplaced.resolution, 'add');
});

test('migration refuses to overwrite a target with a different live reservation', async () => {
  await seed({
    'inventory/elobeid__shoe': {
      branchId: 'elobeid',
      productId: 'shoe',
      sizes: [row('42', lot(3, 30, 1))],
      reservedBySize: { '42': 1 },
      appliedOps: [],
    },
  });
  const preview = await app.previewElobeidInventoryMigration(owner);
  const item = preview.products.find((entry: { productId: string }) => entry.productId === 'shoe');
  assert.equal(item?.status, 'conflict');
  assert.equal(item?.resolvable, false);
  assert.equal(await move(), 'conflict');
  await assert.rejects(app.migrateElobeidProduct(owner, 'shoe', 'add'));
  assert.deepEqual((await elobeid())?.reservedBySize, { '42': 1 });
  assert.equal((await read('products/shoe'))?.stockMoved, undefined);
});

test('shipment receiving and stock count continue against migrated El Obeid inventory', async () => {
  await move();
  const receiveOp = {
    kind: 'receive' as const,
    shipmentId: 'shipment-1',
    shipmentName: 'شحنة اختبار',
    shipmentCode: 'SH-TEST-1',
    receivedAt: 10,
    lines: [{ productId: 'shoe', productName: 'جزمة', size: '42', qty: 2, costPrice: 25 }],
  };
  await app.applyReceive('receive-1', receiveOp, seller());
  await app.applyReceive('receive-1', receiveOp, seller());
  assert.equal(units(await elobeid(), '42'), 5);

  const countOp = {
    kind: 'count' as const,
    note: 'جرد اختبار',
    lines: [{ productId: 'shoe', productName: 'جزمة', size: '42', systemQty: 5, countedQty: 4, costPrice: 25 }],
  };
  await app.applyCount('count-1', countOp, seller(), Date.now());
  await app.applyCount('count-1', countOp, seller(), Date.now());
  assert.equal(units(await elobeid(), '42'), 4);
});

test('legacy reservations above physical stock block migration', async () => {
  await seed({
    'products/shoe': product([row('42', lot(3, 30, 1))], { reservedBySize: { '42': 4 } }),
  });
  const preview = await app.previewElobeidInventoryMigration(owner);
  const item = preview.products.find((entry: { productId: string }) => entry.productId === 'shoe');
  assert.equal(item?.status, 'conflict');
  assert.ok(item?.issues.includes('legacy_reservations_exceed_stock'));
  await assert.rejects(move());
});

test('a migrated marker without its inventory document is reported as a conflict', async () => {
  await seed({
    'products/shoe': product([row('42', lot(3, 30, 1))], { stockMoved: true }),
  });
  const preview = await app.previewElobeidInventoryMigration(owner);
  const item = preview.products.find((entry: { productId: string }) => entry.productId === 'shoe');
  assert.equal(item?.status, 'conflict');
  assert.ok(item?.issues.includes('migrated_target_missing'));
  assert.equal(item?.resolvable, false);
});

test('two devices migrating at once move the stock once', async () => {
  const results = await Promise.all([move(), move()]);
  assert.deepEqual(results.sort(), ['already', 'moved']);
  assert.equal(units(await elobeid(), '42'), 3);
});

test('after the move every stock path uses inventory and the old copy stays frozen', async () => {
  await move();
  await sale('counter');
  await sale('counter'); // a replay of the same operation
  assert.equal(units(await elobeid(), '42'), 2);
  await app.recordReturn('counter', 0, 1, 'مقاس', seller(), { id: 'back', at: Date.now(), replay: false });
  assert.equal(units(await elobeid(), '42'), 3);
  const adjust = () => app.applyAdjust('adjust1', { kind: 'adjust', productId: 'shoe', productName: 'جزمة', costPrice: 40, lines: [{ size: '42', delta: 2, remove: false }] }, seller());
  await adjust();
  await adjust();
  assert.equal(units(await elobeid(), '42'), 5);
  assert.equal((await webOrder('weborder000000000002')).status, 201);
  assert.deepEqual((await elobeid())?.reservedBySize, { '42': 1 });
  assert.equal(units(await read('products/shoe'), '42'), 3);

  const { id } = await app.createProduct(
    { name: 'شنطة', category: 'bags', costPrice: 10, sellPrice: 20, sizes: [{ size: 'M', qty: 4 }], lowStockThreshold: 1 } as never,
    null, seller(),
  );
  assert.equal((await read(`products/${id}`))?.stockMoved, true);
  assert.equal(units(await read(`inventory/elobeid__${id}`), 'M'), 4);
});

test('an app version from before the move is refused, and only the owner can move stock', async () => {
  const staff = env.authenticatedContext('staff').firestore();
  await assertFails(updateDoc(doc(staff, 'products/shoe'), { stockMoved: true }));
  await move();
  await assertFails(updateDoc(doc(staff, 'products/shoe'), { sizes: [] }));
  await assertFails(updateDoc(doc(env.authenticatedContext('boss').firestore(), 'products/shoe'), { stockMoved: false }));
});

test('transfers between the two branches deduct on dispatch and add on receipt, once', async () => {
  await assert.rejects(transfer(1, 'elobeid', 'omdurman').then((id) => app.shipStockTransfer(id, owner)));
  await move();
  const id = await transfer(3, 'elobeid', 'omdurman');
  await app.shipStockTransfer(id, owner);
  await assert.rejects(app.shipStockTransfer(id, owner));
  assert.equal(units(await elobeid(), '42'), 0);
  assert.equal(units(await read('inventory/omdurman__shoe'), '42'), 0);

  const receive = (op: string, qty: number) => app.receiveStockTransfer(id, op, [{ productId: 'shoe', size: '42', qty }], owner);
  await receive('r1', 2);
  await receive('r1', 2);
  assert.equal(units(await read('inventory/omdurman__shoe'), '42'), 2);
  await receive('r2', 1);
  await assert.rejects(receive('r3', 1));
  const arrived = await read('inventory/omdurman__shoe');
  // Cost and arrival order travel with the units.
  assert.deepEqual(arrived?.sizes[0].lots.map((l: any) => [l.qty, l.costPrice]), [[2, 30], [1, 50]]);

  const back = await transfer(1, 'omdurman', 'elobeid');
  await app.shipStockTransfer(back, owner);
  await app.receiveStockTransfer(back, 'r1', [{ productId: 'shoe', size: '42', qty: 1 }], owner);
  assert.equal(units(await elobeid(), '42'), 1);
  assert.equal(units(await read('inventory/omdurman__shoe'), '42'), 2);
});

test('a sale, a website order and a dispatch cannot all take the last piece', async () => {
  await seed({ 'products/shoe': product([row('42', lot(1, 30, 1))]) });
  await move();
  const id = await transfer(1, 'elobeid', 'omdurman');
  const [sold, ordered, shipped] = await Promise.all([
    sale('race').then(() => true, () => false),
    webOrder('weborder000000000003').then((r) => r.status === 201),
    app.shipStockTransfer(id, owner).then(() => true, () => false),
  ]);
  assert.equal([sold, ordered, shipped].filter(Boolean).length, 1, `${sold} ${ordered} ${shipped}`);
  const stock = await elobeid();
  assert.equal(units(stock, '42') - (stock?.reservedBySize?.['42'] ?? 0), 0);
});

test('another branch receives a new product without prices, and pricing completes it', async () => {
  const { id } = await app.createProduct(
    { name: 'صندل', category: 'shoes', costPrice: 99, sellPrice: 99, sizes: [{ size: '40', qty: 2 }], lowStockThreshold: 1 } as never,
    null, seller('omdurman'),
  );
  const born = await read(`products/${id}`);
  assert.deepEqual([born?.sizes, born?.costPrice, born?.sellPrice, born?.intakeBranch], [[], 0, 0, 'omdurman']);
  const price = () => app.saveBranchProduct(owner, { branchId: 'omdurman', productId: id, sellPrice: 80, lowStockThreshold: 1, isAvailable: true });
  await assert.rejects(price());
  await env.withSecurityRulesDisabled(async (ctx) => {
    await updateDoc(doc(ctx.firestore(), `products/${id}`), { costPrice: 50, sellPrice: 80 });
  });
  await price();
  assert.equal((await read(`products/${id}`))?.branchOffered, true);
  assert.deepEqual((await read(`inventory/omdurman__${id}`))?.sizes[0].lots.map((l: any) => l.costPrice), [50]);
  assert.deepEqual((await read(`inventory/elobeid__${id}`))?.sizes, []);
});

test('branch staff cannot search other branches customers, but a referral code still resolves', async () => {
  await seed({
    'users/omd': { uid: 'omd', name: 'omd', role: 'employee', isActive: true, branchId: 'omdurman' },
    'customers/central': { name: 'أحمد', phone: '249912345678', branchId: 'elobeid', referralCode: 'AH1234' },
    'referralCodes/AH1234': { customerId: 'central', branchId: 'elobeid' },
  });
  const db = env.authenticatedContext('omd').firestore();
  await assertFails(getDocs(collection(db, 'customers')));
  await assertFails(getDocs(query(collection(db, 'customers'), where('referralCode', '==', 'AH1234'))));
  await assertFails(getDocs(collection(db, 'referralCodes')));
  await assertSucceeds(getDocs(query(collection(db, 'customers'), where('branchId', '==', 'omdurman'))));
  await assertSucceeds(getDoc(doc(db, 'referralCodes/AH1234')));
  await assertSucceeds(getDoc(doc(db, 'customers/central')));
  // The reward transaction reads a referral that does not exist yet.
  await assertSucceeds(getDoc(doc(db, 'referrals/new-sale')));
  await assertFails(setDoc(doc(db, 'referralCodes/STOLEN'), { customerId: 'central', branchId: 'elobeid' }));
});

test('only El Obeid and the owner publish the public catalogue', async () => {
  await seed({
    'users/omd': { uid: 'omd', name: 'omd', role: 'employee', isActive: true, branchId: 'omdurman' },
  });
  await assertFails(setDoc(doc(env.authenticatedContext('omd').firestore(), 'catalog/shoe'), { listed: false }));
  await assertSucceeds(setDoc(doc(env.authenticatedContext('staff').firestore(), 'catalog/shoe'), { listed: true }));
});
