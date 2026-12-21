# MeterHold v0.4.0 — Core Ledger Hardening, Canonical Rate Card, OpenAPI & Offline Margin Autopsy Design

- **Date:** 2026-12-21
- **Status:** Principal-Reviewed & Locked (Milestone 1 of 2; paired with `2026-12-21-meterhold-v0.5.0-python-sdk-and-tranche-design.md`)
- **Target Version:** `0.4.0`
- **Repositories:** `meterhold/meterhold` and `meterhold/terraform-aws-meterhold`
- **License:** `MIT`

---

## 1. Intent and Scope Boundary

`v0.4.0` hardens MeterHold's core financial ledger, long-context pricing accuracy, `THROTTLED` terminal-tier admission, HTTP/SigV4 security contract, AWS repository modularity, and Terraform streaming hooks—and ships the zero-network **`npx meterhold replay` CFO Gross-Margin Autopsy CLI** for constant-memory offline evaluation on real production logs.

Polyglot Python SDK packaging (`packages/python`), provider wrappers, and client-side `RunTranche` sub-leasing are split into Milestone 2 (`v0.5.0`, `docs/specs/2026-12-21-meterhold-v0.5.0-python-sdk-and-tranche-design.md`) so the core HTTP, ledger, and DynamoDB Streams contracts stabilize first without requiring `v0.5.0` to alter DynamoDB schemas.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
1. **Total-Input & Output Long-Context Pricing Parity, `THROTTLED` Terminal-Tier Fix & Single-Sourced Rate Card:** Evaluate long-context thresholds against *total* prompt context (`input + cacheRead + cacheWrite`), support `longContextOutputMultiplierBps` alongside `longContextInputMultiplierBps`, apply `scaleLongContext` identically across `reserve` and `settle` (`actualOf`), allow `THROTTLED` tenants to execute terminal fast models (models with no distinct `fallbackModel`) and `kind: "action"` holds while returning `tenantStatus` on `ReserveSuccess`, and compile default rate cards from one canonical `spec/default-rate-card.json` via `scripts/sync-rate-cards.mjs`.
2. **GAAP `costCategory` Attribution & 100% Spend Reconciliation:** Support optional `costCategory` (`"COGS" | "R_AND_D" | "EVAL"`) on reserves, ledger items, and settlement receipts (including idempotent `/v1/settle` retries), while tracking `unclassifiedSpentMicroUsd` when omitted so `cogs + rnd + eval + unclassified === spentMicroUsd` always reconciles across `/status` and CLI `meterhold status` (including `--sigv4` IAM endpoint support with URL region auto-inference).
3. **Collision-Free Reservation `leaseTtlSeconds` (`60..900s`), Late-Settlement Marker & Ledger `receiptSummary`:** Allow per-reserve hold expiry (`60..900` seconds, default `900`) mapped cleanly to `reservationLeaseTtlSeconds` on `ReserveRequest` so it never collides with `planDedupe`'s action-dedupe `leaseTtlSeconds` (`1..3600s`, default `90`), tag late settlements on reclaimed (`EXPIRED`) reservations with `settledAfterExpiry: true`, and persist bounded `receiptSummary` (`<= 4,096` bytes) on `LedgerRecord` so DynamoDB Streams consumers receive rich settlement metadata.
4. **Opt-In W3C `baggage` Security Boundary, Full SigV4 Payload-Hash Signing & `openapi.yaml`:** Always require `body.tenantId`, reject any mismatch between `baggage` headers and explicit JSON body fields (`400 VALIDATION_ERROR`), gate hydrating omitted `rootRunId` / `maxRootRunMicroUsd` behind explicit `TRUST_BAGGAGE_HEADERS=true` (default `false`; also supported via `--trust-baggage` in `meterhold dev`), always inject & sign `x-amz-content-sha256` with normalized RFC 3986 paths in `@meterhold/aws` SigV4 + auto-infer `"lambda"` vs. `"execute-api"`, and publish a contract-tested `openapi.yaml`.
5. **Modular `@meterhold/aws` Split & Terraform `enable_ledger_stream` Sync:** Decompose `packages/aws/src/dynamo-budget-repo.ts` (1,525 lines) into focused `packages/aws/src/repo/*` sub-modules, add opt-in `enable_ledger_stream` (`default = false`) and `trust_baggage_headers` (`default = false`) to Terraform, sync `meterhold/terraform-aws-meterhold`, and add CI drift gates (`check:rate-cards`, `gen:llms`, and `check:terraform-sync`).
6. **Constant-Memory CFO-Grade `npx meterhold replay` CLI:** Stream multi-GB Normalized, LiteLLM, or AWS Bedrock JSONL/CSV logs via `node:readline` with `O(activeTenantMonths + active24hRuns)` memory eviction (zero `db.ledger` / settled-reservation accumulation) and zero network calls.

### Non-Goals
- Python SDK (`packages/python`), LLM client wrappers, and `RunTranche` sub-leasing (Milestone 2 `v0.5.0`).
- Cross-month non-resetting prepaid credit wallets, FIFO grant expirations, Stripe Billing workers, or FinOps web UI.

### Anti-Goals
- Any runtime dependency in `@meterhold/sdk` (`"dependencies": {}` mandatory) or runtime `node:fs` access inside `@meterhold/core` / `@meterhold/sdk`.
- Colliding top-level `leaseTtlSeconds` with `idempotency.leaseTtlSeconds` on `ReserveRequest`.
- Introducing a `"SETTLED_LATE"` reservation status enum, or emitting unused `ExpressionAttributeNames` / `ExpressionAttributeValues` on `CANCELLED` / `0`-spend DynamoDB settlements.
- Hydrating `tenantId` from `baggage`, or trusting `baggage` root-cap headers when `TRUST_BAGGAGE_HEADERS` is `false`.
- Retaining settled reservations or `LedgerRecord[]` rows in `MemoryDb` during `meterhold replay`, or making any network call during `meterhold replay`.
- Any `dynamodb:Scan` call or IAM permission.

---

## 3. Hard Constraints

- Node.js `>=22`, TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, zero `any`, ESM exports, `@meterhold/core` pure domain (`no-restricted-imports` enforced).
- Bump all 5 workspace `package.json` versions (`@meterhold/core`, `@meterhold/aws`, `@meterhold/sdk`, `meterhold`, `@meterhold/lambda-api`), `SERVICE_VERSION` in `packages/lambda-api/src/handler.ts`, MCP `serverInfo.version` in `packages/cli/src/mcp.ts`, and `meterhold dev` health version in `packages/cli/src/commands/dev.ts` to `"0.4.0"`.
- Preserve 100% compatibility with existing `v0.3.1` request payloads, idempotency `requestFingerprint` values (when new optional fields are omitted), `dynamo-local.test.ts` real DynamoDB expression parsing, and `meterhold.auto.tfvars.json`.

---

## 4. Detailed Technical Specifications

### 4.1 Canonical Rate Card, Total-Input/Output Long-Context Scaling & `THROTTLED` Terminal-Tier Fix

1. **Canonical Artifact & Build-Time Codegen (`spec/default-rate-card.json` & `scripts/sync-rate-cards.mjs`):**
   - Create `spec/default-rate-card.json` (`asOf: "2026-12-21"`, `models` map of all 11 default models).
   - Set `longContextThresholdTokens: 200000`, `longContextInputMultiplierBps: 20000` (`2.0x`), and `longContextOutputMultiplierBps: 15000` (`1.5x`) on `claude-opus-4-5`, `claude-sonnet-4-5`, `anthropic.claude-sonnet-4-5`, and `gemini-3-pro`.
   - `scripts/sync-rate-cards.mjs` validates schema & integer cache-division invariants and generates `packages/core/src/domain/default-rate-card.generated.ts` exporting `RATE_CARD_AS_OF` and `DEFAULT_RATE_CARD`. `--check` exits `1` on drift.
2. **Total-Context Scaling Math (`@meterhold/core`):**
   - Add optional `longContextOutputMultiplierBps: z.number().int().positive().optional()` to `RateCardEntrySchema` and `RateCardEntry`.
   - Export `totalContextInputTokens(tokens: Pick<TokenCounts, "input" | "cacheRead" | "cacheWrite">): number` returning `tokens.input + tokens.cacheRead + tokens.cacheWrite`.
   - `scaleLongContext(entry: RateCardEntry, totalInputTokens: number): RateCardEntry`:
     - Returns `entry` unchanged when `entry.longContextThresholdTokens === undefined || totalInputTokens <= entry.longContextThresholdTokens`.
     - Ceiling-scales `inputMicroUsdPer1M`, `cacheReadMicroUsdPer1M`, and `cacheWriteMicroUsdPer1M` by `longContextInputMultiplierBps` (when defined and `!== 10_000`) via `Number((BigInt(rate) * BigInt(bps) + 9_999n) / 10_000n)`.
     - Ceiling-scales `outputMicroUsdPer1M` and `reasoningMicroUsdPer1M` by `longContextOutputMultiplierBps` (when defined and `!== 10_000`) via the same formula.
   - Pass `totalContextInputTokens(...)` into `scaleLongContext` across every pricing path: `quotePrimary`, `quoteModel`, `savingsOf`, and `actualOf` in `@meterhold/core`; `quotePrimary`, `quoteModel`, `preventedOf`, and `actualOf` in `@meterhold/aws`; and `simulateHold` in `packages/cli/src/operator.ts` (accepting optional `cacheReadTokens` and `cacheWriteTokens`).
3. **`THROTTLED` Terminal-Tier & Action Admission + `tenantStatus` on `ReserveSuccess`:**
   - When a tenant's `CapRecord.status === "THROTTLED"`:
     - If `suggestRescue(cap, seed, card, prepared.model)` resolves a distinct cheaper fallback model (`fallback !== prepared.model`), primary admission stays blocked (`allowThrottled = false`) so reservation automatically downgrades to `fallbackModel` (`downgraded: true`).
     - If no distinct fallback model exists (the caller already requested a terminal fast model such as `claude-haiku-4-5` / `gpt-5.2-mini`, or `kind === "action"`), primary admission sets `allowThrottled = true` so `THROTTLED` permits fast-tier and action/tranche holds within remaining `headroomMicroUsd` (never admitting `FROZEN`).
   - Include optional `tenantStatus?: "ACTIVE" | "THROTTLED"` on `ReserveSuccess`, HTTP `POST /v1/reserve` `200` JSON response, and `@meterhold/sdk` `ReserveResponse` so downstream clients (`v0.5.0` `RunTranche`) observe `THROTTLED` state immediately.

### 4.2 GAAP `costCategory` Attribution & 100% Spend Reconciliation

1. **Types, Schemas & Idempotent Receipt Parity (`@meterhold/core`, `@meterhold/aws`, `@meterhold/sdk`):**
   - Export `CostCategorySchema = z.enum(["COGS", "R_AND_D", "EVAL"])` and `type CostCategory = "COGS" | "R_AND_D" | "EVAL"`.
   - Add optional `costCategory: CostCategorySchema.optional()` to `ReserveRequestSchema` (and `costCategory?: CostCategory` to `@meterhold/sdk` `ReserveBody` & `SettlementReceipt`).
   - Include `costCategory` in `FingerprintInput` / `canonicalFingerprintPayload` **only when `input.costCategory !== undefined`**.
   - Persist `costCategory` (when defined) on `ReservationRecord` (and DynamoDB `RESERVATION` item), `LedgerRecord` (and DynamoDB `LEDGER` item), and `SettlementReceipt` (including idempotent `/v1/settle` replay via `receiptOf` and `receiptFrom`).
2. **100% Reconciling Spend Counters on `CapRecord` & `TenantStatusBody`:**
   - Optional counters on `CapRecord` and `TenantStatusBody`: `cogsSpentMicroUsd`, `rndSpentMicroUsd`, `evalSpentMicroUsd`, `unclassifiedSpentMicroUsd`.
   - Bucket mapping helper `costBucketAttr(costCategory?: CostCategory)`: `"COGS" -> "cogsSpentMicroUsd"`, `"R_AND_D" -> "rndSpentMicroUsd"`, `"EVAL" -> "evalSpentMicroUsd"`, `undefined -> "unclassifiedSpentMicroUsd"`.
   - **Strict DynamoDB Expression Rule:** Only when `request.outcome === "COMPLETED" && actual > 0`, append `, #costBucket = if_not_exists(#costBucket, :zeroCost) + :actual` (with `ExpressionAttributeNames["#costBucket"]` and `ExpressionAttributeValues[":zeroCost"] = 0`) to `capUpdate` in `settleTransact` (both `OPEN` and `EXPIRED` branches). When `actual === 0` or `outcome !== "COMPLETED"`, omit the clause, attribute name, and `:zeroCost` value completely so DynamoDB never rejects unused expression attributes.
   - `readStatus`, `DynamoBudgetRepository.getStatus`, and `packages/cli/src/commands/status.ts` (`normalizeStatus` and `statusFromItem`) preserve `cogsSpentMicroUsd`, `rndSpentMicroUsd`, `evalSpentMicroUsd`, `unclassifiedSpentMicroUsd`, `blockedBurstMicroUsd`, and `deniedRequestsCount` whenever present.
3. **CLI `meterhold status --sigv4` & Region Auto-Inference Fix (`packages/cli`):**
   - Remove the hardcoded `default: "us-east-1"` from `parseArgs` `options.region` in `packages/cli/src/index.ts` (apply `values.region ?? process.env.AWS_REGION ?? "us-east-1"` inside table/mcp/audit commands instead) so `status --endpoint <url> --sigv4` allows `createSigV4Fetch` to auto-infer `<region>` from `*.lambda-url.<region>.on.aws` or `*.execute-api.<region>.amazonaws.com` when `--region` is not explicitly passed.

### 4.3 Collision-Free Reservation `leaseTtlSeconds` (`60..900s`), Late-Settlement Marker & Ledger `receiptSummary`

1. **Collision-Free Schema Transform (`@meterhold/core`):**
   - Export `MIN_RESERVATION_LEASE_TTL_SECONDS = 60`, `MAX_RESERVATION_LEASE_TTL_SECONDS = 900`, `DEFAULT_RESERVATION_LEASE_TTL_SECONDS = 900`.
   - Accept optional top-level wire field `leaseTtlSeconds: z.number().int().min(60).max(900).optional()` on `ReserveRequestSchema` (and `@meterhold/sdk` `ReserveBody`).
   - **Critical Collision Prevention:** Inside `ReserveRequestSchema.transform`, map top-level `val.leaseTtlSeconds` to **`reservationLeaseTtlSeconds`** on the output `ReserveRequest` type (`...(val.leaseTtlSeconds === undefined ? {} : { reservationLeaseTtlSeconds: val.leaseTtlSeconds })`), leaving `prepared.leaseTtlSeconds` untouched for `planDedupe`'s action-dedupe lock (`1..3600s`, default `90s`).
   - Include `leaseTtlSeconds: prepared.reservationLeaseTtlSeconds` in `FingerprintInput` only when `prepared.reservationLeaseTtlSeconds !== undefined`.
   - Compute reservation hold expiry as `expiresAtEpoch = nowEpoch + (prepared.reservationLeaseTtlSeconds ?? 900)` in `state-machine.ts` and DynamoDB `reservationItem`.
2. **Late-Settlement Marker (`settledAfterExpiry`) & Overage Regression Coverage:**
   - Keep `ReservationStatus` unchanged (`"OPEN" | "SETTLED" | "CANCELLED" | "EXPIRED"`).
   - When settling a reservation whose prior status was `"EXPIRED"`, set `settledAfterExpiry: true` on `ReservationRecord` (and DynamoDB `RESERVATION` item via `SET ..., settledAfterExpiry = :true`), `LedgerRecord` (and DynamoDB `LEDGER` item), and `SettlementReceipt` (including idempotent retry hydration in `receiptOf` / `receiptFrom`).
   - Add explicit tests in `core` and `aws` (including `dynamo-local.test.ts`) covering `EXPIRED -> SETTLED` late settlement and `OPEN` overage settlement (`actualMicroUsd > estMicroUsd`).
3. **Bounded `receiptSummary` Persistence on `LedgerRecord` & `ReservationRecord`:**
   - Whenever `request.receiptSummary !== undefined` on `POST /v1/settle`, apply `const summary = boundReceiptSummary(request.receiptSummary)` (`<= 4,096` UTF-8 bytes) and persist `receiptSummary: summary` on `LedgerRecord` (and `ReservationRecord` / DynamoDB `LEDGER` & `RESERVATION` items) even when `dedupeKey` is absent, enabling downstream DynamoDB Streams consumers (and `v0.5.0` `RunTranche` summaries) to read settlement breakdowns directly from `LEDGER` stream records.

### 4.4 Opt-In W3C `baggage` Security Boundary, Full SigV4 Payload Signing & `openapi.yaml`

1. **W3C `baggage` Validation & Opt-In Hydration (`@meterhold/core`, `@meterhold/lambda-api`, `meterhold dev`):**
   - Export `parseMeterHoldBaggageStrict` and `resolveReserveBaggage(body: unknown, headerValue: string | undefined, options: { trustBaggageHeaders: boolean })` from `@meterhold/core` (in `packages/core/src/domain/baggage.ts`), and update `@meterhold/sdk`'s zero-dep `parseMeterHoldBaggage` to strip `;...` member properties and split on the first `=` safely without throwing on malformed percent sequences.
   - Rules in `resolveReserveBaggage`:
     - Parse comma-separated members, strip `;property` metadata per member, split on first `=`, ignore non-`meterhold-*` keys (OpenTelemetry trace/vendor keys pass through untouched), and return `{ ok: false, issue }` on invalid URI encoding in `meterhold-*` values or non-integer / negative `meterhold-root-cap`.
     - **Never hydrate `tenantId`:** `body.tenantId` is always required in JSON.
     - **Always reject conflicts (`400 VALIDATION_ERROR`):** Regardless of `trustBaggageHeaders`, if `body` is a JSON object and `baggage` contains `meterhold-tenant`, `meterhold-root-run`, or `meterhold-root-cap` that differs from an explicit non-undefined `body.tenantId`, `body.rootRunId`, or `body.maxRootRunMicroUsd`, return `{ ok: false, issue }`.
     - **Opt-in hydration (`trustBaggageHeaders === true` only):** When `trustBaggageHeaders === true` and *both* `body.rootRunId` and `body.maxRootRunMicroUsd` are `undefined`: if `baggage` provides *both* `meterhold-root-run` and `meterhold-root-cap`, hydrate both onto a shallow clone of `body`; if `baggage` provides only one of the pair without the other, return `{ ok: false, issue: "baggage root run requires both meterhold-root-run and meterhold-root-cap" }`. When `trustBaggageHeaders === false` (default), omitted root fields are never hydrated from `baggage`.
   - Wire into `packages/lambda-api/src/handler.ts` strictly after `sharedKeysMatch` auth, `packages/lambda-api/src/index.ts` (`TRUST_BAGGAGE_HEADERS === "true"`), `packages/cli/src/commands/dev.ts` (`--trust-baggage` CLI flag / `trustBaggageHeaders` option on `startDevServer`), and Terraform (`variable "trust_baggage_headers" { type = bool; default = false }` -> `TRUST_BAGGAGE_HEADERS` env var).
2. **SigV4 Content-SHA256 Header, Path Normalization & Target Auto-Inference (`@meterhold/aws`):**
   - Update `signAwsRequest` in `packages/aws/src/sigv4.ts`:
     - Compute `const bodyHash = sha256Hex(input.body)` and set `headers["x-amz-content-sha256"] ??= bodyHash` **before** sorting `SignedHeaders` so Lambda Function URLs accept POST payloads natively without external header wrappers (and clean up the manual `x-amz-content-sha256` wrapper in `scripts/smoke-live.mjs`).
     - Normalize `canonicalPath` segments via `encodeRfc3986(safeDecodeURIComponent(segment))` so pre-encoded URL characters (`%20`, `%2D`) are single-encoded deterministically per RFC 3986 across Node `URL` and Python `urlsplit`.
   - Export `inferAwsEndpointTarget(url: URL): { service: "lambda" | "execute-api"; region?: string }` from `packages/aws/src/sigv4-fetch.ts` (and `@meterhold/aws`) and use it in `createSigV4Fetch` whenever `options.service` or `options.region` is omitted.
3. **OpenAPI 3.1 Contract (`openapi.yaml`):**
   - Root `openapi.yaml` covering `/health`, `/v1/tenants/{tenantId}/status`, `/v1/reserve`, and `/v1/settle` with all new `v0.4.0` fields (`tenantStatus`, `costCategory`, `leaseTtlSeconds`, `settledAfterExpiry`, `receiptSummary`, reconciling category spend counters, and `baggage` header semantics), pinned by `packages/lambda-api/test/openapi-contract.test.ts`.

### 4.5 Modular `@meterhold/aws` Split, Terraform `enable_ledger_stream` & CI Drift Gates

1. **`packages/aws/src/repo/` Decomposition:**
   - Split `packages/aws/src/dynamo-budget-repo.ts` into `repo/{types,clauses,warn-cache,reclaim,dedupe}.ts` + `< 450`-line `dynamo-budget-repo.ts` facade with 100% `@meterhold/aws` export and `dynamo-local.test.ts` parity.
2. **Terraform Stream Variable & Companion Repo Sync:**
   - Add `enable_ledger_stream` (`bool`, default `false`) and `trust_baggage_headers` (`bool`, default `false`) to `infra/terraform/variables.tf`, configure `stream_enabled` / `stream_view_type` in `dynamodb.tf`, expose `output "table_stream_arn"` in `outputs.tf`, sync `C:\Repos\terraform-aws-meterhold`, and add `scripts/check-terraform-sync.mjs`.
3. **CI Gates (`.github/workflows/ci.yml`):**
   - Add steps running `node scripts/sync-rate-cards.mjs --check`, `node scripts/check-terraform-sync.mjs`, and `pnpm run gen:llms && git diff --exit-code llms-full.txt`.

### 4.6 Constant-Memory CFO-Grade `npx meterhold replay` CLI

- **CLI Usage:**
  `meterhold replay <file> [--unit-revenue-usd <number>] [--seat-usd <number>] [--revenue-map <csv>] [--cap-usd <number>] [--fallback <model>] [--soft-warn-pct <number>] [--json]`
- **Constant-Memory Streaming Execution (`packages/cli/src/commands/replay.ts`):**
  - Streams `.jsonl` and `.csv` line-by-line via `node:readline` over `node:fs.createReadStream` (`.json` array files capped at `64 MB`).
  - **Strict Heap Bound (`O(activeTenantMonths + active24hRuns)`):** After each simulated record settles in `MemoryDb`, immediately call `db.reservations.delete(reservationId)` and set `db.ledger.length = 0`, and prune `db.runs` entries whose `ttl <= simulatedNowEpoch` every `10,000` records so multi-GB (`10M+` line) exports never accumulate per-request objects in RAM.
  - Supports Normalized JSONL/JSON/CSV, LiteLLM SpendLogs (with fallback rate-ratio or `0.25x` conservative floor on spend-only unknown models, incrementing `unmappedSpendRecords`), and AWS Bedrock Model Invocation Logs.
  - Tracks `outOfOrderTimestamps` when `YYYY-MM` regresses, sets `loopObservability: "observed" | "not_observable"`, transitions `(tenantId, YYYY-MM)` `CapRecord.status` to `"THROTTLED"` upon `BudgetThresholdReached` (`--soft-warn-pct`), and reconciles `cogs + rnd + eval + unclassified === totalMicroUsd` (evaluating gross margin against `cogsMicroUsd + unclassifiedMicroUsd` vs. `revenueMap.get(tenantId) ?? unitRevenueUsd`).
- **Deterministic `--json` `ReplayReport` Contract:**
  ```ts
  export interface ReplayReport {
    totalRecords: number;
    skippedLines: number;
    outOfOrderTimestamps: number;
    unmappedSpendRecords: number;
    loopObservability: "observed" | "not_observable";
    config: {
      unitRevenueMicroUsd: number;
      capMicroUsd: number;
      softWarnPct: number;
      fallbackModel: string | null;
    };
    baseline: {
      totalMicroUsd: number;
      cogsMicroUsd: number;
      rndMicroUsd: number;
      evalMicroUsd: number;
      unclassifiedMicroUsd: number;
      activeTenantMonths: number;
      negativeMarginTenantMonths: number;
      grossMarginPct: number | null;
    };
    projected: {
      protectedCogsMicroUsd: number;
      recoverableMarginMicroUsd: number;
      grossMarginPct: number | null;
      downgradedCalls: number;
      salvagedLoops: number;
      suppressedRetryCalls: number;
      monthlyCapDenials: number;
    };
    longContextCliffs: {
      calls: number;
      baselineMicroUsd: number;
    };
    loops: {
      observability: "observed" | "not_observable";
      clustersDetected: number;
    };
    topNegativeMarginTenantMonths: Array<{
      tenantId: string;
      period: string;
      revenueMicroUsd: number;
      baselineCogsMicroUsd: number;
      projectedCogsMicroUsd: number;
      baselineMarginPct: number | null;
      projectedMarginPct: number | null;
    }>;
    disclaimer: string;
  }
  ```
- Pinned by a test stubbing `globalThis.fetch` to throw so zero network calls can ever occur.

---

## 5. What Is Left to the Builder

- Internal helper decomposition inside `packages/aws/src/repo/*` and `packages/cli/src/commands/replay.ts`, provided public exports and `ReplayReport` match Section 4.
- Human terminal table layout in `meterhold replay`.
