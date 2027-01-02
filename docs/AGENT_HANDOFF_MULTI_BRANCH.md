# MTOZERO Shop — Agent Handoff & Multi-Branch Completion Guide

> **Purpose:** This is the first document a new coding agent should read before touching this repository. It summarizes the architecture, implementation map, known state, decisions, blockers, and the exact completion order so the agent does not spend tokens rereading the whole codebase.
>
> **Snapshot:** 2027-01-02. Repository: `MGTO21/mtozero_system`. Development branch inspected: `feat/multi-branch-foundation`. Snapshot HEAD: `425026d78f9a893bcbd8d887403a2e449e92ddfe` (2026-12-31, local Arabic font stack).
>
> **Branch naming note:** At the time of writing, the repository branch list did not contain a branch literally named `development`. The multi-branch work is on `feat/multi-branch-foundation`. Do not create or switch branches casually; confirm with the owner before changing the branch strategy. Never push this work to `main` or alter the live production branch without explicit approval.

---

## 1. First instructions for the next agent

1. Read this file first.
2. Read `CLAUDE.md` for repository-wide coding rules and domain constraints.
3. Read only the relevant section of the focused document below; do not reread every source file:
   - Architecture and invariants: `docs/MULTI_BRANCH_ARCHITECTURE.md`
   - Customer/debt/referral isolation: `docs/MULTI_BRANCH_CUSTOMER_MIGRATION.md`
   - Stock migration and FIFO: `docs/MULTI_BRANCH_INVENTORY_MIGRATION.md`
   - Financial visibility decision: `docs/DECISION_FINANCIAL_VISIBILITY.md`
   - Setup: `docs/SETUP.md`
   - Test commands and scenarios: `docs/TESTING.md` (large file; search for the relevant scenario only).
4. Inspect git status, current branch and latest commit before editing. Preserve any uncommitted work.
5. Run targeted tests first, then the full checks before declaring completion.
6. Do not deploy Firestore rules, run production migrations, pause live operations, or change production domains without explicit owner approval.
7. Do not claim a task is done based on UI presence or a successful build alone. Verify implementation, rules, tests, and live rollout separately.

## 2. Product and technical overview

MTOZERO Shop is a Next.js 14 / React 18 / TypeScript application for inventory, sales, customer accounts, debts, returns, expenses, reporting, campaigns and a public storefront. It uses Firebase Authentication and Cloud Firestore, has PWA/offline support, and is designed mobile-first.

Core stack from `package.json`:
- Next.js `14.2.21`
- React / React DOM `18.3.1`
- Firebase JS SDK `^11.1.0`
- TypeScript `^5.7.2`
- Tailwind CSS `^3.4.17`
- Node test runner, `tsx`, Firebase Rules Unit Testing

Useful commands:
```bash
npm install
npm run dev
npm run typecheck
npm run lint
npm test
npm run test:emulator
npm run build
```
Use the scripts actually present in `package.json`; if a command fails because of environment/emulator configuration, report that separately from a code failure.

## 3. High-level code map

The repository is a single Next.js application. The main source is under `src/`.

### Application routes
- `src/app/(app)/`: authenticated back-office application routes.
- Existing important routes include:
  - `/dashboard` — owner/branch dashboard.
  - `/customers` — customer records.
  - `/sell` — sales.
  - `/debts` — debt balances and payments.
  - `/expenses` — expenses.
  - `/reports` — reports and exports.
  - `/activity` — activity history.
  - `/backup` — owner-only manual JSON backup.
  - `/branch-data-migration` — owner-only read-only branch data preflight.
  - `/branch-inventory` — branch inventory UI.
  - `/branch-pricing` — branch price UI.
  - `/inventory-migration` — owner-only stock migration tooling (see inventory migration doc).
- `src/app/` also contains public storefront and API route handlers. Check the route tree before assuming a route or endpoint exists.
- `src/components/`: shared UI, layout and domain components.
- `src/lib/`: shared domain logic, Firebase, hooks, offline layer and data access.

### Data and domain layer
Key files (start here for a relevant task; avoid opening all files):
- `src/lib/firebase.ts` — Firebase app/auth/Firestore initialization.
- `src/lib/types.ts` — shared TypeScript domain types.
- `src/lib/db/store.ts` — store and product-related data access.
- `src/lib/db/products.ts` — product operations and legacy stock compatibility.
- `src/lib/db/sales.ts` — sales, payment and return transaction logic.
- `src/lib/db/customers.ts` — customer identity, phone lookup, wallet and customer operations.
- `src/lib/db/branches.ts` — branch data access.
- `src/lib/db/branch-inventory.ts` — branch inventory operations.
- `src/lib/db/branch-data-migration.ts` — branch data migration/preflight helpers.
- `src/lib/db/inventory-migration.ts` — legacy-to-branch inventory migration helpers.
- `src/lib/db/stock-transfers.ts` — transfer lifecycle and inventory movement.
- `src/lib/db/stocktake.ts` — stock counts and adjustments.
- `src/lib/db/shipments.ts` — shipment/receiving logic.
- `src/lib/db/expenses.ts` — expenses.
- `src/lib/db/users.ts` — user profile and role data.
- `src/lib/analytics.ts` — dashboard/report calculations.
- `src/lib/hooks/useFirestore.ts` — Firestore hooks.
- `src/lib/offline/` — offline operation queue, replay, overlays and write helpers.
- `src/lib/store/` — public storefront data model, server/client access and branch context.
- `src/lib/social/` — WhatsApp campaign/copy/card/feed utilities.

### Firebase and project configuration
- `firestore.rules` — deployed security policy source; must be reviewed with all affected readers/writers.
- `firestore.import.rules` — import/test-related rules file; do not assume it is the deployed rules file.
- `firestore.indexes.json` — Firestore indexes.
- `firebase.json` and `firebase.import.json` — Firebase project/emulator/import configuration.
- `scripts/test-branch-contracts.mjs` — static/contract checks for branch-related assumptions.
- `scripts/emulator/` — emulator tests, including flow and migration coverage.
- `.env.local.example` — environment variable names and examples. Never commit real secrets.

## 4. Multi-branch business rules — do not change without owner approval

Target branches include El Obeid (`elobeid`) and Omdurman (`omdurman`).

### Roles
- `owner`: central access to all branches, branch administration, branch prices, owner financial views and consolidated reporting.
- `branch_manager`: one trusted assigned branch; branch operations and permitted inbound transfer approval.
- `cashier`: one assigned branch; sales/customer/debt operations allowed by policy.
- `inventory`: one assigned branch; stock/shipment/count/transfer tasks allowed by policy.

A staff user's branch must come from the trusted `users/{uid}` profile, not from an arbitrary client-supplied branch ID. Staff cannot change their own branch or change the branch ownership of an existing record. Owner access is centrally scoped.

### Required invariants
- Every branch-owned operational record has an immutable `branchId`.
- Non-owner reads and writes are restricted to the branch assigned in the trusted user profile.
- Existing legacy records without branch attribution belong to El Obeid during migration.
- A sale, return, debt payment, stock movement or offline replay must retain the branch in which it originated.
- A unit of stock cannot be sold, reserved or transferred twice.
- FIFO lot provenance and historical sales/returns must remain intact.
- Website orders reserve stock atomically for the selected branch; carts cannot mix branches.
- Destination stock is sellable only after actual transfer receipt; partial receipt is supported.
- Freight remains a separate logistics expense; it does not change original lot unit cost.
- Offline queue entries preserve the branch selected when the operation was created, even if the staff member is later reassigned.

### Accepted financial-visibility decision (2026-12-30)
The owner explicitly accepted hiding purchase cost, profit and margin from staff-facing screens for the current phase. This is a UI visibility decision, not a Firestore security boundary. Do not expand scope into a private financial backend or private-lot rewrite solely for hiding these values. Keep owner financial views working. Branch isolation and role authorization remain mandatory and separate.

### Referral exception
Referrals are intentionally cross-branch:
- Referral codes are globally unique and may be used by customers in another branch.
- Referral history should retain both `referrerBranchId` and `referredBranchId`.
- Reward credit belongs to the referrer's own customer/wallet record.
- This must be a narrow referral workflow, not broad cross-branch customer read permission.

## 5. Current implementation status — evidence-based

The following status is based on the repository documentation and tree at the snapshot commit. It is not a claim that production Firebase has been migrated or that the feature is fully live.

### Present in the development code / documented as implemented
- Multi-branch architecture and data-model design documents.
- Branch-aware data access foundations and branch inventory UI.
- Owner-only branch data preflight route at `/branch-data-migration`; it is documented as read-only and not a repair/backfill operation.
- Owner-only inventory migration tooling at `/inventory-migration`, with per-product atomic migration and compatibility handling described in the inventory migration plan.
- Compatibility-aware El Obeid stock paths: unmigrated products use legacy `products/{id}`; migrated products use `inventory/elobeid__{productId}`.
- Branch inventory, branch pricing, transfer and branch migration modules exist in the tree.
- Manual owner-only JSON backup route exists at `/backup`.
- Local Arabic font stack and removal of remote Google font build dependency are in the latest two commits.

### Explicitly not confirmed / rollout gates
- No evidence in this repository snapshot proves that production Firestore rules were deployed.
- No evidence proves that production data migration was run.
- The inventory migration plan says production stock has not been migrated and the rollout has not been completed.
- The customer migration plan documents important unresolved branch isolation issues (see section 6).
- Do not infer that branch UI screens mean all workflows are branch-safe.
- Do not infer CI is green from the presence of test files. Run the checks and inspect their actual results.

## 6. Known gaps and required work

Treat these as the initial backlog. Re-check code and tests narrowly before implementation; some items may have changed after this snapshot.

### P0 — customer, debt, wallet and referral isolation
The customer migration document records these findings:
- Customer list and phone/code lookup were global rather than branch-scoped.
- Customer creation/reuse did not consistently stamp an operational branch.
- Sale transactions did not validate that the customer belongs to the actor's branch.
- Referral data needs the deliberate cross-branch exception and both branch IDs.
- Firestore rules allowed broad customer reads/writes and did not enforce branch ownership.
- Public wallet cards keyed only by phone cannot safely represent independent wallets for the same phone in multiple branches.
- Debt UI and data access need branch scoping; repayments must target a sale in the actor's branch.

Required completion:
1. Add/backfill immutable `branchId` on customers and branch-owned credit grants; legacy missing branch means `elobeid`.
2. Make phone lookup branch-explicit; allow the same normalized phone to have distinct customer records in different branches.
3. Validate customer branch inside the sale transaction before wallet spend/update.
4. Implement cross-branch referral lookup/reward narrowly, preserving both branch IDs and idempotency.
5. Scope customer list, exports, gifting, debt and payment queries to branch; owner may aggregate centrally.
6. Replace/rework phone-only public card addressing so branch wallets cannot overwrite or expose each other.
7. Update Firestore rules and emulator tests in the same change.
8. Test offline sale replay after staff branch reassignment.

Primary reference: `docs/MULTI_BRANCH_CUSTOMER_MIGRATION.md`.

### P0 — Firestore rules and trusted authorization
1. Audit the actual `firestore.rules` collection by collection against the target role matrix.
2. Confirm trusted role and branch assignment come from `users/{uid}`.
3. Enforce immutable `branchId` on creates/updates and prevent staff self-reassignment.
4. Check sales, debt payments, returns, expenses, shipments, customers, referrals, campaigns, orders, transfers, reservations, stock counts, inventory and branch pricing.
5. Keep the referral exception narrow and test it explicitly.
6. Ensure employee UI hiding is not represented as technical financial-data protection.
7. Run Firebase Emulator Rules Unit Tests. Do not deploy rules until compatible code is ready and owner authorizes production rollout.

### P0 — inventory migration and stock correctness
1. Complete the inventory preflight and resolve every conflict/orphan before any production migration.
2. Confirm backup/export is complete and recoverable.
3. Ensure all devices are updated and pending offline outbox operations are synchronized before moving products.
4. Test the migration twice (idempotency), conflicting markers, missing lots, FIFO ordering and provenance.
5. Verify sale, website reservation, return, receive, count and adjust against both legacy and migrated stock paths.
6. Ensure old and new app versions cannot mutate the same stock after a product is moved.
7. Add immutable branch attribution to shipments and stock counts; legacy records map to `elobeid`.
8. Verify transfer dispatch, partial receipt, final receipt, cancellation/rejection and concurrent allocation.
9. Keep legacy stock snapshots read-only until a reconciliation window passes; never silently delete them.
10. Omdurman must not be enabled for live sale/receiving until rules, migration, offline replay and all stock paths pass.

Primary reference: `docs/MULTI_BRANCH_INVENTORY_MIGRATION.md`.

### P1 — branch-aware storefront and orders
- Public visitor chooses branch before browsing.
- Product availability and selling price are branch-specific.
- A cart contains one branch only.
- Order creation atomically validates and reserves branch stock.
- Reservation expiry is performed by trusted server/scheduled process, not by an open browser.
- Fulfilment converts reservation to sale and consumes FIFO atomically.
- Abuse/rate-limit checks should remain effective; preserve existing checkout throttling tests.
- Verify server routes and image/API handlers use the correct branch catalog model.

### P1 — operational UI and reports
- Verify branch selector/context cannot grant unauthorized access.
- Ensure owner sees branch-filtered and consolidated reports without double-counting legacy and migrated stock.
- Ensure manager/cashier/inventory screens and exports do not expose cost/profit/margin.
- Verify customers, sales, debts, payments, returns, expenses, shipments, stocktakes, transfers and campaign screens all use correct branch scope.
- Confirm product metadata submission by manager cannot set purchase cost or selling price; owner handles financial activation.
- Add clear empty/error/loading states and mobile layout checks.

### P1 — data backup and rollout
- The `/backup` page is a manual JSON export; it is not proof of a complete scheduled backup system.
- Run backup before every production migration and validate that it can be read/restored.
- Previous conversation reported a backup run with 22 of 29 collections exported; treat that as historical context only. Re-run and verify current collection coverage rather than assuming 29/29.
- Plan a controlled maintenance window for production inventory migration; pause sales/receiving/transfers only with owner approval.
- Deploy rules and app in a compatible order; verify production behavior after each stage.
- Keep El Obeid stable while Omdurman is enabled gradually.

### P2 — existing product roadmap (not a multi-branch release blocker unless owner reprioritizes)
README lists these as Phase 2:
- Barcode/QR generation and camera scanner.
- Automatic weekly backup via scheduled trusted backend.
- Supplier restock-order page.
- Phone-number sign-in.
- Employee performance report.

## 7. Test and release checklist

Run checks from a clean install when possible:
```bash
npm run typecheck
npm run lint
npm test
npm run test:emulator
npm run build
```

If an individual command is not available or emulator prerequisites are missing, record the exact reason and do not mark it passed.

Minimum scenario coverage before release:
- Owner can inspect both branches; branch staff cannot read/write the other branch.
- A staff member cannot change their own branch assignment.
- Same normalized phone can belong to separate branch-local customer records.
- A branch sale cannot use another branch's customer wallet.
- Cross-branch referral works without granting general customer access; reward is credited once to referrer's home branch.
- Debt repayment cannot target another branch's sale.
- Legacy missing `branchId` records remain visible as El Obeid until backfill.
- Sales, return, receive, count and adjust use the correct inventory location.
- Concurrent sales/transfers/reservations cannot allocate stock twice.
- Partial transfer receipt and replay are idempotent.
- Offline queue replay retains captured branch after staff reassignment.
- Migration is repeatable and preserves FIFO lots and shipment provenance.
- Storefront branch selection, price, stock, cart and reservation remain consistent.
- Owner reports do not double-count legacy plus migrated stock.
- Staff UI hides cost/profit/margin while owner financial reports remain correct.

## 8. Safe execution order

1. Inspect current branch, HEAD and working tree.
2. Run targeted existing tests to establish baseline.
3. Finish customer/debt/referral branch isolation and its rules/tests.
4. Finish Firestore rules and trusted authorization checks for all branch-owned collections.
5. Finish inventory migration and every stock-changing path, including offline replay and transfers.
6. Finish branch-aware storefront, reservation and checkout.
7. Complete branch UI/report/role checks.
8. Run full test suite, emulator suite, typecheck, lint and build; fix regressions.
9. Take and validate production backup; prepare migration reconciliation report.
10. Obtain explicit owner approval for production rules, data migration, maintenance window and deployment.
11. Roll out El Obeid compatibility first, then enable Omdurman after acceptance criteria pass.
12. Monitor runtime errors and reconcile stock, customer, debt and sales totals.

## 9. Guardrails — avoid destructive or expensive mistakes

- Never edit `main` or production configuration as part of development work without explicit approval.
- Never run a write migration from a staff browser.
- Never run a production migration before backup, emulator coverage, device sync and a maintenance plan.
- Never remove legacy product stock snapshots during initial migration.
- Never make a client-provided `branchId` authoritative.
- Never make customer phone lookup global for branch-local customer identities.
- Never open broad cross-branch customer reads to make referral codes work.
- Never treat hidden UI fields as a Firestore security guarantee.
- Never retarget queued offline operations when a user changes branch.
- Never mark the system multi-branch production-ready while one critical flow remains global or untested.
- Do not read the entire repository by default. Use this guide, the relevant focused doc, targeted symbol search and the smallest necessary source/test files.

## 10. What the next agent should report to the owner

Before coding, provide a short baseline:
- current branch and HEAD SHA;
- clean/dirty working tree;
- results of targeted baseline tests;
- exact P0 blockers confirmed in code;
- planned files to change.

After each task, report:
- files changed and why;
- tests actually run and their outcomes;
- any Firebase console/manual action still required;
- whether the change is code-only, emulator-verified, or production-deployed.

**Definition of done:** El Obeid remains correct and uninterrupted; Omdurman can operate independently; branch authorization is enforced by Firestore Rules; customer/debt/referral, inventory, transfers, storefront reservations and offline replay are branch-safe; owner reporting reconciles; backups are verified; and production rollout is explicitly approved.

## 11. Progress after this snapshot (2027-01-02)

Code-only and emulator-verified; nothing is deployed.

- Done: branch intake of new products (no cost/price) with owner pricing; per-branch
  social feed (`?branch=omdurman`); referral code index and no cross-branch customer
  listing; same-branch referral rewards accepted by rules; catalogue published only by
  El Obeid/owner devices; cheaper, CDN-cached branch catalogue; `scripts/emulator/daily.test.ts`.
- Open: manual UI pass in a browser; `dashboard`/`reports` branch view for owner and
  Omdurman staff stock figures; shipment/stocktake screens not re-reviewed; the
  independent review was only partly done.
- Rollout (owner approval required, in order): backup (`/backup`) → all devices synced →
  merge → publish rules and indexes → `/inventory-migration` → «تجهيز بطاقات العملاء»
  (also fills `referralCodes`) → point Make.com at `?branch=omdurman` for the second post.
