# Customer and debt branch isolation — implementation gate

## Status

This document records the required safe sequence before customer, referral, wallet-credit, and debt screens are enabled for more than one branch. It is not a claim that those workflows are branch-isolated today.

## Current implementation findings

- `customers` is a single collection. `useCustomers()` lists it without a branch filter.
- `findCustomerByPhone()` and `findCustomerByCode()` search globally and return the first match.
- `ensureCustomer()` creates or reuses a customer without an operational branch.
- `recordSale()` accepts a customer document ID and updates its wallet and lifetime totals in the same transaction, but does not validate the customer's branch against the sale actor.
- Referral relationships use customer document IDs and referral codes; `referrals` has no branch field and `awardReferralIfDue()` can update a globally found referrer.
- Firestore rules currently allow every signed-in member to read all customer documents and create/update customers. They do not enforce branch ownership.
- Debt repayments are correctly stamped with the originating sale's branch, but the sale and debt collections are still globally readable and the current UI queries are not branch-scoped.
- The public `cards/{phone}` document is keyed only by phone and exposes one wallet balance. That is incompatible with independent customer identities and balances for the same phone in two branches unless the public-card identity is redesigned.

## Why a field-only patch is unsafe

Adding `branchId` to the Customer type or stamping newly created customer documents is insufficient. Existing global phone/code lookups could still select a customer from another branch; a sale transaction could spend that customer's credit; referrals could award credit across branches; list screens and Firestore rules could expose other-branch customers. A partial patch would create the appearance of isolation without enforcing it.

## Required migration design

1. Add `branchId` to `Customer`, `Referral`, and any branch-owned credit-grant records. Legacy customer and referral records without a branch are attributed to `elobeid`.
2. Change customer lookup APIs to require an explicit branch context. Phone and referral-code queries must include that branch. Never use a global first-match lookup for a branch sale.
3. Pass the actor's immutable branch context through `ensureCustomer` and offline replay payloads. A replay must retain the original branch, not the user's current assignment.
4. In `recordSale`, read the customer inside the existing transaction and reject when its stored branch differs from the sale branch. Keep wallet deduction and sale write atomic.
5. Scope referral lookup, referral award, customer listing, export, gifting, and debt screens to the same branch. Referrer and referred customer must belong to the same branch.
6. Redesign public card addressing before allowing duplicate phone identities. A phone-only `cards/{phone}` key cannot safely represent independent per-branch wallets. Use an unguessable branch/customer-specific public token or another explicitly designed public lookup; do not silently overwrite a shared phone card.
7. Update Firestore rules in the same change. Derive allowed branch from the trusted `users/{uid}` profile; allow central owner access; constrain create/update/read and validate immutable branch ownership. Rules must remain compatible with old El Obeid records during migration.
8. Update referral, credit-grant, sale, and debt-payment rules and all query paths together. Firestore rules are not query filters; every non-owner query must include a compatible branch constraint.
9. Update offline overlay and outbox tests to prove a queued sale cannot attach a customer from another branch after a staff reassignment.
10. Run TypeScript, lint, unit tests, build, and the manual debt/referral cases in `docs/TESTING.md` before treating the change as complete.

## Rollout order

- Keep the existing live workflow on El Obeid while the schema and queries are prepared.
- Backfill missing `branchId` fields to `elobeid` using an idempotent migration; do not run it from a staff browser.
- Deploy compatible Firestore rules only after all required writers and readers are ready.
- Verify El Obeid sales, partial debt payments, returns, referral rewards, wallet spending, public cards, and offline replay.
- Only then enable customer creation and debt operations for Omdurman.

## Acceptance criteria

- The same normalized phone may have one customer record per branch, with independent totals and credit.
- A branch employee cannot list, read, update, spend credit from, or award a referral to another branch's customer.
- An owner can inspect and compare both branches centrally.
- A debt repayment is accepted only against a sale in the employee's branch; the payment's branch is always copied from the sale.
- A public card cannot reveal or overwrite another branch's wallet.
- Legacy records remain attributed to El Obeid and existing El Obeid workflows continue to work.
