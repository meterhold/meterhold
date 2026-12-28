# MeterHold `v0.6.0` — Launch Magnet, Shadow Rollout & Day-1 Client Ops Design Spec

- **Date:** 2026-12-27
- **Status:** Approved
- **Target Release:** `v0.6.0` (lockstep across `@meterhold/core`, `@meterhold/aws`, `@meterhold/sdk`, `meterhold` CLI, `@meterhold/lambda-api`, Python `meterhold`, `openapi.yaml`, and companion `meterhold/terraform-aws-meterhold`)
- **Governing ADR:** [ADR-0003: Post-v0.5.1 Roadmap Sequencing & Schema Evolution Boundaries](../adr/0003-post-v0.5.1-roadmap-sequencing-and-schema-boundaries.md)

---

## 1. Intent & Why Now

MeterHold `v0.5.1` ships a hardened, zero-proxy DynamoDB pre-authorization ledger across TypeScript and Python. Ahead of public January launch announcements and immediate client AWS rollouts, `v0.6.0` executes **Horizon 1 of ADR-0003** — delivering **zero DynamoDB schema migrations** while solving the two highest-leverage real-world gaps under Principal-grade Hexagonal Architecture and OOP/SOLID standards:

1. **Zero-Risk Client Rollout & Day-1 Operations:** Production CTOs will not flip hard `429` budget cutoffs on Day 1 without observing real traffic first. `v0.6.0` adds **Shadow / Observe-Only Mode** (`enforcement_mode = "shadow" | "enforce"` + per-tenant `SHADOW` status, including client-side `RunTranche` shadow parity), **CFO GAAP ledger export** (`meterhold export-ledger`), **live state cutover CLI** (`meterhold set-state`), **opt-in CloudWatch ops alarms** (`enable_ops_alarms`), a copy-pasteable **AWS CDK blueprint**, TypeScript `holdAction` settlement exception-safety parity, and resolves every deferred `v0.5.1` Minor item.
2. **60-Second Launch Magnet & Framework Ergonomics:** Prospects and peers evaluating MeterHold from LinkedIn or GitHub need instant visual proof and copy-paste integration in real stacks without touching AWS first. `v0.6.0` adds **executive HTML/Markdown/sample Margin Autopsy reports** + OpenAI/Anthropic/Langfuse log auto-detection in `npx meterhold replay`, **zero-dependency framework & OpenTelemetry glue** (`@meterhold/sdk/node` `AsyncLocalStorage`, Vercel AI `@meterhold/sdk/ai` ambient context composition, OTel span attributes, Python pure-ASGI FastAPI middleware and signature-preserving LangGraph/Agents step guards), and **reproducible 20-way burst overshoot & 30-step `RunTranche` proof benchmarks**.

---

## 2. Goals, Non-Goals, Anti-Goals & Architectural Standards

### Goals
1. Ship **Shadow / Observe-Only Mode** across `@meterhold/core` (single-source `shadow-policy.ts` Domain Policy), `@meterhold/aws` (`repo/shadow.ts` adapter), `@meterhold/lambda-api`, `@meterhold/sdk` (including `RunTranche` local shadow parity), `packages/python` (including `_TrancheCore` local shadow parity), `meterhold` CLI (`dev`, `status`, `set-cap`, `set-state`, `mcp`), `openapi.yaml`, and both Terraform modules while preserving exact integer ledger arithmetic (`spent + reserved + headroom === hardCap`).
2. Ship **Day-1 Client Ops & Cleanup**: `meterhold export-ledger` (ISP `LedgerQueryPort` + `JsonLedgerFormatter` / `FormulaSafeCsvLedgerFormatter` strategies over zero-`Scan` paginated `LEDGER` queries with `CAP` reconciliation), `meterhold set-state`, opt-in Terraform `enable_ops_alarms` (`treat_missing_data = "notBreaching"` in synced `alarms.tf`), `docs/guides/aws-cdk-blueprint.md`, TypeScript `holdAction` exception-safety fix, and all 6 deferred `v0.5.1` Minor backlog items from ADR-0003 Section 3.
3. Ship **Zero-Dependency Framework & OTel Glue**:
   - TypeScript: Dependency-Inverted `MeterHoldContextProvider` + `NullContextProvider` in Edge-safe root `@meterhold/sdk`; encapsulated `AsyncLocalContextProvider` + HTTP/Fetch middleware in `@meterhold/sdk/node` (with `Symbol.for("meterhold.sdk.defaultContextProvider")` cross-realm registry fallback); seamless ambient `tenantId` hydration in `@meterhold/sdk/ai` `meterholdMiddleware`; structural OTel span-attribute helpers.
   - Python: frozen immutable `MeterHoldContext`, pure-ASGI `MeterHoldAsgiMiddleware` (`__slots__` + `response_started` state guard), Adapter-backed & `inspect.signature`-preserving `guard_agent_step` (LangGraph/Agents SDK compatible), and structural OTel span-attribute helpers — all with `dependencies = []`.
4. Ship **Modular Executive `npx meterhold replay` Reports & Reproducible Benchmarks**: decompose `replay` via `LogFormatParser` Chain of Responsibility (`replay-parsers.ts`), `ReplayRecordSource` (`replay-sources.ts`), and `ReplayReportRenderer` Strategy (`replay-renderers.ts`) supporting `--html <path>`, `--markdown`, `--sample`, and OpenAI Usage CSV / Anthropic / Langfuse logs, plus `benchmarks/burst-overshoot.mjs` and `benchmarks/tranche-amortization.mjs`.

### Non-Goals (Deferred per ADR-0003)
- **No Horizon 2 (`v0.7.0`) features:** No `POST /v1/tenants/{id}/credits` credit grants and no deployable DynamoDB Streams Stripe/webhook outbox Lambda.
- **No Horizon 3 (`v0.8.0+`) features:** No N-way tenant cap shard striping (`capShards: N`), no custom billing anniversary cycles, no dynamic SSM/S3 rate-card polling, and no KMS CMK encryption wiring.
- **No hosted web UI dashboard or published CDK npm/PyPI library.**

### Anti-Goals & Architectural Invariants
- Zero `dynamodb:Scan` anywhere in code, tests, CLI, or IAM policies.
- Zero DynamoDB key or GSI migrations (100% compatible with deployed `v0.5.1` tables).
- **Hexagonal Single-Source Domain Rules:** `@meterhold/core` remains 100% pure TypeScript (zero `@aws-sdk/*`, HTTP, or `fetch` imports) and owns `classifyShadowVerdict` in `packages/core/src/domain/shadow-policy.ts`; `@meterhold/aws` delegates domain classification to `@meterhold/core` rather than duplicating policy rules.
- `@meterhold/sdk` keeps `"dependencies": {}` and **zero `node:*` imports outside `packages/sdk/src/node/`** (root `@meterhold/sdk` and `@meterhold/sdk/ai` stay Cloudflare Workers / Edge / browser compatible).
- `packages/python` keeps `dependencies = []`, PEP 561 `py.typed`, and passes `python -W error::ResourceWarning -m unittest`.
- Preserve `hashicorp/aws >= 5.0, < 7.0` (`hash_key`/`range_key` in `dynamodb.tf`).
- Zero prompts, completions, PII, secrets, or raw auth headers logged anywhere; `npx meterhold replay` remains 100% offline (zero network egress, including `--html` reports with zero external CDN assets).

---

## 3. Approaches Considered

| Approach | Summary | Trade-Offs | Decision |
| :--- | :--- | :--- | :--- |
| **A. Shadow-Mode via Unbounded Negative Headroom (`RES#` Committed Normally) + Pure Domain Policy** | Single `classifyShadowVerdict` in `@meterhold/core`; shadow-admitted reserves return `shadowMode: true` and commit normal `RES#` + `CAP#`/`RUN#` items relaxing only `headroomMicroUsd >= :est` and `#status` guards (`headroomMicroUsd` may go `< 0`), while `/v1/settle` runs unchanged and `RunTranche` mirrors `shadowMode` client-side. | Preserves `spent + reserved + headroom === hardCap` and `reservedMicroUsd >= :est` on settle with zero migration on `"enforce"` cutover; eliminates rule drift between in-memory and DynamoDB engines and prevents client-side `RunTranche` split-brain. | **Chosen** |
| **B. Shadow-Mode via `$0`-Hold Dummy Reservations** | Shadow-admitted reserves store `estMicroUsd = 0` on `RES#` and skip `reservedMicroUsd` updates. | Breaks `reservedMicroUsd` visibility for concurrent in-flight shadow calls and forces special-case branching in `reclaimExpired` and `settle`. | Rejected |
| **C. Explicit `MeterHoldContextProvider` Port + `NullContextProvider` + `@meterhold/sdk/node` Subpath** | Root `@meterhold/sdk` defines `MeterHoldContextProvider` with immutable `NullContextProvider`; `@meterhold/sdk/node` provides `AsyncLocalContextProvider` (injectable per client + `Symbol.for(...)` cross-realm fallback). | Preserves zero runtime deps, Edge safety, Dependency Inversion, and Next.js/Webpack dual-module-graph resilience without publishing a 5th npm package. | **Chosen** |

---

## 4. Detailed Technical Specification

### 4.1 Shadow / Observe-Only Mode (`@meterhold/core`, `@meterhold/aws`, `@meterhold/lambda-api`, SDKs, CLI, Terraform)

#### Types, Domain Policy & Configuration
- **`@meterhold/core` (`packages/core/src/domain/types.ts` & `packages/core/src/domain/shadow-policy.ts`):**
  - `export type TenantStatus = "ACTIVE" | "THROTTLED" | "FROZEN" | "SHADOW";`
  - `export type EnforcementMode = "enforce" | "shadow";`
  - `export type ShadowDecision = "WOULD_DENY" | "WOULD_DOWNGRADE";`
  - `export type ShadowReason = "BUDGET_EXCEEDED" | "RUN_BUDGET_EXCEEDED" | "LOOP_DETECTED" | "TENANT_FROZEN" | "THROTTLED_DOWNGRADE" | "CAP_OVERFLOW_DOWNGRADE";`
  - Extend `CapRecord` & `TenantStatusBody` with optional counters:
    - `wouldBlockMicroUsd?: number`
    - `shadowDeniedCount?: number`
    - `shadowDowngradedCount?: number`
  - Extend `ReservationRecord` & `ReserveSuccess` (and SDK `ReserveResponse` / Python `ReserveResponse` / `openapi.yaml`):
    - `tenantStatus?: "ACTIVE" | "THROTTLED" | "SHADOW"`
    - `shadowMode?: boolean` (`true` whenever global `enforcementMode === "shadow"` or `cap.status === "SHADOW"` governed the admission)
    - `shadowDecision?: ShadowDecision`
    - `shadowReason?: ShadowReason`
    - `suggestedModel?: string`
  - Add `enforcementMode?: EnforcementMode` (default `"enforce"`) to `EngineConfig`, `InMemoryBudgetOptions`, `DynamoBudgetOptions`, `DevServerOptions`, and `MeterHoldAwsOptions`.
  - **Single-Source Domain Policy (`packages/core/src/domain/shadow-policy.ts`):**
    - `isShadowActive(enforcementMode?: EnforcementMode, capStatus?: TenantStatus): boolean`
    - `classifyShadowVerdict(input: ShadowVerdictInput): ShadowVerdict` — evaluates in deterministic priority order:
      1. `loopDetected` -> `WOULD_DENY` / `LOOP_DETECTED` (+ `suggestedModel` if distinct rescue exists)
      2. `capStatus === "FROZEN"` -> `WOULD_DENY` / `TENANT_FROZEN`
      3. `runExceeded` (`runId` or `rootRunId` cap exceeded) -> `WOULD_DENY` / `RUN_BUDGET_EXCEEDED`
      4. Cap overflow (`!fitsBudget(spent, reserved, primaryEst, hardCap)`): if `kind !== "action"` and distinct cheaper `rescueModel` fits budget -> `WOULD_DOWNGRADE` / `CAP_OVERFLOW_DOWNGRADE` / `suggestedModel: rescueModel`; else -> `WOULD_DENY` / `BUDGET_EXCEEDED` (`emitBreachAlert: true`)
      5. Throttled tier-down (`kind !== "action"` and distinct `rescueModel` fits budget and (`capStatus === "THROTTLED"` or (`globalShadow && autoThrottleOnSoftWarn && crossesSoftWarn(spent, reserved, hardCap, softWarnPct)`))) -> `WOULD_DOWNGRADE` / `THROTTLED_DOWNGRADE` / `suggestedModel: rescueModel`
      6. Within budget & unthrottled -> `{ shadowMode: true, emitBreachAlert: false }` (no `shadowDecision`).
- **Lambda, CLI & Terraform Wiring:**
  - Lambda env: `ENFORCEMENT_MODE` (`"shadow"` enables shadow mode; any other value or unset defaults to `"enforce"` — fail-safe).
  - Terraform (`infra/terraform` + `terraform-aws-meterhold`): `variable "enforcement_mode"` (`type = string`, `default = "enforce"`, `validation { condition = contains(["enforce", "shadow"], var.enforcement_mode) }`) wired to `ENFORCEMENT_MODE = var.enforcement_mode` in `lambda.tf`, enforced in `scripts/check-terraform-sync.mjs`.
  - CLI:
    - `meterhold dev --enforcement-mode enforce|shadow` (plus `enforcementMode` in `meterhold.config.json`).
    - `meterhold set-cap --state ACTIVE|THROTTLED|FROZEN|SHADOW` and **new** `meterhold set-state --tenant <id> --state ACTIVE|THROTTLED|FROZEN|SHADOW [--period YYYY-MM] --table <name> [--region <region>]`.
    - `meterhold status` (`packages/cli/src/commands/status.ts`): preserve `"SHADOW"` in `statusField`, include `wouldBlockMicroUsd`/`shadowDeniedCount`/`shadowDowngradedCount`, and render a `Shadow Counterfactual` summary line when shadow status or counters exist.
    - MCP `meterhold_set_tenant_state` accepting `"SHADOW"` in both `inputSchema.enum` and runtime validation.

#### Exact Server, DynamoDB & Client `RunTranche` Behavioral Semantics
1. **Protocol/config & side-effect dedupe invariants NEVER shadowed:** `400 VALIDATION_ERROR`, `400 UNKNOWN_MODEL`, `401 UNAUTHORIZED`, `404 TENANT_CAP_NOT_FOUND`, `409 IDEMPOTENCY_CONFLICT`, `413 PAYLOAD_TOO_LARGE`, and **paid-action idempotency (`DEDUPED_REPLAY` / `409 IN_FLIGHT_CONFLICT`)** ALWAYS retain their normal behavior in Shadow Mode (action dedupe prevents duplicate external side effects such as double Stripe charges, whereas Shadow Mode relaxes budget/loop/freeze cutoffs).
2. **DynamoDB Shadow Adapter (`packages/aws/src/repo/shadow.ts`):**
   - **Happy path (`enforcementMode === "enforce"` and tenant is `ACTIVE`):** Zero extra reads, zero overhead.
   - **When `enforcementMode === "shadow"` OR after primary failure reveals `cap.status === "SHADOW"`:**
     - Run `reclaimExpired` once (`!retried`) before recording any over-cap shadow denial so expired leases never inflate `wouldBlockMicroUsd`.
     - Delegate verdict classification to `@meterhold/core`'s `classifyShadowVerdict(...)`.
     - Commit via atomic shadow `TransactWriteItems` admitting `approvedModel = prepared.model`, `est = primary`, `downgraded = false`, `shadowMode = true`:
       - `CAP` update relaxes `headroomMicroUsd >= :est` and `#status` guards (still requiring `attribute_exists(PK)` or seeding when `seedCap > 0`), decrements `headroomMicroUsd` (allowed `< 0`), increments `reservedMicroUsd`, and conditionally increments `wouldBlockMicroUsd` / `shadowDeniedCount` (`WOULD_DENY`) or `shadowDowngradedCount` (`WOULD_DOWNGRADE`).
       - `RES` put persists `shadowMode: true` plus optional `shadowDecision`, `shadowReason`, `suggestedModel` for idempotent replay fidelity.
       - `RUN` / `ROOT_RUN` updates relax `headroomMicroUsd >= :est` while preserving `spent + reserved + headroom === hardCap` and updating `recentFingerprints`.
   - **Strict Non-Mutating Shadow Status Rule (`autoThrottleOnSoftWarn` + `BudgetThresholdReached`):**
     - Whenever shadow semantics apply (`enforcementMode === "shadow"` OR `cap.status === "SHADOW"`), `maybeSoftWarn` / `finishCommit` claim `lastWarnAlertEpoch` and emit `BudgetThresholdReached` **without mutating `#status`** (`ACTIVE` stays `ACTIVE`, `SHADOW` stays `SHADOW`, `FROZEN` stays `FROZEN`) so Day-8 cutover to `"enforce"` starts clean.
     - Under `enforcementMode === "enforce"` with `autoThrottleOnSoftWarn === true`, `maybeSoftWarn` conditions `#status = :throttled` on `#status = :active` (never overwriting `FROZEN` or `SHADOW`), falling back to setting only `lastWarnAlertEpoch = :now` when `Item.status === "SHADOW"` lacks `lastWarnAlertEpoch`.
     - Emit cooldown-gated `BudgetBreached` when `verdict.emitBreachAlert === true`.
3. **Structured Lambda Logs (`packages/lambda-api/src/handler.ts`):**
   - `WOULD_DENY` -> `{ level: "warn", event: "shadow_would_deny", statusCode: 200, tenantId, reservationId, shadowReason, suggestedModel? }`.
   - `WOULD_DOWNGRADE` -> `{ level: "info", event: "shadow_would_downgrade", statusCode: 200, tenantId, reservationId, shadowReason, suggestedModel? }`.
4. **Client-Side `RunTranche` Shadow Parity (`packages/sdk/src/tranche.ts` & `packages/python/src/meterhold/_tranche_core.py`):**
   - Whenever an acquired block returns `shadowMode === true` (or `tenantStatus === "SHADOW"`), the tranche activates local shadow mode (`#shadowMode = true` / `self._shadow_mode = True`).
   - Under local shadow mode, `RunTranche` / `_TrancheCore` still tracks fingerprints and local spend counters accurately, **never** throws local `LOOP_DETECTED` or `RUN_BUDGET_EXCEEDED` (including `maxRefills`), **never** downgrades `approvedModel` to `fallbackModel` on `THROTTLED` or local run-cap overflow (always admitting `requestedModel` with `downgraded: false`, refilling blocks from the shadow-enabled server as needed), increments local `shadowWouldDenySteps` / `shadowWouldDowngradeSteps` counters, and records optional `shadowMode: true`, `shadowWouldDenySteps`, `shadowWouldDowngradeSteps` in `meterhold.tranche.v1` `receiptSummary` when `> 0`.

---

### 4.2 Day-1 Client Ops, TypeScript `holdAction` Exception Safety & `v0.5.1` Backlog Cleanup

#### A. `meterhold export-ledger` (`packages/cli/src/commands/export-ledger.ts`) — ISP Port & Formatter Strategies
- **Optional `preventedMicroUsd` Attribute on New `TX#` `LEDGER` Rows (Zero Table Migration):** Persist optional `preventedMicroUsd` on newly settled `TX#` `LEDGER` items when `prevented.preventedMicroUsd > 0` in `packages/core/src/domain/types.ts` (`LedgerRecord`), `packages/core/src/domain/state-machine.ts`, and `packages/aws/src/repo/clauses.ts` (`buildSettleTransact`). Pre-`v0.6.0` rows default to `0`; `reconciliation.capPreventedMicroUsd` additionally reflects `CAP#<period>.preventedMicroUsd` (including `DEDUPED_REPLAY` savings).
- **OOP / ISP Architecture:**
  - `export interface LedgerQueryPort` (`queryLedgerPage`, `getCapItem`) implemented by `DynamoLedgerQueryAdapter` (paginated `QueryCommand` on `PK = TENANT#<tenantId>#LEDGER#<period>`, `ScanIndexForward: true`, plus `ConsistentRead: true` `GetCommand` on `CAP#<period>` — zero `Scan`). `ExportLedgerOptions` accepts `port?: LedgerQueryPort` or `doc?: DynamoDBDocumentClient`.
  - `export interface LedgerOutputFormatter` implemented by `JsonLedgerFormatter` and `FormulaSafeCsvLedgerFormatter` (RFC 4180 escaping + spreadsheet formula-injection neutralization prefixing `' ` / `'` on string cells starting with `=`, `+`, `-`, `@`, `\t`, `\r`).
- CLI syntax:
  ```text
  meterhold export-ledger --tenant <id> [--period YYYY-MM] --table <name> [--region <region>] [--format csv|json] [--category COGS|R_AND_D|EVAL|UNCLASSIFIED]
  ```
- **`--category` Scoping & Reconciliation:** Unfiltered exports reconcile `ledgerSpentMicroUsd` against `CAP.spentMicroUsd` (`reconciledAgainst: "spentMicroUsd"`); `--category` filtered exports filter `records`/`totals` and reconcile against the matching `CAP` bucket (`cogsSpentMicroUsd` | `rndSpentMicroUsd` | `evalSpentMicroUsd` | `unclassifiedSpentMicroUsd`).

#### B. Opt-In Terraform CloudWatch Ops Alarms (`infra/terraform/alarms.tf` + `C:\Repos\terraform-aws-meterhold\alarms.tf`)
- Variable `enable_ops_alarms` (`type = bool`, `default = false`, description disclosing standard AWS CloudWatch custom metric/alarm charges of `~$2.10/mo` outside AWS Free Tier so the `~$0/mo` idle baseline stays opt-in).
- Symmetric `alarms.tf` (enforced byte-for-byte identical by `scripts/check-terraform-sync.mjs`):
  - Namespace `"MeterHold/${var.name_prefix}-${var.environment}"`.
  - 6 `aws_cloudwatch_log_metric_filter` resources (`internal_error`, `event_publish_failed`, `budget_denied`, `late_settlement`, `shadow_would_deny`, `shadow_would_downgrade`) gated on `var.enable_ops_alarms`.
  - 3 `aws_cloudwatch_metric_alarm` resources (`lambda_errors`, `lambda_duration_p95`, `internal_error_logs`) gated on `var.enable_ops_alarms`, each setting **`treat_missing_data = "notBreaching"`** (so quiet/idle stacks stay `OK` rather than flapping or sitting in `INSUFFICIENT_DATA`) and wiring `alarm_actions = var.alert_webhook_sns_arn == null ? [] : [var.alert_webhook_sns_arn]`.

#### C. Single-Page AWS CDK Blueprint (`docs/guides/aws-cdk-blueprint.md`)
- Copy-pasteable AWS CDK v2 TypeScript and Python stacks mirroring `infra/terraform` (`PAY_PER_REQUEST`, PITR, SSE, TTL, sparse `GSI1` projecting `"rootRunId"`, 512 MB ARM64 Node.js 22 Lambda from `v0.6.0` `lambda.zip`, 14-day Logs, EventBridge, Function URL / HTTP API with `AWS_IAM`, zero-`Scan` IAM, `ENFORCEMENT_MODE`, `AUTO_THROTTLE_ON_SOFT_WARN`, `TRUST_BAGGAGE_HEADERS`).

#### D. TypeScript `holdAction` Exception-Safety Parity & All 6 Deferred `v0.5.1` Minor Cleanups
1. **TypeScript `MeterHoldClient.holdAction` Exception-Safety (`packages/sdk/src/client.ts`):** Isolate `const value = await fn();` in its own `try/catch` so `CANCELLED` / `FAILED_RETRYABLE` (`actualMicroUsd: 0`) is sent **strictly** when `fn()` itself throws. Once `fn()` succeeds, execute `this.settle({ ..., outcome: "COMPLETED" })` with one immediate retry on `MeterHoldUnavailableError` and **never** cancel a completed paid action at `$0` on settlement transport failure (100% parity with Python `client.py`).
2. `packages/aws/src/repo/clauses.ts` (`dropFailedSettleClauses`) & `dynamo-budget-repo.ts`: return `{ dropRunIds: Set<string>; dropDedupe: boolean }` so a TTL-expired `rootRunId` drops only `rootRunId` while still releasing surviving `runId` (and vice versa).
3. `packages/aws/src/repo/types.ts` (`isRootRunCancellation`): check `reasons?.[rootIndex]?.Code === "ConditionalCheckFailed"` when `layout?.runIndex` did not fail.
4. `packages/aws/src/repo/reclaim.ts`: extract shared `expireReservationTransact(...)` helper used by both `reclaimExpired` and `expireReservationById`.
5. `packages/cli/src/index.ts` & `packages/cli/src/mcp.ts`: reject invalid `--state` on `set-cap` and `set-state` (`exit 1`); validate `model` and optional non-negative safe integers on `meterhold_simulate_hold`.
6. `infra/terraform/lambda.tf` & `C:\Repos\terraform-aws-meterhold\lambda.tf`: atomic `"$ZIP_PATH.tmp"` download + Base64 SHA-256 verification + `mv -f`; gate `s3_key` when `lambda_s3_bucket == null`; `trimspace(...) != ""` preconditions.
7. Test hygiene across `dev.test.ts`, `operator.test.ts`, `state-machine.test.ts`, `tranche.test.ts`, and `test_tranche.py`.

---

### 4.3 Zero-Dependency Framework & OpenTelemetry Glue (DIP, Null-Object, Adapter & Decorator Patterns)

#### A. TypeScript (`@meterhold/sdk`, `@meterhold/sdk/node`, `@meterhold/sdk/ai`)
1. **Dependency-Inverted Context Port & Immutable Value Object (`packages/sdk/src/context.ts`, exported from root `@meterhold/sdk`):**
   - `export interface MeterHoldContext { readonly tenantId?: string; readonly runId?: string; readonly rootRunId?: string; readonly maxRootRunMicroUsd?: number; readonly costCategory?: CostCategory; readonly fallbackModel?: string; }` (always frozen via `Object.freeze`).
   - `export type MeterHoldContextOverrides = { [K in keyof MeterHoldContext]?: MeterHoldContext[K] | null };` (omitted/`undefined` inherits parent; explicit `null` clears key).
   - `export interface MeterHoldContextProvider { getContext(): Readonly<MeterHoldContext> | undefined; }`
   - `export class NullContextProvider implements MeterHoldContextProvider` (`nullContextProvider` singleton).
   - Cross-realm default registry via `Symbol.for("meterhold.sdk.defaultContextProvider")` (`registerDefaultContextProvider` / `getDefaultContextProvider` -> defaults to `nullContextProvider`, avoiding fragile module-closure variables across CJS/ESM bundle graphs).
   - `MeterHoldClientConfig.contextProvider?: MeterHoldContextProvider`: explicit injection always wins; falls back dynamically to `getDefaultContextProvider()`.
   - **Strict Hydration & Cross-Tenant Isolation** across `client.reserve`, `withCap` (`CapRequest.tenantId?: string`), `holdAction` (`tenantId?: string`), and `@meterhold/sdk/ai` `meterholdMiddleware` (fixing `mergeRequest` in `packages/sdk/src/ai/middleware.ts` so omitted `tenantId` remains `undefined` rather than `""` and hydrates seamlessly from active context!):
     - If active context has `tenantId` AND caller explicitly supplies a non-undefined differing `tenantId`, fail closed with `MeterHoldDeniedError("VALIDATION_ERROR", 400, { error: "VALIDATION_ERROR", message: "tenantId conflicts with active MeterHold context" })`.
     - If neither call nor context supplies a non-empty `tenantId`, fail closed with `MeterHoldDeniedError("VALIDATION_ERROR", 400, { error: "VALIDATION_ERROR", message: "tenantId is required" })`.
2. **Encapsulated Node Subpath (`packages/sdk/src/node/index.ts`, exported as `"@meterhold/sdk/node"`):**
   - `export class AsyncLocalContextProvider implements MeterHoldContextProvider` owning an encapsulated `AsyncLocalStorage<Readonly<MeterHoldContext>>` (`run(overrides, fn)`, `getContext()`).
   - Default `export const nodeContextProvider = new AsyncLocalContextProvider()` registered via `registerDefaultContextProvider(nodeContextProvider)`, plus convenience exports `withMeterHoldContext`, `getNodeMeterHoldContext`, `createMeterHoldMiddleware`, and `withRequestContext`.
   - **Pass-Through & Baggage Contract:** When `extractTenant` returns `undefined`/`""`, pass through with zero context bound (never hydrating `tenantId` from `baggage`); when authenticated and `parseBaggage: true`, short-circuit HTTP `400` on `meterhold-tenant` mismatch and otherwise hydrate `rootRunId`/`maxRootRunMicroUsd`.
   - `packages/sdk/test/no-aws-dep.test.ts` enforces zero `node:*` imports outside `packages/sdk/src/node/`.
3. **Structural OpenTelemetry Span Helper (`packages/sdk/src/otel.ts`, exported from root `@meterhold/sdk`):**
   - `OtelSpanLike`, `recordReserveAttributes`, `recordSettlementAttributes` emitting canonical `meterhold.*` attributes (including `meterhold.shadow_mode`, `meterhold.shadow_decision`, `meterhold.shadow_reason`) with zero `@opentelemetry/api` dependency.

#### B. Python (`packages/python/src/meterhold/`)
1. **Immutable Value-Object Context (`_context.py`):** Ensure `MeterHoldContext` uses `@dataclass(frozen=True, slots=True)` so bound contexts cannot be mutated in place across concurrent tasks.
2. **Pure-ASGI Middleware (`packages/python/src/meterhold/integrations/fastapi.py`):**
   - `MeterHoldAsgiMiddleware` with `__slots__`, `response_started` ASGI state guard, zero `fastapi`/`starlette` imports, exact pass-through when `extract_tenant(scope)` returns `None`/`""`, and HTTP `400` JSON short-circuit on conflicting `baggage` `meterhold-tenant`.
3. **Adapter-Backed, Signature-Preserving Agent Step Guard (`packages/python/src/meterhold/integrations/agents.py`):**
   - Internal `_SyncStepGateAdapter` and `_AsyncStepGateAdapter` classes adapting `RunTranche`, `AsyncRunTranche`, `MeterHoldClient`, and `AsyncMeterHoldClient` to a uniform step-execution protocol (Adapter Pattern — zero `isinstance` branching inside decorator closures).
   - `guard_agent_step(...)` preserves `functools.wraps(fn)` and `inspect.signature(wrapped) == inspect.signature(fn)` so LangGraph `StateGraph.add_node` signature/type-hint introspection works seamlessly, auto-derives `step_fingerprint = hash_step(...)` without hashing raw prompt secrets, and has zero `langgraph` imports.
4. **Structural OpenTelemetry Span Helper (`packages/python/src/meterhold/otel.py`):**
   - `record_reserve_attributes` and `record_settlement_attributes` matching TS `meterhold.*` attribute names 1-for-1.

---

### 4.4 Modular Executive `npx meterhold replay` (Strategy + Chain of Responsibility)

1. **OOP Decomposition (`packages/cli/src/commands/replay*.ts`):**
   - **`LogFormatParser` Chain (`replay-parsers.ts`):**
     - `OpenAiUsageParser` (owns OpenAI Usage CSV / API exports and inclusive cached-token subtraction `Math.max(0, rawInput - cached)` strictly on OpenAI inclusive field pairs so Anthropic disjoint fields are never altered).
     - `LangfuseObservationParser` (`usageDetails`/`usage`, `calculatedTotalCost`, `traceId` -> `runId`, `type`+`name` -> `stepFingerprint`, `userId`/`sessionId`/`projectId`).
     - `AnthropicUsageParser` (`workspace_id`/`api_key_id`, `bucket_start_time`, additive `input_tokens` + `cache_read_input_tokens` + `cache_creation_input_tokens`).
     - `GenericSpendLogParser` (LiteLLM / AWS Bedrock / MeterHold fallback).
     - `LogRecordNormalizerChain` iterating parsers in priority order (Open/Closed Principle).
   - **`ReplayRecordSource` (`replay-sources.ts` & `replay-sample.ts`):**
     - Uniform streaming contract implemented by `SampleRecordSource` (~60 deterministic records across 5 B2B tenants covering healthy `COGS`, `>200K` cliff bleeder, 3-turn retry/ping-pong loop runaway, `80%` soft-warn tier-down, and `R_AND_D`/`EVAL`), `JsonlRecordSource`, `CsvRecordSource`, and `JsonArrayRecordSource`.
   - **`ReplayReportRenderer` Strategy (`replay-renderers.ts`):**
     - `TextReplayRenderer`, `JsonReplayRenderer`, `MarkdownReplayRenderer`, and offline print-friendly `HtmlReplayRenderer` (inline CSS + `@media print` + inline SVG comparison charts, zero external CDN URLs, strict HTML entity escaping `&`, `<`, `>`, `"`, `'` on every dynamic string).
2. **CLI Flags (`packages/cli/src/index.ts`):**
   - `meterhold replay [<file> | --sample] [--html <out.html>] [--markdown] [--json] [--unit-revenue-usd <n>] [--revenue-map <csv>] [--cap-usd <n>] [--fallback <model>] [--soft-warn-pct <n>]`

---

### 4.5 Reproducible Proof Benchmarks (`benchmarks/`)

1. **`benchmarks/burst-overshoot.mjs`:** 20 concurrent `$1.00` reserves against a `$5.00` cap comparing Baseline Naive Async Counter (`spent > $5.00`) vs. MeterHold Atomic Ledger (`5` admitted, `15` denied, `0` micro-USD overshoot); supports `--markdown` and `--json`.
2. **`benchmarks/tranche-amortization.mjs`:** In-process `startDevServer({ port: 0 })` running an identical 30-step multi-model agent workflow per-step (`60` HTTP calls) vs. `RunTranche` (`>= 80%` call reduction) with exact micro-USD spend parity verified against `/status`; supports `--markdown` and `--json`.

---

### 4.6 Lockstep `v0.6.0` Release Hygiene, Docs & Verification Criteria

- Bump all 10 lockstep version files + `openapi.yaml` (`shadowMode`, `shadowDecision`, `shadowReason`, `suggestedModel`, `"SHADOW"`) to `"0.6.0"`, update `CHANGELOG.md`, `docs/README.md`, `docs/DATA_MODEL.md`, `docs/SECURITY_REVIEW.md` (including paid-action dedupe preservation in shadow mode), `docs/guides/python-sdk.md`, `README.md`, and regenerate `llms.txt` / `llms-full.txt`.
- **13-Check Verification Gate:** `check:rate-cards`, `build`, `lint`, `typecheck`, `test`, Python `-W error::ResourceWarning` `unittest`, `test:polyglot` (extended for Shadow Mode + `RunTranche` shadow parity + `AsyncLocalStorage`/ASGI context), `burst-overshoot.mjs`, `tranche-amortization.mjs`, `build:lambda`, `check-terraform-sync.mjs --require` + `terraform validate` in both repos, `check:docs`, and `check:llms`.
