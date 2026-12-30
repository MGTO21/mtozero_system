# Decision Update — Financial Visibility for Branch Staff

Date: 2026-12-30
Applies to: MTOZERO Shop multi-branch foundation

This decision supersedes the financial-data isolation requirements in section 3 and the related cost-privacy requirements elsewhere in `docs/MULTI_BRANCH_ARCHITECTURE.md`.

## Approved decision

The owner accepts hiding purchase cost, profit, and margin from branch-staff screens as a practical operational measure. A dedicated Firestore financial-data separation and a full rewrite of Firebase security rules solely to conceal those values are not required for the current rollout.

Implementation implications:

- Keep purchase-cost and profit calculations available to the existing application model where needed for FIFO, returns, and owner reporting.
- Hide cost, profit, and margin from branch-manager, cashier, and inventory user interfaces and ordinary staff reports.
- Keep the owner experience able to view full financial information.
- Do not describe UI-hidden values as technically protected: a technically capable user with access to the underlying Firestore documents may still be able to retrieve them.
- Do not add a costly private-lot/backend architecture solely for financial concealment unless the owner later changes this decision.

## Security requirements that remain mandatory

This decision does not waive branch isolation or operational authorization:

- Each branch-owned record must carry a stable `branchId`.
- Staff must only see and operate on the branch assigned to their trusted user profile.
- Staff must not be able to switch their own branch or change a record's `branchId`.
- Owner-only actions such as branch creation, branch price administration, and central configuration remain owner-controlled.
- Firestore Rules still need targeted updates and tests for branch-scoped access. The goal is not to rewrite all rules unnecessarily, but to enforce cross-branch isolation and role permissions.
- Stock, sales, debt, transfer, and reservation operations must retain their transactional correctness and auditability.

## Product workflow adjustment

A branch manager may enter product identity details and photos. The owner remains responsible for setting purchase cost and branch selling prices in the application workflow. Staff screens should not expose those financial inputs.

## Implementation note

Before changing rules, map the current rules and collections and make the smallest safe branch-aware changes. Preserve existing single-branch behaviour for El Obeid during migration. Financial visibility is a UI-level policy under this decision; branch data isolation is still a security boundary.
