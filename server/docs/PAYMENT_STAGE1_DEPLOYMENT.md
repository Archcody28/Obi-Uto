# Payment Stage 1 deployment and migration

## Scope

Stage 1 establishes safe persistence and recovery boundaries for Paystack checkout initialization. It also establishes transactional idempotency for the existing coin-credit and subscription-activation effects. It does not implement PaymentFulfillment workers, retry scheduling, reconciliation scanning, or manual-review operations.

The checkout path now:

- requires a caller-supplied idempotency key (`Idempotency-Key` header or `requestId` body field), 8–128 characters;
- derives the amount and product details on the server;
- persists a Payment record before calling Paystack;
- sends a merchant-generated reference to Paystack;
- reuses an existing initialized, pending checkout for an identical request;
- rejects a reused request ID with different payment details;
- never automatically re-initializes a record whose initialization outcome may be ambiguous.

An ambiguous initialization returns a recovery response with the existing merchant reference. It must be reconciled by verification/manual handling; do not create a second Paystack initialization for that request.

## Focused verification

From the `server` directory, run `npm run test:payment-stage1` to exercise persistence ordering, idempotent reuse, conflicting request rejection, ambiguous-outcome handling, and recovery-state persistence using mocked Payment/Paystack boundaries. The GitHub Actions workflow also runs these tests and JavaScript syntax checks.

## Controlled database migration

**Do not run this migration against production without an approved maintenance window and an explicit operator decision.** This repository change has not run a migration or contacted Paystack.

1. Stop every application instance and process capable of creating or updating Payment records. Confirm Payment writers are quiesced.
2. Set `PAYMENT_WRITERS_QUIESCED=true` only after that confirmation.
3. From the `server` directory, run `npm run migrate:payment-stage1` with the intended `MONGO_URI`.
4. Review the migration output and independently verify:
   - the `uniq_payment_request_user_type` unique partial index;
   - a unique single-field `reference` index;
   - the Payment collection validator, including the request ID length and initialization status rules.
5. Keep writers stopped until the operator has confirmed the validator and both indexes on the intended database.
6. Deploy the application code. API listening is blocked until the database contract is verified read-only at startup.
7. Resume Payment writers only after the operator explicitly authorizes it.

The migration also installs the unique sparse `usersubscriptions.paymentId` index and the unique `paymenteffects(paymentId, effectType)` ledger index after duplicate preflight checks. Both steps are resumable: rerunning verifies existing exact definitions and creates only missing indexes. Startup verification checks all required indexes read-only.

The fulfillment service uses a MongoDB transaction to commit the wallet/subscription effect, its durable `PaymentEffect` ledger row, and `Payment.status=success` together. The target MongoDB deployment must support multi-document transactions (replica set or sharded cluster). If transaction support is unavailable, fulfillment fails without marking the payment successful; do not bypass the transaction or fall back to non-atomic writes.

The migration fails closed on malformed request IDs, missing/duplicate references, duplicate idempotency keys, duplicate subscription payment links, duplicate effect ledger rows, unexpected index definitions, or absent quiescence acknowledgement. It does not drop or replace an unexpected index. If a preflight fails, resolve the data/index issue manually and rerun only after rechecking the database.

The validator is combined with any existing collection validator rather than replacing it. The migration is a database mutation; startup verification is read-only.

## API request compatibility

Both authenticated checkout endpoints now require an idempotency key. The mobile payment API wrapper stores a stable request ID per account/product and reuses it across retries; it clears that key only after successful payment verification. A stable key must be reused for retries of the same logical checkout and a new key used for a new checkout. Do not generate a new key on each HTTP retry.

## Safety boundary

- No production database, Paystack request, deployment, or payment writer was operated as part of this branch work.
- No automatic Paystack re-initialization is performed after a record may have reached Paystack.
- A record left in `attempting` after a process interruption is treated as ambiguous; do not infer that Paystack was never called.
- Coin and subscription effects now use a transaction-backed unique effect ledger so repeated verification/webhook delivery cannot apply the same effect twice. This does not provide a background reconciliation worker, A1 retry scheduler, or A2 manual-review runtime.


## PaymentFulfillment schema foundation — not activated

The branch now contains a schema-only PaymentFulfillment model, payment-linked subscription attribution, and a stable UserCoinWallet.appliedCreditOperations marker field. These are persistence foundations only:

- No fulfillment record is created by the checkout, verification, or webhook paths.
- No scanner, worker, lease claimant, reconciliation executor, retry scheduler, or operator tooling is active.
- PaymentFulfillment.operationId must be supplied by a future creation service; the schema does not invent purchase eligibility.
- Historical payments without trustworthy linked purchase-time evidence remain ineligible for automatic fulfillment.
- The rejected state is intentionally absent from the fulfillment lifecycle.

The controlled schema migration is separate from application startup. After Stage 1 has been migrated and verified, and only after every Payment writer has been stopped, the operator may run:

~~~sh
PAYMENT_WRITERS_QUIESCED=true MONGO_URI="<intended MongoDB URI>" npm run migrate:payment-fulfillment-schema
~~~

This migration:

- preflights scalar ObjectId references, array-valued references, and duplicate payment/operation IDs using bounded reads;
- installs collection validators that preserve legacy missing/null UserSubscription.paymentId values while rejecting arrays and invalid scalar types;
- replaces only the exact known Stage 1 sparse unique usersubscriptions.paymentId index with the specified partial unique ObjectId index;
- creates the full unique paymentfulfillments.paymentId and operationId indexes, plus status/lease discovery indexes;
- verifies the resulting definitions with listIndexes.

Any unexpected index definition or preflight conflict stops the migration for manual resolution. The script is resumable after an interrupted DDL sequence, but writers must remain quiesced until an operator independently verifies the final collection validators and index definitions.

**This migration has not been run against any production or user database.** Its successful test against an isolated CI MongoDB replica set does not authorize production execution or activate fulfillment behavior.
