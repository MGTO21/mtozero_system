# Multi-branch Architecture — MTOZERO Shop

> Status: approved design baseline. This document describes the target architecture; it does not claim that the application has implemented multi-branch support yet.

## 1. Goals and invariants

The current El Obeid deployment must continue operating while the application evolves to support El Obeid and Omdurman from one application and one Firestore database.

Approved business decisions:

- Public-store visitors choose a branch before browsing products.
- Selling prices and customer records are branch-specific.
- Stock transfers can be approved by either the owner or the destination branch manager; one approval is sufficient.
- Website orders reserve stock immediately when created.
- Inventory cost follows the original lot cost. Transfer freight is a separate logistics expense and is not capitalized into unit cost.
- A branch manager may submit product identity information (name, category, brand, description, photos, sizes) but cannot set or read purchase cost, profit, or margin.
- Only the owner may set purchase cost and branch selling prices.
- All existing records are assigned to the El Obeid branch during migration.

Non-negotiable invariants:

1. Every branch-owned operational record has an immutable `branchId`.
2. Branch isolation is enforced by Firestore Rules and trusted user profiles, not only by client filters.
3. Cost and lot valuation data are not readable by branch managers or cashiers. Hiding fields in the UI is insufficient.
4. A stock unit cannot be sold, reserved, transferred, or otherwise allocated twice.
5. FIFO provenance and historical sales/returns remain intact.
6. Offline operations remain tied to the branch selected when the operation was created; changing the active branch must never retarget queued work.
7. No migration or rollout may alter the live `main` branch. Development happens on `feat/multi-branch-foundation`.

## 2. Target Firestore model

### Global collections

- `branches/{branchId}`: branch identity, display name, active state, and non-secret operational settings.
- `products/{productId}`: global product identity only — name, category, brand, SKU, description, image metadata, gallery, and archive state.
- `users/{uid}`: trusted role and branch assignment. Owner has no branch assignment; branch-scoped roles must have one.
- `productSubmissions/{submissionId}`: product metadata submitted by a branch manager for owner review. No cost or selling price fields.
- `branchProducts/{branchId_productId}`: branch-specific selling price, availability, and branch-level low-stock threshold.
- `inventory/{branchId_productId}`: operational quantities by size, without purchase cost or private lot data.
- `inventoryLotsPrivate/{lotId}` (or an equivalent private per-product lot document): lot quantity, original unit cost, shipment provenance, and receipt time. Owner-readable only.
- `stockTransfers/{transferId}`: source/destination branches, lines, status, approvals, dispatch and receipt metadata.
- `stockTransferEvents/{eventId}`: append-only transfer audit events.
- `reservations/{reservationId}`: branch, order, line allocations, expiry, and state.

The exact private-lot document keying and transaction layout must be finalized against Firestore transaction read limits and security rules before implementation. Do not put `costPrice`, private lots, or profit-bearing fields into any document readable by branch staff.

### Branch-scoped operational collections

The following records carry `branchId` and are always queried within the authorized branch for non-owners:

- `sales`
- `debtPayments`
- `returns`
- `expenses`
- `shipments`
- `shipmentGroups`
- `stockCounts`
- `customers`
- `referrals`
- `campaigns`
- `orders`
- `restockRequests`
- `cashClosings` (new)
- `branchAuditLogs` (new; append-only)

Customer identity is branch-local: the same phone number may identify separate customer documents in different branches. Debts remain attached to the branch where the sale originated. Repayment is performed in that originating branch by default.

### Public store

The public catalog must be branch-aware. A visitor selects a branch, then sees only that branch's availability and price. A cart must contain items from exactly one branch. Public catalog documents contain no cost, supplier, private lot, or exact internal stock data.

The existing single global `catalog/{productId}` and `storefront/config` model is not sufficient. Replace or version it with branch-keyed public catalog/configuration, for example `branchCatalog/{branchId}/items/{productId}` and `branchStorefront/{branchId}`, after checking the existing REST server readers and image routes.

## 3. Product submission and financial privacy

A branch manager creates a submission containing product identity and requested opening sizes/quantities. The submission has no cost or sell-price fields.

The owner reviews it and performs the privileged activation flow:

1. Approve or reject the metadata submission.
2. Create/update the global product identity.
3. Set the selling price for each relevant branch in `branchProducts`.
4. Set the actual purchase cost and create private lots.
5. Publish only the safe operational product and stock projection to the branch.

### Accepted financial-visibility decision

The owner accepted hiding purchase cost, profit, and margin from employee-facing screens only for the current phase. The data remains in Firestore and in FIFO lots/sale records; this is a UI visibility choice, not a technical security boundary. Do not introduce private lot collections or a separate financial backend solely to hide these fields without a new decision.

- Owner interfaces may show cost and profit.
- Employee interfaces must not display purchase cost, profit, or margin.
- A technically capable staff member with Firestore read access may still inspect those fields. State this limitation plainly if it becomes relevant.
- Branch data isolation remains a separate requirement and must not be weakened by this financial-visibility decision.

## 4. Inventory, FIFO, transfers, and reservations

### Inventory and FIFO

The legacy El Obeid implementation keeps lots inside each product document. Non-El Obeid branches keep their own size rows and FIFO lots inside `inventory/{branchId}__{productId}`. Both paths must consume and restore lots inside the same transaction as the sale/return record; branch inventory operations also write durable receipts.

Before implementation, choose and test a transaction design that atomically:
- verifies operational available quantity;
- consumes the oldest eligible private lot quantities;
- updates operational quantity;
- writes the operational sale and owner-only financial sale details;
- records idempotency for replayed operations.

The client must never receive private lot cost data merely to preview a sale. Any client-side preview for staff uses selling price and quantities only; the owner may receive a separate financial preview.

### Transfers

Suggested lifecycle:

`pending → approved → shipped → partially_received → received`

Also support `rejected` and `cancelled`.

- Source branch creates the request.
- Owner or destination branch manager may approve; either one is sufficient.
- Dispatch reduces source available stock atomically.
- Destination stock becomes sellable only after actual receipt confirmation.
- Partial receipt is supported; unreceived quantity remains in transit until resolved.
- Original lot cost and provenance move with the units.
- Freight is recorded as a separate logistics/transfer expense and does not change unit cost.
- Every state change records actor, branch, timestamp, and event.
- Concurrent transfers must not allocate the same units twice.

### Website reservations

- Visitor selects a branch before adding products.
- Order creation validates branch-specific prices and stock and reserves quantities immediately.
- Reservation does not consume FIFO lots yet.
- Available-to-sell quantity equals on-hand operational quantity minus active reservations and other allocations.
- Reservation creation must be atomic with the stock availability check.
- On fulfillment, the reservation is converted into a sale and FIFO is consumed atomically.
- Reservations have an expiry and are released by a trusted scheduled/server process; never depend on the visitor keeping a browser open.
- The order stores the price snapshot shown at creation.
- A cart cannot mix branches.

## 5. Roles and access model

- `owner`: central access to all branches, costs, private lots, financial sales, consolidated reports, branch setup, pricing, and product-submission approval.
- `branch_manager`: one assigned branch; branch operations and inbound transfer approval; no purchase cost, profit, margin, or other branches' data.
- `cashier`: one assigned branch; authorized sales, customer, debt, and payment operations; no cost or profit.
- `inventory`: one assigned branch; authorized stock, shipment, count, and transfer preparation/receipt operations; no cost or profit.

Every branch-scoped query and write must be checked against the user's trusted `users/{uid}` profile. A client-supplied `branchId` is not trusted by itself. Role and branch changes are owner-controlled. A record's `branchId` cannot be changed after creation.

## 6. Offline model

The current outbox stores stock and money operations in localStorage and overlays them on product/sale snapshots. It currently has no branch identity and embeds lot cost in some preview payloads.

Target changes:

- Add immutable `branchId` to every outbox entry and operation.
- Validate that replay branch equals the actor's trusted assigned branch (owner operations carry an explicit branch context).
- Never replay a queued operation under a newly selected branch.
- Rebuild overlays from safe operational inventory data; do not put private costs in staff-device local storage.
- Store only safe pending sale previews for staff. Private financial details are computed only in the owner-authorized path.
- Branch switching is blocked while branch-specific pending operations exist, or the user must explicitly leave them queued under their original branch and switch without retargeting them.
- Test reconnect conflicts, duplicate replay, and cross-branch isolation.

## 7. Migration strategy

Migration is a separate, owner-only, idempotent process with a dry-run and explicit confirmation. It must not run automatically on application startup.

1. Create and validate the El Obeid branch.
2. Snapshot/backup all current collections before mutation.
3. Assign every existing product, sale, payment, return, expense, shipment, shipment group, customer, referral, campaign, stock count, order, and restock request to El Obeid as applicable.
4. Split product identity, branch selling price, operational inventory, and private lot cost/provenance without changing quantities or FIFO totals.
5. Split financial sale details from staff-readable sale records while preserving historical totals and return calculations.
6. Convert existing store catalog/configuration to El Obeid's branch-specific public documents.
7. Validate counts, totals, outstanding debts, lot quantities, shipment provenance, and sales history before marking migration complete.
8. Make each migration step idempotent and resumable; record schema version and per-collection progress.
9. Keep the legacy reads available during a controlled transition, then switch the app only after verification. Do not delete legacy records as part of the initial rollout.

Omdurman is created only after the El Obeid migration is verified. No new branch is exposed to public ordering until branch prices, stock, delivery settings, and manager access are configured.

## 8. Delivery phases

1. **Audit and schema freeze** — map every read/write/query and existing migration utility; finalize exact document schemas and transaction strategy.
2. **Branch foundation** — branch documents, user roles/branch assignment, branch context, trusted authorization helpers, rules tests.
3. **Data separation** — product identity, branch price, operational inventory, private cost lots, safe sale records, owner-only financial records.
4. **Offline refactor** — branch-bound outbox and safe overlays.
5. **El Obeid migration** — dry-run, backup, idempotent migration, reconciliation.
6. **Transfers and reservations** — transfer workflow, public branch selection, atomic order reservations and expiry release.
7. **Omdurman activation** — branch manager, prices, stock, delivery settings, controlled launch.
8. **Regression and security** — existing sales/debts/returns/FIFO/offline plus branch isolation, financial privacy, transfer races, reservations, and migration replay.

## 9. Current-code findings that constrain implementation

- `products` still combines central identity, El Obeid selling price, El Obeid stock, and cost-bearing FIFO lots. Other branches use `branchProducts` and `inventory`.
- `recordSale` uses the legacy product document for El Obeid, and branch price plus branch inventory for non-El Obeid branches. Both store `costPrice`, `profit`, and consumed lots in the sale record; the accepted privacy decision hides these fields from staff UI only.
- `firestore.rules` currently grants every active employee broad reads across products, sales, customers, shipments, and other operational collections; there is no branch isolation.
- `users` currently maps only `owner` and `employee`.
- The outbox carries the original `branchId` and routes sale/return replay through branch-aware transactions. Legacy receive/count/adjust operations still use shared products and are blocked for non-El Obeid actors.
- The public store currently has one global catalog and one global storefront configuration.
- The catalog publisher runs from any signed-in staff device and publishes from the single global product collection.
- The online order flow currently has no branch selection or reservation model.
- Analytics aggregate all available sales and products and assume one shop.

These are architectural changes across the data model, rules, transaction boundaries, offline layer, and public store. They must be implemented as coordinated slices; adding a branch selector to the UI alone would be unsafe.


## تنفيذ أساسيات مخزون الفروع والتحويلات

أضيفت طبقة معاملات أولية إلى الكود:

- `applyBranchInventoryOperation`: تعديل مخزون فرع محدد مع إيصال دائم داخل المعاملة نفسها.
- `saveBranchProduct`: حفظ سعر البيع والتوفر وحد التنبيه لكل فرع، والمالك وحده يديرها.
- `stock-transfers.ts`: إنشاء طلب تحويل، واعتماده بواسطة المالك أو مدير الفرع المستقبِل المحدد في `branches.managerUid`، وإرساله بخصم FIFO من المصدر، ثم استلامه كلياً أو جزئياً في الوجهة.
- عند الإرسال تنتقل دفعات FIFO الأصلية وتكاليفها كما هي. النقل مصروف منفصل ولا يرفع تكلفة القطعة.
- كل تغيير حالة يسجل حدثاً غير قابل للتعديل، والاستلام الجزئي يقبل operationId ثابتاً لمنع replay المكرر.

أصبحت شاشة البيع للفروع غير البيضاء تستخدم `branchProducts` و`inventory`، وتستهلك FIFO وتكتب إيصالات sale دائمة داخل معاملة الفاتورة. كما تعيد المرتجعات دفعاتها الأصلية إلى مخزون الفرع داخل معاملة واحدة. الأبيض ما زال يستخدم `products` القديم، والاستلام والجرد والتعديل ما زالت على المسارات القديمة ومقفلة للفروع الجديدة. لا توجد حتى الآن اختبارات Firebase Emulator أو تفعيل إنتاجي؛ راجع الحالات 32–36 في `docs/TESTING.md` قبل اعتبار المسار جاهزاً.


## واجهات الإدارة التي أضيفت

- صفحة `/transfers` متاحة ضمن قائمة البضاعة: تعرض التحويلات الواردة والصادرة للفرع، وتدعم إنشاء الطلب والاعتماد والإرسال واستلام المتبقي. المالك يرى جميع الفروع.
- صفحة `/branch-pricing` مخفية عن قائمة الموظفين ومحروسة كمسار مالك، وتتيح ضبط سعر البيع وحد التنبيه والتوفر لكل فرع.
- صفحة الفريق تتيح تهيئة سجلات الأبيض وأم درمان إذا لم تكن موجودة، وتعيين موظف نشط من الفرع نفسه كمدير مسؤول عن اعتماد التحويلات الواردة.
- شاشة البيع للفروع غير البيضاء مرتبطة الآن بأسعار `branchProducts` ومخزون `inventory`؛ الأبيض ما زال على مساره القديم. تتيح شاشة `/sell` للمالك اختيار فرع البيع وتبدأ بالأبيض؛ بقية الشاشات التشغيلية القديمة لا تزال دون محدد سياق موحد.


وتوسعت طبقة المخزون الفرعي لتشمل:
- `receiveBranchInventory` لاستلام دفعات شحنة لفرع محدد، مع الحفاظ على تكلفة كل lot وتاريخ وصوله ومنع التكرار.
- `adjustBranchInventory` لتعديل الكميات يدوياً في مخزون فرع واحد، مع حماية عدم سلبية الرصيد والحفاظ على FIFO lots.
- كلا المسارين يستخدمان الإيصالات الدائمة نفسها التي تربط العملية بالفرع والمنتج.


## نطاق واجهات الموظفين الحالي

تم تضييق العرض في صفحات المبيعات والمصروفات وتقفيل اليوم للموظف إلى `profile.branchId`، مع اعتبار غياب `branchId` في السجلات المالية القديمة فرع الأبيض عبر المحوّلات. المالك يحتفظ حالياً بالعرض المجمع؛ لم يضف بعد اختيار سياق فرع للمالك.

هذا تغيير واجهة فقط: hooks لا تزال تقرأ مجموعات البيانات، ولا تمثل قواعد Firestore الحالية عزلاً كاملاً للقراءة بين الفروع. يجب استكمال ترحيل البيانات وعزل القواعد والاستعلامات قبل تفعيل أم درمان تشغيلياً.


## فحص بيانات الفروع قبل ترحيل السجلات

توجد شاشة مالك للقراءة فقط على `/branch-data-migration` لفحص حقول الفرع في العملاء والمبيعات والتسديدات والمرتجعات والمصروفات والشحنات والجرد والطلبات ومخزون الفروع وأسعارها، والتحقق من العلاقات مع الفواتير والعملاء والتحويلات، وأرقام الهواتف وأكواد الإحالة المكررة. لا تكتب الشاشة أي بيانات ولا تغطي بعد الشحنات والجرد والطلبات والمخزون أو المنح؛ لذلك لا تكفي وحدها لتفعيل قواعد قراءة معزولة.

## 9. Customer identity and public wallet cards

Customer phone uniqueness is scoped to the home branch. The same normalized phone may therefore identify two distinct customer documents, one per branch. Customer lookup for a sale must filter by both phone and branch; referral-code lookup remains global so a customer in one branch can refer a buyer in another.

Public wallet cards remain minimal and readable by exact document ID only. To preserve existing El Obeid links, `cards/{phone}` remains the El Obeid key. Other branches use `cards/{branchId}__{phone}`. Invoice and customer-list links include the branch in the `b` query parameter, and `/card` lets a visitor select the branch. After enabling this key format, the owner must run the existing publish-all-cards action to republish cards for non-El Obeid customers previously stored under phone-only keys. The migration deletes a legacy phone-only key only when no El Obeid customer shares that phone; shared phones retain the El Obeid key and get a separate prefixed card for the other branch.

Referral codes generated for non-El Obeid branches include a branch tag to reduce cross-branch collisions. Referral redemption itself remains global and does not require the referrer and buyer to belong to the same branch.


### Physical stock counts

`/stocktake` supports owner branch selection and staff branch pinning. For non-El Obeid branches it reads `inventory`, applies count deltas to branch FIFO lots through `adjustBranchInventory`, and writes durable `stock_count` receipts. El Obeid remains on the legacy `products` path. Stock-count history is still globally readable while its legacy query remains unscoped; the screen filters displayed history by branch only. Emulator verification is outstanding.


### Shipment receiving

New shipment and shipment-group records carry `branchId`. The `/shipments` screen lets the owner choose a branch and pins staff to their assigned branch. Receiving on non-El Obeid branches calls `receiveBranchInventory`, preserving shipment provenance and FIFO lot costs in branch `inventory`; El Obeid remains on the legacy `products` path. Shipment/group list reads are still broad and filtered in the UI only, while write rules enforce branch ownership. Emulator verification is outstanding.
