# Payment Stage 1 deployment and migration

## Scope

Stage 1 establishes safe persistence and recovery boundaries for Paystack checkout initialization. It also establishes transactional idempotency for the existing coin-credit and subscription-activation effects. The PurchaseIntent foundation now records immutable, server-priced purchase evidence before Payment creation and links that evidence to the Payment. The verification and webhook paths now persist durable PaymentFulfillment work items and invoke a fenced worker for the initial transactional effect. A1 safe-retry accounting and global retry caps are implemented, and the background worker is scheduled after database contract verification. Reconciliation scanning and A2 manual-review operations remain inactive.

The checkout path now:

- requires a caller-supplied idempotency key (`Idempotency-Key` header or `requestId` body field), 8–128 characters;
- derives the amount and product details on the server;
- persists an immutable PurchaseIntent containing the server-priced product snapshot, idempotency identity, Payment ID, and merchant reference before creating the Payment;
- links the Payment to its PurchaseIntent through a unique optional `purchaseIntentId` index;
- sends a merchant-generated reference to Paystack;
- reuses an existing initialized, pending checkout for an identical request;
- rejects a reused request ID with different payment details;
- never automatically re-initializes a record whose initialization outcome may be ambiguous.

An ambiguous initialization returns a recovery response with the existing merchant reference. It must be reconciled by verification/manual handling; do not create a second Paystack initialization for that request.

## Focused verification

From the `server` directory, run `npm run test:payment-stage1` to exercise persistence ordering, idempotent reuse, conflicting request rejection, ambiguous-outcome handling, raw webhook payload parsing, modern and legacy Paystack signature verification, durable queueing, worker claim fencing, safe retry classification, and global retry caps; MongoDB integration tests run against a replica set. The GitHub Actions workflow also runs these tests and JavaScript syntax checks.

## Paystack webhook signing configuration

The webhook accepts Paystack's modern timestamped `Paystack-Signature` header when `PAYSTACK_WEBHOOK_SIGNING_SECRETS` is configured with one or more comma-separated signing secrets (`whsec_...`). Keep both old and new signing secrets in this variable during Paystack's documented rotation overlap. Modern signatures are checked against the exact raw request bytes and a 300-second timestamp tolerance. Once the modern header is present, an invalid modern signature is never accepted through the legacy path.

Until Paystack sends `Paystack-Signature` for the relevant test/live mode, the endpoint continues to verify the deprecated `X-Paystack-Signature` using `PAYSTACK_SECRET_KEY`. Generate and configure separate signing secrets for test and live modes in the Paystack Dashboard. Do not remove the Paystack secret key until the modern header is observed and verified in both relevant environments.

## Controlled database migration

**Do not run this migration against production without an approved maintenance window and an explicit operator decision.** This repository change has not run a migration or contacted Paystack.

1. Stop every application instance and process capable of creating or updating Payment records. Confirm Payment writers are quiesced.
2. Set `PAYMENT_WRITERS_QUIESCED=true` only after that confirmation.
3. From the `server` directory, run `npm run migrate:payment-stage1` with the intended `MONGO_URI`.
4. Run `npm run migrate:payment-fulfillment-schema` to install and verify the PaymentFulfillment persistence foundation.
5. Run `npm run migrate:purchase-intent` to install the PurchaseIntent validator, unique request/payment indexes, and the unique sparse Payment-to-PurchaseIntent link index.
6. Review all migration output and independently verify:
   - the `uniq_payment_request_user_type` unique partial index;
   - a unique single-field `reference` index;
   - the Payment collection validator, including the request ID length and initialization status rules;
   - the PaymentFulfillment collection validator and its unique payment/operation indexes;
   - the PaymentFulfillment status/lease, status/retry, and status/reconciliation discovery indexes;
   - the `paymentfulfillmentworkerstates` singleton document used for the global retry concurrency/window caps;
   - the PurchaseIntent collection validator and unique request/payment indexes;
   - the unique sparse `payments.purchaseIntentId` link index.
7. Keep writers stopped until the operator has confirmed every validator and required index on the intended database.
8. Deploy the application code. API listening is blocked until the Stage 1, PaymentFulfillment, and PurchaseIntent database contracts are verified read-only at startup.
9. Resume Payment writers only after the operator explicitly authorizes it.

The migration also installs the unique sparse `usersubscriptions.paymentId` index and the unique `paymenteffects(paymentId, effectType)` ledger index after duplicate preflight checks. Both steps are resumable: rerunning verifies existing exact definitions and creates only missing indexes. Startup verification checks all required indexes read-only.

The verification path first persists a `PaymentFulfillment` work item and invokes the worker for immediate processing. The webhook path verifies the provider signature, persists the same durable work item, and acknowledges Paystack promptly; the scheduled worker processes the item asynchronously. The worker claims it with a monotonically increasing claim generation and lease. The fulfillment service uses a MongoDB transaction to commit the wallet/subscription effect, its durable `PaymentEffect` ledger row, `Payment.status=success`, and the work-item completion together. Coin credits also persist the immutable work-item `operationId` in a bounded `UserCoinWallet.appliedCreditOperations` window (latest 256 markers) in that transaction; the durable `PaymentEffect` ledger remains authoritative so the wallet document cannot grow without bound. An orphan marker or subscription record without its ledger is treated as uncertain and is not retried automatically. A stale worker generation cannot commit the effect transaction. The target MongoDB deployment must support multi-document transactions (replica set or sharded cluster). If transaction support is unavailable, fulfillment fails without marking the payment successful; do not bypass the transaction or fall back to non-atomic writes.

The migrations fail closed on malformed request IDs, missing/duplicate references, duplicate idempotency keys, duplicate subscription payment links, duplicate effect ledger rows, duplicate PurchaseIntent identities, duplicate Payment-to-PurchaseIntent links, unexpected index definitions, or absent quiescence acknowledgement. It does not drop or replace an unexpected index. If a preflight fails, resolve the data/index issue manually and rerun only after rechecking the database.

The validators are combined with existing collection validators rather than replacing them. PurchaseIntent records are created for new checkout requests only; historical Payment records are not backfilled with invented purchase evidence. The migrations are database mutations; startup verification is read-only.

## API request compatibility

Both authenticated checkout endpoints now require an idempotency key. The mobile payment API wrapper stores a stable request ID per account/product and reuses it across retries; it clears that key only after successful payment verification. A stable key must be reused for retries of the same logical checkout and a new key used for a new checkout. Do not generate a new key on each HTTP retry.

## Safety boundary

- No production database, Paystack request, deployment, or payment writer was operated as part of this branch work.
- No automatic Paystack re-initialization is performed after a record may have reached Paystack.
- A record left in `attempting` after a process interruption is treated as ambiguous; do not infer that Paystack was never called.
- Coin and subscription effects now use a transaction-backed unique effect ledger so repeated verification/webhook delivery cannot apply the same effect twice. Successful fulfillment transitions a linked PurchaseIntent to `completed` in the same transaction. The A1 retry policy is enforced by the worker, shared limiter, and minute scheduler. No reconciliation executor or A2 manual-review runtime is included.


## PaymentFulfillment worker and retry foundation — limited activation

The branch contains a durable PaymentFulfillment queue, payment-linked subscription attribution, a stable UserCoinWallet.appliedCreditOperations marker field, and a fenced worker. Checkout creates no fulfillment work item. Successful provider verification persists a work item and invokes the worker; a verified Paystack webhook persists the same work item and returns HTTP 200 promptly, leaving the scheduled worker to apply the financial effect asynchronously. Duplicate delivery converges on the unique paymentId work item. The scheduled worker, lease claimant, retry scheduler, and reconciliation scanner are active after startup database-contract verification; A2 operator tooling and manual-review workflow remain inactive. Historical payments without trustworthy linked purchase-time evidence remain ineligible for automatic fulfillment. The rejected state is intentionally absent from the fulfillment lifecycle.

The controlled schema migration is separate from application startup. After Stage 1 has been migrated and verified, and only after every Payment writer has been stopped, the operator may run:

~~~sh
PAYMENT_WRITERS_QUIESCED=true MONGO_URI="<intended MongoDB URI>" npm run migrate:payment-fulfillment-schema
~~~

This migration:

- preflights scalar ObjectId references, array-valued references, and duplicate payment/operation IDs using bounded reads;
- installs collection validators that preserve legacy missing/null UserSubscription.paymentId values while rejecting arrays and invalid scalar types;
- replaces only the exact known Stage 1 sparse unique usersubscriptions.paymentId index with the specified partial unique ObjectId index;
- creates the full unique paymentfulfillments.paymentId and operationId indexes, plus status/lease, status/retry, and reconciliation discovery indexes;\n- creates the singleton global retry-limiter state document used for atomic cross-process concurrency and rolling-window caps;
- verifies the resulting definitions with listIndexes.

Any unexpected index definition or preflight conflict stops the migration for manual resolution. The script is resumable after an interrupted DDL sequence, but writers must remain quiesced until an operator independently verifies the final collection validators and index definitions.

**This migration has not been run against any production or user database.** Its successful test against an isolated CI MongoDB replica set does not authorize production execution or activate fulfillment behavior.
