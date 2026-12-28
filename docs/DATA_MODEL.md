# Single-Table DynamoDB Data Model & Streams Reference

MeterHold stores all monthly tenant caps, per-run/root-run envelopes, open/settled reservations, paid-action dedupe locks, and immutable ledger receipts in **one on-demand (`PAY_PER_REQUEST`) DynamoDB table** (`${var.name_prefix}-${var.environment}`) with **one sparse GSI (`GSI1`)**, Point-in-Time Recovery (PITR), AWS-managed SSE, and DynamoDB TTL enabled (`ttl`).

**Invariant:** Zero `dynamodb:Scan` operations exist anywhere in runtime code, operator CLI, or IAM policy.

---

## 1. Entity Key Patterns & Access Patterns

| Entity | Partition Key (`PK`) | Sort Key (`SK`) | Sparse `GSI1` (`GSI1PK` / `GSI1SK`) | TTL (`ttl` epoch) | Purpose |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Monthly Tenant Cap** | `TENANT#<tenantId>` | `CAP#<YYYY-MM>` | — | None (permanent) | Monthly `hardCapMicroUsd`, `spentMicroUsd`, `reservedMicroUsd`, `headroomMicroUsd`, `status` (`ACTIVE` / `THROTTLED` / `FROZEN` / `SHADOW`), GAAP buckets, `preventedMicroUsd`, and optional shadow counterfactuals (`wouldBlockMicroUsd`, `shadowDeniedCount`, `shadowDowngradedCount`) |
| **Per-Run / Root-Run Cap** | `TENANT#<tenantId>#RUN#<runId>` | `META` | — | `now + 86,400s` (24h sliding) | `runHardCapMicroUsd` / `maxRootRunMicroUsd`, `spentMicroUsd`, `reservedMicroUsd`, `headroomMicroUsd`, 6-step `recentFingerprints` loop window |
| **Reservation Hold** | `RES#<reservationId>` | `META` | Present **only while `status = "OPEN"`**: `GSI1PK = TENANT#<tenantId>#<YYYY-MM>#OPEN`, `GSI1SK = expiresAtEpoch` | `max(expiresAt + 3600, endOfMonth + 3600)` while `OPEN`; `now + 604,800s` (7d) after settle | Two-phase hold state (`OPEN` → `SETTLED` / `CANCELLED` / `EXPIRED`), idempotency `requestFingerprint`, `estMicroUsd`, `actualMicroUsd`, `settledAfterExpiry`, plus optional `shadowMode`, `shadowDecision`, `shadowReason`, `suggestedModel` |
| **Immutable Ledger Receipt** | `TENANT#<tenantId>#LEDGER#<YYYY-MM>` | `TX#<settledAtIso>#<reservationId>` | — | None (permanent audit log) | Immutable settlement receipt written atomically in `settleTransact` (including optional `preventedMicroUsd` when `> 0`) — queried via `PK` pagination by `meterhold export-ledger` and streamed via DynamoDB Streams |
| **Paid-Action Dedupe Lock** | `TENANT#<tenantId>#DEDUPE#<dedupeKey>` | `META` | — | Lease TTL while in flight; `receiptTtlSeconds` after settlement | Tenant-isolated lock preventing duplicate paid tool executions (`exa.search`, `firecrawl`, `x402`) under retries or concurrent fan-out (guarded by `reservationId` on settle) |

### `GSI1` Projection (`INCLUDE`)

`GSI1` projects only `reservationId`, `tenantId`, `period`, `estMicroUsd`, `status`, `runId`, and `rootRunId`. When a reservation settles or cancels, `REMOVE GSI1PK, GSI1SK` removes it from `GSI1` immediately so `GSI1` stays sparse and holds only live `OPEN` leases for lazy expired-hold reclamation across monthly, per-run, and multi-agent root-run caps (`GSI1PK = TENANT#<id>#<YYYY-MM>#OPEN AND GSI1SK <= :now`).

---

## 2. GAAP Reconciliation Invariant on `CAP#<YYYY-MM>`

Every `COMPLETED` settlement with `actualMicroUsd > 0` atomically increments both `spentMicroUsd` and exactly one bucket attribute:

| `costCategory` on Reserve | Incremented Attribute on `CAP#<YYYY-MM>` |
| :--- | :--- |
| `"COGS"` | `cogsSpentMicroUsd` |
| `"R_AND_D"` | `rndSpentMicroUsd` |
| `"EVAL"` | `evalSpentMicroUsd` |
| *(omitted)* | `unclassifiedSpentMicroUsd` |

Therefore, on every `GET /v1/tenants/{tenantId}/status` response:

```text
cogsSpentMicroUsd + rndSpentMicroUsd + evalSpentMicroUsd + unclassifiedSpentMicroUsd === spentMicroUsd
remainingMicroUsd === hardCapMicroUsd - spentMicroUsd - reservedMicroUsd
```

*(Zero-spend and `CANCELLED` settlements omit `#costBucket` updates completely.)*

### Shadow / Observe-Only Accounting Invariant

When global `ENFORCEMENT_MODE="shadow"` or per-tenant `CAP#<YYYY-MM>.status === "SHADOW"` governs an admission, MeterHold still commits normal `RES#`, `CAP#`, `RUN#`, and `LEDGER` items while allowing `headroomMicroUsd` (`remainingMicroUsd`) to go negative (`< 0`). This preserves exact two-phase integer conservation (`spentMicroUsd + reservedMicroUsd + headroomMicroUsd === hardCapMicroUsd`) and non-negative `reservedMicroUsd` across concurrent holds, expired-lease reclamation, and cutover to `"enforce"` with **zero DynamoDB schema or item migration**. Counterfactual overages increment `wouldBlockMicroUsd` / `shadowDeniedCount` (`WOULD_DENY`) or `shadowDowngradedCount` (`WOULD_DOWNGRADE`) on `CAP#<YYYY-MM>` and persist `shadowMode: true` (+ `shadowDecision`, `shadowReason`, `suggestedModel`) on `RES#<reservationId>` for idempotent replay fidelity.

---

## 3. Immutable `LEDGER` Item Example (DynamoDB Streams `NEW_IMAGE` & `export-ledger`)

When `enable_ledger_stream = true` (`stream_view_type = "NEW_AND_OLD_IMAGES"`), downstream consumers receive `INSERT` events for every settled call or closed `RunTranche`:

```json
{
  "PK": "TENANT#acme-corp#LEDGER#2026-12",
  "SK": "TX#2026-12-22T16:30:12.400Z#res_01j...",
  "reservationId": "res_01j...",
  "tenantId": "acme-corp",
  "period": "2026-12",
  "requestedModel": "action:meterhold.tranche",
  "approvedModel": "action:meterhold.tranche",
  "inputTokens": 0,
  "outputTokens": 0,
  "cacheReadTokens": 0,
  "cacheWriteTokens": 0,
  "reasoningTokens": 0,
  "estMicroUsd": 250000,
  "actualMicroUsd": 62700,
  "preventedMicroUsd": 18400,
  "outcome": "COMPLETED",
  "costCategory": "COGS",
  "createdAt": "2026-12-22T16:30:12.400Z",
  "receiptSummary": "{\"kind\":\"meterhold.tranche.v1\",\"stepsCompleted\":7,\"downgradedSteps\":2,\"salvaged\":false,\"models\":{\"gpt-5.2\":{\"calls\":3,\"inputTokens\":6400,\"outputTokens\":1250,\"microUsd\":34500},\"claude-haiku-4-5\":{\"calls\":2,\"inputTokens\":4100,\"outputTokens\":820,\"microUsd\":8200},\"action:exa.search\":{\"calls\":2,\"inputTokens\":0,\"outputTokens\":0,\"microUsd\":20000}}}"
}
```

- **`preventedMicroUsd` on `TX#` rows & `meterhold export-ledger` reconciliation:** Starting in `v0.6.0`, newly settled `TX#` rows persist optional `preventedMicroUsd` whenever `preventedMicroUsd > 0` (model tier-down + loop-salvage savings). `meterhold export-ledger` queries `PK = TENANT#<tenantId>#LEDGER#<YYYY-MM>` (`ScanIndexForward: true`, zero `Scan`), defaults pre-`v0.6.0` rows without `preventedMicroUsd` to `0`, reconciles `ledgerSpentMicroUsd` against `CAP#<YYYY-MM>` (`spentMicroUsd` or the matching `--category` bucket), and reports `capPreventedMicroUsd` from `CAP#<YYYY-MM>` (which additionally includes `DEDUPED_REPLAY` paid-action savings).
- **Shadow `RunTranche` telemetry:** When a `RunTranche` executes under Shadow Mode, `meterhold.tranche.v1` `receiptSummary` includes `shadowMode: true` and optional `shadowWouldDenySteps` / `shadowWouldDowngradeSteps` counters when `> 0`.
- **Late settlements:** If the reservation expired and was reclaimed prior to `/v1/settle`, `settledAfterExpiry: true` is present on both the `RES#` and `LEDGER` items.
- **Individual LLM calls:** For direct (non-tranche) calls, `requestedModel`, `approvedModel`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, and `reasoningTokens` carry exact model/token telemetry directly on the `LEDGER` item.
