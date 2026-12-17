# `spendgate` v0.1 — Engineering Design Document

**Date:** 2026-12-17  
**Author:** Composite Logic LLC (Joshua Karr)  
**License:** MIT (OSS Core)  
**Repository:** `C:\Repos\spendgate` (`github.com/masterkarr/spendgate`)

---

## 1. Intent & Why Now

`spendgate` is an MIT-licensed, in-VPC AWS pre-flight token and dollar hard-cap sidecar for OpenAI, Anthropic, Amazon Bedrock, and Google Gemini.

- **Who it serves:** VPs of Engineering, Staff Platform/DevOps Engineers, and FinOps owners at 10–150 person AWS B2B SaaS teams spending $2,000–$50,000/month on AI APIs.
- **Why they need it:** Teams want deterministic protection against runaway agent loops *before* LLM calls execute, without sending prompts/API keys through a third-party SaaS proxy and without operating LiteLLM's stateful Postgres + Redis cluster.
- **Why now:** Palo Alto Networks acquired Portkey (May 2026, shifting to enterprise Prisma AIRS pricing) and Mintlify moved Helicone into maintenance mode (March 2026), creating an open wedge for a zero-idle-cost AWS Terraform sidecar paired with a $199–$399/month managed control plane if Week 3 validation passes.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals (v0.1 OSS)
1. **Synchronous Pre-Flight Hard Caps (`POST /v1/reserve`):** Atomically reserve estimated micro-USD against a tenant's monthly cap (`YYYY-MM` UTC) before an LLM request executes.
2. **Deterministic Fallback & EventBridge Kill-Switch:** Downgrade to a configured `fallbackModel` when primary cost would breach the cap (if fallback fits), or deny with `HTTP 429` and emit a `BudgetBreached` event onto Amazon EventBridge.
3. **Exact-Second 15-Minute Lease Expiry (Zero Budget Leak):** Reclaim orphaned reservations from crashed workers after 15 minutes without DynamoDB `Scan` or 48-hour DynamoDB TTL lag.
4. **Idempotent Post-Call Settlement (`POST /v1/settle`):** Reconcile reserved vs. actual micro-USD spend (including `0`-spend cancellation when downstream LLM calls error out) and append an immutable daily-sharded `LEDGER#{YYYY-MM-DD}` entry ready for downstream chargeback queries.
5. **Thin TypeScript Wrapper (`@spendgate/sdk`):** Provide `SpendGateClient` and `withCap(request, fn)` with automatic `try/finally` settlement or cancellation.
6. **CLI (`spendgate` — `npx spendgate init | audit | status`):**
   - `init`: Scaffolds `spendgate.config.json` (local rate card + static per-tenant cap overrides) and `spendgate.auto.tfvars.json`.
   - `audit`: Runs a read-only AWS FinOps scan flagging redundant AWS WAF WebACLs attached to Amplify/CloudFront and idle NAT Gateway spend traps.
   - `status`: Queries current tenant monthly utilization (`hardCap`, `spent`, `reserved`, `remaining`, `status`).
7. **Turnkey AWS Terraform Module (`infra/terraform/`):** Provisions DynamoDB (`PAY_PER_REQUEST`, PITR, SSE, TTL, Sparse `GSI1`), ARM64 Node.js 22 Lambda, API Gateway HTTP API v2, EventBridge bus + rule, CloudWatch 14-day logs, and least-privilege IAM.
8. **Benchmark Template & CI:** Reproducible benchmark documentation/harness comparing footprint and pre-flight latency vs. LiteLLM (Postgres + Redis), backed by GitHub Actions CI (`lint`, `typecheck`, `test`, `build`, `terraform fmt -check`, `terraform validate`).

### Non-Goals (Deferred Beyond v0.1 OSS)
- Hosted multi-tenant web dashboard, dynamic runtime tenant-budget CRUD API, Cognito login UI, and Stripe Billing (Week 4 Pro/Scale MVP, gated behind Day 21 Kill Check; OSS v0.1 uses static per-tenant caps via config/Terraform plus direct DynamoDB/EventBridge status overrides).
- Turnkey RFC-4180 CSV export CLI/endpoint, automated daily remote rate-card sync cron, and hosted Slack/PagerDuty OAuth integrations (Pro $199/mo tier boundary; OSS v0.1 writes the underlying immutable `LEDGER#{YYYY-MM-DD}` records so zero historical data is lost).
- C#/.NET SDK (`packages/sdk-dotnet`) in the Day 1 scaffold (HTTP JSON schemas remain language-neutral so `.NET` wraps the exact same `/v1/reserve` and `/v1/settle` contracts post-smoke-test).
- Inline proxying of LLM prompts or SSE token streams.

### Anti-Goals (Failure Conditions Even If Technically Functional)
- Requiring Postgres, Redis, VPC NAT Gateways, KMS CMKs, or any resource creating `>$1/month` idle fixed AWS spend.
- Logging, storing, or transmitting raw prompts, completions, or upstream LLM API keys.
- Using floating-point currency math anywhere in domain calculations or DynamoDB persistence.
- Executing any DynamoDB `Scan` operation in runtime, CLI, or test code.
- Double-decrementing `reservedMicroUsd` under concurrent expiry reclamation and late settlement.

---

## 3. Architectural Constraints

1. **Hexagonal Architecture (`packages/core`):**
   - `packages/core` holds domain types, integer micro-USD math, Zod request/response/rate-card schemas, fallback policy resolution, reserve/settle state transitions, and outbound port interfaces (`BudgetRepositoryPort`, `EventBusPort`, `ClockPort`, `IdGeneratorPort`).
   - Enforced via ESLint `no-restricted-imports`: zero `@aws-sdk/*`, `node:http`, `node:https`, `undici`, or `fetch` imports inside `packages/core`.
2. **Integer Micro-USD Everywhere:**
   - `1 USD = 1_000_000 microUsd` (`$500.00 = 500_000_000`).
   - Token-to-micro-USD estimation uses integer ceiling division:
     `ceil((tokens * microUsdPer1MTokens) / 1_000_000)`
     so fractional sub-micro-USD costs always round conservatively upward during reservation (never under-reserving) and deterministically upward during settlement.
3. **Runtime & Bundling:**
   - Node.js 22 (`nodejs22.x`) on AWS Graviton2 (`arm64`), bundled via `esbuild` with source maps enabled (`NODE_OPTIONS=--enable-source-maps`).
   - Strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`, zero `any`).
4. **Fail-Closed Validation:**
   - Unknown models without an explicit `estMicroUsd` override fail closed with `HTTP 400` (`UNKNOWN_MODEL`).
   - Frozen tenants (`status === "FROZEN"`) fail immediately with `HTTP 429` (`TENANT_FROZEN`).

---

## 4. Approaches Considered & Selected

### Lease-Expiry Reclamation for Crashed Workers
DynamoDB's native `ttl` deletes expired `RES#{id}` rows asynchronously (lagging minutes to 48 hours) and does not decrement `reservedMicroUsd` on `TENANT#{id}`. Three approaches were evaluated:

| Approach | Mechanism | Trade-Offs | Decision |
| :--- | :--- | :--- | :---: |
| **A. Sparse GSI + Lazy Reclaim on Contention** | Project `OPEN` leases onto sparse `GSI1` (`TENANT#{id}#OPEN` / `expiresAtEpoch`); remove GSI keys on settle. Query & reclaim expired leases only when a reserve contends with `hardCap`. | + Exact-second 15-min expiry<br>+ 1 round-trip (~5 ms) on happy path<br>+ Single Lambda, $0 background compute<br>− Requires 1 sparse GSI + ~40 LOC reclaim transaction | **Selected** (User-approved) |
| **B. DynamoDB Streams TTL Reaper** | Second Lambda triggered on `OLD_IMAGE` TTL `REMOVE` events where `status = "OPEN"`. | + Simpler `/v1/reserve` write<br>− Lease release lags up to 48h behind AWS TTL background sweeps | Rejected |
| **C. Live Lease Summation** | Omit `reservedMicroUsd` counter; query and sum all active `OPEN` rows on every `/v1/reserve`. | + No expiry cleanup<br>− Breaks atomic serialization & 100-item `TransactWriteItems` limit under >25 concurrent calls | Rejected |

---

## 5. Detailed System Design

### 5.1 Monorepo Package Structure
*Builder Call — Package Naming:* Unscoped `spendgate` is used for the CLI package (`npx spendgate`), while `@spendgate/core`, `@spendgate/sdk`, and `@spendgate/lambda-api` (private workspace) use the verified unclaimed `@spendgate` scope.

```text
spendgate/
├── .github/workflows/ci.yml
├── benchmarks/
│   ├── README.md
│   └── compare-overhead.mjs         # Reproducible local latency & payload overhead benchmark
├── docs/superpowers/specs/
│   └── 2026-12-17-spendgate-design.md
├── infra/terraform/
│   ├── versions.tf                  # Terraform >= 1.7, hashicorp/aws >= 5.0, < 7.0
│   ├── variables.tf
│   ├── dynamodb.tf                  # Single-table PAY_PER_REQUEST + TTL + Sparse GSI1
│   ├── lambda.tf                    # ARM64 Node 22 Lambda + CloudWatch 14d logs + IAM
│   ├── api_gateway.tf               # HTTP API v2 + routes + configurable auth mode
│   ├── eventbridge.tf               # Custom bus + BudgetBreached rule
│   └── outputs.tf
├── packages/
│   ├── core/                        # @spendgate/core (pure TS + Zod, zero AWS/HTTP)
│   │   ├── src/
│   │   │   ├── domain/
│   │   │   │   ├── types.ts
│   │   │   │   ├── schemas.ts
│   │   │   │   ├── rate-card.ts     # Default Dec 2026 model rates + lookup
│   │   │   │   ├── estimator.ts     # Ceiling micro-USD math + fallback resolution
│   │   │   │   └── state-machine.ts # Pure reserve, reclaim, settle, cancel transitions
│   │   │   ├── ports/
│   │   │   │   ├── budget-repo.ts
│   │   │   │   └── event-bus.ts
│   │   │   └── index.ts
│   │   └── test/
│   ├── lambda-api/                  # @spendgate/lambda-api (private AWS adapter + handler)
│   │   ├── src/
│   │   │   ├── adapters/
│   │   │   │   ├── dynamo-budget-repo.ts
│   │   │   │   └── eventbridge-bus.ts
│   │   │   ├── handler.ts
│   │   │   └── build.mjs
│   │   └── test/
│   ├── sdk/                         # @spendgate/sdk (thin zero-AWS-dep fetch client)
│   │   ├── src/index.ts
│   │   └── test/
│   └── cli/                         # spendgate (`npx spendgate init | audit | status`)
│       ├── src/
│       │   ├── commands/
│       │   │   ├── init.ts
│       │   │   ├── audit.ts
│       │   │   └── status.ts
│       │   └── index.ts
│       └── test/
├── eslint.config.mjs
├── tsconfig.base.json
├── vitest.config.ts
├── package.json
├── LICENSE
└── README.md
```

### 5.2 Single-Table DynamoDB Schema & Sparse GSI

- **Table Keys:** `PK` (String), `SK` (String)
- **Sparse Index `GSI1`:** `GSI1PK` (String), `GSI1SK` (Number) — `projection_type = "INCLUDE"`, `non_key_attributes = ["reservationId", "tenantId", "period", "estMicroUsd", "status"]`
- **TTL Attribute:** `ttl` (Number, epoch seconds)

| Entity | `PK` | `SK` | Attributes |
| :--- | :--- | :--- | :--- |
| **Tenant Cap** | `TENANT#{tenantId}` | `CAP#{YYYY-MM}` | `tenantId`, `period`, `hardCapMicroUsd`, `spentMicroUsd`, `reservedMicroUsd`, `fallbackModel?`, `status` (`ACTIVE \| THROTTLED \| FROZEN`), `lastBreachAlertEpoch?`, `updatedAt` |
| **Reservation** | `RES#{reservationId}` | `META` | `reservationId`, `tenantId`, `period`, `requestedModel`, `approvedModel`, `estMicroUsd`, `actualMicroUsd?`, `status` (`OPEN \| SETTLED \| CANCELLED \| EXPIRED`), `expiresAtEpoch` (`now + 900`), `ttl`, `createdAt`, `settledAt?`, plus `GSI1PK = TENANT#{tenantId}#{period}#OPEN` & `GSI1SK = expiresAtEpoch` **only while `status == "OPEN"`** |
| **Ledger Entry** | `LEDGER#{YYYY-MM-DD}` | `TX#{isoTs}#{resId}` | `reservationId`, `tenantId`, `period`, `requestedModel`, `approvedModel`, `inputTokens`, `outputTokens`, `estMicroUsd`, `actualMicroUsd`, `outcome` (`COMPLETED \| CANCELLED`), `createdAt` |

*TTL vs. Reclaim Window Buffer (User-Specified Invariant + Month-Boundary Safety):* Never set DynamoDB `ttl` equal to `expiresAtEpoch`. Logical lease expiry happens at `expiresAtEpoch = nowEpoch + 900` (15 minutes) via `GSI1SK`, whereas DynamoDB `ttl` must always carry a buffer (`>= expiresAtEpoch + 3600`, and while `OPEN` set to `max(expiresAtEpoch + 3600, endOfBillingMonthEpoch + 3600)`, then tightened to `nowEpoch + 604800` once settled/expired). This guarantees AWS's background TTL sweeper never deletes an un-reclaimed `OPEN` row while its `CAP#{YYYY-MM}` counter is active—even if a tenant goes quiet for days—and preserves settled/expired records long enough for late settlements to reconcile cleanly. (An optional DynamoDB Stream `REMOVE` filter remains a clean future belt-and-suspenders hook without touching the hot path.)

*Period-Scoped Sparse GSI Key (`TENANT#{tenantId}#{YYYY-MM}#OPEN`):* Including `{YYYY-MM}` in `GSI1PK` guarantees that a lazy reclaim in January only reclaims open leases belonging to `CAP#2027-01` and can never cross-decrement `reservedMicroUsd` from December's `CAP#2026-12` bucket.

*Builder Call — Static Per-Tenant Caps & Zero-Read Monthly Rollover:* Matching the OSS packaging boundary (*"static per-key caps, local rate-card JSON"*), Terraform passes `DEFAULT_HARD_CAP_MICRO_USD` (from `var.default_hard_cap_usd`, e.g., `500_000_000`) and optional `TENANT_CAPS_JSON` (a static map `{ [tenantId]: { hardCapMicroUsd, fallbackModel? } }` generated by `spendgate init` in `spendgate.config.json`). On a tenant's first `POST /v1/reserve` in any `YYYY-MM` month, Lambda resolves `seedCap = staticTenantCaps[tenantId]?.hardCapMicroUsd ?? defaultHardCapMicroUsd` and `seedFallback = staticTenantCaps[tenantId]?.fallbackModel` in memory (`0` extra DynamoDB reads) and initializes `CAP#{YYYY-MM}` via `if_not_exists(...)`. Thus monthly UTC rollovers inherit per-tenant static caps automatically while preserving any live DynamoDB overrides (such as an EventBridge automation or operator setting `status = "FROZEN"` or `status = "THROTTLED"` on the active period row). When `seedCap == 0` (no static entry and `default_hard_cap_usd = 0`), unknown tenants fail closed with `404 TENANT_CAP_NOT_FOUND`.

*Builder Call — Daily-Sharded `LEDGER#{YYYY-MM-DD}` Partitioning:* Keying ledger entries by UTC day (`LEDGER#{YYYY-MM-DD}` / `TX#{isoTs}#{resId}`) avoids write hot-spotting for high-throughput tenants while keeping future Pro-tier monthly finance exports fast and zero-`Scan` (28–31 parallel `Query` calls per month).

### 5.3 Atomic State-Machine Flows

#### Flow 1: `POST /v1/reserve`
- **Request Body (Zod-validated):**
  ```json
  {
    "tenantId": "acme-corp",
    "model": "claude-sonnet-4-5",
    "maxOutputTokens": 4096,
    "estimatedInputTokens": 2000,
    "estMicroUsd": 73500
  }
  ```
  *(Note: `maxTokens` is accepted as an alias for `maxOutputTokens` to match the README Quick Start ergonomics; `estimatedInputTokens` defaults to `0` if omitted; explicit integer `estMicroUsd` overrides rate-card calculation when provided.)*
- **Execution Sequence:**
  1. Compute `primaryEstMicroUsd` from rate card (or explicit `estMicroUsd`). If model is unknown and `estMicroUsd` is absent, return `400 UNKNOWN_MODEL`.
  2. **Attempt Fast-Path `TransactWriteItems` (`ACTIVE` Primary Model Path):**
     - `Update` `TENANT#{tenantId}` / `CAP#{period}`:
       - Condition: `(attribute_not_exists(#status) OR #status = :active) AND (if_not_exists(spentMicroUsd, :zero) + if_not_exists(reservedMicroUsd, :zero) + :est) <= if_not_exists(hardCapMicroUsd, :seedCap)` *(when `seedCap > 0`; requires `attribute_exists(PK) AND #status = :active` when `seedCap == 0`)*.
       - Update: `SET hardCapMicroUsd = if_not_exists(hardCapMicroUsd, :seedCap), spentMicroUsd = if_not_exists(spentMicroUsd, :zero), reservedMicroUsd = if_not_exists(reservedMicroUsd, :zero) + :est, #status = if_not_exists(#status, :active), updatedAt = :now` *(plus `fallbackModel = if_not_exists(fallbackModel, :seedFallback)` when `seedFallback` is configured)*.
     - `Put` `RES#{reservationId}` / `META` (`ConditionExpression: attribute_not_exists(PK)`), including `GSI1PK` and `GSI1SK`.
     - *Builder Call — Distinct `THROTTLED` Semantics:* Excluding `:throttled` from Step 2's fast-path condition ensures that setting `status = "THROTTLED"` on a tenant deterministically skips primary-model approval and drops into Step 4 to force `fallbackModel` downgrade for all remaining budget, while `status = "FROZEN"` blocks all models.
  3. **On `ConditionalCheckFailed` — Per-Item Lazy Expiry Reclaim (Concurrency-Safe):**
     - `Query` `GSI1` (`GSI1PK = "TENANT#" + tenantId + "#" + period + "#OPEN" AND GSI1SK <= :nowEpoch`, `Limit: 25`).
     - **Why per-item 2-op transactions:** DynamoDB GSIs are eventually consistent, so a reservation settled or reclaimed 3 ms ago may still appear in the `GSI1` query result. Running a dedicated 2-item `TransactWriteItems` *per expired item* ensures one stale GSI entry never cancels reclamation of valid expired siblings:
       ```ts
       for (const expired of expiredCandidates) {
         try {
           await ddb.send(new TransactWriteItemsCommand({
             TransactItems: [
               {
                 Update: {
                   TableName,
                   Key: { PK: `RES#${expired.reservationId}`, SK: "META" },
                   ConditionExpression: "#status = :open AND expiresAtEpoch <= :nowEpoch",
                   UpdateExpression: "SET #status = :expired, ttl = :closedTtl REMOVE GSI1PK, GSI1SK",
                   ExpressionAttributeNames: { "#status": "status" },
                   ExpressionAttributeValues: {
                     ":open": "OPEN",
                     ":expired": "EXPIRED",
                     ":nowEpoch": nowEpoch,
                     ":closedTtl": nowEpoch + 604800,
                   },
                 },
               },
               {
                 Update: {
                   TableName,
                   Key: { PK: `TENANT#${tenantId}`, SK: `CAP#${period}` },
                   ConditionExpression: "reservedMicroUsd >= :est",
                   UpdateExpression: "ADD reservedMicroUsd :negEst SET updatedAt = :nowIso",
                   ExpressionAttributeValues: {
                     ":est": expired.estMicroUsd,
                     ":negEst": -expired.estMicroUsd,
                     ":nowIso": nowIso,
                   },
                 },
               },
             ],
           }));
           reclaimedCount += 1;
         } catch (err) {
           // Ignore TransactionCanceledException (ConditionalCheckFailed):
           // another concurrent worker already reclaimed or settled this lease.
           if (!isConditionalTransactionCancel(err)) throw err;
         }
       }
       ```
     - Retry Step 2 once (bounded retry = `1`) if `reclaimedCount > 0` (or if any candidate raced a concurrent release).
  4. **Fallback Model Evaluation (`ACTIVE` Near-Cap or `THROTTLED` Mode):**
     - Read current `TENANT#{id}` / `CAP#{period}` item (`GetItem`, consistent read). If missing and `seedCap == 0`, return `404 TENANT_CAP_NOT_FOUND`.
     - If `status === "FROZEN"`, proceed directly to Step 5 (`429 TENANT_FROZEN`).
     - Resolve `fallbackModel` (`tenantCap.fallbackModel ?? seedFallback ?? rateCard[model]?.fallbackModel`).
     - When `fallbackModel` is present and (`status === "THROTTLED"` or `fallbackEstMicroUsd < primaryEstMicroUsd`) and `(spent + reserved + fallbackEstMicroUsd) <= hardCapMicroUsd`: execute a `TransactWriteItems` permitting `#status IN (:active, :throttled)` with `approvedModel = fallbackModel` and `estMicroUsd = fallbackEstMicroUsd`, returning `200 { reservationId, approvedModel, downgraded: true, estMicroUsd: fallbackEstMicroUsd, expiresAt }`.
  5. **Deny & Cooldown-Gated EventBridge Alert:**
     - *Builder Call — Alert-Storm Cooldown (`BREACH_ALERT_COOLDOWN_SECONDS`, default `300`s):* To prevent a runaway agent retry loop (50+ req/sec) from flooding EventBridge → SNS/Slack/PagerDuty with thousands of duplicate alerts, attempt a conditional `UpdateItem` on `TENANT#{id} / CAP#{period}` (`ConditionExpression: "attribute_exists(PK) AND (attribute_not_exists(lastBreachAlertEpoch) OR lastBreachAlertEpoch <= :cutoff)"`, `SET lastBreachAlertEpoch = :nowEpoch`). Only the request that wins the cooldown window emits `BudgetBreached` (`Source: "compositelogic.spendgate"`, `DetailType: "BudgetBreached"`). *(EventBridge or cooldown-update errors are logged and never block returning `429`.)*
     - Return `HTTP 429` with `{ error: status === "FROZEN" ? "TENANT_FROZEN" : "BUDGET_EXCEEDED", tenantId, period, hardCapMicroUsd, spentMicroUsd, reservedMicroUsd, requestedMicroUsd: primaryEstMicroUsd }`.

#### Flow 2: `POST /v1/settle`
- **Request Body (Zod-validated):**
  ```json
  {
    "reservationId": "res_01J...",
    "inputTokens": 1420,
    "outputTokens": 890,
    "actualMicroUsd": 17610,
    "outcome": "COMPLETED"
  }
  ```
  *(`outcome` defaults to `"COMPLETED"`. Setting `outcome: "CANCELLED"` forces `actualMicroUsd = 0`.)*
- **Execution Sequence:**
  1. `GetItem` `RES#{reservationId}` / `META` (consistent read). If missing, return `404 RESERVATION_NOT_FOUND`.
  2. **Idempotency:** If `status === "SETTLED" || status === "CANCELLED"`, return `200` with `{ reservationId, status, actualMicroUsd: existing.actualMicroUsd, idempotent: true }`.
  3. Compute `actualMicroUsd` (`0` when `CANCELLED`, explicit `actualMicroUsd` if supplied, else ceiling rate-card cost using `res.approvedModel`).
  4. **If `res.status === "OPEN"`:**
     - `TransactWriteItems`:
       1. `Update` `RES#{id}` (`Condition: #status = :open`, `SET #status = :nextStatus, actualMicroUsd = :actual, settledAt = :now REMOVE GSI1PK, GSI1SK`).
       2. `Update` `TENANT#{tenantId} / CAP#{res.period}` (`Condition: reservedMicroUsd >= :est`, `SET reservedMicroUsd = reservedMicroUsd - :est, spentMicroUsd = spentMicroUsd + :actual, updatedAt = :now`).
       3. `Put` `LEDGER#{YYYY-MM-DD} / TX#{nowIso}#{reservationId}` (`Condition: attribute_not_exists(PK)`).
  5. **If `res.status === "EXPIRED"` (late settlement after 15-min lease was already reclaimed):**
     - `TransactWriteItems`:
       1. `Update` `RES#{id}` (`Condition: #status = :expired`, `SET #status = :nextStatus, actualMicroUsd = :actual, settledAt = :now`).
       2. `Update` `TENANT#{tenantId} / CAP#{res.period}` (`SET spentMicroUsd = spentMicroUsd + :actual, updatedAt = :now` — does **not** subtract `:est` again!).
       3. `Put` `LEDGER#{YYYY-MM-DD} / TX#{nowIso}#{reservationId}`.
  6. If `ConditionalCheckFailed` occurs due to a concurrent reclaim/settle race between Step 1 and Step 4, re-read once and re-execute Step 2/5 cleanly.

#### Flow 3: `GET /v1/tenants/{tenantId}/status` & `GET /health`
- `GET /health`: Returns `200 { ok: true, service: "spendgate", version: "0.1.0" }`.
- `GET /v1/tenants/{tenantId}/status?period=YYYY-MM`: Performs a single `GetItem` on `TENANT#{tenantId} / CAP#{period}` (zero `Scan`) and returns `{ tenantId, period, hardCapMicroUsd, spentMicroUsd, reservedMicroUsd, remainingMicroUsd, status, fallbackModel }` so both `npx spendgate status` and internal dashboards can inspect utilization cleanly over HTTP or direct DynamoDB read.

### 5.4 `@spendgate/sdk` Ergonomics & Failure Safety
- `SpendGateClient`: zero AWS SDK runtime dependency (uses native Node 22 / standard `fetch`, optional custom `headers` or SigV4 signer hook, configurable `timeoutMs` defaulting to `3000ms`).
- `gate.withCap({ tenantId, model, maxTokens, estimatedInputTokens }, async (lease) => { ... })`:
  1. Calls `POST /v1/reserve`. Throws typed `SpendGateDeniedError` on `429` before `fn` ever runs.
  2. Executes `fn({ reservationId, approvedModel, downgraded, estMicroUsd })`.
  3. If `fn` succeeds, calls `POST /v1/settle` with `{ reservationId, inputTokens, outputTokens, actualMicroUsd, outcome: "COMPLETED" }` and returns `{ output, receipt }`.
  4. If `fn` throws before returning token usage, calls `POST /v1/settle` with `{ reservationId, outcome: "CANCELLED" }` inside `catch` (best-effort, never masking the original error) so failed upstream LLM calls release their reserved budget immediately instead of holding it for 15 minutes.

### 5.5 `spendgate` CLI (`packages/cli`)
- **`spendgate init [--dir .]`**: Writes `spendgate.config.json` (default model rate card + USD budget presets) and `spendgate.auto.tfvars.json` (`environment`, `default_hard_cap_usd`, `alert_webhook_sns_arn`).
- **`spendgate audit [--region us-east-1]`**: Read-only AWS FinOps check using AWS SDK v3 (`@aws-sdk/client-wafv2`, `@aws-sdk/client-ec2`):
  - Flags AWS WAFv2 WebACLs attached to Amplify/CloudFront or Regional ALBs and estimates fixed monthly WebACL + rule + Amplify surcharge burn (`~$24.75+/mo` per redundant WebACL).
  - Flags provisioned NAT Gateways (`~$32.85/mo` fixed hourly floor each before data processing fees) that `spendgate`'s VPC-free / DynamoDB Gateway Endpoint design avoids.
  - Outputs human-readable summary table or `--json` for CI.
- **`spendgate status --tenant <id> [--period YYYY-MM] [--endpoint <url> | --table <name>]`**: Reads live tenant budget utilization via HTTP endpoint or direct DynamoDB `GetItem`.

### 5.6 Terraform Module (`infra/terraform/`)
- *Builder Call — Provider Version Range:* Allow `hashicorp/aws >= 5.0, < 7.0` so customers on either AWS Provider v5 or v6 can adopt the module without lockfile conflicts.
- *Builder Call — HTTP API Auth Mode:* Expose `var.api_auth_mode` (`"NONE"` or `"AWS_IAM"`, defaulting to `"AWS_IAM"` for zero-secret production security, with `"NONE"` or optional `var.api_shared_key` header verification in Lambda for local/dev quick starts). Note in `README.md` Quick Start `-var="api_auth_mode=NONE"` (or `api_shared_key`) for local `fetch` testing vs. `"AWS_IAM"` inside AWS.
- Least-privilege Lambda IAM policy allows **only**:
  - `dynamodb:GetItem`, `dynamodb:PutItem`, `dynamodb:UpdateItem`, `dynamodb:TransactWriteItems` on `aws_dynamodb_table.cap_table.arn`
  - `dynamodb:Query` on `${aws_dynamodb_table.cap_table.arn}/index/GSI1` (explicitly **zero** `dynamodb:Scan` permission!)
  - `events:PutEvents` on `aws_cloudwatch_event_bus.cap_bus.arn`
  - Scoped `logs:CreateLogStream` + `logs:PutLogEvents` on its 14-day CloudWatch Log Group ARN.

---

## 6. What Is Left to the Builder

- Exact December 2026 default rate-card pricing numbers in `packages/core/src/domain/rate-card.ts` (must cover flagship + fast-fallback pairs across OpenAI, Anthropic, Bedrock, and Gemini, and remain 100% overridable via `RATE_CARD_JSON` env var).
- CLI flag parsing implementation (`node:util` `parseArgs` from Node 22 standard library to minimize third-party CLI supply-chain dependencies).
- Local unit/integration test fakes (`InMemoryBudgetRepository` exercising atomic reserve, lazy reclaim, fallback downgrade, idempotent settle, and late expired settle, plus mocked AWS SDK unit tests for `DynamoBudgetRepository`, `EventBridgeBus`, and `spendgate audit`).
