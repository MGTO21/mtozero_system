# Multi-branch inventory migration plan

## Status

Design and repository audit only. This document does not migrate production data, change runtime stock behavior, or enable the second branch.

## Current production model

- `products/{productId}` currently contains product identity, the single sell price, the sizes array, stock quantities, and FIFO lots.
- `recordSale` deducts stock from that product document in a Firestore transaction.
- `applyReceive` adds shipment lots to the same product document, one product transaction at a time.
- `applyCount` and `applyAdjust` also rewrite the sizes array on the product document.
- The offline queue stores receive/count/adjust operations and replays them against those same product documents. Existing queue entries without a branch are interpreted as `elobeid`.
- Shipment documents currently have no branch attribution. Shipment extra freight is recorded on the shipment and must remain separate from per-unit lot cost.

Consequently, adding `branchId` to shipments or filtering the existing products collection is unsafe: all four stock-changing workflows would still operate on the same shared stock.

## Target ownership

| Data | Target owner |
|---|---|
| Product identity, media, SKU, category, description, archive state | `products/{productId}` |
| Per-branch sell price, availability and low-stock threshold | `branchProducts/{branchId}__{productId}` |
| On-hand quantities, size rows, FIFO lots and applied operation IDs | `inventory/{branchId}__{productId}` |
| Shipment identity and shipment-level freight | `shipments/{shipmentId}`, with immutable `branchId` |
| Sale line price and consumed FIFO lots | Sale snapshot, with immutable `branchId` |
| Transfer freight | Separate branch expense/logistics record; never blended into lot cost |

The current lot provenance fields (`shipmentId`, `costPrice`, `receivedAt`) must be preserved. The cost of a lot remains the original recorded unit cost when inventory is transferred between branches.

## Migration invariants

1. Every existing product's current stock belongs to `elobeid`; no existing stock is copied to `omdurman`.
2. For every size, preserve the exact normalized quantity and FIFO lot sequence, including shipment references, unit costs and arrival timestamps.
3. The migration is idempotent. A durable migration marker/version must be written transactionally with each migrated inventory document. Do not rely on the rolling `appliedOps` list as a migration marker.
4. Do not delete or clear legacy `products.sizes` during the initial copy phase.
5. Do not enable branch-aware stock writes while legacy and branch inventory can both be mutated independently.
6. Do not apply a `where(branchId == 'elobeid')` filter to legacy collections before a verified backfill; old documents may not contain the field.
7. Preserve all pending offline operations. Old entries default to `elobeid`; queued receive/count/adjust operations must be upgraded to target the matching branch inventory before the new writer is enabled.
8. A branch context is captured when an operation is enqueued and cannot be changed during replay.
9. A sale must read and deduct every product/size from the selected branch's inventory in the same transaction as writing the sale. Multi-line invoices remain all-or-nothing.
10. Receiving, counting and adjusting must write only to the selected branch inventory and retain their idempotency guarantees.
11. Shipment ownership must be fixed at creation. Existing shipments are assigned to `elobeid`; receiving a shipment into another branch requires an explicit stock-transfer workflow, not a branch reassignment.
12. Freight remains a shipment/transfer expense. It does not change the lot's unit `costPrice`.

## Safe rollout phases

### Phase A — compatibility and inventory migration tooling

- Add a pure converter from a legacy product document to a branch inventory document.
- Add a migration runner restricted to the owner and initially operating only on `elobeid`.
- For each product, read the legacy product and target inventory in a transaction. If the target is absent, write the normalized stock and a migration version/source fingerprint. If it exists with the same migration marker, skip it. If it exists without a matching marker, stop and report a conflict rather than overwrite.
- Produce a dry-run report: products scanned, products with stock, size rows, total units, lot counts, missing/invalid references, and conflicts.
- Do not run the production migration until the owner explicitly approves it and a backup/export is available.

### Phase B — dual-read verification, no dual writes

- Keep the live application on the legacy writer.
- Read migrated inventory in a verification-only path and compare per product/size quantities and lot totals against normalized legacy data.
- Require exact equality for quantities and lot provenance before progressing.
- Keep the branch inventory collections inaccessible for ordinary client writes during this phase.

### Phase C — atomic cutover of all stock writers

In one coordinated release, switch all stock operations together:
- sale transaction and sale preview/availability source;
- shipment receive;
- stock count;
- manual stock adjustment;
- return/reversal path;
- offline outbox replay and pending overlay;
- inventory, product, shipment, sales and dashboard screens.

No intermediate release may route only one of these operations to branch inventory while another still writes legacy product stock.

### Phase D — branch-scoped shipment and stock operations

- Add immutable `branchId` to shipment creation and legacy mapping (legacy means `elobeid`).
- Scope shipment and stock-count queries to the active branch, with owner-wide views explicitly aggregated.
- Assign unique shipment codes per branch (or use a globally unique sequence) rather than relying on the current single-shop list.
- Keep transfer workflows separate: source stock is reserved/removed at dispatch, destination stock becomes available only on actual receipt, including partial receipt.

### Phase E — retire legacy stock

- After a full reconciliation window and confirmed backups, mark legacy product stock as retired/read-only.
- Remove old stock reads/writes only in a later cleanup release.
- Never silently delete the legacy stock snapshot.

## Required automated and manual tests

- Migration run twice produces identical target inventory and no duplicate lots.
- A target document with a conflicting migration marker is not overwritten.
- Legacy size rows without lots retain their quantity and receive the documented fallback lot.
- Existing lots preserve shipmentId, costPrice, receivedAt and FIFO ordering.
- A sale in one branch cannot decrement another branch's inventory.
- A multi-item sale fails atomically if any selected branch line is unavailable.
- Receive/count/adjust replay is idempotent and targets the branch captured in the outbox entry.
- Old outbox entries with no branch replay only against El Obeid.
- Changing a user's assigned branch does not retarget pending operations.
- A shipment cannot be reassigned after receiving stock.
- Returning a sale restores stock to the original sale branch and original consumed lot provenance.
- Owner aggregated reporting does not accidentally double-count legacy and migrated inventory.

## Release gate

Do not activate Omdurman for sales or receiving until all Phase C paths, Firestore rules, migration reconciliation, offline replay, and the tests above have been completed. A read-only branch inventory model by itself is not operational multi-branch inventory.
