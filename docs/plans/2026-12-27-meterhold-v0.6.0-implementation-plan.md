# MeterHold `v0.6.0` Launch Magnet, Shadow Rollout & Day-1 Client Ops Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship MeterHold `v0.6.0` (Horizon 1 of ADR-0003) following Principal-grade Hexagonal Architecture and OOP/SOLID design patterns: single-source Shadow/Observe-Only Mode (including client `RunTranche` shadow parity), ISP/Strategy-backed `export-ledger` + `set-state` + `status` shadow reporting, opt-in CloudWatch `enable_ops_alarms` (`treat_missing_data = "notBreaching"`), AWS CDK blueprint, DIP/Null-Object TS `@meterhold/sdk/node` + `@meterhold/sdk/ai` & Adapter/signature-preserving Python ASGI/LangGraph/OTel glue, TypeScript `holdAction` exception-safety fix, modular Strategy/Chain-of-Responsibility `npx meterhold replay` (`--html`/`--markdown`/`--sample` + OpenAI/Anthropic/Langfuse parsers), reproducible proof benchmarks, and all 6 deferred `v0.5.1` Minor cleanups — with zero DynamoDB schema migrations.

**Architecture:** Extract pure single-source Shadow Mode domain policy (`shadow-policy.ts`) and optional `TX#` `preventedMicroUsd` in `@meterhold/core` (Task 1); implement the DynamoDB shadow persistence adapter (`repo/shadow.ts`), Lambda shadow logs, and `v0.5.1` AWS cleanups in `@meterhold/aws` + `@meterhold/lambda-api` (Task 2); build `export-ledger` (`LedgerQueryPort` + `LedgerOutputFormatter` strategies), `set-state`, `status` `"SHADOW"` rendering, and CLI/MCP cleanups in `packages/cli` (Task 3); implement DIP `MeterHoldContextProvider`/`NullContextProvider` + `@meterhold/sdk/node` `AsyncLocalContextProvider` + `@meterhold/sdk/ai` hydration + TS `holdAction` exception-safety + TS/Python `RunTranche` shadow parity + Python frozen context, pure-ASGI `MeterHoldAsgiMiddleware`, Adapter/signature-preserving `guard_agent_step`, and OTel helpers (Task 4); decompose `replay` into `LogFormatParser` chain, `ReplayRecordSource`, and `ReplayReportRenderer` strategies alongside reproducible `benchmarks/` (Task 5); sync both Terraform modules (`enforcement_mode`, `enable_ops_alarms`, `alarms.tf`, atomic `.tmp` zip download, S3 preconditions), author the AWS CDK blueprint, update docs/OpenAPI, bump lockstep `0.6.0`, and pass the 13-check gate (Task 6).

**Tech Stack:** TypeScript 5.7 (strict ESM, pnpm workspace, Vitest), Node.js 22+ (`node:async_hooks` strictly isolated to `@meterhold/sdk/node`), AWS SDK v3 (`@aws-sdk/lib-dynamodb`), Python 3.11+ (zero-dep stdlib `unittest`, ASGI 3.0 protocol, `@dataclass(frozen=True, slots=True)`), Terraform `>= 1.7` (`hashicorp/aws >= 5.0, < 7.0`).

**Spec:** `docs/specs/2026-12-27-meterhold-v0.6.0-launch-and-shadow-rollout-design.md`

## Global Constraints

- Zero `dynamodb:Scan` anywhere in code, tests, CLI, or IAM policies.
- Zero DynamoDB key or GSI migrations (100% compatible with deployed `v0.5.1` tables).
- `@meterhold/core` remains 100% pure TypeScript (zero `@aws-sdk/*`, HTTP, or `fetch` imports) and is the single source of truth for `classifyShadowVerdict` (`packages/core/src/domain/shadow-policy.ts`); `@meterhold/aws` delegates domain classification to `@meterhold/core`.
- `@meterhold/sdk` keeps `"dependencies": {}` and zero `node:*` imports outside `packages/sdk/src/node/` (always run `pnpm --filter @meterhold/sdk build` before running SDK tests).
- `packages/python` keeps `dependencies = []`, PEP 561 `py.typed`, and passes `python -W error::ResourceWarning -m unittest discover -s packages/python/tests -v`.
- Strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`, zero `any` or `@ts-ignore`).
- Zero prompts, completions, PII, secrets, or raw auth headers logged anywhere; `npx meterhold replay` remains 100% offline (zero network egress and zero external CDN assets in `--html`).
- Keep `aws_dynamodb_table` `hash_key` / `range_key` (preserve `hashicorp/aws >= 5.0, < 7.0`), and every `aws_cloudwatch_metric_alarm` in `alarms.tf` MUST set `treat_missing_data = "notBreaching"`.
- Lockstep version `"0.6.0"` across all 10 version files + `openapi.yaml` + `CHANGELOG.md` + `llms.txt`/`llms-full.txt`.

## Review Focus

1. **Shadow-mode `WOULD_DENY` -> `/v1/settle` -> `"enforce"` cutover algebraic, status & `RunTranche` parity:** Exceeding cap or hitting a 3-turn loop under `ENFORCEMENT_MODE=shadow` (or `status: "SHADOW"`) returns `shadowMode: true`, commits negative-headroom holds without mutating `CAP.status` to `"THROTTLED"` via `autoThrottleOnSoftWarn`, preserves `spent + reserved + headroom === hardCap` on settle, keeps paid-action dedupe (`DEDUPED_REPLAY` / `IN_FLIGHT_CONFLICT`) active, prevents client-side `RunTranche` (TS + Python) from throwing local `429` or downgrading models, and immediately enforces `429 BUDGET_EXCEEDED` on cutover to `"enforce"` (pinned in Tasks 1, 2, and 4).
2. **CSV formula injection, `--category` reconciliation & `"SHADOW"` status CLI rendering:** String fields starting with `=`, `+`, `-`, `@`, `\t`, `\r` in `export-ledger --format csv` must be formula-neutralized; `--category COGS` must reconcile `ledgerSpentMicroUsd` against `CAP.cogsSpentMicroUsd` (`reconciled: true`, `reconciledAgainst: "cogsSpentMicroUsd"`); and `meterhold status` + `meterhold set-state` must preserve `"SHADOW"` and shadow counterfactual counters rather than coercing `"SHADOW"` to `"ACTIVE"` (pinned in Task 3).
3. **Cross-tenant isolation, baggage spoofing, `@meterhold/sdk/ai` hydration & `holdAction` exception safety:** Concurrent async requests (`tenant-a` vs `tenant-b`) stay isolated in TS `AsyncLocalContextProvider` and Python `MeterHoldAsgiMiddleware`; unauthenticated routes (`extractTenant -> undefined/None`) pass through with zero context bound (never hydrating `meterhold-tenant` from `baggage`); mismatched `baggage` short-circuits HTTP `400`; `@meterhold/sdk/ai` `meterholdMiddleware` hydrates omitted `tenantId` from active context; Python `@guard_agent_step` preserves `inspect.signature`; and TS `holdAction` never cancels a completed `fn()` at `$0` when `/v1/settle` fails (pinned in Task 4).
4. **HTML XSS escaping & OpenAI-vs-Anthropic parser isolation in `npx meterhold replay`:** Untrusted `tenantId: "<script>alert(1)</script>"` must be entity-escaped in `--html` (zero external CDN URLs), and `OpenAiUsageParser` must subtract inclusive cached tokens (`100_000 - 80_000 = 20_000` uncached + `80_000` cached) without altering disjoint Anthropic `input_tokens` + `cache_read_input_tokens` in `AnthropicUsageParser` (pinned in Task 5).
5. **Edge-runtime safety & Terraform `treat_missing_data` / empty-string S3 preconditions:** Root `@meterhold/sdk` and `@meterhold/sdk/ai` must never import `node:*` (`no-aws-dep.test.ts`), all alarms in `alarms.tf` must set `treat_missing_data = "notBreaching"`, and empty/whitespace `lambda_s3_bucket`, `lambda_s3_key`, `lambda_zip_url`, or `lambda_zip_sha256` must fail Terraform preconditions (pinned in Tasks 4 & 6).

---

### Task 1: Single-Source Core Shadow Policy (`shadow-policy.ts`), Optional `TX#` `preventedMicroUsd`, & Core Test Hygiene (`@meterhold/core`)

**Files:**
- Create: `packages/core/src/domain/shadow-policy.ts`
- Modify: `packages/core/src/domain/types.ts`
- Modify: `packages/core/src/domain/state-machine.ts`
- Modify: `packages/core/src/memory/in-memory-budget-repo.ts`
- Modify: `packages/core/src/index.ts`
- Create: `packages/core/test/shadow-policy.test.ts`
- Test: `packages/core/test/state-machine.test.ts`

**Interfaces:**
- Consumes: existing `@meterhold/core` domain types, `fitsBudget`, `crossesSoftWarn` (`v0.5.1`).
- Produces:
  - `TenantStatus = "ACTIVE" | "THROTTLED" | "FROZEN" | "SHADOW"`
  - `EnforcementMode = "enforce" | "shadow"`
  - `ShadowDecision = "WOULD_DENY" | "WOULD_DOWNGRADE"`
  - `ShadowReason = "BUDGET_EXCEEDED" | "RUN_BUDGET_EXCEEDED" | "LOOP_DETECTED" | "TENANT_FROZEN" | "THROTTLED_DOWNGRADE" | "CAP_OVERFLOW_DOWNGRADE"`
  - `ShadowVerdictInput`, `ShadowVerdict`, `isShadowActive(enforcementMode?: EnforcementMode, capStatus?: TenantStatus): boolean`, `classifyShadowVerdict(input: ShadowVerdictInput): ShadowVerdict` exported from `@meterhold/core`
  - Optional `wouldBlockMicroUsd`, `shadowDeniedCount`, `shadowDowngradedCount` on `CapRecord` and `TenantStatusBody`
  - Optional `shadowMode?: boolean`, `shadowDecision?: ShadowDecision`, `shadowReason?: ShadowReason`, `suggestedModel?: string` on `ReservationRecord` and `ReserveSuccess` (`tenantStatus?: "ACTIVE" | "THROTTLED" | "SHADOW"`)
  - Optional `preventedMicroUsd?: number` on `LedgerRecord` (populated when `> 0`)
  - `EngineConfig.enforcementMode?: EnforcementMode` and `InMemoryBudgetOptions.enforcementMode?: EnforcementMode` (default `"enforce"`)

- [ ] **Step 1: Write failing tests in `packages/core/test/shadow-policy.test.ts` and `packages/core/test/state-machine.test.ts`**

1. `packages/core/test/shadow-policy.test.ts` (new): pure unit tests covering every branch and priority rank of `isShadowActive` and `classifyShadowVerdict` (`LOOP_DETECTED` > `TENANT_FROZEN` > `RUN_BUDGET_EXCEEDED` > `CAP_OVERFLOW_DOWNGRADE` vs `BUDGET_EXCEEDED` with `emitBreachAlert: true` > `THROTTLED_DOWNGRADE` including `globalShadow && autoThrottleOnSoftWarn` > healthy `shadowMode: true` admission, plus `kind: "action"` never downgrading).
2. `packages/core/test/state-machine.test.ts`:
   - `shadow mode admits over-cap, frozen, run-cap, loop, and downgrade requests with shadowMode: true without mutating CAP.status, preserves paid-action dedupe and spent+reserved+headroom===hardCap across negative headroom, and enforces immediately on cutover` (**Review Focus #1**).
   - `persists preventedMicroUsd on LedgerRecord when fallback or salvage savings > 0 and omits it when 0`.
   - `autoThrottleOnSoftWarn transitions ACTIVE -> THROTTLED when soft-warn is crossed via fallbackReserve` (`v0.5.1` Minor).

- [ ] **Step 2: Run `@meterhold/core` tests to verify RED**

Run: `Set-Location C:\Repos\meterhold; pnpm --filter @meterhold/core test`
Expected: FAIL on missing `shadow-policy.ts` exports and new state-machine assertions.

- [ ] **Step 3: Implement Task 1 in `@meterhold/core`**

1. Create `packages/core/src/domain/shadow-policy.ts` implementing pure `isShadowActive` and `classifyShadowVerdict` per Spec Section 4.1, and re-export from `packages/core/src/index.ts`.
2. Update `packages/core/src/domain/types.ts`, `packages/core/src/domain/state-machine.ts`, and `packages/core/src/memory/in-memory-budget-repo.ts`:
   - Wire `enforcementMode?: EnforcementMode` (default `"enforce"`).
   - Delegate shadow evaluation in `applyReserve` directly to `isShadowActive` and `classifyShadowVerdict` (keeping `reclaimAndRetry` before shadow over-cap evaluation, preserving `DEDUPED_REPLAY` / `IN_FLIGHT_CONFLICT`, committing `shadowMode: true` + shadow fields on `ReservationRecord`, updating `wouldBlockMicroUsd` / `shadowDeniedCount` / `shadowDowngradedCount`, replaying `shadowMode` + shadow fields on `resolveDuplicate`, and suppressing `ACTIVE -> THROTTLED` mutation in `finishCommit` whenever shadow is active while still emitting `BudgetThresholdReached` / `BudgetBreached`).
   - Persist `preventedMicroUsd` onto `db.ledger` records in `applySettle` when `savings.preventedMicroUsd > 0`, and expose shadow counters in `readStatus`.

- [ ] **Step 4: Run Task 1 verification & commit**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm --filter @meterhold/core build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/core test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/core lint; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/core typecheck
```
Expected: All core tests, build, lint, and typecheck PASS.

```bash
git add packages/core
git commit -m "feat(core): add single-source shadow policy and optional ledger preventedMicroUsd"
```

---

### Task 2: AWS DynamoDB Shadow Adapter (`repo/shadow.ts`), Lambda Shadow Logs, & `v0.5.1` AWS Cleanups (`@meterhold/aws`, `@meterhold/lambda-api`)

**Files:**
- Create: `packages/aws/src/repo/shadow.ts`
- Modify: `packages/aws/src/repo/types.ts`
- Modify: `packages/aws/src/repo/clauses.ts`
- Modify: `packages/aws/src/repo/reclaim.ts`
- Modify: `packages/aws/src/repo/warn-cache.ts`
- Modify: `packages/aws/src/dynamo-budget-repo.ts`
- Modify: `packages/aws/src/in-process-transport.ts`
- Modify: `packages/lambda-api/src/handler.ts`
- Modify: `packages/lambda-api/src/index.ts`
- Test: `packages/aws/test/dynamo-reserve.test.ts`, `packages/aws/test/dynamo-settle.test.ts`, `packages/aws/test/dynamo-warn-cache.test.ts`, `packages/aws/test/dynamo-reclaim.test.ts`, `packages/aws/test/expression-safety.test.ts`, `packages/aws/test/in-process-transport.test.ts`, `packages/lambda-api/test/handler.test.ts`

**Interfaces:**
- Consumes: Task 1's `isShadowActive`, `classifyShadowVerdict`, `TenantStatus`, `EnforcementMode`, `ShadowDecision`, `ShadowReason`, `ReserveSuccess` (`shadowMode`, `shadowDecision`, `shadowReason`, `suggestedModel`), and `TenantStatusBody` shadow counters from `@meterhold/core`.
- Produces:
  - `DynamoBudgetOptions.enforcementMode?: EnforcementMode` (inherited by `MeterHoldAwsOptions`)
  - `packages/aws/src/repo/shadow.ts` encapsulating DynamoDB shadow evaluation + transaction construction (delegating domain classification strictly to `classifyShadowVerdict` from `@meterhold/core`)
  - `InProcessReserveValue` forwarding `tenantStatus?: "ACTIVE" | "THROTTLED" | "SHADOW"`, `shadowMode?: boolean`, `shadowDecision`, `shadowReason`, `suggestedModel`
  - `ENFORCEMENT_MODE` env wiring in `packages/lambda-api/src/index.ts` and `shadow_would_deny` / `shadow_would_downgrade` structured logs + `shadowMode` payload in `packages/lambda-api/src/handler.ts`
  - Per-run `dropFailedSettleClauses` returning `{ dropRunIds: Set<string>; dropDedupe: boolean }`

- [ ] **Step 1: Write failing tests in `packages/aws/test/` and `packages/lambda-api/test/`**

1. `packages/aws/test/dynamo-reserve.test.ts` & `packages/aws/test/expression-safety.test.ts`:
   - `shadow mode (global and per-tenant SHADOW) delegates to core classifyShadowVerdict, returns shadowMode: true, admits over-cap/frozen/run-cap/loop/downgrade requests with negative-headroom write, preserves paid-action dedupe, replays shadow metadata on idempotency, and enforces immediately on cutover` (**Review Focus #1**).
   - `isRootRunCancellation returns true when rootIndex and dedupeIndex fail simultaneously without runIndex failing` (`v0.5.1` Minor).
   - Expression-safety test verifies bijective `ExpressionAttributeNames`/`ExpressionAttributeValues` on shadow reserve transactions and `buildSettleTransact` (with `preventedMicroUsd > 0`).
2. `packages/aws/test/dynamo-settle.test.ts`:
   - `persists preventedMicroUsd on TX# LEDGER item when > 0`.
   - `dropFailedSettleClauses drops only TTL-expired rootRunId while keeping surviving runId release intact` (`v0.5.1` Minor).
3. `packages/aws/test/dynamo-warn-cache.test.ts`:
   - `maybeSoftWarn never mutates CAP.status in global shadow mode or on per-tenant SHADOW caps, while still emitting BudgetThresholdReached` (**Review Focus #1**).
4. `packages/aws/test/in-process-transport.test.ts` & `packages/lambda-api/test/handler.test.ts`:
   - Verify `shadowMode`, `shadowDecision`, `shadowReason`, `suggestedModel`, and `"SHADOW"` `tenantStatus` are forwarded and `shadow_would_deny` / `shadow_would_downgrade` JSON logs emit cleanly.

- [ ] **Step 2: Run `@meterhold/aws` and `@meterhold/lambda-api` tests to verify RED**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm --filter @meterhold/aws test
pnpm --filter @meterhold/lambda-api test
```
Expected: FAIL on the new assertions.

- [ ] **Step 3: Implement Task 2 across `@meterhold/aws` and `@meterhold/lambda-api`**

1. Create `packages/aws/src/repo/shadow.ts`: encapsulate shadow state fetching, `@meterhold/core` `classifyShadowVerdict` invocation, and bijective shadow `TransactWriteItems` construction (`buildShadowReserveTransact`) so `dynamo-budget-repo.ts` and `clauses.ts` stay focused and cohesive.
2. Update `packages/aws/src/repo/types.ts`, `clauses.ts`, `reclaim.ts`, `warn-cache.ts`, `dynamo-budget-repo.ts`, and `in-process-transport.ts` per Spec Sections 4.1 & 4.2.D (including `shadowMode: true`, `preventedMicroUsd` on `TX#`, per-run `dropRunIds`, `isRootRunCancellation`, shared `expireReservationTransact`, and non-mutating shadow `maybeSoftWarn`).
3. Update `packages/lambda-api/src/index.ts` & `packages/lambda-api/src/handler.ts`: wire `ENFORCEMENT_MODE`, include `shadowMode`/`shadowDecision`/`shadowReason`/`suggestedModel` in `reservePayload`, and emit `shadow_would_deny` / `shadow_would_downgrade` logs.

- [ ] **Step 4: Run Task 2 verification & commit**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm --filter @meterhold/aws build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/aws test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/lambda-api build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/lambda-api test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/aws lint; pnpm --filter @meterhold/lambda-api lint; pnpm -r typecheck
```
Expected: All builds, tests, lint, and typecheck PASS.

```bash
git add packages/aws packages/lambda-api
git commit -m "feat(aws,lambda-api): add DynamoDB shadow adapter, shadow logs, and v0.5.1 cleanups"
```

---

### Task 3: CLI `export-ledger` (ISP Port + Formatters), `set-state`, `status` `"SHADOW"`, & CLI/MCP Cleanups (`packages/cli`)

**Files:**
- Create: `packages/cli/src/commands/export-ledger.ts`
- Modify: `packages/cli/src/commands/status.ts`
- Modify: `packages/cli/src/operator.ts`
- Modify: `packages/cli/src/mcp.ts`
- Modify: `packages/cli/src/commands/dev.ts`
- Modify: `packages/cli/src/index.ts`
- Create: `packages/cli/test/export-ledger.test.ts`
- Test: `packages/cli/test/status.test.ts`, `packages/cli/test/operator.test.ts`, `packages/cli/test/mcp.test.ts`, `packages/cli/test/dev.test.ts`, `packages/cli/test/args.test.ts`

**Interfaces:**
- Consumes: Task 1's `TenantStatus` (`"SHADOW"`), `EnforcementMode`, `TenantStatusBody` shadow counters, `costBucketAttr`; Task 2's `ledgerPk`, `tenantPk`, `capSk`.
- Produces:
  - `LedgerQueryPort`, `DynamoLedgerQueryAdapter`, `LedgerOutputFormatter`, `JsonLedgerFormatter`, `FormulaSafeCsvLedgerFormatter`, and `exportLedger(options: ExportLedgerOptions): Promise<ExportLedgerResult>` exported from `packages/cli/src/commands/export-ledger.ts` and `packages/cli/src/index.ts`
  - CLI commands:
    - `meterhold export-ledger --tenant <id> [--period YYYY-MM] --table <name> [--region <region>] [--format csv|json] [--category COGS|R_AND_D|EVAL|UNCLASSIFIED]`
    - `meterhold set-state --tenant <id> --state ACTIVE|THROTTLED|FROZEN|SHADOW [--period YYYY-MM] --table <name> [--region <region>]`
  - Updated `meterhold status` preserving `"SHADOW"` and `wouldBlockMicroUsd`/`shadowDeniedCount`/`shadowDowngradedCount`
  - CLI flags `meterhold dev --enforcement-mode enforce|shadow` and `meterhold set-cap --state ACTIVE|THROTTLED|FROZEN|SHADOW` (strictly rejecting invalid `--state`)

- [ ] **Step 1: Write failing tests in `packages/cli/test/`**

1. `packages/cli/test/export-ledger.test.ts` (new):
   - `paginates LedgerQueryPort / QueryCommand on LEDGER PK (zero Scan) and reconciles full period and --category filtered exports against matching CAP buckets` (**Review Focus #2**).
   - `FormulaSafeCsvLedgerFormatter neutralizes spreadsheet formula prefixes (=, +, -, @, tab, CR) and escapes RFC 4180 quotes/commas` (**Review Focus #2**).
   - `rejects invalid tenantId, period, format, or category with exitCode 1`.
2. `packages/cli/test/status.test.ts` (extend or create if absent — check existing status tests):
   - `preserves SHADOW status and renders wouldBlockMicroUsd, shadowDeniedCount, and shadowDowngradedCount over both --endpoint and --table` (**Review Focus #2**).
3. `packages/cli/test/operator.test.ts`, `mcp.test.ts`, `dev.test.ts`, `args.test.ts`:
   - `operator.test.ts`: assert `ConsistentRead: true` on `GetCommand`, 3-retry exhaustion on `ConditionalCheckFailedException`, and `setState(..., "SHADOW")`.
   - `mcp.test.ts`: `meterhold_set_tenant_state` accepts `"SHADOW"`; `meterhold_simulate_hold` rejects invalid `model` and negative/non-integer `estMicroUsd` or token counts.
   - `dev.test.ts` & `args.test.ts`: `dev --enforcement-mode shadow` (and `meterhold.config.json`) forwards `shadowMode`/`shadowDecision`/`shadowReason`; cleans up `mkdtemp` directories in `finally`; `set-state --tenant acme --state SHADOW --table t` succeeds while `set-cap --state INVALID` and `set-state --state INVALID` exit `1` without calling DynamoDB.

- [ ] **Step 2: Run CLI tests to verify RED**

Run: `Set-Location C:\Repos\meterhold; pnpm --filter meterhold test`
Expected: FAIL on the new assertions.

- [ ] **Step 3: Implement Task 3 in `packages/cli`**

1. Create `packages/cli/src/commands/export-ledger.ts` with `LedgerQueryPort`, `DynamoLedgerQueryAdapter`, `JsonLedgerFormatter`, `FormulaSafeCsvLedgerFormatter`, and `exportLedger`.
2. Update `packages/cli/src/commands/status.ts` to preserve `"SHADOW"` and shadow counterfactual fields/line.
3. Update `packages/cli/src/operator.ts`, `packages/cli/src/mcp.ts`, `packages/cli/src/commands/dev.ts`, and `packages/cli/src/index.ts` (`export-ledger`, `set-state`, `dev --enforcement-mode`, `publicReserve` forwarding `shadowMode`, strict `--state` validation).

- [ ] **Step 4: Run Task 3 verification & commit**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm --filter meterhold build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter meterhold test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter meterhold lint; pnpm --filter meterhold typecheck
```
Expected: All CLI builds, tests, lint, and typecheck PASS.

```bash
git add packages/cli
git commit -m "feat(cli): add export-ledger, set-state, shadow status rendering, and CLI/MCP validation"
```

---

### Task 4: DIP Context + `@meterhold/sdk/node` + `@meterhold/sdk/ai` Hydration + TS `holdAction` Fix + `RunTranche` Shadow Parity + Python ASGI/Agent/OTel Glue (`packages/sdk`, `packages/python`)

**Files:**
- Create: `packages/sdk/src/context.ts`
- Create: `packages/sdk/src/node/index.ts`
- Create: `packages/sdk/src/otel.ts`
- Modify: `packages/sdk/package.json`
- Modify: `packages/sdk/src/index.ts`
- Modify: `packages/sdk/src/client.ts`
- Modify: `packages/sdk/src/with-cap.ts`
- Modify: `packages/sdk/src/lease.ts`
- Modify: `packages/sdk/src/tranche.ts`
- Modify: `packages/sdk/src/ai/middleware.ts`
- Create: `packages/python/src/meterhold/integrations/fastapi.py`
- Create: `packages/python/src/meterhold/integrations/agents.py`
- Create: `packages/python/src/meterhold/otel.py`
- Modify: `packages/python/src/meterhold/_context.py`
- Modify: `packages/python/src/meterhold/_tranche_core.py`
- Modify: `packages/python/src/meterhold/integrations/__init__.py`
- Modify: `packages/python/src/meterhold/__init__.py`
- Modify: `packages/python/src/meterhold/types.py`
- Create: `packages/sdk/test/context-and-node.test.ts`, `packages/sdk/test/otel.test.ts`
- Modify: `packages/sdk/test/no-aws-dep.test.ts`, `packages/sdk/test/tranche.test.ts`, `packages/sdk/test/client.test.ts`, `packages/sdk/test/ai-middleware.test.ts`
- Create: `packages/python/tests/test_framework_and_otel.py`
- Modify: `packages/python/tests/test_tranche.py`

**Interfaces:**
- Consumes: Task 1–2 shadow response fields (`tenantStatus?: "ACTIVE" | "THROTTLED" | "SHADOW"`, `shadowMode?: boolean`, `shadowDecision`, `shadowReason`, `suggestedModel`).
- Produces:
  - Root `@meterhold/sdk`: `MeterHoldContext`, `MeterHoldContextOverrides`, `MeterHoldContextProvider`, `NullContextProvider`, `nullContextProvider`, `registerDefaultContextProvider`, `getDefaultContextProvider`, `OtelSpanLike`, `recordReserveAttributes`, `recordSettlementAttributes`, `MeterHoldClientConfig.contextProvider?`, `ReserveResponse` shadow fields.
  - Subpath `@meterhold/sdk/node`: `AsyncLocalContextProvider`, `nodeContextProvider`, `withMeterHoldContext`, `getNodeMeterHoldContext`, `createMeterHoldMiddleware`, `withRequestContext`.
  - Subpath `@meterhold/sdk/ai`: `meterholdMiddleware` supporting omitted `tenantId` when ambient context is active.
  - Python `meterhold`: frozen `MeterHoldContext`, `MeterHoldAsgiMiddleware`, signature-preserving `guard_agent_step`, `record_reserve_attributes`, `record_settlement_attributes`, `ReserveResponse` shadow fields, `_TrancheCore` local shadow parity.

- [ ] **Step 1: Write failing tests in `packages/sdk/test/` and `packages/python/tests/`**

1. `packages/sdk/test/context-and-node.test.ts` (new) & `packages/sdk/test/ai-middleware.test.ts`:
   - `AsyncLocalContextProvider isolates concurrent scopes, freezes context snapshots, clears keys only on explicit null (preserving parent keys on undefined), supports per-client injection + Symbol.for fallback, and fails closed on tenantId mismatch` (**Review Focus #3**).
   - `createMeterHoldMiddleware and withRequestContext pass through when extractTenant returns undefined (never hydrating baggage tenant), bind context + rootRun baggage when authenticated, and short-circuit HTTP 400 on baggage tenant mismatch` (**Review Focus #3**).
   - `meterholdMiddleware (@meterhold/sdk/ai) hydrates omitted tenantId from active @meterhold/sdk/node context and fails closed with VALIDATION_ERROR when no tenantId is bound` (**Review Focus #3**).
2. `packages/sdk/test/client.test.ts`:
   - `holdAction retries transient settle UNAVAILABLE once after fn() succeeds and NEVER cancels a completed paid action at $0 if settle still fails` (**Review Focus #3**).
3. `packages/sdk/test/tranche.test.ts` & `packages/python/tests/test_tranche.py`:
   - `RunTranche mirrors server shadowMode: true locally — does not throw LOOP_DETECTED, RUN_BUDGET_EXCEEDED, or maxRefills, does not downgrade THROTTLED models, and records shadowWouldDenySteps/shadowWouldDowngradeSteps in tranche receiptSummary` (**Review Focus #1**).
   - `-v2:0` custom rate-card fallthrough vector (`v0.5.1` Minor).
4. `packages/sdk/test/otel.test.ts` (new) & `packages/sdk/test/no-aws-dep.test.ts`:
   - OTel canonical `meterhold.*` attributes (including `meterhold.shadow_mode`, `meterhold.shadow_decision`, `meterhold.shadow_reason`) and zero `node:*` imports outside `packages/sdk/src/node/` (**Review Focus #5**).
5. `packages/python/tests/test_framework_and_otel.py` (new):
   - `test_asgi_middleware_isolation_passthrough_and_baggage_conflict` (**Review Focus #3**).
   - `test_guard_agent_step_preserves_signature_and_adapts_tranche_and_client_sync_and_async`: verifies `inspect.signature(wrapped) == inspect.signature(original)`, `functools.wraps` metadata, frozen `MeterHoldContext` immutability (`FrozenInstanceError`), deterministic `step_fingerprint`, and `salvage-final-answer` (**Review Focus #3**).
   - `test_otel_record_reserve_and_settlement_attributes`.

- [ ] **Step 2: Run SDK and Python tests to verify RED**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm --filter @meterhold/sdk build; pnpm --filter @meterhold/sdk test
$env:PYTHONPATH = "packages/python/src"; python -W error::ResourceWarning -m unittest discover -s packages/python/tests -v
```
Expected: FAIL on the new tests.

- [ ] **Step 3: Implement Task 4 in `@meterhold/sdk` and `packages/python`**

1. TypeScript (`packages/sdk`):
   - Add `"./node"` export in `packages/sdk/package.json`.
   - Implement `packages/sdk/src/context.ts` (`MeterHoldContextProvider`, `NullContextProvider`, frozen `MeterHoldContext`, `Symbol.for("meterhold.sdk.defaultContextProvider")` registry, explicit-`null` merge, strict tenant conflict check — zero `node:*`).
   - Implement `packages/sdk/src/node/index.ts` (`AsyncLocalContextProvider`, `nodeContextProvider`, `withMeterHoldContext`, `getNodeMeterHoldContext`, `createMeterHoldMiddleware`, `withRequestContext`).
   - Implement `packages/sdk/src/otel.ts`.
   - Update `packages/sdk/src/client.ts` (context hydration, optional `tenantId?: string` on `holdAction`, and **exception-safe `holdAction`** separating `fn()` `try/catch` from `settle(COMPLETED)` with 1 retry on `MeterHoldUnavailableError`), `packages/sdk/src/with-cap.ts`, `packages/sdk/src/lease.ts`, `packages/sdk/src/ai/middleware.ts` (preserve `undefined` `tenantId` in `mergeRequest`), and `packages/sdk/src/tranche.ts` (local `#shadowMode` parity).
2. Python (`packages/python`):
   - Ensure `MeterHoldContext` in `_context.py` is `@dataclass(frozen=True, slots=True)`.
   - Update `types.py` & `_tranche_core.py` (`shadowMode` + local shadow parity in `_TrancheCore`).
   - Implement `integrations/fastapi.py` (`MeterHoldAsgiMiddleware` with `__slots__` and `response_started` guard), `integrations/agents.py` (`_SyncStepGateAdapter` / `_AsyncStepGateAdapter` + `inspect.signature`-preserving `guard_agent_step`), and `otel.py`, re-exporting from `integrations/__init__.py` and `__init__.py`.

- [ ] **Step 4: Run Task 4 verification & commit**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm --filter @meterhold/sdk build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/sdk test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/sdk lint; pnpm --filter @meterhold/sdk typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$env:PYTHONPATH = "packages/python/src"; python -W error::ResourceWarning -m unittest discover -s packages/python/tests -v
```
Expected: All SDK and Python tests PASS with zero warnings.

```bash
git add packages/sdk packages/python
git commit -m "feat(sdk,python): add DIP context/node subpath, tranche shadow parity, holdAction fix, and ASGI/agent/OTel glue"
```

---

### Task 5: Modular `npx meterhold replay` (`LogFormatParser` Chain, `ReplayRecordSource`, `ReplayReportRenderer`, `--sample`/`--html`/`--markdown`) & Proof Benchmarks (`packages/cli`, `benchmarks/`)

**Files:**
- Create: `packages/cli/src/commands/replay-parsers.ts`
- Create: `packages/cli/src/commands/replay-sources.ts`
- Create: `packages/cli/src/commands/replay-sample.ts`
- Create: `packages/cli/src/commands/replay-renderers.ts`
- Modify: `packages/cli/src/commands/replay.ts`
- Modify: `packages/cli/src/index.ts`
- Create: `benchmarks/burst-overshoot.mjs`
- Create: `benchmarks/tranche-amortization.mjs`
- Modify: `benchmarks/README.md`
- Test: `packages/cli/test/replay.test.ts`, `packages/cli/test/args.test.ts`

**Interfaces:**
- Consumes: Task 1's `@meterhold/core` rate card & state machine; Task 3's CLI `parseArgs`.
- Produces:
  - `LogFormatParser`, `OpenAiUsageParser`, `LangfuseObservationParser`, `AnthropicUsageParser`, `GenericSpendLogParser`, `LogRecordNormalizerChain` (`replay-parsers.ts`)
  - `ReplayRecordSource`, `SampleRecordSource`, `JsonlRecordSource`, `CsvRecordSource`, `JsonArrayRecordSource` (`replay-sources.ts`)
  - `buildSampleReplayRecords(): string[]` (`replay-sample.ts`)
  - `ReplayReportRenderer`, `TextReplayRenderer`, `JsonReplayRenderer`, `MarkdownReplayRenderer`, `HtmlReplayRenderer`, `renderReplayMarkdown`, `renderReplayHtml` (`replay-renderers.ts`)
  - CLI flags `meterhold replay [<file> | --sample] [--html <path>] [--markdown] [--json]`
  - Runnable `benchmarks/burst-overshoot.mjs` and `benchmarks/tranche-amortization.mjs`

- [ ] **Step 1: Write failing tests in `packages/cli/test/replay.test.ts` and `packages/cli/test/args.test.ts`**

1. `packages/cli/test/replay.test.ts`:
   - `runs built-in --sample deterministically with zero network calls and writes offline XSS-safe --html and --markdown reports` (**Review Focus #4**): blocks `fetch`/`http`/`https`, verifies `loopObservability === "observed"`, `longContextCliffs.calls > 0`, `baseline.negativeMarginTenantMonths > 0`, `projected.recoverableMarginMicroUsd > 0`, valid Markdown table, inline `<svg` HTML5 with zero external URLs, and entity-escapes `<script>alert(1)</script>` in `HtmlReplayRenderer`.
   - `LogRecordNormalizerChain isolates OpenAiUsageParser inclusive cached-token subtraction from AnthropicUsageParser disjoint fields and parses LangfuseObservationParser JSONL` (**Review Focus #4**).
2. `packages/cli/test/args.test.ts`:
   - Rejects passing both `<file>` and `--sample`, rejects `--json` + `--markdown` together, and accepts `replay --sample --html out.html --markdown`.

- [ ] **Step 2: Run CLI replay tests to verify RED**

Run: `Set-Location C:\Repos\meterhold; pnpm --filter meterhold test -- replay.test.ts args.test.ts`
Expected: FAIL on the new assertions.

- [ ] **Step 3: Implement Task 5 (`replay-*.ts` OOP modules & `benchmarks/`)**

1. Extract and implement `replay-parsers.ts` (`LogFormatParser` Chain of Responsibility), `replay-sample.ts`, `replay-sources.ts` (`ReplayRecordSource` implementations), and `replay-renderers.ts` (`ReplayReportRenderer` strategies), slimming `replay.ts` into a clean orchestrator while preserving 100% backward compatibility with all existing `replay` exports and tests.
2. Wire `--sample`, `--markdown`, `--html` in `packages/cli/src/index.ts`.
3. Create `benchmarks/burst-overshoot.mjs`, `benchmarks/tranche-amortization.mjs`, and update `benchmarks/README.md`.

- [ ] **Step 4: Run Task 5 verification & commit**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm --filter meterhold build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter meterhold test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node benchmarks/burst-overshoot.mjs --markdown; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node benchmarks/tranche-amortization.mjs --markdown; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter meterhold lint; pnpm --filter meterhold typecheck
```
Expected: All replay tests, both benchmarks (0 micro-USD overshoot, `>= 80%` tranche call reduction), lint, and typecheck PASS.

```bash
git add packages/cli benchmarks
git commit -m "feat(cli,benchmarks): refactor replay into Strategy/Chain parsers & renderers and add proof benchmarks"
```

---

### Task 6: Terraform (`enforcement_mode`, `enable_ops_alarms` with `notBreaching`, Atomic `.tmp` Download), AWS CDK Blueprint, Docs, Lockstep `0.6.0` Bump & Full Verification Gate

**Files:**
- Create: `infra/terraform/alarms.tf`, `C:\Repos\terraform-aws-meterhold\alarms.tf`
- Modify: `infra/terraform/variables.tf`, `infra/terraform/lambda.tf`
- Modify: `C:\Repos\terraform-aws-meterhold\variables.tf`, `C:\Repos\terraform-aws-meterhold\lambda.tf`, `C:\Repos\terraform-aws-meterhold\README.md`
- Modify: `scripts/check-terraform-sync.mjs`, `scripts/test-polyglot-contract.mjs`
- Create: `docs/guides/aws-cdk-blueprint.md`
- Modify: `docs/README.md`, `docs/DATA_MODEL.md`, `docs/SECURITY_REVIEW.md`, `docs/guides/python-sdk.md`, `docs/guides/troubleshooting.md`, `README.md`, `openapi.yaml`, `CHANGELOG.md`
- Modify (lockstep `0.6.0`): `packages/core/package.json`, `packages/aws/package.json`, `packages/sdk/package.json`, `packages/cli/package.json`, `packages/lambda-api/package.json`, `packages/python/pyproject.toml`, `packages/python/src/meterhold/__init__.py`, `packages/lambda-api/src/handler.ts`, `packages/cli/src/commands/dev.ts`, `packages/cli/src/mcp.ts`
- Update version assertions: `packages/cli/test/dev.test.ts`, `packages/cli/test/mcp.test.ts`, `packages/lambda-api/test/handler.test.ts`, `packages/lambda-api/test/openapi-contract.test.ts`, `packages/python/tests/test_client_and_helpers.py`
- Regenerate: `llms.txt`, `llms-full.txt` (`pnpm run gen:llms`)

**Interfaces:**
- Consumes: Tasks 1–5 (`ENFORCEMENT_MODE`, `shadowMode`, shadow structured log event names, `export-ledger`, `set-state`, `@meterhold/sdk/node`, Python ASGI/agents/OTel, `replay --sample --html`, benchmarks).
- Produces: Synchronized `v0.6.0` Terraform modules across both repos, AWS CDK blueprint, updated docs/OpenAPI/CHANGELOG/llms, green polyglot contract suite, green 13-check release verification gate.

- [ ] **Step 1: Add failing parity checks to `scripts/check-terraform-sync.mjs` and run RED**

Extend `scripts/check-terraform-sync.mjs` to enforce:
1. `enforcement_mode` (`type = string`, `default = "enforce"`) and `enable_ops_alarms` (`type = bool`, `default = false`) in `variables.tf`.
2. `ENFORCEMENT_MODE = var.enforcement_mode` in `lambda.tf`.
3. `alarms.tf` exists in both primary and companion repos, matches byte-for-byte (normalized LF), defines the 6 log metric filters + 3 CloudWatch alarms gated on `var.enable_ops_alarms`, and sets `treat_missing_data = "notBreaching"` on every `aws_cloudwatch_metric_alarm` (**Review Focus #5**).

Run: `Set-Location C:\Repos\meterhold; node scripts/check-terraform-sync.mjs --require`
Expected: FAIL reporting missing `enforcement_mode` / `enable_ops_alarms` / `alarms.tf`.

- [ ] **Step 2: Update Terraform in `infra/terraform/` and `C:\Repos\terraform-aws-meterhold\`**

1. Add `variable "enforcement_mode"` (`default = "enforce"`, validated `contains(["enforce", "shadow"], ...)`) and `variable "enable_ops_alarms"` (`type = bool`, `default = false`, noting standard AWS CloudWatch custom metric/alarm fees `~$2.10/mo` outside Free Tier) to both `variables.tf` files (updating `lambda_zip_url` comment to `v0.6.0` in companion `variables.tf`).
2. Create symmetric `alarms.tf` in both repos per Spec Section 4.2.B with `treat_missing_data = "notBreaching"` on all 3 alarms.
3. Update `lambda.tf` in both repos: wire `ENFORCEMENT_MODE = var.enforcement_mode`, gate `s3_key = var.lambda_s3_bucket != null ? var.lambda_s3_key : null`, add `trimspace(...) != ""` precondition guards (**Review Focus #5**), and harden companion `local-exec` `curl` to download to `"$ZIP_PATH.tmp"` (`curl -fsSL -o "$ZIP_PATH.tmp" -- "$ZIP_URL"`), verify Base64 SHA-256, and atomically `mv -f "$ZIP_PATH.tmp" "$ZIP_PATH"` (deleting `.tmp` on error/mismatch).
4. Validate with `node scripts/check-terraform-sync.mjs --require` and `terraform init -backend=false -input=false; terraform validate` in both repos (removing any untracked `.terraform.lock.hcl` afterwards).

- [ ] **Step 3: Author `docs/guides/aws-cdk-blueprint.md`, update docs/README/OpenAPI, extend `test:polyglot`, and bump lockstep `0.6.0`**

1. Create `docs/guides/aws-cdk-blueprint.md` (TypeScript & Python CDK v2 stack mirroring `infra/terraform`) and link it from `docs/README.md` (along with the `v0.6.0` design spec).
2. Update `docs/DATA_MODEL.md` (`preventedMicroUsd` on `TX#`, `shadowMode` + shadow fields on `CAP#`/`RES#`), `docs/SECURITY_REVIEW.md` & `docs/guides/troubleshooting.md` (paid-action dedupe preservation during Shadow Mode, `enable_ops_alarms`, `@meterhold/sdk/node` boundary), `docs/guides/python-sdk.md` (ASGI FastAPI middleware, `guard_agent_step`, OTel), `README.md` (above-the-fold architecture diagram, `--sample --html` quick start, Shadow Mode, CDK blueprint link), and `C:\Repos\terraform-aws-meterhold\README.md` (`enforcement_mode`, `enable_ops_alarms`).
3. Update `openapi.yaml` (`info.version: "0.6.0"`, `/health` example `"0.6.0"`, `shadowMode`, `shadowDecision`, `shadowReason`, `suggestedModel`, `"SHADOW"` status) and add `## [0.6.0] — 2026-12-27` to `CHANGELOG.md`.
4. Bump `"0.5.1"` -> `"0.6.0"` across all 10 version files + 5 version test assertions + `scripts/test-polyglot-contract.mjs`, and extend `scripts/test-polyglot-contract.mjs` to exercise live Shadow Mode (`--enforcement-mode shadow` with both direct reserves and `RunTranche` in TS & Python) + TS `@meterhold/sdk/node` & Python `MeterHoldAsgiMiddleware` context parity!
5. Run `pnpm run build` and `pnpm run gen:llms`.

- [ ] **Step 4: Run the full 13-check `v0.6.0` verification gate**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm run check:rate-cards; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run lint; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run typecheck; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$env:PYTHONPATH = "packages/python/src"; python -W error::ResourceWarning -m unittest discover -s packages/python/tests -v; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run test:polyglot; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node benchmarks/burst-overshoot.mjs --markdown; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node benchmarks/tranche-amortization.mjs --markdown; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run build:lambda; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/check-terraform-sync.mjs --require; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run check:docs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run check:llms; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```
Expected: All 13 checks exit `0` with zero warnings and zero errors.

- [ ] **Step 5: Commit Task 6 on feature branches in both repos**

```bash
# In C:\Repos\meterhold
git add infra/terraform scripts docs packages README.md openapi.yaml CHANGELOG.md llms.txt llms-full.txt
git commit -m "chore(release): add terraform ops alarms, enforcement_mode, CDK blueprint, docs, and bump to 0.6.0"

# In C:\Repos\terraform-aws-meterhold (separate branch/PR)
git add alarms.tf variables.tf lambda.tf README.md
git commit -m "feat(v0.6.0): add enforcement_mode, enable_ops_alarms, atomic zip download, and S3 precondition hardening"
```
