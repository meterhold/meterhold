# MeterHold v0.4.0 Core Hardening & Offline Replay Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Harden MeterHold's `v0.4.0` financial ledger (total-context `>200K` input/output pricing, `THROTTLED` terminal-tier admission, reconciling GAAP `costCategory`, collision-free `leaseTtlSeconds`, opt-in W3C `baggage`, full SigV4 `x-amz-content-sha256` signing, modular `@meterhold/aws` repo split, OpenAPI 3.1 contract, and Terraform stream hooks) and ship the constant-memory offline `npx meterhold replay` CFO Gross-Margin Autopsy CLI.

**Architecture:** One canonical `spec/default-rate-card.json` compiles static TypeScript rate cards into `@meterhold/core` with zero runtime `node:fs` reads. `@meterhold/core` owns pure state-machine math and W3C `baggage` validation; `@meterhold/aws` decomposes its 1,525-line DynamoDB adapter into `packages/aws/src/repo/*` modules with identical `TransactWriteItems` invariants; `@meterhold/lambda-api` enforces post-auth `baggage` validation pinned to root `openapi.yaml`; and `packages/cli` streams multi-GB Normalized, LiteLLM, and Bedrock JSONL/CSV logs through `InMemoryBudgetRepository` primitives with per-record reservation/ledger eviction.

**Tech Stack:** TypeScript 5 (`strict: true`, `noUncheckedIndexedAccess: true`, ESM), Node.js 22+, Zod 3, AWS SDK v3 (`@aws-sdk/lib-dynamodb`), Vitest 3, Terraform `>= 1.7`.

**Spec:** `docs/specs/2026-12-21-meterhold-v0.4.0-core-hardening-and-replay-design.md`

## Global Constraints

- Node.js `>=22`, TypeScript `strict: true`, `noUncheckedIndexedAccess: true`, zero `any`, zero `@ts-ignore`.
- `@meterhold/core` MUST remain pure domain TypeScript (`no-restricted-imports` bans `@aws-sdk/*`, `node:http`, `node:https`, `undici`, `fetch`, and runtime `node:fs`).
- `@meterhold/sdk` MUST retain `"dependencies": {}` (`packages/sdk/test/no-aws-dep.test.ts`).
- Zero `dynamodb:Scan` anywhere in runtime code, CLI `replay`, tests, or IAM policies.
- Preserve `v0.3.1` `requestFingerprint` values byte-for-byte whenever new optional fields (`costCategory`, `leaseTtlSeconds`) are omitted.
- Bump all 5 workspace `package.json` versions, `SERVICE_VERSION` (`packages/lambda-api/src/handler.ts`), MCP `serverInfo.version` (`packages/cli/src/mcp.ts`), and `meterhold dev` health version (`packages/cli/src/commands/dev.ts`) to `"0.4.0"`.

## Review Focus

1. **Cached-prompt `>200K` cliff bypass & settle mismatch:** A request with `estimatedInputTokens: 30_000` and `cacheReadTokens: 180_000` (`total = 210_000 > 200_000`) must trigger both `longContextInputMultiplierBps` (`2.0x` on input, cacheRead, cacheWrite) and `longContextOutputMultiplierBps` (`1.5x` on output and reasoning) identically during `reserve` AND `settle` (pinned in Task 1).
2. **Top-level `leaseTtlSeconds` vs. action-dedupe `idempotency.leaseTtlSeconds` collision:** Passing top-level `leaseTtlSeconds: 120` alongside `idempotency: { mode: "step", stepKey: "s1", leaseTtlSeconds: 15 }` on `kind: "action"` must expire the financial reservation at `nowEpoch + 120` while keeping the action-dedupe lock at `nowEpoch + 15` (pinned in Task 2).
3. **Untrusted / malformed W3C `baggage` injection:** Sending `baggage: meterhold-tenant=victim;p=1,meterhold-root-run=r1,meterhold-root-cap=50000` against `body.tenantId = "attacker"` (or malformed `%ZZ` percent-encoding) must reject with `400 VALIDATION_ERROR` even when `trustBaggageHeaders` is `false`, and omitted root fields must NOT hydrate when `trustBaggageHeaders` is `false` (pinned in Task 2 and Task 4).
4. **DynamoDB `CANCELLED` (`actual === 0`) unused expression attributes & idempotent `/v1/settle` receipt drift:** Settling with `outcome: "CANCELLED"` must omit `#costBucket` and `:zeroCost` from DynamoDB `ExpressionAttributeNames`/`Values`, and retrying an already-settled late/categorized reservation must return identical `costCategory` and `settledAfterExpiry: true` on the idempotent receipt (pinned in Task 3).
5. **Multi-million-line `meterhold replay` heap retention & non-COGS margin distortion:** Streaming 5,000+ JSONL rows must leave `db.reservations.size === 0` and `db.ledger.length === 0`, exclude `R_AND_D`/`EVAL` rows from customer gross-margin erosion while reconciling `cogs + rnd + eval + unclassified === totalMicroUsd`, and throw if any outbound `fetch` is attempted (pinned in Task 5).

---

### Task 1: Canonical Rate Card, Total-Context Long-Context Scaling & `THROTTLED` Terminal-Tier Admission (`@meterhold/core`)

**Files:**
- Create: `spec/default-rate-card.json`
- Create: `scripts/sync-rate-cards.mjs`
- Create: `packages/core/src/domain/default-rate-card.generated.ts`
- Modify: `package.json`
- Modify: `packages/core/package.json`
- Modify: `packages/core/src/domain/types.ts`
- Modify: `packages/core/src/domain/schemas.ts`
- Modify: `packages/core/src/domain/rate-card.ts`
- Modify: `packages/core/src/domain/state-machine.ts`
- Modify: `packages/core/src/index.ts`
- Test: `packages/core/test/rate-card.test.ts`
- Test: `packages/core/test/state-machine.test.ts`

**Interfaces:**
- Consumes: existing `TokenCounts`, `estimateMicroUsd`
- Produces:
  - `spec/default-rate-card.json` + `node scripts/sync-rate-cards.mjs [--check]`
  - `RateCardEntry.longContextOutputMultiplierBps?: number`
  - `totalContextInputTokens(tokens: Pick<TokenCounts, "input" | "cacheRead" | "cacheWrite">): number`
  - `scaleLongContext(entry: RateCardEntry, totalInputTokens: number): RateCardEntry`
  - `ReserveSuccess.tenantStatus?: "ACTIVE" | "THROTTLED"`

- [ ] **Step 1: Write failing tests in `packages/core/test/rate-card.test.ts` and `packages/core/test/state-machine.test.ts`**

Add tests asserting:
1. `totalContextInputTokens({ input: 30_000, cacheRead: 180_000, cacheWrite: 0 })` equals `210_000`, and `scaleLongContext(DEFAULT_RATE_CARD["claude-sonnet-4-5"]!, 210_000)` scales `inputMicroUsdPer1M` (`3_000_000 -> 6_000_000`), `cacheReadMicroUsdPer1M` (`300_000 -> 600_000`), `cacheWriteMicroUsdPer1M` (`3_750_000 -> 7_500_000`), `outputMicroUsdPer1M` (`15_000_000 -> 22_500_000`), and `reasoningMicroUsdPer1M` (`15_000_000 -> 22_500_000`).
2. `applyReserve` + `applySettle` with `model: "claude-sonnet-4-5"`, `estimatedInputTokens: 30_000`, `cacheReadTokens: 180_000`, `maxOutputTokens: 1_000` reserves and settles at the exact same scaled micro-USD (`estMicroUsd === receipt.actualMicroUsd`) when actual tokens equal estimated tokens.
3. When a tenant's `CapRecord.status === "THROTTLED"` with sufficient headroom: `claude-sonnet-4-5` downgrades to `claude-haiku-4-5` (`downgraded: true`, `tenantStatus: "THROTTLED"`), while a direct request for terminal `claude-haiku-4-5` or `kind: "action"` (`actionName: "exa.search"`, `estMicroUsd: 15_000`) succeeds with `ok: true`, `downgraded: false`, `tenantStatus: "THROTTLED"` (and `FROZEN` still rejects `429 TENANT_FROZEN`).

- [ ] **Step 2: Run `@meterhold/core` tests to verify failure**

Run: `pnpm --filter @meterhold/core test`
Expected: FAIL (`totalContextInputTokens` missing, `longContextOutputMultiplierBps` unscaled, `THROTTLED` rejects `claude-haiku-4-5` and `kind: "action"`).

- [ ] **Step 3: Create `spec/default-rate-card.json` and `scripts/sync-rate-cards.mjs`, and update `@meterhold/core` rate-card & state-machine logic**

- Populate `spec/default-rate-card.json` (`asOf: "2026-12-21"`) with all 11 models, setting `longContextThresholdTokens: 200000`, `longContextInputMultiplierBps: 20000`, `longContextOutputMultiplierBps: 15000` on `claude-opus-4-5`, `claude-sonnet-4-5`, `anthropic.claude-sonnet-4-5`, and `gemini-3-pro`.
- Write `scripts/sync-rate-cards.mjs` (generating `packages/core/src/domain/default-rate-card.generated.ts`, supporting `--check`), add `"sync:rate-cards"` and `"check:rate-cards"` to root `package.json`, and bump `packages/core/package.json` to `"0.4.0"`.
- Update `RateCardEntry`, `RateCardEntrySchema`, `totalContextInputTokens`, and `scaleLongContext` (re-exporting `totalContextInputTokens` from `packages/core/src/index.ts`), update `quotePrimary`, `quoteModel`, `savingsOf`, and `actualOf` in `state-machine.ts` to use `totalContextInputTokens`, update `THROTTLED` primary admission so `allowThrottled = rescue === undefined || rescue === prepared.model`, and include `tenantStatus: cap.status` on `ReserveSuccess` (update `packages/core/test/wallet.test.ts` `RATE_CARD_AS_OF` expectation to `"2026-12-21"`).

- [ ] **Step 4: Run sync check, lint, typecheck, and tests for `@meterhold/core`**

Run: `node scripts/sync-rate-cards.mjs --check; pnpm --filter @meterhold/core lint; pnpm --filter @meterhold/core typecheck; pnpm --filter @meterhold/core test`
Expected: PASS (all `@meterhold/core` tests and `guardrail.eslint.test.ts` green).

- [ ] **Step 5: Commit Task 1**

```bash
git add spec/default-rate-card.json scripts/sync-rate-cards.mjs package.json packages/core
git commit -m "feat(core): add canonical rate card, total-context 200k scaling, and throttled fast-tier admission"
```

---

### Task 2: GAAP `costCategory`, Collision-Free `leaseTtlSeconds`, Late-Settle Marker, Ledger `receiptSummary` & Strict W3C `baggage` (`@meterhold/core` & `@meterhold/sdk`)

**Files:**
- Create: `packages/core/src/domain/baggage.ts`
- Create: `packages/core/test/baggage.test.ts`
- Modify: `packages/core/src/domain/types.ts`
- Modify: `packages/core/src/domain/schemas.ts`
- Modify: `packages/core/src/domain/fingerprint.ts`
- Modify: `packages/core/src/domain/state-machine.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/sdk/package.json`
- Modify: `packages/sdk/src/baggage.ts`
- Modify: `packages/sdk/src/client.ts`
- Modify: `packages/sdk/src/lease.ts`
- Test: `packages/core/test/schemas.test.ts`
- Test: `packages/core/test/state-machine.test.ts`
- Test: `packages/sdk/test/baggage.test.ts`

**Interfaces:**
- Consumes: Task 1 `ReserveSuccess.tenantStatus`
- Produces:
  - `CostCategorySchema`, `type CostCategory = "COGS" | "R_AND_D" | "EVAL"`, `costBucketAttr(category?: CostCategory)`
  - `MIN_RESERVATION_LEASE_TTL_SECONDS = 60`, `MAX_RESERVATION_LEASE_TTL_SECONDS = 900`, `DEFAULT_RESERVATION_LEASE_TTL_SECONDS = 900`
  - `ReserveRequest.reservationLeaseTtlSeconds?: number` (separate from action-dedupe `ReserveRequest.leaseTtlSeconds?: number`)
  - `CapRecord` & `TenantStatusBody`: `cogsSpentMicroUsd?`, `rndSpentMicroUsd?`, `evalSpentMicroUsd?`, `unclassifiedSpentMicroUsd?`
  - `ReservationRecord`, `LedgerRecord`, `SettlementReceipt`: `costCategory?`, `settledAfterExpiry?`, `receiptSummary?` (`LedgerRecord` & `ReservationRecord`)
  - `parseMeterHoldBaggageStrict(headerValue: string | undefined)` & `resolveReserveBaggage(body: unknown, headerValue: string | undefined, options: { trustBaggageHeaders: boolean })`

- [ ] **Step 1: Write failing tests in `packages/core/test/{schemas,state-machine,baggage}.test.ts` and `packages/sdk/test/baggage.test.ts`**

Add tests pinning:
1. Collision isolation (Review Focus #2): parsing `{ tenantId: "acme", kind: "action", actionName: "exa.search", estMicroUsd: 100, rootRunId: "r1", maxRootRunMicroUsd: 1000, args: { q: "a" }, leaseTtlSeconds: 120, idempotency: { mode: "step", stepKey: "s1", leaseTtlSeconds: 15 } }` yields `reservationLeaseTtlSeconds: 120` AND `leaseTtlSeconds: 15`; `leaseTtlSeconds: 45` fails schema validation (`< 60`).
2. `requestFingerprint` parity: omitting `costCategory` and `leaseTtlSeconds` produces the exact `v0.3.1` SHA-256 hex digest; setting either changes the digest.
3. GAAP reconciliation & idempotent late-settle parity: settling 3 calls (`COGS`, `R_AND_D`, and omitted `costCategory`) produces `cogsSpentMicroUsd + rndSpentMicroUsd + unclassifiedSpentMicroUsd === spentMicroUsd` on `readStatus`; reclaiming an expired `60s` hold and then calling `applySettle` sets `receipt.settledAfterExpiry === true`, `receipt.costCategory === "COGS"`, persists bounded `receiptSummary` on `db.ledger[0]`, and returns the exact same receipt on idempotent `applySettle` retry.
4. `resolveReserveBaggage` (Review Focus #3): strips `;prop=1` W3C metadata, ignores third-party OTel keys, rejects `%ZZ` malformed encoding and `meterhold-tenant` / `meterhold-root-run` / `meterhold-root-cap` conflicts with explicit body fields even when `trustBaggageHeaders: false`, never hydrates `tenantId`, refuses partial root-run baggage when `trustBaggageHeaders: true`, and only hydrates omitted `{ rootRunId, maxRootRunMicroUsd }` when `trustBaggageHeaders: true`.

- [ ] **Step 2: Run `@meterhold/core` and `@meterhold/sdk` tests to verify failure**

Run: `pnpm --filter @meterhold/core --filter @meterhold/sdk test`
Expected: FAIL on missing exports and new schema/state-machine assertions.

- [ ] **Step 3: Implement `@meterhold/core` and `@meterhold/sdk` updates**

- Implement `packages/core/src/domain/baggage.ts` and export `parseMeterHoldBaggageStrict`, `resolveReserveBaggage`, `CostCategorySchema`, `costBucketAttr`, and TTL constants from `packages/core/src/index.ts`.
- Update `types.ts`, `schemas.ts` (`reservationLeaseTtlSeconds` output separation), `fingerprint.ts`, and `state-machine.ts` (`captureCap` bucket increments when `actual > 0` & `outcome === "COMPLETED"`, `settledAfterExpiry` when `wasExpired`, `boundReceiptSummary` on `ReservationRecord` & `LedgerRecord`, and `receiptOf` hydration).
- Update `packages/sdk/src/{baggage,client,lease}.ts` (`tenantStatus`, `costCategory`, `leaseTtlSeconds`, `settledAfterExpiry`, `;property`-safe `parseMeterHoldBaggage`) and bump `packages/sdk/package.json` to `"0.4.0"`.

- [ ] **Step 4: Run lint, typecheck, and tests (including `no-aws-dep.test.ts` after build)**

Run: `pnpm --filter @meterhold/core --filter @meterhold/sdk build; pnpm --filter @meterhold/core --filter @meterhold/sdk lint; pnpm --filter @meterhold/core --filter @meterhold/sdk typecheck; pnpm --filter @meterhold/core --filter @meterhold/sdk test`
Expected: PASS (`dependencies: {}` and zero-runtime-core-import checks pass).

- [ ] **Step 5: Commit Task 2**

```bash
git add packages/core packages/sdk
git commit -m "feat(core,sdk): add reconciling costCategory, reservation leaseTtlSeconds, late-settle audit, and strict baggage"
```

---

### Task 3: Modular `@meterhold/aws` `repo/` Decomposition, Full DynamoDB Parity & SigV4 Payload/Target Hardening (`@meterhold/aws`)

**Files:**
- Create: `packages/aws/src/repo/types.ts`
- Create: `packages/aws/src/repo/clauses.ts`
- Create: `packages/aws/src/repo/warn-cache.ts`
- Create: `packages/aws/src/repo/reclaim.ts`
- Create: `packages/aws/src/repo/dedupe.ts`
- Modify: `packages/aws/package.json`
- Modify: `packages/aws/src/dynamo-budget-repo.ts`
- Modify: `packages/aws/src/sigv4.ts`
- Modify: `packages/aws/src/sigv4-fetch.ts`
- Modify: `packages/aws/src/index.ts`
- Modify: `scripts/smoke-live.mjs`
- Test: `packages/aws/test/dynamo-reserve.test.ts`
- Test: `packages/aws/test/dynamo-settle.test.ts`
- Test: `packages/aws/test/expression-safety.test.ts`
- Test: `packages/aws/test/sigv4-fetch.test.ts`
- Test: `packages/aws/test/dynamo-local.test.ts`

**Interfaces:**
- Consumes: Task 1 & Task 2 `@meterhold/core` exports (`totalContextInputTokens`, `scaleLongContext`, `costBucketAttr`, `boundReceiptSummary`, `reservationLeaseTtlSeconds`)
- Produces:
  - Modular `DynamoBudgetRepository` (`packages/aws/src/dynamo-budget-repo.ts` `< 450` lines) with 100% existing public `@meterhold/aws` export compatibility
  - `inferAwsEndpointTarget(url: URL): { service: "lambda" | "execute-api"; region?: string }` exported from `@meterhold/aws`
  - `signAwsRequest` always injecting & signing `x-amz-content-sha256` and decode-normalizing RFC 3986 path segments

- [ ] **Step 1: Write failing tests in `packages/aws/test/{dynamo-reserve,dynamo-settle,sigv4-fetch,dynamo-local}.test.ts`**

Add tests asserting:
1. `DynamoBudgetRepository.reserve` scales `>200K` total context (`30K` input + `180K` cacheRead), sets `GSI1SK` / `expiresAtEpoch` from `leaseTtlSeconds: 120` without affecting `dedupePut` `leaseTtlSeconds: 15`, admits terminal `cheap` and `kind: "action"` on `THROTTLED` caps while returning `tenantStatus: "THROTTLED"`, and stores `costCategory` on the `RESERVATION` item.
2. `DynamoBudgetRepository.settle` (Review Focus #4): scales `>200K` total context in `actualOf`, increments `#costBucket = if_not_exists(#costBucket, :zeroCost) + :actual` when `actual > 0` & `outcome === "COMPLETED"`, **omits** `#costBucket` and `:zeroCost` completely when `outcome === "CANCELLED"` or `actual === 0`, handles `actual > est` overage without negative `reservedMicroUsd`, sets `settledAfterExpiry: true` on `EXPIRED` reservations, persists bounded `receiptSummary` on `LEDGER` and `RESERVATION` items even without `dedupeKey`, and returns identical `costCategory` + `settledAfterExpiry` on idempotent retry (`status === "SETTLED"`).
3. `DynamoBudgetRepository.getStatus` returns `cogsSpentMicroUsd`, `rndSpentMicroUsd`, `evalSpentMicroUsd`, `unclassifiedSpentMicroUsd`, `blockedBurstMicroUsd`, and `deniedRequestsCount` when present on the `CAP` item.
4. `createSigV4Fetch` auto-infers `service: "lambda"` and `region: "us-west-2"` for `https://abc.lambda-url.us-west-2.on.aws/v1/reserve`, signs `x-amz-content-sha256` in `SignedHeaders`, and normalizes pre-encoded `%2D` path segments without double-encoding.

- [ ] **Step 2: Run `@meterhold/aws` tests to verify failure**

Run: `pnpm --filter @meterhold/aws test`
Expected: FAIL on new reserve/settle/status/SigV4 assertions.

- [ ] **Step 3: Split `dynamo-budget-repo.ts` into `packages/aws/src/repo/*` and implement `@meterhold/aws` + `sigv4` upgrades**

- Extract `packages/aws/src/repo/{types,clauses,warn-cache,reclaim,dedupe}.ts`, keeping `packages/aws/src/dynamo-budget-repo.ts` under 450 lines while implementing all `v0.4.0` reserve, settle, and `getStatus` rules.
- Update `packages/aws/src/sigv4.ts`, `packages/aws/src/sigv4-fetch.ts`, `packages/aws/src/index.ts` (exporting `inferAwsEndpointTarget`), remove the redundant `x-amz-content-sha256` wrapper in `scripts/smoke-live.mjs`, and bump `packages/aws/package.json` to `"0.4.0"`.

- [ ] **Step 4: Run lint, typecheck, build, and tests for `@meterhold/aws`**

Run: `pnpm --filter @meterhold/aws lint; pnpm --filter @meterhold/aws typecheck; pnpm --filter @meterhold/aws test; pnpm --filter @meterhold/aws build`
Expected: PASS (all 12 test files pass; line count of `packages/aws/src/dynamo-budget-repo.ts` verified `< 450`).

- [ ] **Step 5: Commit Task 3**

```bash
git add packages/aws scripts/smoke-live.mjs
git commit -m "feat(aws): decompose dynamo repository, harden SigV4 Function URL signing, and add v0.4.0 ledger fields"
```

---

### Task 4: Lambda W3C `baggage` Gate, `openapi.yaml` Contract, Terraform Stream/Baggage Sync & CI Drift Gates (`@meterhold/lambda-api`, `infra/terraform`, `terraform-aws-meterhold`)

**Files:**
- Create: `openapi.yaml`
- Create: `packages/lambda-api/test/openapi-contract.test.ts`
- Create: `scripts/check-terraform-sync.mjs`
- Modify: `packages/lambda-api/package.json`
- Modify: `packages/lambda-api/src/handler.ts`
- Modify: `packages/lambda-api/src/index.ts`
- Modify: `packages/lambda-api/test/handler.test.ts`
- Modify: `infra/terraform/variables.tf`
- Modify: `infra/terraform/dynamodb.tf`
- Modify: `infra/terraform/lambda.tf`
- Modify: `infra/terraform/outputs.tf`
- Modify: `.github/workflows/ci.yml`
- Modify (companion repo): `C:\Repos\terraform-aws-meterhold\{variables,dynamodb,lambda,outputs}.tf`

**Interfaces:**
- Consumes: Task 2 `resolveReserveBaggage` & Task 1 `ReserveSuccess.tenantStatus`
- Produces:
  - `SERVICE_VERSION = "0.4.0"`
  - `HandlerDeps.trustBaggageHeaders?: boolean`
  - Root `openapi.yaml` (OpenAPI 3.1.0)
  - Terraform variables `enable_ledger_stream` (`false`) & `trust_baggage_headers` (`false`) + output `table_stream_arn`

- [ ] **Step 1: Write failing tests in `packages/lambda-api/test/handler.test.ts` and `packages/lambda-api/test/openapi-contract.test.ts`**

Add tests asserting:
1. `GET /health` returns `version: "0.4.0"`.
2. Auth precedes baggage: an unauthenticated request with a malformed `baggage` header and configured `sharedKey` returns `401 UNAUTHORIZED` (never `400`).
3. With default `trustBaggageHeaders: false`, a conflicting `baggage: meterhold-tenant=other` returns `400 VALIDATION_ERROR`, while valid `baggage: meterhold-root-run=r1,meterhold-root-cap=50000` does NOT hydrate omitted body root fields; with `trustBaggageHeaders: true`, omitted `{ rootRunId, maxRootRunMicroUsd }` hydrate and enforce the `50_000` root cap across child calls, and `200` reserve responses include `tenantStatus`.
4. `openapi-contract.test.ts` reads `openapi.yaml` and verifies it declares OpenAPI `3.1.0`, paths `/health`, `/v1/tenants/{tenantId}/status`, `/v1/reserve`, `/v1/settle`, status codes `200`, `400`, `401`, `404`, `409`, `413`, `429`, `500`, and fields `costCategory`, `leaseTtlSeconds`, `tenantStatus`, `settledAfterExpiry`, `receiptSummary`, `cogsSpentMicroUsd`, `unclassifiedSpentMicroUsd`, and header `baggage`.

- [ ] **Step 2: Run `@meterhold/lambda-api` tests to verify failure**

Run: `pnpm --filter @meterhold/lambda-api test`
Expected: FAIL (`SERVICE_VERSION` is `"0.3.1"`, `baggage` ignored, `openapi.yaml` missing).

- [ ] **Step 3: Implement `lambda-api`, `openapi.yaml`, Terraform updates, companion sync, and CI checks**

- Update `packages/lambda-api/src/{handler,index}.ts` and `packages/lambda-api/package.json` (`"0.4.0"`), and write `openapi.yaml`.
- Update `infra/terraform/{variables,dynamodb,lambda,outputs}.tf` (`enable_ledger_stream`, `trust_baggage_headers`, `table_stream_arn`), mirror those updates into `C:\Repos\terraform-aws-meterhold\{variables,dynamodb,lambda,outputs}.tf` (preserving `lambda_zip_url`/`lambda_zip_sha256` in companion `lambda.tf`), write `scripts/check-terraform-sync.mjs`, and add `sync-rate-cards --check` + `check-terraform-sync.mjs` + `gen:llms` diff check to `.github/workflows/ci.yml`.

- [ ] **Step 4: Verify `lambda-api` tests, Lambda bundle, Terraform validation, and companion sync script**

Run: `pnpm --filter @meterhold/lambda-api lint; pnpm --filter @meterhold/lambda-api typecheck; pnpm --filter @meterhold/lambda-api test; pnpm run build:lambda; terraform -chdir=infra/terraform fmt -check; terraform -chdir=infra/terraform validate; terraform -chdir=C:/Repos/terraform-aws-meterhold fmt -check; terraform -chdir=C:/Repos/terraform-aws-meterhold init -backend=false; terraform -chdir=C:/Repos/terraform-aws-meterhold validate; node scripts/check-terraform-sync.mjs`
Expected: PASS across both Terraform directories and all `lambda-api` tests.

- [ ] **Step 5: Commit Task 4 (`meterhold` branch; leave companion repo diff ready for its PR)**

```bash
git add openapi.yaml scripts/check-terraform-sync.mjs .github/workflows/ci.yml infra/terraform packages/lambda-api
git commit -m "feat(lambda-api,terraform): wire opt-in W3C baggage, publish openapi.yaml, and add DynamoDB stream toggle"
```

---

### Task 5: Constant-Memory CFO-Grade `npx meterhold replay`, CLI `status --sigv4` / `dev --trust-baggage` & Docs Regeneration (`packages/cli`)

**Files:**
- Create: `packages/cli/src/commands/replay.ts`
- Create: `packages/cli/test/replay.test.ts`
- Create: `packages/cli/test/status.test.ts`
- Modify: `packages/cli/package.json`
- Modify: `packages/cli/src/index.ts`
- Modify: `packages/cli/src/mcp.ts`
- Modify: `packages/cli/src/operator.ts`
- Modify: `packages/cli/src/commands/status.ts`
- Modify: `packages/cli/src/commands/dev.ts`
- Modify: `packages/cli/test/dev.test.ts`
- Modify: `README.md`
- Modify: `llms-full.txt`

**Interfaces:**
- Consumes: Task 1–4 `@meterhold/core` (`applyReserve`, `applySettle`, `createMemoryDb`, `resolveReserveBaggage`, `totalContextInputTokens`, `scaleLongContext`) and `@meterhold/aws` (`createSigV4Fetch`, `defaultAwsCredentials`)
- Produces:
  - `replay(options: ReplayOptions): Promise<{ exitCode: number; text: string; report?: ReplayReport; internalDbSizes?: { reservations: number; ledger: number; runs: number } }>` & `export type { ReplayReport }`
  - CLI subcommand `meterhold replay <file> [--unit-revenue-usd <n>] [--seat-usd <n>] [--revenue-map <csv>] [--cap-usd <n>] [--fallback <model>] [--soft-warn-pct <n>] [--json]`
  - CLI `meterhold status ... [--sigv4]` (preserving URL region auto-inference when `--region` is omitted) and `meterhold dev [--port 8787] [--trust-baggage]`

- [ ] **Step 1: Write failing tests in `packages/cli/test/{replay,status,dev}.test.ts`**

Add tests pinning:
1. Streaming memory eviction & zero-network guarantee (Review Focus #5): replaces `globalThis.fetch` with a function that throws `new Error("network forbidden")`, streams a 5,000-line multi-month `.jsonl` file containing `COGS`, `R_AND_D`, `EVAL`, and unclassified rows + a `>200K` cached-context call + a 6-turn tool retry loop, asserts internal `MemoryDb` retains `0` reservations and `0` ledger entries on completion, reconciles `cogsMicroUsd + rndMicroUsd + evalMicroUsd + unclassifiedMicroUsd === totalMicroUsd`, excludes `R_AND_D`/`EVAL` from customer gross-margin percentage, transitions tenants to `"THROTTLED"` at `80%` (`downgradedCalls > 0`), and salvages + suppresses turns 4–6 of the loop.
2. Multi-format & CFO edge cases: parses LiteLLM CSV/JSONL (including an unknown custom SKU with numeric `spend`, incrementing `unmappedSpendRecords`), parses AWS Bedrock Invocation JSONL without `runId` and reports `loopObservability: "not_observable"` (`loops.observability === "not_observable"`), applies `--revenue-map` overrides for multi-seat org tenants, and rejects conflicting `--unit-revenue-usd` vs `--seat-usd` flags with exit code `1`.
3. `status.test.ts`: verifies `normalizeStatus` preserves `cogsSpentMicroUsd`, `rndSpentMicroUsd`, `evalSpentMicroUsd`, `unclassifiedSpentMicroUsd`, `blockedBurstMicroUsd`, and `deniedRequestsCount`, and `main(["status", "--tenant", "acme", "--endpoint", "https://xyz.lambda-url.us-west-2.on.aws", "--sigv4"])` signs with `us-west-2` and `lambda` when `--region` is omitted.
4. `dev.test.ts`: verifies `/health` returns `version: "0.4.0"` and `startDevServer({ port: 0, trustBaggageHeaders: true })` hydrates `rootRunId` / `maxRootRunMicroUsd` from W3C `baggage`.

- [ ] **Step 2: Run `packages/cli` tests to verify failure**

Run: `pnpm --filter meterhold test`
Expected: FAIL (`replay.js` not found, `status` strips GAAP fields, `dev` returns `"0.3.1"`).

- [ ] **Step 3: Implement `replay.ts`, update `status.ts`, `dev.ts`, `operator.ts`, `mcp.ts`, `index.ts`, `README.md`, and regenerate `llms-full.txt`**

- Implement `packages/cli/src/commands/replay.ts` matching `ReplayReport` in Spec Section 4.6 (`node:readline` streaming, per-record `db.reservations.delete` & `db.ledger.length = 0`, periodic `db.runs` TTL pruning).
- Update `packages/cli/src/commands/status.ts` (`--sigv4` + full counter preservation), `packages/cli/src/commands/dev.ts` (`version: "0.4.0"` + `trustBaggageHeaders` / `--trust-baggage`), `packages/cli/src/operator.ts` (`totalContextInputTokens` in `simulateHold`), `packages/cli/src/mcp.ts` (`version: "0.4.0"`), `packages/cli/src/index.ts` (remove static `"us-east-1"` default on `parseArgs` `region`, wire `replay`, `--sigv4`, `--trust-baggage`), and bump `packages/cli/package.json` to `"0.4.0"`.
- Document `npx meterhold replay`, `costCategory`, `leaseTtlSeconds`, and `TRUST_BAGGAGE_HEADERS` concisely in `README.md` and run `pnpm run gen:llms`.

- [ ] **Step 4: Run full workspace verification gate**

Run:
```powershell
node scripts/sync-rate-cards.mjs --check
node scripts/check-terraform-sync.mjs
pnpm run gen:llms
git diff --exit-code llms-full.txt
git grep -n -iE "spendgate|masterkarr" # expected exit 1 (0 matches)
pnpm run lint
pnpm run typecheck
pnpm run test
pnpm run build
pnpm run build:lambda
terraform -chdir=infra/terraform fmt -check
terraform -chdir=infra/terraform validate
```
Expected: All commands PASS with 0 lint/type errors, 100% tests passing, and clean generated artifacts.

- [ ] **Step 5: Commit Task 5**

```bash
git add packages/cli README.md llms-full.txt
git commit -m "feat(cli): add constant-memory meterhold replay diagnostic, SigV4 status, and v0.4.0 docs"
```
