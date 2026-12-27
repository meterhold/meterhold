# MeterHold `v0.5.1` — Pre-Launch Hardening & Client-Readiness Design Spec

- **Date:** 2026-12-27
- **Status:** Approved (Design Locked)
- **Target Release:** `v0.5.1` (lockstep across `@meterhold/core`, `@meterhold/aws`, `@meterhold/sdk`, `meterhold` CLI, `@meterhold/lambda-api`, Python `meterhold`, `openapi.yaml`, and companion `meterhold/terraform-aws-meterhold`)
- **Supersedes / Hardens:** `v0.5.0` (`40a03d1`)

---

## 1. Intent & Why Now

MeterHold `v0.5.0` is live across PyPI, npm, GitHub Releases, and `compositelogic.com/meterhold`, ahead of public LinkedIn launch announcements in January and immediate internal use on client AWS rollouts. A deep forensic audit of `v0.5.0` uncovered **14 concrete correctness, durability, security, and day-1 client-ergonomics issues** across the DynamoDB ledger, in-memory state machine, rate-card resolution, CLI/MCP operator surface, Python helpers, Lambda observability, and Terraform deployment modules.

Shipping `v0.5.1` before public announcement closes every ledger-integrity and tenant-isolation defect, eliminates day-1 `400 UNKNOWN_MODEL` friction on real production model IDs, and hardens the Terraform + CLI experience for enterprise AWS engagements — all without changing MeterHold's zero-proxy, zero-Scan, zero-dependency SDK architecture.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
1. **Eliminate all ledger & concurrency integrity defects:**
   - Reclaim expired holds cleanly on both `runId` and `rootRunId` (via `GSI1` projection) and trigger `reclaimExpired` before returning `RUN_BUDGET_EXCEEDED`.
   - Eliminate `TransactWriteItems` cancellation slot aliasing between `RUN`/`ROOT_RUN` and `DEDUPE`.
   - Partition paid-action dedupe records per tenant, eliminate `:` delimiter collisions in `dedupeKeyFor`, and guard `dedupeSettle` / `syncSettledDedupe` by `reservationId` without breaking late settlements.
   - Replace `meterhold set-cap`'s non-atomic read-modify-write with an atomic optimistic-concurrency delta update.
2. **Close production operational & security gaps:**
   - Add native opt-in `autoThrottleOnSoftWarn` (`AUTO_THROTTLE_ON_SOFT_WARN`, Terraform `auto_throttle_on_soft_warn = false`) across `InMemoryBudgetRepository`, `DynamoBudgetRepository`, Lambda, and `meterhold dev`, plus a `10,000`-entry FIFO bound on `WarnProbeCache`.
   - Surface EventBridge `FailedEntryCount > 0` failures, forward domain events from `inProcessTransport(repo, bus?)`, and emit zero-dependency structured JSON logs in Lambda on denials, late settlements, errors, and EventBridge failures.
   - Harden `meterhold mcp` with MCP `2024-11-05` `inputSchema` definitions, strict argument validation, and JSON-RPC `-32700` parse-error handling.
   - Verify `lambda.zip` Base64 SHA-256 inside `terraform-aws-meterhold`'s `local-exec` download and support air-gapped `lambda_s3_bucket` + `lambda_s3_key` deploys in both Terraform modules.
3. **Eliminate day-1 client friction & cross-language edge cases:**
   - Expand `spec/default-rate-card.json` with current production OpenAI, Anthropic, Bedrock, and Gemini models and add deterministic, cross-language Bedrock version & date-snapshot suffix matching (`@meterhold/core`, `@meterhold/sdk`, `packages/python`).
   - Fix `createSigV4Fetch` binary body hashing (`Uint8Array` / `ArrayBuffer` / `ArrayBufferView`), Python `tokens.py` case-insensitive embedded base64 detection, Python `baggage.py` `AttributeError` on unknown attributes, and the `16,384`-byte body-limit documentation mismatch.

### Non-Goals (Explicitly Deferred to `v0.6+`)
- No web UI dashboard or HTTP Admin Control Plane API.
- No prepaid credit rollover wallets or custom billing anniversary cycles.
- No LangGraph / CrewAI / PydanticAI third-party framework wrapper packages.
- No aesthetic refactoring or splitting of `tranche.ts` / `_tranche_core.py`.
- No migration of `aws_dynamodb_table` `hash_key`/`range_key` to `key_schema` blocks: `infra/terraform/versions.tf` supports `hashicorp/aws >= 5.0, < 7.0`, and `key_schema` was introduced in AWS provider `v6.x` (switching would break `v5.x` users).

### Anti-Goals (Hard Invariants That Must Never Break)
- Zero `dynamodb:Scan` in code, tests, or IAM policies.
- `@meterhold/core` remains 100% pure TypeScript with zero AWS SDK, HTTP, or `fetch` imports.
- `@meterhold/sdk` keeps `"dependencies": {}` and zero `node:*` imports.
- `packages/python` keeps `dependencies = []`, PEP 561 `py.typed`, and passes `-W error::ResourceWarning`.
- Zero prompt/completion/PII/secret logging anywhere in Lambda, CLI, or SDKs.

---

## 3. Locked Architecture Decisions

### Decision 1 — Expired `rootRunId` Hold Reclamation (Option A Locked)
- **Options Considered:**
  - **Option A (Chosen):** Add `"rootRunId"` to `GSI1` `non_key_attributes` in `infra/terraform/dynamodb.tf` and `terraform-aws-meterhold/dynamodb.tf`. `reclaimExpired` reads both `runId` and `rootRunId` directly from the `GSI1` query projection and calls `releaseRun` on each distinct ID (`rootRunId !== runId`).
  - **Option B (Rejected):** Perform an extra `GetItem` per expired candidate on the base table. Rejected because it doubles read latency/RCU under burst expiration and leaves `GSI1` schema inconsistent with `runId`.
- **Upgrade Note:** Existing deployments updating Terraform `dynamodb.tf` will trigger an in-place GSI update/recreate on `GSI1` (which stores only ephemeral open-lease pointers). `reclaimExpired` safely treats missing `rootRunId` on pre-upgrade projections as `undefined`.

### Decision 2 — `auto_throttle_on_soft_warn` Default (Option A Locked)
- **Options Considered:**
  - **Option A (Chosen):** Default `auto_throttle_on_soft_warn = false` (`AUTO_THROTTLE_ON_SOFT_WARN = "false"`). Matches `enable_ledger_stream = false` and `trust_baggage_headers = false`, preserving strict non-breaking behavior for existing deployments while giving operators a single Terraform boolean to enable automatic soft-warn downgrade throttling.
  - **Option B (Rejected):** Default `true`. Rejected because silently auto-downgrading tenants at 80% spend in a patch release would violate principle of least surprise.

---

## 4. Detailed Technical Specification (All 14 Items)

### 4.1 Expired-Hold Reclamation for `runId`, `rootRunId`, and Run-Cap Denials
- **Core (`packages/core/src/domain/state-machine.ts`):**
  - `reclaimReservation`: after releasing `res.runId`, if `res.rootRunId && res.rootRunId !== res.runId`, release `res.estMicroUsd` from `db.runs.get(runMapKey(res.tenantId, res.rootRunId))` when `rootRun.reservedMicroUsd >= res.estMicroUsd`.
  - `applyReserve`: when `primaryAttempt.reason` is `"cap"`, `"run"`, or `"root"` and `!retried`, run `reclaimAndRetry(...)` **before** returning `runDenied`/`rootDenied` or falling back. Only return `runDenied` / `rootDenied` after reclaim found nothing recoverable (or after the single retry still fails with `"run"` / `"root"`).
- **AWS (`packages/aws/src/repo/reclaim.ts`, `packages/aws/src/dynamo-budget-repo.ts`):**
  - `reclaimExpired`: read `rootRunId = str(candidate, "rootRunId")`; after releasing `runId`, if `rootRunId && rootRunId !== runId`, call `await releaseRun(doc, tableName, tenantId, rootRunId, est)`.
  - `DynamoBudgetRepository.reservePrepared`: move the `!retried` `reclaimExpired` + retry block **above** the `primaryResult.kind === "run"` return so expired holds on a run or root run are reclaimed before returning `429 RUN_BUDGET_EXCEEDED`.

### 4.2 Slot-Aware `TransactWriteItems` Cancellation Classification
- **Files:** `packages/aws/src/cancellation-reasons.ts`, `packages/aws/src/repo/clauses.ts`, `packages/aws/src/repo/types.ts`, `packages/aws/src/dynamo-budget-repo.ts`.
- Define:
  ```ts
  export type CancellationKind = "idempotency" | "cap" | "run" | "dedupe" | "retry" | "validation" | "unknown";

  export interface ReserveSlotLayout {
    runIndex?: number;
    rootIndex?: number;
    dedupeIndex?: number;
  }
  ```
- Export `reserveTransactLayout(prepared: ReserveRequest): ReserveSlotLayout` from `packages/aws/src/repo/clauses.ts` mirroring `buildReserveTransact`'s exact slot order (`[0] CAP`, `[1] RES`, then optional `runIndex`, `rootIndex`, `dedupeIndex`).
- `classifyCancellation(reasons, layout?)`:
  - Preserves backward compatibility when `layout` is omitted (`codeAt(2)`/`codeAt(3)` -> `"run"`).
  - When `layout` is passed: checks `codeAt(1)` (`"idempotency"`), `codeAt(0)` (`"cap"`), `layout.runIndex` / `layout.rootIndex` (`"run"`), `layout.dedupeIndex` (`"dedupe"`), then retryable/validation/unknown codes.
- `isRootRunCancellation(prepared, reasons, layout?)` uses `layout?.rootIndex` when present (falling back to existing calculation).
- `transactWithRetry(doc, sleep, input, attempt = 0, layout?)` forwards `layout` to `classifyCancellation`.
- In `DynamoBudgetRepository.reservePrepared` and `writeFallback`:
  - Compute `layout = reserveTransactLayout(prepared)` and pass it to `transactWithRetry` and `isRootRunCancellation`.
  - If `primaryResult.kind === "dedupe"` (after `dedupeLoss` returned `undefined` because the competing lease cleared mid-race): if `!retried`, retry `reservePrepared(prepared, true, loop.window)`; if already retried, return `409 IN_FLIGHT_CONFLICT` (`{ error: "IN_FLIGHT_CONFLICT", decision: "IN_FLIGHT_CONFLICT", retryAfterMs: 100 }`).

### 4.3 Collision-Free, Tenant-Partitioned Action Dedupe & `reservationId` Settle Guard
- **`packages/core/src/domain/dedupe-key.ts`:**
  - Hash `JSON.stringify([input.tenantId, input.rootRunId, input.toolVendor ?? "custom", input.toolName, input.argsSha256, scope])` instead of `.join(":")`, eliminating delimiter collisions when identifiers contain `:`.
- **`packages/core/src/domain/action-dedupe.ts`:**
  - Partition `db.dedupes` with `dedupeMapKey(tenantId, dedupeKey)` (`${tenantId}#${dedupeKey}`).
  - In `syncSettledDedupe`: look up by `dedupeMapKey(reservation.tenantId, key)` and guard `if (!record || record.reservationId !== request.reservationId) return;`.
- **`packages/aws/src/keys.ts` & `packages/aws/src/repo/dedupe.ts`:**
  - Change `dedupePk(tenantId: string, dedupeKey: string): string` to `TENANT#${tenantId}#DEDUPE#${dedupeKey}`.
  - `dedupeSettle`: require `tenantId = str(item, "tenantId")` and include `reservationId = :resId AND (...)` in `ConditionExpression` (`":resId": request.reservationId`).
- **Late-Settle Durability (`packages/aws/src/repo/clauses.ts` & `packages/aws/src/dynamo-budget-repo.ts`):**
  - Add optional `includeDedupe?: boolean` (default `true`) to `SettleWrite` and export `settleTransactIndices(item, includeRun, includeDedupe)` (or track indices in `commitSettlement`).
  - If `commitSettlement` gets `ConditionalCheckFailed` ONLY on the `dedupe` clause (e.g., an expired hold #1 settled late after hold #2 took ownership of `DEDUPE`), retry `buildSettleTransact` with `includeDedupe: false` so hold #1's spend still records on the cap and ledger (`200 OK`, `settledAfterExpiry: true`) without clobbering hold #2's active dedupe record.

### 4.4 Native Opt-In `autoThrottleOnSoftWarn` & Bounded `WarnProbeCache`
- **Core (`packages/core/src/domain/state-machine.ts` & `packages/core/src/memory/in-memory-budget-repo.ts`):**
  - Add `autoThrottleOnSoftWarn?: boolean` to `EngineConfig` and `InMemoryBudgetOptions` (default `false`).
  - In `finishCommit`: when `claimSoftWarn(cap, nowEpoch)` fires and `config.autoThrottleOnSoftWarn === true`, transition `if (cap.status === "ACTIVE") cap.status = "THROTTLED"` **before** building `successFrom(...)` so the reserve response immediately carries `tenantStatus: "THROTTLED"` and `BudgetThresholdReached` event (and never un-freezes a `FROZEN` tenant).
- **AWS (`packages/aws/src/repo/types.ts`, `packages/aws/src/repo/warn-cache.ts`, `packages/aws/src/dynamo-budget-repo.ts`):**
  - Add `autoThrottleOnSoftWarn?: boolean` to `DynamoBudgetOptions` and `Engine` (default `false`).
  - Cap `WarnProbeCache.warnMemory` at `MAX_WARN_CACHE_ENTRIES = 10_000`; on insert of a new key at capacity, evict the oldest `Map` entry (`this.warnMemory.keys().next().value`).
  - Update `WarnProbeCache.maybeSoftWarn(...)` to return `Promise<{ events: DomainEvent[]; throttled: boolean }>`:
    - When `ctx.autoThrottleOnSoftWarn` is `true`:
      - `ConditionExpression`: `attribute_exists(PK) AND attribute_not_exists(lastWarnAlertEpoch) AND attribute_exists(softWarnHeadroomMicroUsd) AND headroomMicroUsd <= softWarnHeadroomMicroUsd AND #status <> :frozen`
      - `UpdateExpression`: `SET lastWarnAlertEpoch = :now, #status = :throttled`
      - `ExpressionAttributeNames`: `{ "#status": "status" }`
      - `ExpressionAttributeValues`: `{ ":now": ctx.nowEpoch, ":throttled": "THROTTLED", ":frozen": "FROZEN" }`
      - On success, return `{ events, throttled: true }`.
    - When `ctx.autoThrottleOnSoftWarn` is `false`: exact existing `UpdateCommand`, returning `{ events, throttled: false }`.
  - In `DynamoBudgetRepository.reservePrepared` and `writeFallback`: set returned `tenantStatus` to `warn.throttled ? "THROTTLED" : tenantStatus`.
- **Lambda, CLI `dev`, & Terraform:**
  - `packages/lambda-api/src/index.ts`: pass `autoThrottleOnSoftWarn: process.env.AUTO_THROTTLE_ON_SOFT_WARN === "true"` to `createMeterHold(...)`.
  - `packages/cli/src/commands/dev.ts`: pass `autoThrottleOnSoftWarn` to `new InMemoryBudgetRepository(...)` and remove the post-reserve `debugState()` mutation hack.
  - `packages/cli/src/index.ts`: expose `--auto-throttle-on-soft-warn` on `meterhold dev`.
  - Terraform (`infra/terraform` + `terraform-aws-meterhold`): add `variable "auto_throttle_on_soft_warn"` (`bool`, `default = false`) and wire `AUTO_THROTTLE_ON_SOFT_WARN = var.auto_throttle_on_soft_warn ? "true" : "false"` in `lambda.tf`.

### 4.5 Expanded Default Rate Card & Cross-Language Suffix Normalization
- **`spec/default-rate-card.json` (`asOf: "2026-12-27"`):**
  - Keep all 11 existing models unchanged and add 10 mainstream production models (all satisfying `scripts/sync-rate-cards.mjs` 10% cache-read, 125% cache-write, `reasoning === output` invariants):
    - `gpt-4o` (`2_500_000` / `10_000_000`, fallback `gpt-4o-mini`), `gpt-4o-mini` (`150_000` / `600_000`)
    - `gpt-4.1` (`2_000_000` / `8_000_000`, fallback `gpt-4.1-mini`), `gpt-4.1-mini` (`400_000` / `1_600_000`)
    - `o3-mini` (`1_100_000` / `4_400_000`, fallback `gpt-4.1-mini`), `o4-mini` (`1_100_000` / `4_400_000`, fallback `gpt-4.1-mini`)
    - `claude-3-7-sonnet` (`3_000_000` / `15_000_000`, fallback `claude-haiku-4-5`, 200K `20000`/`15000` bps)
    - `anthropic.claude-3-7-sonnet` (`3_000_000` / `15_000_000`, fallback `anthropic.claude-haiku-4-5`, 200K `20000`/`15000` bps)
    - `gemini-2.5-pro` (`1_250_000` / `10_000_000`, fallback `gemini-2.5-flash`, 200K `20000`/`15000` bps)
    - `gemini-2.5-flash` (`300_000` / `2_500_000`)
  - Regenerate `packages/core/src/domain/default-rate-card.generated.ts`, `packages/sdk/src/default-rate-card.generated.ts`, and `packages/python/src/meterhold/_default_rate_card.py` via `pnpm sync:rate-cards`.
- **Cross-Language Lookup Normalization (`lookupRate`, `lookupSdkRate`, `lookup_sdk_rate`):**
  - Reject prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
  - Precedence chain (first own-key match wins):
    1. Exact `model`
    2. `noRegion = model.replace(/^(?:us|eu|apac|global)\./, "")`
    3. `noVersion = noRegion.replace(/(?:-v\d+(?::\d+)?|:\d+)$/, "")`
    4. `noDate = noVersion.replace(/-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/, "")`
  - Unrecognized base models still return `undefined`/`None` and fail closed with `400 UNKNOWN_MODEL`.

### 4.6 EventBridge `FailedEntryCount` Detection & `inProcessTransport(repo, bus?)`
- **`packages/aws/src/eventbridge-bus.ts`:**
  - Capture `const res = await this.client.send(new PutEventsCommand({ Entries: entries }))`.
  - If `(res.FailedEntryCount ?? 0) > 0`, throw an `Error` summarizing each failed entry's `ErrorCode` and `ErrorMessage`.
- **`packages/aws/src/in-process-transport.ts`:**
  - Accept optional `bus?: EventBusPort` (and optional `onEventError?: (error: unknown, event: DomainEvent) => void`): `inProcessTransport(repo: BudgetRepositoryPort, bus?: EventBusPort, options?: { onEventError?: (error: unknown, event: DomainEvent) => void })`.
  - Publish `result.events` best-effort on BOTH `result.ok === true` (`BudgetThresholdReached`) and `result.ok === false` (`BudgetBreached`), catching errors per event (calling `onEventError` if provided) so alert failures never alter the reserve decision.

### 4.7 Structured JSON Logging in `@meterhold/lambda-api`
- **`packages/lambda-api/src/handler.ts`:**
  - Export `HandlerLogEntry` and add optional `logger?: (entry: HandlerLogEntry) => void` to `HandlerDeps` (defaulting to single-line `console.log(JSON.stringify({ service: "meterhold", version: SERVICE_VERSION, ...entry }))`).
  - Emit structured entries (zero prompts, zero secrets, zero raw headers) for:
    - `401` (`auth_denied`), `400`/`413` (`request_rejected`), `429` (`budget_denied` with `error` and `tenantId`), `500` (`internal_error`)
    - Late settlement (`settled.ok && settled.receipt.settledAfterExpiry === true` -> `level: "warn", event: "late_settlement"`, `tenantId`, `reservationId`)
    - EventBridge publish failure (`level: "error", event: "event_publish_failed"`, `detailType`, `message`).

### 4.8 Atomic Optimistic-Concurrency `meterhold set-cap`
- **`packages/cli/src/operator.ts`:**
  - Allow optional `doc?: DynamoDBDocumentClient` injection in `dynamoOperator(...)` for deterministic testing.
  - Validate `tenantId` (`IDENTIFIER_PATTERN`) and `hardCapMicroUsd` (`Number.isSafeInteger(hardCapMicroUsd) && hardCapMicroUsd >= 0`).
  - Replace read-modify-write overwrite in `setCap` with an optimistic-concurrency loop (up to 3 retries on `ConditionalCheckFailedException`):
    - Read current `CAP` via `GetCommand({ ConsistentRead: true })`.
    - If existing: compute `delta = hardCapMicroUsd - oldHard`, `warnAt = softWarnHeadroom(hardCapMicroUsd, softWarnPct)`, `clearWarn = prevHeadroom + delta > warnAt`; send `UpdateCommand` with `ConditionExpression: "attribute_exists(PK) AND hardCapMicroUsd = :oldHard"`, `SET hardCapMicroUsd = :hard, headroomMicroUsd = headroomMicroUsd + :delta, softWarnHeadroomMicroUsd = :warnAt, updatedAt = :now` (plus `REMOVE lastWarnAlertEpoch` when `clearWarn` is `true`), `ReturnValues: "ALL_NEW"`.
    - If absent: send `UpdateCommand` with `ConditionExpression: "attribute_not_exists(PK)"`, initializing `hardCapMicroUsd`, `headroomMicroUsd = hardCapMicroUsd`, `softWarnHeadroomMicroUsd = softWarnHeadroom(hardCapMicroUsd, 80)`, `softWarnPct = 80`, `spentMicroUsd = 0`, `reservedMicroUsd = 0`, `status = "ACTIVE"`.
    - Retry up to 3 times on `ConditionalCheckFailedException`, then throw a clear concurrency error.

### 4.9 Hardened MCP Server (`packages/cli/src/mcp.ts` & `packages/cli/src/index.ts`)
- Add valid JSON Schema `inputSchema` (`type: "object"`, `properties`, `required`) to all 5 tools in `READ_TOOLS` and `WRITE_TOOLS` per MCP `2024-11-05`.
- Validate tool arguments before calling `operator`:
  - `tenantId` must match `IDENTIFIER_PATTERN` on `meterhold_tenant_status`, `meterhold_recent_receipts`, `meterhold_set_tenant_cap`, `meterhold_set_tenant_state`.
  - `hardCapMicroUsd` on `meterhold_set_tenant_cap` must be a finite non-negative safe integer (`typeof args.hardCapMicroUsd === "number" && Number.isSafeInteger(args.hardCapMicroUsd) && args.hardCapMicroUsd >= 0`).
  - `state` on `meterhold_set_tenant_state` must strictly be `"ACTIVE" | "THROTTLED" | "FROZEN"` (never silently defaulting invalid values to `"ACTIVE"`).
  - Return `{ error: "VALIDATION_ERROR", message }` (which sets `isError: true`).
- Wrap `JSON.parse(line)` in `packages/cli/src/index.ts` `runMcp` (extracting testable `parseMcpLine` or `processMcpLine`) so malformed JSON returns `{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}` and keeps the stdio loop alive.

### 4.10 Cross-Language Edge-Case Fixes
1. **Binary Body Hashing (`packages/aws/src/sigv4.ts`, `packages/aws/src/sigv4-fetch.ts`):**
   - Widen `signAwsRequest` `body` to `string | Uint8Array`.
   - In `createSigV4Fetch`: support `string`, `Uint8Array`, `ArrayBuffer`, `ArrayBufferView` (preserving exact `byteOffset` + `byteLength`), `URLSearchParams`, and `null`/`undefined`; throw `TypeError` for unsupported streaming bodies instead of silently signing `""`.
2. **Case-Insensitive Embedded Base64 Estimation (`packages/python/src/meterhold/tokens.py`):**
   - Keep O(1) prefix fast-path for pure data URIs; scan embedded spans with compiled `_INLINE_DATA_URI_RE = re.compile(r"data:[^,\s]{0,200};base64,", re.IGNORECASE)` so uppercase/mixed-case `DATA:...;BASE64,` at any offset in a prompt is capped at `1,600` tokens without allocating a `.lower()` copy.
3. **`MeterHoldBaggage.__getattr__` (`packages/python/src/meterhold/baggage.py`):**
   - Return `None` for known optional baggage aliases (`tenant_id`, `tenantId`, `root_run_id`, `rootRunId`, `max_root_run_micro_usd`, `maxRootRunMicroUsd`) when absent, and raise `AttributeError(name)` for all unknown attributes.

### 4.11 Terraform Hardening, SHA-256 Verification, Docs Alignment & `v0.5.1` Release Hygiene
- **`infra/terraform/dynamodb.tf` & `C:\Repos\terraform-aws-meterhold\dynamodb.tf`:** add `"rootRunId"` to `GSI1` `non_key_attributes`.
- **`infra/terraform/{variables,lambda}.tf` & `C:\Repos\terraform-aws-meterhold\{variables,lambda}.tf`:**
  - Add `auto_throttle_on_soft_warn` (`bool`, `default = false`) -> `AUTO_THROTTLE_ON_SOFT_WARN`.
  - Add nullable `lambda_s3_bucket` and `lambda_s3_key` (`string`, `default = null`) with `lifecycle { precondition }` validation so air-gapped enterprise CI pipelines can deploy from an internal S3 bucket without `archive_file` or `curl`.
  - In `C:\Repos\terraform-aws-meterhold\lambda.tf`: make `lambda_zip_url` / `lambda_zip_sha256` nullable (`default = null`) with preconditions enforcing either `(lambda_s3_bucket + lambda_s3_key)` or `(lambda_zip_url + lambda_zip_sha256)`, and verify the downloaded zip's Base64 SHA-256 inside `local-exec` via `openssl dgst -sha256 -binary | openssl base64 -A` using `environment` variables (deleting the zip and exiting non-zero on mismatch).
  - Update `scripts/check-terraform-sync.mjs` to enforce `auto_throttle_on_soft_warn`, `AUTO_THROTTLE_ON_SOFT_WARN`, `GSI1` `rootRunId`, and `lambda_s3_bucket`/`lambda_s3_key` parity.
- **Docs & Lockstep `0.5.1`:**
  - Fix `65,536` bytes / `64 KB` -> `16,384` bytes (`16 KB`) in `docs/SECURITY_REVIEW.md` and `docs/guides/http-cookbook.md`.
  - Document `GSI1` `rootRunId` projection and `TENANT#<tenantId>#DEDUPE#<dedupeKey>` partition key in `docs/DATA_MODEL.md`.
  - Bump all lockstep version locations (`packages/*/package.json`, `packages/python/pyproject.toml`, `packages/python/src/meterhold/__init__.py`, `packages/lambda-api/src/handler.ts`, `packages/cli/src/commands/dev.ts`, `packages/cli/src/mcp.ts`, `openapi.yaml`) to `0.5.1`, add `## [0.5.1]` to `CHANGELOG.md`, and regenerate `llms.txt` / `llms-full.txt` (`pnpm run gen:llms`).

---

## 5. Verification Criteria

Every change ships with TDD unit/regression tests and passes the complete verification gate before merge:
1. `pnpm run check:rate-cards`
2. `pnpm run build`
3. `pnpm run lint` (0 errors, 0 warnings)
4. `pnpm run typecheck` (exit 0)
5. `pnpm run test` (all TS packages green, including `@meterhold/sdk` `no-aws-dep.test.ts`)
6. Python stdlib suite with `$env:PYTHONPATH = "packages/python/src"; python -W error::ResourceWarning -m unittest discover -s packages/python/tests -v` (0 errors, 0 warnings)
7. `pnpm run test:polyglot` (live cross-language contract suite green)
8. `pnpm run build:lambda`
9. `node scripts/check-terraform-sync.mjs --require` + `terraform validate` in both `infra/terraform` and `C:\Repos\terraform-aws-meterhold`
10. `pnpm run check:docs` + `pnpm run check:llms`
