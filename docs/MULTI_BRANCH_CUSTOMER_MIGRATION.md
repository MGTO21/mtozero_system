# Customer and debt branch isolation — implementation gate

## Status

This document records the safe sequence before customer, wallet-credit, and debt screens are enabled for multiple branches. It is not a claim that those workflows are branch-isolated today.

## Current implementation findings

- `customers` is a single collection. `useCustomers()` lists it without a branch filter.
- `findCustomerByPhone()` and `findCustomerByCode()` search globally and return the first match.
- `ensureCustomer()` creates or reuses a customer without an operational branch.
- `recordSale()` accepts a customer document ID and updates its wallet and lifetime totals in the same transaction, but does not validate the customer's branch against the sale actor.
- Referral relationships use customer document IDs and referral codes; `referrals` has no branch attribution and `awardReferralIfDue()` can update a globally found referrer.
- Firestore rules currently allow every signed-in member to read all customer documents and create/update customers. They do not enforce branch ownership.
- Debt repayments are stamped with the originating sale's branch, but the sale and debt collections are still globally readable and current UI queries are not branch-scoped.
- Public `cards/{phone}` documents are keyed only by phone and expose one wallet balance. This cannot safely represent two independent customer records with the same phone in different branches.

## Read-only preflight now available

The owner-only route `/branch-data-migration` now scans customer, sale, debt-payment, return and expense branch fields; checks sale/customer, payment/sale and return/sale references; and reports duplicate phone identities and global referral codes plus referral attribution mismatches. It does not write or repair records. It does not yet inspect shipments, stocktakes, orders, inventory or credit grants, and it is not a replacement for a backfill or Emulator rules tests.

## Confirmed referral policy

**Referrals are shared across all branches; they are not branch-isolated.**

- A customer from any branch may refer a customer who buys from any other branch.
- Referral codes are resolved globally, not filtered by the buyer's branch.
- The referred customer belongs to the branch where their customer record and qualifying first purchase are created.
- The referrer keeps their own customer identity and wallet in their home branch. When a cross-branch referral qualifies, the reward is credited to the referrer's wallet, even when the referred customer's purchase happened in another branch.
- Referral history must record both sides' branch attribution (referrerBranchId and referredBranchId) so central reports can audit cross-branch referrals. It must not require those values to match.
- Referral rewards remain one-time per referred customer, on their first qualifying purchase. The sale-keyed idempotency guard remains.
- Branch staff may enter a valid referral code from any branch. Access checks must permit the controlled cross-branch referral operation without granting broad read access to the referrer's customer document or wallet.
- Central owner reporting can aggregate referrals across branches. Branch reporting should distinguish referrals given by its customers from referrals earned by its customers.

## Why a field-only patch is unsafe

Adding `branchId` to the Customer type or stamping newly created customer documents is insufficient. Global phone lookups could select a customer from another branch; a sale transaction could spend that customer's credit; list screens and Firestore rules could expose other-branch customers. Cross-branch referral lookup is intentionally global, but must be implemented as a narrow code-validation/reward workflow rather than unrestricted customer access.

## Required migration design

1. Add `branchId` to `Customer` and branch-owned credit-grant records. Legacy customer records without a branch are attributed to `elobeid`.
2. Change customer phone lookup to require an explicit branch context. The same normalized phone may identify separate customer records in separate branches. Keep referral-code lookup global by design and ensure referral codes are globally unique.
3. Pass the actor's immutable branch context through `ensureCustomer` and offline replay payloads. A replay must retain the original branch, not the user's current assignment.
4. In `recordSale`, read the buyer customer inside the existing transaction and reject when its stored branch differs from the sale actor's branch. Keep wallet deduction and sale write atomic.
5. Referral creation/award is the deliberate exception to branch isolation: resolve a globally unique referral code, preserve referrer and referred branch IDs, and atomically credit the referrer's own customer wallet. Do not require the two branches to match. Do not expose the referrer's wallet to the purchasing branch.
6. Scope customer listing, export, gifting, and debt screens to the active branch. Debt repayments must target a sale in the actor's branch; payment branch is copied from the sale.
7. Redesign public card addressing before allowing duplicate phone identities. A phone-only `cards/{phone}` key cannot represent independent per-branch wallets. Use a branch/customer-specific public token or another explicit lookup design; do not overwrite a shared phone card.
8. Update Firestore rules in the same change. Derive allowed branch from the trusted `users/{uid}` profile; allow central owner access; constrain customer and credit-grant read/write and validate immutable branch ownership. Add a narrowly scoped referral mechanism for global referral-code validation and reward credit without opening general cross-branch customer reads.
9. Update offline overlay and outbox tests to prove a queued sale cannot attach a customer from another branch after staff reassignment. Preserve referral code and intended referrer identity through offline replay.
10. Run TypeScript, lint, unit tests, build, and the manual debt/referral cases in `docs/TESTING.md` before treating the change as complete.

## Rollout order

- Keep the existing live workflow on El Obeid while the schema and queries are prepared.
- Backfill missing customer `branchId` fields to `elobeid` using an idempotent migration; do not run it from a staff browser.
- Deploy compatible Firestore rules only after all required writers and readers are ready.
- Verify El Obeid sales, partial debt payments, returns, referral rewards (including cross-branch), wallet spending, public cards, and offline replay.
- Only then enable customer creation and debt operations for Omdurman.

## Acceptance criteria

- The same normalized phone may have one customer record per branch, with independent totals and credit.
- A branch employee cannot list, read, update, or spend credit from another branch's customer.
- A valid referral code works across branches; a cross-branch referral credits the referrer's wallet in their own branch and records both branch IDs.
- A branch employee cannot repay a debt attached to a sale from another branch.
- An owner can inspect and compare both branches centrally.
- A public card cannot reveal or overwrite another branch's wallet.
- Legacy records remain attributed to El Obeid and existing El Obeid workflows continue to work.
