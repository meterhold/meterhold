# MeterHold `v0.5.1` Hardening & Client-Readiness Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship MeterHold `v0.5.1` closing all 14 audited ledger-integrity, tenant-isolation, observability, rate-card, CLI/MCP, Python, and Terraform gaps ahead of public launch and client AWS rollouts.

**Architecture:** Harden the pure TypeScript state machine, canonical rate card, and Python helpers first (Task 1); align the AWS DynamoDB repository, cancellation classifier, tenant-partitioned dedupe keys, bounded warn cache, EventBridge bus, in-process transport, and SigV4 binary-body signer (Task 2); add structured Lambda JSON logging, atomic optimistic-concurrency CLI cap updates, hardened MCP tool schemas/validation, and native `dev` auto-throttling (Task 3); then sync both Terraform modules (`infra/terraform` and companion `C:\Repos\terraform-aws-meterhold`), fix `16,384`-byte docs, bump lockstep `0.5.1` versions/CHANGELOG/`llms.txt`, and run the full polyglot + Terraform verification gate (Task 4).

**Tech Stack:** TypeScript 5.7 (strict ESM, pnpm workspace, Vitest), Node.js 22+, AWS SDK v3 (`@aws-sdk/lib-dynamodb`, `@aws-sdk/client-eventbridge`), Python 3.11+ (zero-dep stdlib `unittest`), Terraform `>= 1.7` (`hashicorp/aws >= 5.0, < 7.0`).

**Spec:** `docs/specs/2026-12-27-meterhold-v0.5.1-hardening-design.md`

## Global Constraints

- Zero `dynamodb:Scan` in source code, tests, or IAM policies.
- `@meterhold/core` remains 100% pure TypeScript with zero `@aws-sdk/*`, HTTP, or `fetch` imports.
- `@meterhold/sdk` keeps `"dependencies": {}` and zero `node:*` imports (always run `pnpm --filter @meterhold/sdk build` before running SDK tests).
- `packages/python` keeps `dependencies = []`, PEP 561 `py.typed`, and passes `python -W error::ResourceWarning -m unittest discover -s packages/python/tests -v`.
- Strict TypeScript (`strict: true`, `noUncheckedIndexedAccess: true`, zero `any` or `@ts-ignore`).
- Zero prompts, completions, PII, secrets, or raw auth headers logged in Lambda, CLI, or SDKs.
- Lockstep version `"0.5.1"` across all 10 version files + `CHANGELOG.md` + `openapi.yaml` + `llms.txt`/`llms-full.txt`; verified by `pnpm run check:docs` and `pnpm run check:llms`.
- Keep `aws_dynamodb_table` `hash_key` / `range_key` (do not convert to AWS provider v6-only `key_schema`) to preserve `hashicorp/aws >= 5.0, < 7.0`.

## Review Focus

1. **Late settlement of an expired action hold after a second worker acquired the same `dedupeKey`:** Worker 1's expired hold settles `COMPLETED` after Worker 2 owns `TENANT#<t>#DEDUPE#<k>` (`reservationId = res_2`) -> must still commit cap debit & ledger (`200 OK`, `settledAfterExpiry: true`) without returning `500 INTERNAL` and without clobbering Worker 2's `IN_FLIGHT`/`COMMITTED` dedupe record (pinned in Task 1 & Task 2).
2. **Concurrent freeze racing with `autoThrottleOnSoftWarn`:** Tenant crosses `softWarnPct` while concurrently frozen (`status = "FROZEN"`) -> `maybeSoftWarn` / `finishCommit` must NEVER overwrite `FROZEN` back to `THROTTLED` (pinned in Task 1 & Task 2).
3. **Custom rate-card override precedence over Bedrock/date suffix normalization:** An explicit custom entry for a dated or Bedrock-versioned model (e.g., `claude-sonnet-4-5-20250929`) must beat the stripped base model (`claude-sonnet-4-5`), while unknown models with valid date/Bedrock suffixes (`us.unknown.model-20260101-v1:0`) must still fail closed with `400 UNKNOWN_MODEL` (pinned in Task 1).
4. **Concurrent traffic colliding with `meterhold set-cap`:** In-flight `reservedMicroUsd`/`spentMicroUsd` or concurrent cap edits during `set-cap` must never be lost -> `set-cap` applies an atomic `headroomMicroUsd + :delta`, retries on `ConditionalCheckFailedException`, and clears `lastWarnAlertEpoch` only when post-delta headroom rises above the new `softWarnHeadroomMicroUsd` (pinned in Task 3).
5. **Malformed JSON / invalid arguments in `meterhold mcp` and binary `ArrayBufferView` slices in `createSigV4Fetch`:** Malformed JSON lines on stdio must yield JSON-RPC `-32700` without crashing the loop, invalid MCP args (`hardCapMicroUsd: "bad"`, `state: "PAUSED"`, invalid `tenantId`) must return `VALIDATION_ERROR`, and `createSigV4Fetch` must hash the exact byte slice of a `Uint8Array`/`DataView` subarray and reject unsupported stream bodies with `TypeError` (pinned in Task 2 & Task 3).

---

### Task 1: Core Ledger, Collision-Free Tenant Dedupe, Native Auto-Throttle, Expanded Rate Card + Suffix Normalization & Python Helpers

**Files:**
- Modify: `spec/default-rate-card.json`
- Regenerate: `packages/core/src/domain/default-rate-card.generated.ts`, `packages/sdk/src/default-rate-card.generated.ts`, `packages/python/src/meterhold/_default_rate_card.py`
- Modify: `packages/core/src/domain/rate-card.ts`
- Modify: `packages/core/src/domain/dedupe-key.ts`
- Modify: `packages/core/src/domain/action-dedupe.ts`
- Modify: `packages/core/src/domain/state-machine.ts`
- Modify: `packages/core/src/memory/in-memory-budget-repo.ts`
- Modify: `packages/core/src/index.ts`
- Modify: `packages/sdk/src/tranche-pricing.ts`
- Modify: `packages/python/src/meterhold/_tranche_core.py`
- Modify: `packages/python/src/meterhold/tokens.py`
- Modify: `packages/python/src/meterhold/baggage.py`
- Test: `packages/core/test/rate-card.test.ts`, `packages/core/test/action-dedupe.test.ts`, `packages/core/test/state-machine.test.ts`, `packages/core/test/wallet.test.ts`, `packages/sdk/test/tranche.test.ts`, `packages/python/tests/test_client_and_helpers.py`, `packages/python/tests/test_tranche.py`

**Interfaces:**
- Consumes: `scripts/sync-rate-cards.mjs` (`pnpm sync:rate-cards`)
- Produces:
  - `lookupRate(card: RateCard, model: string): RateCardEntry | undefined` in `@meterhold/core` (exact -> strip Bedrock region -> strip Bedrock version -> strip ISO date snapshot)
  - `lookupSdkRate(card: SdkRateCard, model: string): SdkRateCardEntry | undefined` in `@meterhold/sdk` (identical lookup chain)
  - `lookup_sdk_rate(card: Mapping[str, dict[str, Any]], model: str) -> dict[str, Any] | None` in `packages/python` (identical lookup chain)
  - `dedupeMapKey(tenantId: string, dedupeKey: string): string` exported from `packages/core/src/domain/action-dedupe.ts`
  - `EngineConfig.autoThrottleOnSoftWarn?: boolean` and `InMemoryBudgetOptions.autoThrottleOnSoftWarn?: boolean` (default `false`) in `@meterhold/core`

- [ ] **Step 1: Write failing tests in `@meterhold/core`, `@meterhold/sdk`, and `packages/python`**

Add failing unit tests covering:
1. `packages/core/test/rate-card.test.ts`:
   - `resolves mainstream default models and strips Bedrock region, version, and date snapshot suffixes`: asserts `lookupRate(DEFAULT_RATE_CARD, m)` returns defined entries for `"gpt-4o"`, `"gpt-4o-mini"`, `"gpt-4.1"`, `"gpt-4.1-mini"`, `"o3-mini"`, `"o4-mini"`, `"claude-3-7-sonnet"`, `"anthropic.claude-3-7-sonnet"`, `"gemini-2.5-pro"`, `"gemini-2.5-flash"`, `"gpt-4o-2024-11-20"`, `"gpt-4.1-2025-04-14"`, `"claude-sonnet-4-5-20250929"`, `"us.anthropic.claude-sonnet-4-5-20250929-v1:0"`, `"eu.anthropic.claude-3-7-sonnet-20250219-v1:0"`, `"us.amazon.nova-pro-v1:0"`.
   - `prefers custom dated/versioned rate-card overrides and fails closed on unknown suffixed models` (**Review Focus #3**): custom card `{ ...DEFAULT_RATE_CARD, "claude-sonnet-4-5-20250929": customEntry }` returns `customEntry` for `"claude-sonnet-4-5-20250929"`, while `"us.unknown.model-20260101-v1:0"` and `"constructor"` return `undefined`.
2. `packages/core/test/action-dedupe.test.ts`:
   - `prevents colon-delimiter collisions in dedupeKeyFor`: asserts `dedupeKeyFor({ tenantId: "a:b", rootRunId: "c", toolName: "t", argsSha256: "h", mode: "run" }) !== dedupeKeyFor({ tenantId: "a", rootRunId: "b:c", toolName: "t", argsSha256: "h", mode: "run" })`.
   - `isolates raw dedupeKey by tenantId and prevents late settle of hold #1 from clobbering hold #2` (**Review Focus #1**): tenant `"t1"` and `"t2"` with identical explicit `dedupeKey` do not conflict; after `"t1"` hold #1 expires (TTL passes) and hold #2 acquires the same `dedupeKey`, settling hold #1 `COMPLETED` returns `200 OK` (`settledAfterExpiry: true`), records hold #1 spend, and leaves hold #2's `IN_FLIGHT` dedupe record intact (`IN_FLIGHT_CONFLICT` on a third caller, not overwritten with hold #1's receipt).
3. `packages/core/test/state-machine.test.ts`:
   - `reclaims expired rootRunId hold before denying RUN_BUDGET_EXCEEDED`: reserves `$1` on `runId: "child-1"`, `rootRunId: "root-1"`, `maxRootRunMicroUsd: 1_000_000`, `leaseTtlSeconds: 30`; advances clock `31s`; reserves `$1` on `runId: "child-2"`, `rootRunId: "root-1"`, `maxRootRunMicroUsd: 1_000_000` -> succeeds `200 OK` and `root-1` `reservedMicroUsd === 1_000_000`.
   - `autoThrottleOnSoftWarn transitions ACTIVE -> THROTTLED on soft-warn crossing and never un-freezes FROZEN` (**Review Focus #2**): with `autoThrottleOnSoftWarn: true` and `softWarnPct: 80`, crossing 80% returns `tenantStatus: "THROTTLED"`, emits `BudgetThresholdReached`, and downgrades the next reserve to `fallbackModel`; with default `autoThrottleOnSoftWarn: false`, status stays `"ACTIVE"`; manually setting a cap to `"FROZEN"` prevents `finishCommit` / `claimSoftWarn` from ever flipping it to `"THROTTLED"`.
4. `packages/sdk/test/tranche.test.ts`:
   - `lookupSdkRate matches Bedrock versioned and dated snapshot model IDs and respects custom overrides`: mirrors the core lookup assertions for `lookupSdkRate`.
5. `packages/python/tests/test_tranche.py`:
   - `test_lookup_sdk_rate_normalizes_bedrock_and_date_suffixes_and_respects_overrides`: asserts `lookup_sdk_rate(DEFAULT_RATE_CARD, ...)` matches `"us.anthropic.claude-sonnet-4-5-20250929-v1:0"`, `"gpt-4o-2024-11-20"`, `"claude-3-7-sonnet-20250219"`, custom override wins, `"us.unknown.model-20260101-v1:0"` returns `None`.
6. `packages/python/tests/test_client_and_helpers.py`:
   - `test_estimate_tokens_caps_uppercase_inline_base64_past_1024_bytes`: asserts `estimate_tokens(("x" * 2048) + " DATA:image/png;BASE64," + ("A" * 100_000))` is `< 3_000` (not ~30,000).
   - `test_baggage_raises_attribute_error_for_unknown_attributes_while_allowing_known_optional_fields`: asserts `parsed = parse_meterhold_baggage("meterhold-tenant=acme")` returns `parsed.tenant_id == "acme"`, `parsed.root_run_id is None`, `parsed.max_root_run_micro_usd is None`, and `with self.assertRaises(AttributeError): _ = parsed.nonexistent_field`.

- [ ] **Step 2: Run the targeted tests to verify they fail**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm --filter @meterhold/core test -- rate-card.test.ts action-dedupe.test.ts state-machine.test.ts
$env:PYTHONPATH = "packages/python/src"; python -W error::ResourceWarning -m unittest packages/python/tests/test_client_and_helpers.py packages/python/tests/test_tranche.py -v
```
Expected: FAIL on the new assertions.

- [ ] **Step 3: Expand `spec/default-rate-card.json` and sync generated rate cards**

Update `spec/default-rate-card.json` (`asOf: "2026-12-27"`) with the 10 models specified in Spec Section 4.5, update `packages/core/test/wallet.test.ts:41` (`RATE_CARD_AS_OF` -> `"2026-12-27"`), and run:
```powershell
Set-Location C:\Repos\meterhold
pnpm run sync:rate-cards
pnpm run check:rate-cards
```
Expected: `rate cards in sync`.

- [ ] **Step 4: Implement core, SDK, and Python changes**

1. `packages/core/src/domain/rate-card.ts`, `packages/sdk/src/tranche-pricing.ts`, `packages/python/src/meterhold/_tranche_core.py`:
   - Implement the exact 4-step lookup chain in `lookupRate`, `lookupSdkRate`, and `lookup_sdk_rate` (reject forbidden prototype keys; check exact -> strip `^(?:us|eu|apac|global)\.` -> strip `(?:-v\d+(?::\d+)?|:\d+)$` -> strip `-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$`).
2. `packages/core/src/domain/dedupe-key.ts`:
   - Change `dedupeKeyFor` material to `JSON.stringify([input.tenantId, input.rootRunId, input.toolVendor ?? "custom", input.toolName, input.argsSha256, scope])`.
3. `packages/core/src/domain/action-dedupe.ts`:
   - Export `dedupeMapKey(tenantId: string, dedupeKey: string): string` (`${tenantId}#${dedupeKey}`).
   - Key all `db.dedupes` lookups/writes by `dedupeMapKey(tenantId, dedupeKey)`.
   - In `syncSettledDedupe`: look up `reservation = db.reservations.get(request.reservationId)`, bail if `!reservation?.dedupeKey`, fetch `record = db.dedupes.get(dedupeMapKey(reservation.tenantId, reservation.dedupeKey))`, and bail if `!record || record.reservationId !== request.reservationId`.
4. `packages/core/src/domain/state-machine.ts` & `packages/core/src/memory/in-memory-budget-repo.ts`:
   - Add `autoThrottleOnSoftWarn?: boolean` to `EngineConfig` and `InMemoryBudgetOptions` (passed through in `InMemoryBudgetRepository.engine()`).
   - In `finishCommit(cap, reservationId, db, nowEpoch, autoThrottleOnSoftWarn = false)`: when `claimSoftWarn(cap, nowEpoch)` returns `true`, push `softWarnEvent(cap)` and if `autoThrottleOnSoftWarn && cap.status === "ACTIVE"`, set `cap.status = "THROTTLED"` before `successFrom(...)`.
   - In `reclaimReservation`: also release `res.rootRunId` when `res.rootRunId && res.rootRunId !== res.runId`.
   - In `applyReserve`: move `if ((primaryAttempt.reason === "cap" || primaryAttempt.reason === "run" || primaryAttempt.reason === "root") && reclaimAndRetry(db, prepared, config, period, nowEpoch, retried)) return applyReserve(db, prepared, config, true);` **before** `if (primaryAttempt.reason === "run")` and `if (primaryAttempt.reason === "root")`.
   - Export `dedupeMapKey` from `packages/core/src/index.ts` if useful to callers/tests.
5. `packages/python/src/meterhold/tokens.py`:
   - Compile `_INLINE_DATA_URI_RE = re.compile(r"data:[^,\s]{0,200};base64,", re.IGNORECASE)` and replace the case-sensitive `find` loop in `_estimate_string_tokens` while keeping the O(1) prefix fast-path.
6. `packages/python/src/meterhold/baggage.py`:
   - In `MeterHoldBaggage.__getattr__`: return `None` only when `name in _KEY_ALIASES`; otherwise `raise AttributeError(name)`.

- [ ] **Step 5: Run Task 1 verification**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm --filter @meterhold/core build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/core test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/sdk build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/sdk test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
$env:PYTHONPATH = "packages/python/src"; python -W error::ResourceWarning -m unittest discover -s packages/python/tests -v
```
Expected: All core, SDK (including `no-aws-dep.test.ts`), and Python tests PASS with 0 warnings.

- [ ] **Step 6: Commit Task 1**

```bash
git add spec/default-rate-card.json packages/core packages/sdk packages/python
git commit -m "fix(core,sdk,python): harden reclaim, tenant dedupe, auto-throttle, rate-card lookup, and python helpers"
```

---

### Task 2: AWS DynamoDB Reclaim, Slot-Aware Cancellation, Tenant Dedupe Guard, Bounded Warn Cache, EventBridge Failure Detection, `inProcessTransport` Bus & SigV4 Binary Body Hashing

**Files:**
- Modify: `packages/aws/src/keys.ts`
- Modify: `packages/aws/src/cancellation-reasons.ts`
- Modify: `packages/aws/src/repo/types.ts`
- Modify: `packages/aws/src/repo/reclaim.ts`
- Modify: `packages/aws/src/repo/dedupe.ts`
- Modify: `packages/aws/src/repo/clauses.ts`
- Modify: `packages/aws/src/repo/warn-cache.ts`
- Modify: `packages/aws/src/dynamo-budget-repo.ts`
- Modify: `packages/aws/src/eventbridge-bus.ts`
- Modify: `packages/aws/src/in-process-transport.ts`
- Modify: `packages/aws/src/sigv4.ts`
- Modify: `packages/aws/src/sigv4-fetch.ts`
- Modify: `packages/aws/src/index.ts`
- Test: `packages/aws/test/cancellation-reasons.test.ts`, `packages/aws/test/dynamo-reclaim.test.ts`, `packages/aws/test/dynamo-reserve.test.ts`, `packages/aws/test/dynamo-settle.test.ts`, `packages/aws/test/dynamo-warn-cache.test.ts`, `packages/aws/test/in-process-transport.test.ts`, `packages/aws/test/sigv4-fetch.test.ts`, `packages/aws/test/expression-safety.test.ts`

**Interfaces:**
- Consumes: Task 1's `lookupRate`, `dedupeKeyFor` from `@meterhold/core`
- Produces:
  - `ReserveSlotLayout`, `classifyCancellation(reasons, layout?)`, `CancellationKind` (including `"dedupe"`) exported from `@meterhold/aws`
  - `DynamoBudgetOptions.autoThrottleOnSoftWarn?: boolean` (inherited by `MeterHoldAwsOptions`)
  - `inProcessTransport(repo: BudgetRepositoryPort, bus?: EventBusPort, options?: { onEventError?: (error: unknown, event: DomainEvent) => void })` exported from `@meterhold/aws`
  - `EventBridgeBus.publish(event)` throwing when `FailedEntryCount > 0`
  - `signAwsRequest({ ..., body: string | Uint8Array })` and `createSigV4Fetch` supporting `string | Uint8Array | ArrayBuffer | ArrayBufferView | URLSearchParams`

- [ ] **Step 1: Write failing tests across `packages/aws/test/`**

Add failing unit tests covering:
1. `packages/aws/test/cancellation-reasons.test.ts`:
   - `classifies DEDUPE slot failure as "dedupe" instead of "run" when layout is provided`: with `layout = { dedupeIndex: 2 }` and `reasons = [None, None, ConditionalCheckFailed]`, asserts `"dedupe"`; with `layout = { runIndex: 2, dedupeIndex: 3 }` and slot 3 failing, asserts `"dedupe"`; with `layout` omitted, preserves legacy `"run"` classification.
2. `packages/aws/test/dynamo-reclaim.test.ts`:
   - `releases both runId and distinct rootRunId when reclaiming expired GSI1 holds`: mock `QueryCommand` returning `{ reservationId: "res_1", estMicroUsd: 5000, runId: "child-1", rootRunId: "root-1" }` -> asserts `UpdateCommand` called for both `runPk(tenant, "child-1")` and `runPk(tenant, "root-1")`.
   - `reclaims expired holds before denying RUN_BUDGET_EXCEEDED`: first `TransactWriteCommand` fails with `ConditionalCheckFailed` on `run` slot -> `QueryCommand` on `GSI1` runs, reclaims expired hold, retries `TransactWriteCommand`, and succeeds `200 OK`.
3. `packages/aws/test/dynamo-reserve.test.ts`:
   - `scopes DEDUPE partition key by tenantId and retries cleanly on transient dedupe slot race instead of misclassifying as RUN_BUDGET_EXCEEDED`: asserts `PK === "TENANT#acme#DEDUPE#<key>"`; when `TransactWrite` fails at `dedupeIndex` (`[2]`) and subsequent `gateDedupe` sees released/absent record, retries and succeeds `200 OK`.
4. `packages/aws/test/dynamo-settle.test.ts`:
   - `guards dedupeSettle by reservationId and retries late settlement without dedupe clause when superseded` (**Review Focus #1**): verifies `dedupeSettle` includes `reservationId = :resId` in `ConditionExpression`; when late settle of expired `res_1` hits `ConditionalCheckFailed` ONLY on the `dedupe` clause (because `res_2` took ownership), `settle()` retries without the dedupe item and returns `200 OK` (`settledAfterExpiry: true`).
5. `packages/aws/test/dynamo-warn-cache.test.ts`:
   - `caps WarnProbeCache at 10,000 entries and evicts oldest entry`: inserts 10,005 distinct tenant/period entries and asserts the cache size never exceeds `10_000` and the earliest key re-probes on next call.
   - `autoThrottleOnSoftWarn flips status to THROTTLED with #status <> :frozen guard and returns tenantStatus THROTTLED` (**Review Focus #2**): asserts `UpdateCommand` sets `#status = :throttled` conditioned on `#status <> :frozen`, returns `tenantStatus: "THROTTLED"`, and when `autoThrottleOnSoftWarn` is `false`, omits `#status` from `UpdateExpression`.
6. `packages/aws/test/in-process-transport.test.ts`:
   - `publishes BudgetThresholdReached and BudgetBreached events to optional bus without failing reserve on bus error` and `EventBridgeBus throws when PutEvents returns FailedEntryCount > 0`.
7. `packages/aws/test/sigv4-fetch.test.ts`:
   - `hashes Uint8Array, ArrayBuffer, DataView slice, and URLSearchParams bodies and rejects ReadableStream with TypeError` (**Review Focus #5**): verifies `x-amz-content-sha256` matches exact SHA-256 of a `Uint8Array.subarray(2, 6)` slice (not the full underlying buffer and not `""`), and rejects a `ReadableStream` body with `TypeError`.

- [ ] **Step 2: Run `@meterhold/aws` tests to verify they fail**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm --filter @meterhold/aws test
```
Expected: FAIL on the new assertions.

- [ ] **Step 3: Implement `@meterhold/aws` hardening**

1. `packages/aws/src/keys.ts`: update `dedupePk(tenantId: string, dedupeKey: string): string` to return `` `TENANT#${tenantId}#DEDUPE#${dedupeKey}` ``.
2. `packages/aws/src/cancellation-reasons.ts`: add `"dedupe"` to `CancellationKind`, export `ReserveSlotLayout`, and update `classifyCancellation(reasons, layout?)`. Re-export `ReserveSlotLayout` from `packages/aws/src/index.ts`.
3. `packages/aws/src/repo/types.ts`: add `autoThrottleOnSoftWarn?: boolean` to `DynamoBudgetOptions` and `Engine` (`buildEngine` sets `autoThrottleOnSoftWarn: options.autoThrottleOnSoftWarn === true`); add `includeDedupe?: boolean` to `SettleWrite`; update `isRootRunCancellation(prepared, reasons, layout?)`.
4. `packages/aws/src/repo/reclaim.ts`: read `rootRunId = str(candidate, "rootRunId")` and release `rootRunId` when `rootRunId && rootRunId !== runId`.
5. `packages/aws/src/repo/dedupe.ts`: update all `dedupePk(tenantId, key)` calls; add `reservationId = :resId AND (...)` guard (`":resId": request.reservationId`) to `dedupeSettle`.
6. `packages/aws/src/repo/clauses.ts`:
   - Export `reserveTransactLayout(prepared: ReserveRequest): ReserveSlotLayout`.
   - Pass optional `layout?: ReserveSlotLayout` into `transactWithRetry(...)` and forward to `classifyCancellation`.
   - Honor `includeDedupe !== false` in `buildSettleTransact` and export `settleClauseIndices(item, includeRun, includeDedupe)` (returning `{ runIndices: number[]; dedupeIndex?: number }`).
7. `packages/aws/src/repo/warn-cache.ts`:
   - Export `MAX_WARN_CACHE_ENTRIES = 10_000`; add bounded `setCache(key, value)` helper evicting oldest entry when `size >= MAX_WARN_CACHE_ENTRIES`.
   - Update `maybeSoftWarn(...)` to return `Promise<{ events: DomainEvent[]; throttled: boolean }>` with conditional `#status = :throttled` + `#status <> :frozen` when `ctx.autoThrottleOnSoftWarn` is `true`.
8. `packages/aws/src/dynamo-budget-repo.ts`:
   - Use `reserveTransactLayout(prepared)` in `reservePrepared` and `writeFallback`.
   - Handle `primaryResult.kind === "dedupe"` (retry once if `!retried`, else `409 IN_FLIGHT_CONFLICT`).
   - Run `reclaimExpired` + retry for both `"cap"` and `"run"` cancellations before returning `runDenied`.
   - Apply `warn.throttled` to `tenantStatus` on `reservedResult`.
   - In `commitSettlement`: handle `onlyIndexFailed(outcome.reasons, dedupeIndex)` by retrying `buildSettleTransact` with `includeDedupe: false` (and keep run-index retry working accurately when `runId` / `rootRunId` / `dedupe` clauses coexist).
9. `packages/aws/src/eventbridge-bus.ts`: check `(res.FailedEntryCount ?? 0) > 0` and throw an `Error` listing failed entries' `ErrorCode` and `ErrorMessage`.
10. `packages/aws/src/in-process-transport.ts`: add optional `bus?: EventBusPort` and `options?: { onEventError?: (error: unknown, event: DomainEvent) => void }`, publishing `result.events` best-effort on both `ok` and denied reserve outcomes.
11. `packages/aws/src/sigv4.ts` & `packages/aws/src/sigv4-fetch.ts`: widen `signAwsRequest` `body` to `string | Uint8Array` and decode `Uint8Array`, `ArrayBuffer`, `ArrayBufferView` (exact byte slice), `URLSearchParams`, or throw `TypeError` on unsupported non-null bodies.

- [ ] **Step 4: Run `@meterhold/aws` build and tests**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm --filter @meterhold/aws build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/aws test
```
Expected: All `@meterhold/aws` tests PASS (including `expression-safety.test.ts` and `sigv4-vectors.test.ts`).

- [ ] **Step 5: Commit Task 2**

```bash
git add packages/aws
git commit -m "fix(aws): harden reclaim, cancellation slots, tenant dedupe, warn cache, EventBridge, and SigV4 bodies"
```

---

### Task 3: Lambda Structured JSON Logging, Atomic CLI `set-cap`, Hardened MCP Server & Native `dev` Auto-Throttle

**Files:**
- Modify: `packages/lambda-api/src/handler.ts`
- Modify: `packages/lambda-api/src/index.ts`
- Modify: `packages/cli/src/operator.ts`
- Modify: `packages/cli/src/mcp.ts`
- Modify: `packages/cli/src/commands/dev.ts`
- Modify: `packages/cli/src/index.ts`
- Test: `packages/lambda-api/test/handler.test.ts`, `packages/cli/test/mcp.test.ts`, `packages/cli/test/dev.test.ts`, `packages/cli/test/args.test.ts`, Create: `packages/cli/test/operator.test.ts`

**Interfaces:**
- Consumes:
  - Task 1's `InMemoryBudgetOptions.autoThrottleOnSoftWarn`
  - Task 2's `MeterHoldAwsOptions.autoThrottleOnSoftWarn` and `EventBridgeBus` error propagation
- Produces:
  - `HandlerLogEntry` and `HandlerDeps.logger?: (entry: HandlerLogEntry) => void` exported from `@meterhold/lambda-api`
  - `AUTO_THROTTLE_ON_SOFT_WARN` env wiring in `packages/lambda-api/src/index.ts`
  - `dynamoOperator(options: { table: string; region: string; period?: string; doc?: DynamoDBDocumentClient })` with atomic optimistic-concurrency `setCap`
  - `handleMcpLine(line: string, operator: McpOperator, options?: { allowWrite?: boolean }): Promise<unknown>` exported from `packages/cli/src/mcp.ts`
  - `meterhold dev --auto-throttle-on-soft-warn` CLI flag

- [ ] **Step 1: Write failing tests in `@meterhold/lambda-api` and `packages/cli`**

1. `packages/lambda-api/test/handler.test.ts`:
   - `emits structured JSON log entries for 401, 429 denials, late settlements, and EventBridge publish errors without leaking secrets`: injects `logger` spy; asserts `auth_denied` does NOT contain the presented key string; asserts `budget_denied` logs `{ level: "warn", event: "budget_denied", statusCode: 429, error: "BUDGET_EXCEEDED", tenantId }`; asserts late settle logs `{ level: "warn", event: "late_settlement", settledAfterExpiry: true }`; asserts failing `bus.publish` logs `{ level: "error", event: "event_publish_failed", detailType }` while still returning `200 OK`.
2. `packages/cli/test/operator.test.ts` (new):
   - `setCap uses atomic delta UpdateExpression with optimistic-concurrency retry and clears lastWarnAlertEpoch only when headroom rises above new softWarn line` (**Review Focus #4**):
     - Injects fake `DynamoDBDocumentClient`.
     - Scenario A (existing cap `100_000` -> `200_000` with concurrent edit causing 1 `ConditionalCheckFailedException`): verifies `UpdateExpression` uses `headroomMicroUsd = headroomMicroUsd + :delta` (NOT unconditional `:head`), `ConditionExpression` checks `attribute_exists(PK) AND hardCapMicroUsd = :oldHard`, retries once and succeeds, and includes `REMOVE lastWarnAlertEpoch` when `prevHeadroom + delta > warnAt`.
     - Scenario B (lowering cap or raising cap while still below warn line): asserts `REMOVE lastWarnAlertEpoch` is NOT present.
     - Scenario C (missing cap): asserts `ConditionExpression: "attribute_not_exists(PK)"` seeds initial cap with `softWarnHeadroomMicroUsd` and `softWarnPct = 80`.
     - Scenario D (invalid `tenantId` or negative/NaN `hardCapMicroUsd`): rejects cleanly without calling DynamoDB.
3. `packages/cli/test/mcp.test.ts`:
   - `advertises MCP 2024-11-05 inputSchema on every tool`: verifies every tool returned by `tools/list` (both read-only and `allowWrite: true`) has `inputSchema.type === "object"` and `inputSchema.properties`.
   - `validates tenantId, hardCapMicroUsd, and strict state enum and handles malformed JSON lines with -32700` (**Review Focus #5**):
     - `meterhold_set_tenant_cap` with `hardCapMicroUsd: "unlimited"` or `-5` or `tenantId: "../bad"` returns `isError: true` with `VALIDATION_ERROR` without calling `operator.setCap`.
     - `meterhold_set_tenant_state` with `state: "PAUSED"` returns `isError: true` with `VALIDATION_ERROR` (does NOT default to `"ACTIVE"`).
     - `handleMcpLine("{not json", operator)` returns `{ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }`.
4. `packages/cli/test/dev.test.ts`:
   - Confirm existing `autoThrottleOnSoftWarn` tests continue passing via native `InMemoryBudgetRepository` (no `debugState()` hack) and verify `--auto-throttle-on-soft-warn` is accepted by CLI arg parsing (`packages/cli/test/args.test.ts`).

- [ ] **Step 2: Run `@meterhold/lambda-api` and `packages/cli` tests to verify they fail**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm --filter @meterhold/lambda-api test
pnpm --filter meterhold test -- mcp.test.ts operator.test.ts args.test.ts
```
Expected: FAIL on the new assertions.

- [ ] **Step 3: Implement Task 3 changes**

1. `packages/lambda-api/src/handler.ts` & `packages/lambda-api/src/index.ts`:
   - Define and export `HandlerLogEntry`; add `logger?: (entry: HandlerLogEntry) => void` to `HandlerDeps`.
   - Emit structured logs in `dispatch` and `publish` (strictly omitting secrets, raw headers, and request bodies).
   - Wire `autoThrottleOnSoftWarn: process.env.AUTO_THROTTLE_ON_SOFT_WARN === "true"` in `loadHandler()`.
2. `packages/cli/src/operator.ts`:
   - Accept optional `doc?: DynamoDBDocumentClient` in `dynamoOperator` options (using the same `doc` in `createMeterHold` too).
   - Implement atomic optimistic-concurrency `setCap` (up to 3 retries on `ConditionalCheckFailedException`) with `IDENTIFIER_PATTERN` and safe non-negative integer validation; validate `tenantId` in `setState`.
3. `packages/cli/src/mcp.ts` & `packages/cli/src/index.ts`:
   - Add JSON Schema `inputSchema` objects to all 5 tools in `READ_TOOLS` and `WRITE_TOOLS`.
   - Strictly validate `tenantId`, `hardCapMicroUsd`, and `state` (`"ACTIVE" | "THROTTLED" | "FROZEN"`) in `callTool`.
   - Export `handleMcpLine(line, operator, options)` wrapping `JSON.parse(line)` with `-32700 Parse error` fallback and call it from `runMcp` in `packages/cli/src/index.ts`.
   - Add `"auto-throttle-on-soft-warn": { type: "boolean", default: false }` to `parseArgs`, `USAGE`, and `runDev`.
4. `packages/cli/src/commands/dev.ts`:
   - Pass `autoThrottleOnSoftWarn` directly into `new InMemoryBudgetRepository({ ..., autoThrottleOnSoftWarn })` and delete the post-reserve `debugState()` mutation block (`lines 146-158`) and unused `capMapKey` import.

- [ ] **Step 4: Run `@meterhold/lambda-api` and `packages/cli` build and tests**

Run:
```powershell
Set-Location C:\Repos\meterhold
pnpm --filter @meterhold/lambda-api build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter @meterhold/lambda-api test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter meterhold build; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm --filter meterhold test
```
Expected: All `@meterhold/lambda-api` and `meterhold` CLI tests PASS.

- [ ] **Step 5: Commit Task 3**

```bash
git add packages/lambda-api packages/cli
git commit -m "feat(lambda-api,cli): add structured JSON logs, atomic set-cap, hardened MCP, and native dev auto-throttle"
```

---

### Task 4: Terraform Hardening (Primary + Companion Sync), `16,384`-Byte Docs Alignment, Lockstep `0.5.1` Bump & Full Verification Gate

**Files:**
- Modify: `infra/terraform/dynamodb.tf`
- Modify: `infra/terraform/variables.tf`
- Modify: `infra/terraform/lambda.tf`
- Modify: `C:\Repos\terraform-aws-meterhold\dynamodb.tf`
- Modify: `C:\Repos\terraform-aws-meterhold\variables.tf`
- Modify: `C:\Repos\terraform-aws-meterhold\lambda.tf`
- Modify: `scripts/check-terraform-sync.mjs`
- Modify: `docs/SECURITY_REVIEW.md`, `docs/guides/http-cookbook.md`, `docs/DATA_MODEL.md`
- Modify (lockstep `0.5.1`): `packages/core/package.json`, `packages/aws/package.json`, `packages/sdk/package.json`, `packages/cli/package.json`, `packages/lambda-api/package.json`, `packages/python/pyproject.toml`, `packages/python/src/meterhold/__init__.py`, `packages/lambda-api/src/handler.ts`, `packages/cli/src/commands/dev.ts`, `packages/cli/src/mcp.ts`, `openapi.yaml`, `CHANGELOG.md`
- Update version assertions: `packages/cli/test/dev.test.ts`, `packages/cli/test/mcp.test.ts`, `packages/lambda-api/test/handler.test.ts`, `packages/lambda-api/test/openapi-contract.test.ts`, `packages/python/tests/test_client_and_helpers.py`
- Regenerate: `llms.txt`, `llms-full.txt` (`pnpm run gen:llms`)

**Interfaces:**
- Consumes: Tasks 1–3 (`AUTO_THROTTLE_ON_SOFT_WARN`, `GSI1` `rootRunId` projection, `TENANT#<tenantId>#DEDUPE#<dedupeKey>`)
- Produces: Synchronized Terraform modules (`infra/terraform` <-> `terraform-aws-meterhold`), verified `0.5.1` workspace & docs, green full-repo verification gate.

- [ ] **Step 1: Add failing parity checks to `scripts/check-terraform-sync.mjs` and run it**

Extend `validatePrimaryTerraform` in `scripts/check-terraform-sync.mjs` to enforce:
1. `auto_throttle_on_soft_warn` exists (`type = bool`, `default = false`).
2. `AUTO_THROTTLE_ON_SOFT_WARN` in `lambda.tf` equals `var.auto_throttle_on_soft_warn ? "true" : "false"`.
3. `dynamodb.tf` `GSI1` `non_key_attributes` contains `"rootRunId"`.
4. `lambda_s3_bucket` and `lambda_s3_key` exist as nullable `string` variables (`default = null`).

Run: `node scripts/check-terraform-sync.mjs --require`
Expected: FAIL reporting missing `auto_throttle_on_soft_warn` / `rootRunId` / `lambda_s3_bucket`.

- [ ] **Step 2: Update Terraform files in `infra/terraform/` and `C:\Repos\terraform-aws-meterhold\`**

1. Both `dynamodb.tf` files: add `"rootRunId",` to `GSI1` `non_key_attributes` (preserving `hash_key` / `range_key` for AWS provider `>= 5.0, < 7.0`).
2. Both `variables.tf` files:
   - Add `variable "auto_throttle_on_soft_warn"` (`bool`, `default = false`).
   - Add `variable "lambda_s3_bucket"` and `variable "lambda_s3_key"` (`string`, `default = null`, `nullable = true`).
   - In `C:\Repos\terraform-aws-meterhold\variables.tf`: update `lambda_zip_url` description to `v0.5.1`, and set `default = null` + `nullable = true` on `lambda_zip_url` and `lambda_zip_sha256` so air-gapped S3 deploys can omit them.
3. `infra/terraform/lambda.tf`:
   - `data "archive_file" "lambda"`: `count = var.lambda_s3_bucket == null ? 1 : 0`.
   - `aws_lambda_function.api`: wire `filename`, `s3_bucket`, `s3_key`, `source_code_hash`, `AUTO_THROTTLE_ON_SOFT_WARN = var.auto_throttle_on_soft_warn ? "true" : "false"`, and `lifecycle { precondition }` verifying `(var.lambda_s3_bucket == null) == (var.lambda_s3_key == null)`.
4. `C:\Repos\terraform-aws-meterhold\lambda.tf`:
   - `resource "terraform_data" "lambda_zip"`: `count = var.lambda_s3_bucket == null ? 1 : 0`, `triggers_replace = [var.lambda_zip_url, var.lambda_zip_sha256]`, `local-exec` using `environment = { ZIP_PATH = "${path.module}/lambda.zip", ZIP_URL = coalesce(var.lambda_zip_url, ""), EXPECTED_SHA = coalesce(var.lambda_zip_sha256, "") }` and POSIX `openssl dgst -sha256 -binary "$ZIP_PATH" | openssl base64 -A` verification (deleting `$ZIP_PATH` and exiting 1 on mismatch).
   - `aws_lambda_function.api`: wire `filename`, `s3_bucket`, `s3_key`, `source_code_hash = var.lambda_zip_sha256`, `AUTO_THROTTLE_ON_SOFT_WARN`, and `lifecycle { precondition }` blocks enforcing valid S3-vs-URL combinations (`(var.lambda_s3_bucket == null) == (var.lambda_s3_key == null)`, `var.lambda_s3_bucket != null || (var.lambda_zip_url != null && var.lambda_zip_sha256 != null)`, and `var.lambda_s3_bucket == null || var.lambda_zip_url == null`).

Run:
```powershell
Set-Location C:\Repos\meterhold
node scripts/check-terraform-sync.mjs --require
```
Expected: `Terraform definitions in sync (...)`.

- [ ] **Step 3: Validate Terraform syntax in both repos**

Run:
```powershell
Set-Location C:\Repos\meterhold\infra\terraform; terraform init -backend=false -input=false; terraform validate
Set-Location C:\Repos\terraform-aws-meterhold; terraform init -backend=false -input=false; terraform validate
```
Expected: `Success! The configuration is valid.` in both repos.

- [ ] **Step 4: Fix docs, bump lockstep `0.5.1`, update `CHANGELOG.md`, and regenerate `llms.txt`**

1. Update `docs/SECURITY_REVIEW.md` and `docs/guides/http-cookbook.md`: replace `64 KB` / `65,536` bytes with `16 KB` / `16,384` bytes (`MAX_BODY_BYTES = 16_384`).
2. Update `docs/DATA_MODEL.md`: document `"rootRunId"` in `GSI1` projection and `TENANT#<tenantId>#DEDUPE#<dedupeKey>` partition key.
3. Bump `"0.5.0"` -> `"0.5.1"` across all 10 version files + `openapi.yaml` (`info.version` and `/health` example) + the 5 version test assertions.
4. Add `## [0.5.1] — 2026-12-27` section to `CHANGELOG.md` (including explicit upgrade notes for `GSI1` `rootRunId` projection, `TENANT#<tenantId>#DEDUPE#<dedupeKey>`, and opt-in `auto_throttle_on_soft_warn = false`).
5. Run `pnpm run gen:llms` to regenerate `llms.txt` and `llms-full.txt`.

- [ ] **Step 5: Run the complete polyglot & repo verification gate**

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
pnpm run build:lambda; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node scripts/check-terraform-sync.mjs --require; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run check:docs; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run check:llms; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```
Expected: Every check exits `0` with zero lint warnings, zero Python `ResourceWarning`s, and full polyglot contract pass.

- [ ] **Step 6: Commit Task 4 (`C:\Repos\meterhold`) and companion Terraform changes (`C:\Repos\terraform-aws-meterhold`) on feature branches**

```bash
# In C:\Repos\meterhold
git add infra/terraform scripts/check-terraform-sync.mjs docs packages openapi.yaml CHANGELOG.md llms.txt llms-full.txt
git commit -m "chore(release): harden terraform, align docs, and bump lockstep version to 0.5.1"

# In C:\Repos\terraform-aws-meterhold (separate branch/PR)
git add dynamodb.tf variables.tf lambda.tf
git commit -m "feat: add GSI1 rootRunId projection, auto_throttle_on_soft_warn, S3 deploy support, and zip SHA-256 check"
```
