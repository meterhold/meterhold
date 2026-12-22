# MeterHold v0.5.0 Python SDK, Provider Wrappers & Checkpointed RunTranche Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship the zero-dependency Python 3.11+ `meterhold` SDK (`packages/python`) with keep-alive HTTPS pooling, cross-language SigV4 conformance, ECS/botocore credential resolution, and hardened OpenAI/Anthropic/Bedrock wrappers—plus single-flight checkpointed `RunTranche` sub-leasing across both `@meterhold/sdk` and Python `meterhold`.

**Architecture:** `scripts/sync-rate-cards.mjs` compiles `spec/default-rate-card.json` into `@meterhold/core`, `@meterhold/sdk`, and `packages/python/src/meterhold/_default_rate_card.py`, while `spec/sigv4-vectors.json` pins byte-for-byte SigV4 signing parity between `@meterhold/aws` and `meterhold.sigv4`. `RunTranche` reserves `kind: "action"` (`actionName: "meterhold.tranche"`) blocks over the unchanged `v0.4.0` DynamoDB ledger, serializing local sub-leases, `THROTTLED` fast-tier downgrades, 6-step loop detection, age/burn checkpoints, and `meterhold.tranche.v1` JSON `receiptSummary` breakdowns behind a single-flight lock in both TypeScript and Python.

**Tech Stack:** TypeScript 5 (`strict: true`, `noUncheckedIndexedAccess: true`, ESM), Node.js 22+, Vitest 3, Python `>=3.11` (100% stdlib core: `http.client`, `ssl`, `queue`, `hmac`, `hashlib`, `threading`, `asyncio`, `contextvars`, `unittest`; optional `httpx` and `botocore` extras).

**Spec:** `docs/specs/2026-12-21-meterhold-v0.5.0-python-sdk-and-tranche-design.md`

## Global Constraints

- `@meterhold/sdk` MUST retain `"dependencies": {}` and zero runtime `@meterhold/core` imports (`packages/sdk/test/no-aws-dep.test.ts`).
- `packages/python/pyproject.toml` MUST declare `requires-python = ">=3.11"`, `dependencies = []`, PEP 517 `[build-system]` (`setuptools>=68`, `setuptools.build_meta`), optional `[project.optional-dependencies]` `async = ["httpx>=0.27,<1.0"]` and `aws = ["botocore>=1.34,<2.0"]`, and ship `packages/python/src/meterhold/py.typed`.
- Zero DynamoDB schema changes and zero `dynamodb:Scan` anywhere in code, tests, or IAM policies.
- Lockstep `"0.5.0"` version across all 5 npm workspace `package.json` files (`@meterhold/core`, `@meterhold/aws`, `@meterhold/sdk`, `meterhold`, `@meterhold/lambda-api`), `SERVICE_VERSION` (`packages/lambda-api/src/handler.ts`), `packages/cli/src/commands/dev.ts`, `packages/cli/src/mcp.ts`, `openapi.yaml`, and `packages/python/pyproject.toml`.
- Python unit tests MUST run with zero third-party packages installed via `python -m unittest discover -s packages/python/tests -v`.

## Review Focus

1. **Cross-language SigV4 byte-for-byte drift on STS session tokens & pre-encoded paths:** `@meterhold/aws` (`signAwsRequest`) and Python (`sign_aws_request`) must produce identical `x-amz-content-sha256`, `SignedHeaders`, and `Authorization` values across all test cases in `spec/sigv4-vectors.json`, including Lambda Function URL JSON POSTs with `sessionToken` and pre-encoded `%2D`/`%20` path segments (pinned in Task 1 and Task 3).
2. **Concurrent `Promise.all` / `asyncio.gather` tranche refill race & age-flush `maxRefills` exhaustion:** Parallel steps hitting low tranche balance simultaneously must serialize through the single-flight lock into a single `/v1/reserve` refill without exceeding `maxRefills` or `runHardCapMicroUsd`, and acquiring a replacement block after an age-triggered (`>= 0.6 * leaseTtlSeconds`) checkpoint flush must NOT increment `refillsUsed` against `maxRefills` (pinned in Task 2 and Task 4).
3. **Transient network failure mid-`tranche.close()` & final-step overage (`actualMicroUsd > blockReserved`):** When `close()` settles block #1 and block #2 fails with a transient error, retrying `close()` must settle only block #2 (zero double-settlement), allocate any step overage onto the final unsettled block, and attach bounded JSON `receiptSummary` (`kind: "meterhold.tranche.v1"`) on the final settled block (pinned in Task 2 and Task 4).
4. **Anthropic split-event streaming (`message_start` + `message_delta`), multimodal base64 prompt inflation & mid-stream abort leak:** Inline `data:image/...;base64,...` / binary blocks must estimate at `1_600` tokens per media block rather than `len(base64) // 4`; Anthropic streams must merge `message_start` input/cache usage with `message_delta` output usage; and aborting (`GeneratorExit` / `CancelledError`) after yielding `>= 1` content chunk must settle `COMPLETED` with `estimatedInputTokens + max(1, ceil(chars / 4))` while failing before chunk 1 settles `CANCELLED` (`0`) (pinned in Task 3 and Task 4).
5. **ECS `AWS_CONTAINER_CREDENTIALS_FULL_URI` SSRF spoofing & strict provider SDK `meterhold=` kwarg rejection:** `AWS_CONTAINER_CREDENTIALS_FULL_URI` must reject non-loopback / non-AWS-container-link-local hosts (`169.254.170.2`, `169.254.170.23`, `127.0.0.1`, `::1`, `localhost`) with `MeterHoldConfigError`, and `meterhold={...}` must always be popped before invoking OpenAI, Anthropic, or Bedrock SDK methods (pinned in Task 3 and Task 4).

---

### Task 1: Multi-Target Rate-Card Codegen, Shared SigV4 Conformance Vectors, Lockstep `0.5.0` Bump & `@meterhold/sdk` `WrapStreamOptions` Upgrade

**Files:**
- Create: `spec/sigv4-vectors.json`
- Create: `packages/sdk/src/default-rate-card.generated.ts`
- Create: `packages/python/src/meterhold/_default_rate_card.py`
- Create: `packages/aws/test/sigv4-vectors.test.ts`
- Modify: `scripts/sync-rate-cards.mjs`
- Modify: `packages/core/package.json`
- Modify: `packages/aws/package.json`
- Modify: `packages/sdk/package.json`
- Modify: `packages/cli/package.json`
- Modify: `packages/lambda-api/package.json`
- Modify: `packages/lambda-api/src/handler.ts`
- Modify: `packages/cli/src/commands/dev.ts`
- Modify: `packages/cli/src/mcp.ts`
- Modify: `openapi.yaml`
- Modify: `packages/sdk/src/wrap-stream.ts`
- Modify: `packages/sdk/src/index.ts`
- Modify: `packages/lambda-api/test/handler.test.ts`
- Modify: `packages/lambda-api/test/openapi-contract.test.ts`
- Modify: `packages/cli/test/dev.test.ts`
- Modify: `packages/cli/test/mcp.test.ts`
- Test: `packages/sdk/test/wrap-stream.test.ts`

**Interfaces:**
- Consumes: `spec/default-rate-card.json`, `signAwsRequest` & `inferAwsEndpointTarget` (`@meterhold/aws`)
- Produces:
  - `spec/sigv4-vectors.json` (4+ deterministic SigV4 & endpoint-inference vectors with exact `expectedHeaders` including `x-amz-content-sha256` and `Authorization`)
  - `packages/sdk/src/default-rate-card.generated.ts` (`export interface SdkRateCardEntry`, `export type SdkRateCard`, `export const RATE_CARD_AS_OF`, `export const DEFAULT_RATE_CARD` — zero `@meterhold/core` runtime/type imports)
  - `packages/python/src/meterhold/_default_rate_card.py` (`RATE_CARD_AS_OF: str` and `DEFAULT_RATE_CARD: dict[str, dict[str, object]]`)
  - `WrapStreamOptions<T>`: `{ signal?: AbortSignal; usage?: Usage; settlePartialOnAbort?: boolean; estimatedInputTokens?: number; usageExtractor?: (chunk: T) => Partial<Usage> | undefined; estimateChunkOutputChars?: (chunk: T) => number }`

- [ ] **Step 1: Write failing tests in `packages/aws/test/sigv4-vectors.test.ts` and `packages/sdk/test/wrap-stream.test.ts` (and update `0.5.0` version assertions)**

Add tests asserting:
1. `packages/aws/test/sigv4-vectors.test.ts` loads `spec/sigv4-vectors.json` and verifies `signAwsRequest` and `inferAwsEndpointTarget` match every vector's `expectedService`, `expectedRegion`, `x-amz-date`, `x-amz-content-sha256`, `x-amz-security-token`, and `Authorization` byte-for-byte (covering Lambda Function URL POST JSON with STS `sessionToken`, `execute-api` GET with sorted query parameters and RFC 3986 `!()*'` characters, pre-encoded `%2D`/`%20` path segments, and custom domain fallback).
2. `packages/sdk/test/wrap-stream.test.ts` verifies existing default `CANCELLED` behavior stays 100% intact when `settlePartialOnAbort` is omitted/`false`, while `settlePartialOnAbort: true` settles `CANCELLED` if aborted/errored *before* any chunk with `chars > 0` (or chunk `>= 1`) is yielded, settles `COMPLETED` with `{ inputTokens: 1200, outputTokens: Math.max(1, Math.ceil(chars / 4)) }` on early consumer `break` / `reader.cancel()` / mid-stream throw *after* `>= 1` content chunk, and prefers terminal `usageExtractor` tokens when the final usage chunk arrives normally.
3. Update `"0.4.0"` -> `"0.5.0"` expectations in `packages/lambda-api/test/{handler,openapi-contract}.test.ts` and `packages/cli/test/{dev,mcp}.test.ts`.

- [ ] **Step 2: Run tests to verify failure**

Run: `pnpm --filter @meterhold/aws --filter @meterhold/sdk --filter @meterhold/lambda-api --filter meterhold test`
Expected: FAIL (`spec/sigv4-vectors.json` missing, `settlePartialOnAbort` unsupported, version assertions expecting `"0.5.0"`).

- [ ] **Step 3: Implement multi-target `sync-rate-cards.mjs`, `spec/sigv4-vectors.json`, `WrapStreamOptions<T>`, and lockstep `0.5.0` bumps**

- Extend `scripts/sync-rate-cards.mjs` (and `--check`) to generate `packages/core/src/domain/default-rate-card.generated.ts`, `packages/sdk/src/default-rate-card.generated.ts` (declaring standalone `SdkRateCardEntry` / `SdkRateCard` types with zero `@meterhold/core` import), and `packages/python/src/meterhold/_default_rate_card.py` (creating parent dirs if absent), and validate that `longContextThresholdTokens` is present whenever long-context multipliers are set.
- Author `spec/sigv4-vectors.json`, upgrade `WrapStreamOptions<T>` in `packages/sdk/src/wrap-stream.ts` (re-exporting generic `WrapStreamOptions` + generated rate-card symbols in `packages/sdk/src/index.ts`), bump all 5 `package.json` files + `SERVICE_VERSION` + `dev.ts` + `mcp.ts` + `openapi.yaml` to `"0.5.0"`.

- [ ] **Step 4: Run sync check, build, lint, typecheck, and tests**

Run: `node scripts/sync-rate-cards.mjs; node scripts/sync-rate-cards.mjs --check; pnpm run build; pnpm run lint; pnpm run typecheck; pnpm run test`
Expected: PASS across all 5 packages (including `no-aws-dep.test.ts`).

- [ ] **Step 5: Commit Task 1**

```bash
git add spec/sigv4-vectors.json scripts/sync-rate-cards.mjs openapi.yaml packages
git commit -m "feat(sdk,spec): add multi-target rate-card codegen, SigV4 vectors, partial-stream options, and 0.5.0 bump"
```

---

### Task 2: Checkpointed Single-Flight `RunTranche` in TypeScript (`@meterhold/sdk`)

**Files:**
- Create: `packages/sdk/src/tranche-pricing.ts`
- Create: `packages/sdk/src/tranche.ts`
- Create: `packages/sdk/test/tranche.test.ts`
- Modify: `packages/sdk/src/client.ts`
- Modify: `packages/sdk/src/index.ts`

**Interfaces:**
- Consumes: Task 1 `DEFAULT_RATE_CARD`, `SdkRateCard`, `SdkRateCardEntry` (`packages/sdk/src/default-rate-card.generated.ts`), `MeterHoldClient`, `MeterHoldTransport`, `CapRequest`, `CapFnResult`, `CapSuccess`, `LeaseView`
- Produces:
  - `TrancheConfig`: `{ tenantId: string; runId: string; runHardCapMicroUsd: number; trancheMicroUsd?: number; maxRefills?: number; leaseTtlSeconds?: number; maxUnflushedMicroUsd?: number; rootRunId?: string; maxRootRunMicroUsd?: number; costCategory?: CostCategory; fallbackModel?: string; rateCard?: SdkRateCard; clock?: () => number }`
  - `RunTranche implements AsyncDisposable`:
    - `withStep<T>(request: Omit<CapRequest, "tenantId" | "runId" | "runHardCapMicroUsd"> & Partial<Pick<CapRequest, "tenantId" | "runId" | "runHardCapMicroUsd">>, fn: (view: LeaseView) => Promise<CapFnResult<T>>): Promise<CapSuccess<T>>`
    - `holdAction<T>(input: { action: string; estMicroUsd: number; actualMicroUsd?: number; stepFingerprint?: string; retryableOnThrow?: boolean }, fn: () => Promise<T>): Promise<{ decision: "HELD"; value: T; chargedMicroUsd: number }>`
    - `asTransport(): MeterHoldTransport`
    - `checkpoint(): Promise<void>`
    - `close(): Promise<SettlementReceipt[]>`
    - `[Symbol.asyncDispose](): Promise<void>`
  - `client.openTranche(config: TrancheConfig): Promise<RunTranche>`

- [ ] **Step 1: Write failing tests in `packages/sdk/test/tranche.test.ts`**

Add tests pinning:
1. Sub-leasing & `>200K` total-context parity: opening a `$0.25` (`250_000` micro-USD) tranche and running 5 heterogeneous steps (`claude-sonnet-4-5`, `gpt-5.2-mini`, `exa.search` via `holdAction`, and a `30K` input + `180K` `cacheRead` long-context turn) makes only **1** `/v1/reserve` call (`kind: "action"`, `actionName: "meterhold.tranche"`) and **1** `/v1/settle` call on `close()` carrying valid JSON `receiptSummary` (`kind: "meterhold.tranche.v1"` with per-model calls/tokens/microUsd).
2. Single-flight concurrent refill & 429 block-shrink (Review Focus #2): firing 6 parallel `Promise.all` steps across a small tranche serializes refills without exceeding `maxRefills` or `runHardCapMicroUsd`; when `/v1/reserve` returns `429 BUDGET_EXCEEDED` with `$0.08` (`80_000`) remaining monthly tenant headroom (`>= stepEst`), `RunTranche` shrinks the block request once to `80_000` and succeeds.
3. `THROTTLED` propagation, 6-step loop continuity across checkpoints & `salvage-final-answer`: when `/v1/reserve` returns `tenantStatus: "THROTTLED"`, `RunTranche` downgrades flagship steps locally to `fallbackModel` (`downgraded: true`) while allowing terminal fast models and `holdAction`; age-triggered (`>= 0.6 * leaseTtlSeconds`) checkpoints settle aged blocks and acquire replacement blocks **without** incrementing `refillsUsed` against `maxRefills`, while preserving the 6-step `recentFingerprints` window across checkpoints and executing a 512-token tool-stripped salvage turn on turn 3 of a retry loop.
4. Resilient `close()` retry & overage allocation (Review Focus #3) + `asTransport()` Vercel AI SDK integration: when block #2 fails `/v1/settle` on the first `close()` attempt, calling `close()` again settles only block #2 (including when final actuals exceed `trancheMicroUsd`), and `meterholdMiddleware(new MeterHoldClient({ transport: tranche.asTransport() }))` executes multi-step `wrapGenerate` and `wrapStream` calls against the tranche.

- [ ] **Step 2: Run `@meterhold/sdk` tests to verify failure**

Run: `pnpm --filter @meterhold/sdk test`
Expected: FAIL (`tranche.js` / `openTranche` missing).

- [ ] **Step 3: Implement `tranche-pricing.ts`, `tranche.ts`, and `client.openTranche`**

- Implement zero-dep BigInt ceiling micro-USD pricing (`totalContextInputTokens`, `scaleLongContext`, `estimateMicroUsd`), `Object.hasOwn`-safe rate lookup, and 6-step `evaluateLoop` (`IDENTICAL_RETRY` & `PING_PONG`) in `packages/sdk/src/tranche-pricing.ts`.
- Implement `RunTranche` in `packages/sdk/src/tranche.ts` (single-flight Promise mutex, `429 BUDGET_EXCEEDED` remaining-headroom block shrink, `THROTTLED` & tight-headroom local downgrade, burn `>= ceil(0.5 * trancheMicroUsd)` & age `>= 0.6 * leaseTtlSeconds` checkpointing with age-flush `maxRefills` exemption, per-block `settled` retry tracking, `<= 4,096`-byte `meterhold.tranche.v1` `receiptSummary` JSON, and `asTransport()`), wire `client.openTranche` in `packages/sdk/src/client.ts`, and export from `packages/sdk/src/index.ts`.

- [ ] **Step 4: Build, lint, typecheck, and test `@meterhold/sdk` (including `no-aws-dep.test.ts` and `InMemoryBudgetRepository` integration)**

Run: `pnpm --filter @meterhold/sdk build; pnpm --filter @meterhold/sdk lint; pnpm --filter @meterhold/sdk typecheck; pnpm --filter @meterhold/sdk test`
Expected: PASS (`dependencies: {}`, zero `@meterhold/core` imports, all `tranche.test.ts` tests green).

- [ ] **Step 5: Commit Task 2**

```bash
git add packages/sdk
git commit -m "feat(sdk): add single-flight checkpointed RunTranche and MeterHoldTransport adapter"
```

---

### Task 3: Zero-Dependency Python 3.11+ Core SDK (`packages/python`: Keep-Alive Pool, SigV4 Vectors, Credentials, Sync/Async Client & Helpers)

**Files:**
- Create: `packages/python/pyproject.toml`
- Create: `packages/python/README.md`
- Create: `packages/python/LICENSE`
- Create: `packages/python/src/meterhold/py.typed`
- Create: `packages/python/src/meterhold/__init__.py`
- Create: `packages/python/src/meterhold/errors.py`
- Create: `packages/python/src/meterhold/types.py`
- Create: `packages/python/src/meterhold/_http_pool.py`
- Create: `packages/python/src/meterhold/sigv4.py`
- Create: `packages/python/src/meterhold/baggage.py`
- Create: `packages/python/src/meterhold/hash_step.py`
- Create: `packages/python/src/meterhold/tokens.py`
- Create: `packages/python/src/meterhold/lease.py`
- Create: `packages/python/src/meterhold/client.py`
- Create: `packages/python/tests/__init__.py`
- Create: `packages/python/tests/test_sigv4_vectors.py`
- Create: `packages/python/tests/test_http_pool_and_creds.py`
- Create: `packages/python/tests/test_client_and_helpers.py`

**Interfaces:**
- Consumes: Task 1 `spec/sigv4-vectors.json` & `packages/python/src/meterhold/_default_rate_card.py`, `openapi.yaml` (`v0.5.0`)
- Produces:
  - `MeterHoldError`, `MeterHoldDeniedError`, `MeterHoldUnavailableError`, `MeterHoldConfigError`, `is_loop_or_run_cap`
  - `KeepAliveHttpPool` (`request(method, url, *, headers, body, timeout_seconds) -> tuple[int, dict[str, str], bytes]`, `close()`)
  - `AwsCredentials`, `sign_aws_request(...)`, `infer_aws_endpoint_target(url)`, `resolve_aws_credentials_provider(...)`
  - `format_meterhold_baggage(...)`, `parse_meterhold_baggage(...)`, `hash_step(...)`, `estimate_tokens(...)` (multimodal base64-safe `1_600` tokens/media block)
  - `ReservationLease`, `AsyncReservationLease`, `wrap_iterator`, `wrap_async_iterator`
  - `MeterHoldClient` & `AsyncMeterHoldClient` (`reserve`, `settle`, `status`, `open_lease`, `cap`/`acap`, `hold_action`/`ahold_action`)

- [ ] **Step 1: Write failing Python stdlib `unittest` suites in `packages/python/tests/`**

Add tests pinning:
1. `test_sigv4_vectors.py` (Review Focus #1): loads `spec/sigv4-vectors.json` and asserts `sign_aws_request` and `infer_aws_endpoint_target` match every expected header (`x-amz-content-sha256`, `x-amz-security-token`, `Authorization`), service, and region byte-for-byte.
2. `test_http_pool_and_creds.py` (Review Focus #5): verifies `KeepAliveHttpPool` reuses the same underlying TCP socket across back-to-back requests to a local threaded `http.server` and retries once transparently when the server closes an idle keep-alive socket; verifies credential resolution across explicit creds, env vars, ECS container endpoint (caching until `Expiration - 60s`), SSRF rejection of untrusted `AWS_CONTAINER_CREDENTIALS_FULL_URI` hosts (`https://evil.example.com/creds` -> `MeterHoldConfigError`), cached `botocore.session.Session` mock (constructed once across multiple requests while calling `.get_frozen_credentials()` per request), and actionable `MeterHoldConfigError` mentioning `pip install "meterhold[aws]"` when no source exists.
3. `test_client_and_helpers.py`: verifies `hash_step` matches RFC 8785 JCS SHA-256 digests identically to `@meterhold/sdk`, `parse_meterhold_baggage` strips `;property` metadata safely, `estimate_tokens` caps a 2 MB `data:image/png;base64,...` block at `1_600` tokens instead of `~500_000` tokens, and `MeterHoldClient` / `AsyncMeterHoldClient` (`async_transport` + HTTP server) enforce `cap` / `acap`, `salvage-final-answer`, `hold_action` (`DEDUPED_REPLAY` & `IN_FLIGHT_CONFLICT`), and `on_unavailable` policies.

- [ ] **Step 2: Run Python `unittest` suite to verify failure**

Run: `$env:PYTHONPATH = "packages/python/src"; python -m unittest discover -s packages/python/tests -v`
Expected: FAIL (`ModuleNotFoundError` for `meterhold.*` modules).

- [ ] **Step 3: Implement `packages/python` core SDK (`pyproject.toml`, `py.typed`, pool, SigV4, credentials, helpers, leases, sync/async clients)**

- Author `packages/python/pyproject.toml` (`version = "0.5.0"`, `dependencies = []`, optional `async` & `aws` extras), `README.md`, `LICENSE`, and `src/meterhold/py.typed`.
- Implement `errors.py`, `types.py`, `_http_pool.py`, `sigv4.py`, `baggage.py`, `hash_step.py`, `tokens.py`, `lease.py`, `client.py`, and `__init__.py` with full PEP 484 type annotations (`from __future__ import annotations`).

- [ ] **Step 4: Run Python `unittest` suite**

Run: `$env:PYTHONPATH = "packages/python/src"; python -m unittest discover -s packages/python/tests -v`
Expected: PASS (all tests green with zero external Python packages installed).

- [ ] **Step 5: Commit Task 3**

```bash
git add packages/python
git commit -m "feat(python): add zero-dependency Python 3.11+ SDK, keep-alive HTTPS pool, and SigV4 credential chain"
```

---

### Task 4: Python `RunTranche` / `AsyncRunTranche` & Hardened Multi-Tenant Provider Wrappers (`meterhold.tranche` & `meterhold.integrations`)

**Files:**
- Create: `packages/python/src/meterhold/_tranche_core.py`
- Create: `packages/python/src/meterhold/tranche.py`
- Create: `packages/python/src/meterhold/context.py`
- Create: `packages/python/src/meterhold/integrations/__init__.py`
- Create: `packages/python/src/meterhold/integrations/openai.py`
- Create: `packages/python/src/meterhold/integrations/anthropic.py`
- Create: `packages/python/src/meterhold/integrations/bedrock.py`
- Create: `packages/python/tests/test_tranche.py`
- Create: `packages/python/tests/test_integrations.py`
- Modify: `packages/python/src/meterhold/client.py`
- Modify: `packages/python/src/meterhold/__init__.py`

**Interfaces:**
- Consumes: Task 3 `MeterHoldClient`, `AsyncMeterHoldClient`, `estimate_tokens`, `_default_rate_card.py`
- Produces:
  - `TrancheConfig`, `RunTranche` (`threading.Lock`), `AsyncRunTranche` (`asyncio.Lock`), `client.open_tranche(...)` / `client.tranche(...)`, `async_client.aopen_tranche(...)` / `async_client.atranche(...)`
  - `meterhold_context(**overrides)` (`contextvars`-backed sync & async context manager)
  - `wrap_openai`, `wrap_async_openai`, `wrap_anthropic`, `wrap_async_anthropic`, `wrap_bedrock`

- [ ] **Step 1: Write failing tests in `packages/python/tests/test_tranche.py` and `packages/python/tests/test_integrations.py`**

Add tests pinning:
1. `test_tranche.py` (Review Focus #2 & #3): sync multi-thread (`ThreadPoolExecutor`) and async (`asyncio.gather`) single-flight refill serialization; `429 BUDGET_EXCEEDED` block-shrink to remaining tenant headroom; `THROTTLED` local fast-tier downgrade while permitting terminal fast models and `hold_action`; age-flush (`>= 0.6 * lease_ttl_seconds`) exemption from `max_refills`; 6-step loop detection + `salvage-final-answer` continuity across checkpoints; resilient `close()` retry when block #2 fails transiently + final-block overage & `meterhold.tranche.v1` JSON `receiptSummary`.
2. `test_integrations.py` (Review Focus #4 & #5):
   - Precedence & isolation: shared mock OpenAI/Anthropic/Bedrock singleton wrapped via bound defaults, concurrent `asyncio.gather` tasks using `meterhold_context(tenant_id=...)` without cross-tenant leakage, and per-call `meterhold={...}` kwarg popped cleanly so strict mock methods rejecting unknown kwargs never raise `TypeError`.
   - Default `default_max_output_tokens=4096` sent to `reserve` without injecting `max_tokens` onto normal provider calls, while salvage turns rewrite `model`/`modelId` to `approved_model`, strip `tools`/`tool_choice`/`toolConfig`, and clamp output tokens to `512`.
   - OpenAI coverage: `chat.completions.create`, `responses.create`, `beta.chat.completions.parse`, and `.stream()` context managers, plus `inject_stream_usage=False` opt-out for strict OpenAI-compatible gateways.
   - Anthropic & Bedrock coverage: Anthropic streaming merges `message_start.message.usage` (`input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`) with `message_delta.usage` (`output_tokens`); Bedrock `converse` and `converse_stream` extract `usage.{inputTokens, outputTokens, cacheReadInputTokens, cacheWriteInputTokens}`; multimodal base64 message payloads estimate at `1_600` tokens per media block; early stream `.close()` / `GeneratorExit` after `>= 1` text delta settles `COMPLETED` with `estimated_input_tokens + max(1, ceil(chars / 4))`, while pre-chunk errors settle `CANCELLED` (`0`); and all three wrappers work seamlessly when given a `RunTranche` / `AsyncRunTranche` instead of a `MeterHoldClient`!

- [ ] **Step 2: Run Python `unittest` suite to verify failure**

Run: `$env:PYTHONPATH = "packages/python/src"; python -m unittest discover -s packages/python/tests -v`
Expected: FAIL (`meterhold.tranche`, `meterhold.context`, and `meterhold.integrations` missing).

- [ ] **Step 3: Implement `_tranche_core.py`, `tranche.py`, `context.py`, and `integrations/{openai,anthropic,bedrock}.py`**

- Implement `_tranche_core.py` + `tranche.py` (`RunTranche` & `AsyncRunTranche`) with identical wire protocol, checkpointing, `THROTTLED` tier-down, block-shrink, retryable `close()`, and `meterhold.tranche.v1` `receiptSummary` JSON as `@meterhold/sdk`.
- Implement `context.py` (`meterhold_context`) and structural proxy wrappers in `integrations/{openai,anthropic,bedrock}.py` accepting either a client or a tranche without mutating the underlying provider client, and export from `meterhold` & `meterhold.integrations`.

- [ ] **Step 4: Run full Python `unittest` suite**

Run: `$env:PYTHONPATH = "packages/python/src"; python -m unittest discover -s packages/python/tests -v`
Expected: PASS across all Python unit and integration test modules.

- [ ] **Step 5: Commit Task 4**

```bash
git add packages/python
git commit -m "feat(python): add checkpointed RunTranche and multi-tenant OpenAI, Anthropic, and Bedrock wrappers"
```

---

### Task 5: Live Polyglot Contract Harness (`meterhold dev` <-> Python & TS), CI Python Matrix, PyPI Release Pipeline & Docs

**Files:**
- Create: `scripts/test-polyglot-contract.mjs`
- Modify: `.github/workflows/ci.yml`
- Modify: `.github/workflows/publish.yml`
- Modify: `package.json`
- Modify: `README.md`
- Modify: `llms-full.txt`

**Interfaces:**
- Consumes: Tasks 1–4 `@meterhold/sdk` `RunTranche`, `packages/cli` `startDevServer`, `packages/python` `meterhold`
- Produces:
  - `pnpm run test:polyglot` (`node scripts/test-polyglot-contract.mjs`)
  - CI Python `3.11` / `3.12` test & wheel/sdist packaging verification in `.github/workflows/ci.yml`
  - OIDC Trusted Publishing `publish-pypi` job in `.github/workflows/publish.yml`

- [ ] **Step 1: Write `scripts/test-polyglot-contract.mjs` and verify end-to-end execution**

Write `scripts/test-polyglot-contract.mjs` (and add `"test:polyglot": "node scripts/test-polyglot-contract.mjs"` to root `package.json`) that:
1. Starts `startDevServer({ port: 0, trustBaggageHeaders: true, defaultHardCapMicroUsd: 5_000_000, softWarnPct: 80 })` from `packages/cli`.
2. Runs a TypeScript `MeterHoldClient` + `RunTranche` against the live local HTTP endpoint (exercising multi-step LLM + `holdAction` + `close()` `receiptSummary`).
3. Spawns `python` (`PYTHONPATH=packages/python/src`) against the same live HTTP endpoint exercising `MeterHoldClient` (`KeepAliveHttpPool`), W3C `baggage` root-run cap enforcement (`429 RUN_BUDGET_EXCEEDED`), `RunTranche` multi-step execution + `THROTTLED` local tier-down, and `wrap_openai` / `wrap_anthropic` streaming + partial-stream abort settlement.
4. Queries `GET /v1/tenants/{tenantId}/status` and asserts `cogsSpentMicroUsd + rndSpentMicroUsd + evalSpentMicroUsd + unclassifiedSpentMicroUsd === spentMicroUsd` and `reservedMicroUsd === 0` after tranche close, then shuts down the dev server cleanly.

- [ ] **Step 2: Update `.github/workflows/ci.yml`, `.github/workflows/publish.yml`, `README.md`, and regenerate `llms-full.txt`**

- In `.github/workflows/ci.yml`: add a `python` job (`matrix.python-version: ["3.11", "3.12"]`) running `python -m unittest discover -s packages/python/tests -v` and `python -m pip install --upgrade build && python -m build packages/python` (asserting `py.typed` exists inside the built wheel via `python -m zipfile -l`), and run `pnpm run test:polyglot` in the `verify` job (with `actions/setup-python@v5` `python-version: "3.12"`).
- In `.github/workflows/publish.yml`: add a `publish-pypi` job (`environment: pypi`, `permissions: { id-token: write, contents: read }`) that builds `packages/python` (`python -m build packages/python`) and publishes `packages/python/dist/*` via `pypa/gh-action-pypi-publish@release/v1`.
- Document Python installation (`pip install meterhold`), `wrap_openai` / `wrap_anthropic` / `wrap_bedrock` + `meterhold_context`, and TypeScript/Python `RunTranche` concisely in `README.md`, and run `pnpm run gen:llms`.

- [ ] **Step 3: Run full workspace + polyglot verification gate**

Run:
```powershell
node scripts/sync-rate-cards.mjs --check
node scripts/check-terraform-sync.mjs --require
pnpm run gen:llms
git diff --exit-code llms-full.txt
pnpm run lint
pnpm run typecheck
pnpm run test
pnpm run build
pnpm run build:lambda
$env:PYTHONPATH = "packages/python/src"; python -m unittest discover -s packages/python/tests -v
pnpm run test:polyglot
terraform -chdir=infra/terraform fmt -check
terraform -chdir=infra/terraform validate
```
Expected: All commands PASS with 0 errors, 100% TS + Python + live polyglot tests green, and clean `llms-full.txt`.

- [ ] **Step 4: Commit Task 5**

```bash
git add scripts/test-polyglot-contract.mjs .github/workflows/ci.yml .github/workflows/publish.yml package.json README.md llms-full.txt
git commit -m "feat(ci,docs): add live polyglot contract harness, Python CI matrix, PyPI OIDC publish, and v0.5.0 docs"
```
