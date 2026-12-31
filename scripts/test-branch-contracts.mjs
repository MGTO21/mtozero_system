import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const rules = read('../firestore.rules');
const customers = read('../src/lib/db/customers.ts');
const sales = read('../src/lib/db/sales.ts');
const transfers = read('../src/lib/db/stock-transfers.ts');
const branchInventory = read('../src/lib/db/branch-inventory.ts');
const products = read('../src/lib/db/products.ts');
const productForm = read('../src/components/inventory/ProductForm.tsx');
const outbox = read('../src/lib/offline/operations.ts');
const expenses = read('../src/lib/db/expenses.ts');
const shipments = read('../src/lib/db/shipments.ts');
const stocktake = read('../src/lib/db/stocktake.ts');
const storeOrders = read('../src/lib/db/store.ts');
const orderPage = read('../src/app/(app)/orders/page.tsx');
const orderRoute = read('../src/app/api/orders/route.ts');
const orderModel = read('../src/lib/store/order-model.ts');
const admin = read('../src/lib/social/admin.ts');
const referralRoute = read('../src/app/api/referrals/route.ts');
const indexes = JSON.parse(read('../firestore.indexes.json'));

function section(source, start, end) {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing section: ${start}`);
  const to = source.indexOf(end, from + start.length);
  assert.notEqual(to, -1, `missing section end: ${end}`);
  return source.slice(from, to);
}

const customerRules = section(rules, 'match /customers/{customerId}', '/* ---------- discount codes');
const referralRules = section(rules, 'match /referrals/{referralId}', '/* ---------- marketing campaigns');
const transferRules = section(rules, 'match /stockTransfers/{transferId}', 'match /stockTransferEvents/');

test('new customers must be created in the authenticated branch', () => {
  assert.match(customerRules, /allow create:[\s\S]*request\.resource\.data\.branchId is string/);
  assert.match(customerRules, /canAccessBranch\(request\.resource\.data\.branchId\)/);
});

test('customer branch ownership is immutable and mutable fields are allow-listed', () => {
  assert.match(customerRules, /dataBranch\(request\.resource\.data\) == dataBranch\(resource\.data\)/);
  assert.match(customerRules, /affectedKeys\(\)\.hasOnly\([\s\S]*'name',[\s\S]*'creditBalance'/);
  assert.match(customerRules, /!canAccessBranch\(dataBranch\(resource\.data\)\)[\s\S]*affectedKeys\(\)\.hasOnly\(\[[\s\S]*'creditBalance',[\s\S]*'creditEarned',[\s\S]*'referralCount'/);
});

test('referral records are tied to a real first sale and configured reward', () => {
  assert.match(referralRules, /request\.resource\.data\.saleId == referralId/);
  assert.match(referralRules, /request\.resource\.data\.reward == get\([\s\S]*settings\/shop[\s\S]*\.data\.referralReward/);
  assert.match(referralRules, /canAccessSale\(request\.resource\.data\.saleId\)/);
  assert.match(referralRules, /\.data\.customerId == request\.resource\.data\.referredId/);
  assert.match(referralRules, /\.data\.totalOrders == 1/);
  assert.match(referralRules, /allow update, delete: if false/);
  assert.match(customers, /doc\(db\(\), COL\.referrals, saleId\)/);
});

test('cross-branch referral remains global and records both branch identities', () => {
  assert.match(customers, /referrerBranchId: referrer\.branchId/);
  assert.match(customers, /referredBranchId: customer\.branchId/);
  assert.match(referralRules, /dataBranch\(get\([\s\S]*referredId[\s\S]*\.data\) == request\.resource\.data\.referredBranchId/);
  assert.match(referralRules, /dataBranch\(get\([\s\S]*referrerId[\s\S]*\.data\) == request\.resource\.data\.referrerBranchId/);
});

test('transfer approval is restricted to owner or destination branch manager', () => {
  assert.match(transferRules, /status == 'approved'[\s\S]*isOwner\(\) \|\| isBranchManager\(resource\.data\.destinationBranchId\)/);
});

test('sales and offline operations preserve the original branch identity', () => {
  assert.match(sales, /branchId: actor\.branchId/);
  assert.match(outbox, /branchId: actor\.branchId/);
  assert.match(outbox, /entry\.branchId !== context\.branchId/);
});

test('legacy stock operations are blocked for non-El Obeid branches', () => {
  assert.match(outbox, /if \(actor\.branchId !== 'elobeid'\)/);
  assert.match(outbox, /استلام الشحنات لهذا الفرع غير مفعّل بعد/);
  assert.match(outbox, /الجرد لهذا الفرع غير مفعّل بعد/);
  assert.match(outbox, /تعديل المخزون لهذا الفرع غير مفعّل بعد/);
});

test('new-branch data hooks add branch filters and wait for the profile', () => {
  const salesHooks = read('../src/lib/db/sales.ts');
  const expenseHooks = read('../src/lib/db/expenses.ts');
  const customerHooks = read('../src/lib/db/customers.ts');
  assert.match(salesHooks, /where\('branchId', '==', scopedBranch\)/);
  assert.match(expenseHooks, /where\('branchId', '==', scopedBranch\)/);
  assert.match(customerHooks, /where\('branchId', '==', scopedBranch\)/);
  assert.match(salesHooks, /if \(!profile \|\| !from \|\| !to\) return null/);
  assert.match(customerHooks, /\(\) => profile\s*\? query\(/);
});

test('branch-filtered operational queries have composite indexes', () => {
  const groups = new Set(indexes.indexes.map((index) => index.collectionGroup));
  for (const collection of ['sales', 'debtPayments', 'returns', 'expenses', 'customers', 'shipments', 'shipmentGroups', 'stockCounts']) {
    assert.ok(groups.has(collection), `missing composite index for ${collection}`);
  }
  assert.match(expenses, /where\('branchId', '==', scopedBranch\)/);
});

test('cross-branch customer data is branch-read-scoped and referral awards are server-only', () => {
  assert.match(customerRules, /myBranch\(\) == 'elobeid' \|\| canAccessBranch\(dataBranch\(resource\.data\)\)/);
  assert.match(referralRules, /allow create, update, delete: if false/);
  assert.match(referralRoute, /accounts:lookup/);
  assert.match(referralRoute, /queryAdminDocuments\('customers', 'referralCode', 'EQUAL'/);
  assert.match(referralRoute, /transactDocuments/);
  assert.match(referralRoute, /lastReferralSaleId/);
  assert.match(customers, /action: 'lookup'/);
  assert.match(customers, /action: 'award'/);
  assert.match(sales, /awardReferralIfDue\(input\.customerId, saleRef\.id, actor\)/);
});

test('shipment and stock-count history hooks are branch-filtered for new branches', () => {
  assert.match(shipments, /where\('branchId', '==', scopedBranch\)/);
  assert.match(stocktake, /where\('branchId', '==', scopedBranch\)/);
});

test('referral history remains cross-branch but is scoped to either involved branch', () => {
  assert.match(customers, /or\([\s\S]*where\('referrerBranchId', '==', scopedBranch\)[\s\S]*where\('referredBranchId', '==', scopedBranch\)/);
  const referralIndexes = indexes.indexes.filter((index) => index.collectionGroup === 'referrals');
  assert.equal(referralIndexes.length, 2);
});

test('branch-local shipment history uses branch-prefixed shipment codes', () => {
  assert.match(shipments, /function nextCode\(existing: Shipment\[\], arrivedAt: Date, branchId: BranchId\)/);
  assert.match(shipments, /branchId === 'elobeid' \? '' : `\$\{branchId\.toUpperCase\(\)\}-`/);
  assert.match(shipments, /nextCode\(existing, input\.arrivedAt, actor\.branchId\)/);
});

test('new branch product creation stores opening stock only in the creator branch', () => {
  const create = section(products, 'export async function createProduct(', '/**');
  assert.match(create, /const branchId = actor\.branchId \?\? 'elobeid'/);
  assert.match(create, /batch\.set\(ref, \{ \.\.\.payload, sizes: \[\], gallery \}\)/);
  assert.match(create, /COL\.inventory, `\$\{branchId\}__\$\{ref\.id\}`/);
  assert.match(create, /branchId, productId: ref\.id, sizes: payload\.sizes/);
});

test('product form hides cost and profit from staff without permission', () => {
  assert.match(productForm, /const \{ canSeeProfit \} = useAuth\(\)/);
  assert.match(productForm, /\{canSeeProfit \? \(/);
  assert.match(productForm, /canSeeProfit && form\.sellPrice > 0/);
});

test('non-El Obeid product edits do not write central prices or cost', () => {
  assert.match(products, /const canEditCentralPrice = \(actor\.branchId \?\? 'elobeid'\) === 'elobeid'/);
  assert.match(products, /\.\.\.\(canEditCentralPrice \? \{ costPrice: input\.costPrice, sellPrice: input\.sellPrice \} : \{\}\)/);
});

test('product screens and edits use the employee branch inventory', () => {
  assert.match(products, /const scopedBranch = !!profile && !isOwner \? branchId : null/);
  assert.match(products, /where\('branchId', '==', stockBranch\)/);
  assert.match(productForm, /adjustBranchInventory\(actor\.branchId!, product\.id, newDocId\('inventory'\)/);
  assert.match(productForm, /never send their size edits through the legacy products outbox/);
});

test('branch inventory operations use deterministic durable receipts', () => {
  assert.match(branchInventory, /const receiptId = encodeURIComponent\(branchId\)[\s\S]*encodeURIComponent\(productId\)[\s\S]*encodeURIComponent\(opId\)/);
  assert.match(branchInventory, /const \[receipt, inventory\] = await Promise\.all\(\[tx\.get\(receiptRef\), tx\.get\(inventoryRef\)\]\)/);
  assert.match(branchInventory, /if \(receipt\.exists\(\)\) return false/);
  assert.match(branchInventory, /appliedOps: markApplied\(current, opId\)/);
  assert.match(branchInventory, /tx\.set\(receiptRef/);
});

test('stock transfer receiving validates partial quantities and preserves FIFO lots', () => {
  assert.match(transfers, /qty > line\.shippedQty - line\.receivedQty/);
  assert.match(transfers, /status: complete \? 'received' : 'partially_received'/);
  assert.match(transfers, /costPrice: lot\.costPrice/);
  assert.match(transfers, /receivedAt: lot\.receivedAt/);
});

test('website orders persist the selected branch while legacy orders default to El Obeid', () => {
  assert.match(orderRoute, /const branchId = body\.branchId/);
  assert.match(storeOrders, /branchId: \(raw\.branchId as BranchId\) \?\? 'elobeid'/);
});

test('new-branch order queues and histories are branch-scoped', () => {
  assert.match(storeOrders, /where\('branchId', '==', branchId\)/);
  assert.match(storeOrders, /where\('branchId', '==', scopedBranch\)/);
  assert.match(orderPage, /useOrders\(isOwner \? null : actor\.branchId\)/);
  assert.match(rules, /myBranch\(\) == 'elobeid' \|\| resource\.data\.branchId == myBranch\(\)/);
});

test('order updates cannot cross branch boundaries or reassign an order', () => {
  const orderRules = section(rules, 'match /orders/{orderId}', 'match /restockRequests/');
  assert.match(orderRules, /canAccessBranch\(dataBranch\(resource\.data\)\)/);
  assert.match(orderRules, /dataBranch\(request\.resource\.data\) == dataBranch\(resource\.data\)/);
  assert.match(storeOrders, /if \(!isOwner && actor\.branchId !== order\.branchId\)/);
  assert.match(storeOrders, /const saleActor = \{ \.\.\.actor, branchId: order\.branchId \}/);
  assert.match(orderPage, /deliverOrder\(order, products,[\s\S]*actor, isOwner\)/);
});

test('order updates are limited to valid workflow transitions and audit fields', () => {
  const orderRules = section(rules, 'match /orders/{orderId}', 'match /restockRequests/');
  assert.match(orderRules, /affectedKeys\(\)\.hasOnly\(\[[\s\S]*'status',[\s\S]*'saleId'/);
  assert.match(orderRules, /resource\.data\.status == 'new'[\s\S]*request\.resource\.data\.status in \['confirmed', 'cancelled'\]/);
  assert.match(orderRules, /resource\.data\.status == 'confirmed'[\s\S]*request\.resource\.data\.status in \['out', 'delivered', 'cancelled'\]/);
  assert.match(orderRules, /resource\.data\.status == 'out'[\s\S]*request\.resource\.data\.status in \['delivered', 'cancelled'\]/);
  assert.match(orderRules, /request\.resource\.data\.status != 'delivered'[\s\S]*request\.resource\.data\.saleId is string/);
});

test('public clients cannot bypass server-side order validation', () => {
  const orderRules = section(rules, 'match /orders/{orderId}', 'match /restockRequests/');
  assert.match(orderRules, /allow create: if false/);
  assert.match(orderRoute, /transactDocuments(<[^\n]*>)?\(/);
  assert.match(orderRoute, /commercial\.sellPrice/);
  assert.match(orderRoute, /reservedBySize/);
});

test('sale and cancellation metadata are accepted only for their matching terminal states', () => {
  const orderRules = section(rules, 'match /orders/{orderId}', 'match /restockRequests/');
  assert.match(orderRules, /status == 'delivered'[\s\S]*saleId == resource\.data\.saleId/);
  assert.match(orderRules, /status != 'delivered'[\s\S]*saleId is string/);
  assert.match(orderRules, /status == 'cancelled'[\s\S]*cancelReason == resource\.data\.cancelReason/);
  assert.match(orderRules, /status != 'cancelled'[\s\S]*cancelReason is string/);
});

test('new-branch employees cannot read other branches sales, money movements, stock history, or referrals', () => {
  for (const collection of ['sales', 'debtPayments', 'returns', 'expenses', 'shipments', 'shipmentGroups', 'stockCounts']) {
    const start = rules.indexOf(`match /${collection}/`);
    const end = rules.indexOf('/* ----------', start);
    assert.ok(start >= 0 && end > start, `missing rules section for ${collection}`);
    assert.match(rules.slice(start, end), /allow read: if \(resource == null && member\(\)\) \|\| \(canReadBranchRecord\(resource\.data\)\)/, collection);
  }
  const referralRules = section(rules, 'match /referrals/{referralId}', '/* ---------- marketing campaigns');
  assert.match(referralRules, /resource\.data\.referrerBranchId == myBranch\(\)/);
  assert.match(referralRules, /resource\.data\.referredBranchId == myBranch\(\)/);
  assert.match(customers, /where\('branchId', '==', scopedBranch\)/);
  assert.match(customers, /where\('referrerBranchId', '==', scopedBranch\)[\s\S]*where\('referredBranchId', '==', scopedBranch\)/);
});



test('offline replay restores branch identity from the durable outbox entry when resolving customers', () => {
  assert.match(outbox, /ensureCustomer\([\s\S]*\{ \.\.\.entry\.actor, branchId: entry\.branchId \}/);
});

test('idempotent website order retries return the persisted order snapshot', () => {
  assert.match(admin, /export async function transactDocuments/);
  assert.match(orderRoute, /const existing = docs\.get\(orderPath\)\?\.data/);
  assert.match(orderRoute, /if \('existing' in saved\)/);
  assert.match(orderRoute, /return json\(\{ id: orderId, \.\.\.saved\.existing/);
});

test('website order pricing rejects fractional quantities and duplicate-line limit bypasses', () => {
  assert.match(orderModel, /Number\.isSafeInteger\(line\.qty\)/);
  assert.match(orderModel, /const quantities = new Map<string, number>\(\)/);
  assert.match(orderModel, /if \(qty > MAX_LINE_QTY\)/);
  assert.match(orderModel, /return normalized\.map/);
});


test('public order API bounds request size and rejects invalid fulfilment or line arrays', () => {
  assert.match(orderRoute, /content-length[\s\S]*32 \* 1024/);
  assert.match(orderRoute, /body\.fulfilment !== 'delivery' && body\.fulfilment !== 'pickup'/);
  assert.match(orderRoute, /!Array\.isArray\(body\.items\)[\s\S]*body\.items\.length > 30/);
});


test('public website checkout rate-limits successful orders per hashed client IP', () => {
  assert.match(orderRoute, /createHash\('sha256'\)\.update\(clientIp\)/);
  assert.match(orderRoute, /websiteOrderRateLimits/);
  assert.match(orderRoute, /RATE_LIMIT_WINDOW_MS = 15 \* 60 \* 1000/);
  assert.match(orderRoute, /MAX_ORDERS_PER_WINDOW = 10/);
  assert.match(orderRoute, /err\.message === RATE_LIMIT_MESSAGE \? 429 : 422/);
  assert.match(orderRoute, /if \(previousCount >= MAX_ORDERS_PER_WINDOW\)/);
  assert.match(orderRoute, /if \(existing\) return \{ result: \{ existing \}, writes: \[\] \}/);
  assert.match(orderRoute, /updateMask: \['windowStartMs', 'count', 'updatedAt'\]/);
});

test('website checkout requires branch and atomically reserves branch stock at branch price', () => {
  assert.match(orderRoute, /body\.branchId !== 'elobeid' && body\.branchId !== 'omdurman'/);
  assert.match(orderRoute, /branchProducts\/\$\{branchId\}__/);
  assert.match(orderRoute, /inventory\/\$\{branchId\}__/);
  assert.match(orderRoute, /transactDocuments(<[^\n]*>)?\(/);
  assert.match(orderRoute, /physical - reserved < line\.qty/);
  assert.match(orderRoute, /reservedBySize/);
  assert.match(orderRoute, /commercial\.sellPrice/);
  assert.match(orderRoute, /websiteReservations/);
});

test('branch checkout catalog exposes branch prices and available sizes', () => {
  const branchCatalog = read('../src/app/api/store/branch-catalog/route.ts');
  const checkout = read('../src/components/store/CartCheckout.tsx');
  assert.match(branchCatalog, /queryAdminDocuments\('branchProducts'/);
  assert.match(branchCatalog, /queryAdminDocuments\('inventory'/);
  assert.match(branchCatalog, /reservedBySize/);
  assert.match(checkout, /mtozero-store-branch-v1/);
  assert.match(checkout, /branch-catalog\?branchId=/);
});

test('expired website reservations have an authenticated scheduled cleanup', () => {
  const cleanup = read('../src/app/api/store/reservations/expire/route.ts');
  assert.match(cleanup, /authorization.*Bearer/);
  assert.match(cleanup, /queryAdminDocuments\('websiteReservations'/);
  assert.match(cleanup, /transactDocuments(<[^\n]*>)?\(/);
  const schedule = JSON.parse(read('../vercel.json'));
  assert.equal(schedule.schedules['website-reservation-expiry'].path, '/api/store/reservations/expire');
  assert.equal(schedule.schedules['website-reservation-expiry'].requestMethod, 'GET');
});


test('branch stock operations preserve reservations and cannot reduce physical stock below held units', () => {
  assert.match(branchInventory, /current\.reservedBySize/);
  assert.match(branchInventory, /physicalQty < reservedQty/);
  assert.match(branchInventory, /reservedBySize,/);
});

test('a lapsed website hold never blocks delivery but only sells free stock', () => {
  assert.match(sales, /reservation\?\.status === 'active' \? reservation : null/);
  assert.match(sales, /current - reserved \+ ownReserved < line\.qty/);
});

test('website order delivery consumes its own hold and preserves other active holds', () => {
  const sales = read('../src/lib/db/sales.ts');
  const operations = read('../src/lib/offline/operations.ts');
  const store = read('../src/lib/db/store.ts');
  assert.match(sales, /reservationId\?: string/);
  assert.match(sales, /current - reserved \+ ownReserved < line\.qty/);
  assert.match(sales, /tx\.update\(reservationRef, \{ status: 'consumed'/);
  assert.match(operations, /reservationId: op\.reservationId/);
  assert.match(store, /reservationId: order\.id/);
});


test('website reservation documents are private and writable only by the server', () => {
  const reservationRules = section(rules, 'match /websiteReservations/{reservationId}', '/* ---------- online store');
  assert.match(reservationRules, /allow get: if member\(\) && \(resource == null \|\| isOwner\(\) \|\| resource\.data\.branchId == myBranch\(\)\)/);
  assert.match(reservationRules, /allow list: if false/);
  assert.match(reservationRules, /allow create, delete: if false/);
  assert.match(reservationRules, /allow update: if member\(\)/);
});


test('website order submission uses the branch-adjusted cart snapshot for fallback messaging', () => {
  const checkout = read('../src/components/store/CartCheckout.tsx');
  assert.match(checkout, /items: displayItems\.map/);
  assert.match(checkout, /unavailableSizes\.length > 0/);
});


test('REST reservation transactions use field masks and do not rewrite unrelated Firestore fields', () => {
  assert.match(admin, /updateMask\?: string\[\]/);
  assert.match(admin, /updateMask: \{ fieldPaths: w\.updateMask \}/);
  assert.match(orderRoute, /updateMask: \['reservedBySize', 'updatedAt'\]/);
  const cleanup = read('../src/app/api/store/reservations/expire/route.ts');
  assert.match(cleanup, /updateMask: \['status', 'updatedAt'\]/);
});


test('expiry worker defers delivered orders until the sale transaction consumes their hold', () => {
  const cleanup = read('../src/app/api/store/reservations/expire/route.ts');
  assert.match(cleanup, /order\?\.status === 'delivered'[\s\S]*result: 'deferred'/);
  assert.match(cleanup, /if \(outcome === 'deferred'\) deferred\+\+/);
});


test('reservation consumption requires the matching website sale in the same transaction', () => {
  const reservationRules = section(rules, 'match /websiteReservations/{reservationId}', '/* ---------- online store');
  assert.match(reservationRules, /request\.resource\.data\.status == 'consumed'/);
  assert.match(reservationRules, /getAfter\([\s\S]*websiteOrderId == reservationId/);
  assert.match(reservationRules, /getAfter\([\s\S]*\.data\.channel == 'website'/);
  const sales = read('../src/lib/db/sales.ts');
  assert.match(sales, /websiteOrderId: input\.reservationId/);
  assert.match(sales, /saleId: saleRef\.id/);
});


test('product listing and detail retain the selected branch context', () => {
  const shop = read('../src/components/store/ShopBrowser.tsx');
  const tile = read('../src/components/store/ProductTile.tsx');
  const page = read('../src/app/(store)/p/[id]/page.tsx');
  const server = read('../src/lib/store/branch-server.ts');
  assert.match(shop, /branchId=\$\{branchId\}/);
  assert.match(tile, /branch=\$\{branchId\}/);
  assert.match(page, /searchParams\?\.branch/);
  assert.match(page, /branchProduct\.sizes/);
  assert.match(server, /branchProducts/);
});


test('website order API validates safe product document IDs and positive branch prices', () => {
  assert.match(orderRoute, /\[A-Za-z0-9_-\]\{1,64\}/);
  assert.match(orderRoute, /line\.size\.trim\(\)\.length > 12/);
  assert.match(orderRoute, /price <= 0/);
});


test('deferred delivered reservations move their expiry cursor forward for batch fairness', () => {
  const cleanup = read('../src/app/api/store/reservations/expire/route.ts');
  assert.match(cleanup, /order\?\.status === 'delivered'[\s\S]*expiresAtMs: Date\.now\(\) \+ 15 \* 60 \* 1000/);
});


test('website-channel sales cannot bypass the reservation lifecycle', () => {
  const sales = read('../src/lib/db/sales.ts');
  assert.match(sales, /input\.channel === 'website' && !input\.reservationId/);
});


test('El Obeid website holds use legacy product stock while other branches use branch inventory', () => {
  assert.match(orderRoute, /elobeidStock\(central/);
  assert.match(orderRoute, /inventory\/\$\{branchId\}__/);
  const catalog = read('../src/app/api/store/branch-catalog/route.ts');
  assert.match(catalog, /readDocument\('products'/);
});
test('El Obeid stock adjustments cannot consume or remove reserved online units', () => {
  const products = read('../src/lib/db/products.ts');
  assert.match(products, /const reservedBySize = \(data\.reservedBySize/);
  assert.match(products, /physical < reserved/);
});


test('branch catalog uses product document IDs for legacy El Obeid stock records', () => {
  const catalog = read('../src/app/api/store/branch-catalog/route.ts');
  assert.match(catalog, /branchId === 'elobeid' \? row\.id : row\.data\.productId/);
});
