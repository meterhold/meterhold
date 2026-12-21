# MeterHold v0.5.0 — Zero-Dependency Python 3.11+ SDK, Hardened Provider Wrappers & Checkpointed Run-Tranche Design

- **Date:** 2026-12-21
- **Status:** Principal-Reviewed & Locked (Milestone 2 of 2; builds on `2026-12-21-meterhold-v0.4.0-core-hardening-and-replay-design.md`)
- **Target Version:** `0.5.0` (lockstep across all workspace npm packages, `SERVICE_VERSION`, `dev.ts`, `mcp.ts`, and Python `pyproject.toml` so `.github/workflows/publish.yml` publishes cleanly on `v0.5.0` tag)
- **Repository:** `meterhold/meterhold`
- **License:** `MIT`

---

## 1. Intent and Scope Boundary

Building on the hardened `v0.4.0` core ledger (`tenantStatus` on reserve, `THROTTLED` action/fast-tier admission, `x-amz-content-sha256` SigV4 signing, `LedgerRecord.receiptSummary`, `meterhold dev --trust-baggage`, and `spec/default-rate-card.json`), `v0.5.0` requires **zero DynamoDB schema changes** and ships:

1. **Zero-Dependency Python 3.11+ SDK (`packages/python`, PyPI `meterhold`):** Keep-alive HTTPS connection pool, cross-language SigV4 vector conformance, ECS container + cached `botocore` credential chain, W3C `baggage`, RFC 8785 `hash_step`, and optional `httpx` async client (`meterhold[async]`).
2. **1-Line Multi-Tenant Provider Wrappers (`meterhold.integrations`):** Structural wrappers for OpenAI (`chat.completions`, `responses`, `beta.chat.completions.parse`, `.stream()`), Anthropic (`messages.create`, `messages.stream()`), and AWS Bedrock (`converse`, `converse_stream`) with `contextvars` + per-call scoping, `default_max_output_tokens`, salvage tool-stripping, multimodal base64-safe token heuristics, and partial-stream disconnect settlement.
3. **Checkpointed Single-Flight `RunTranche` (`@meterhold/sdk` & Python `meterhold`):** Sub-millisecond (`~0.005 ms`) in-memory multi-model/tool sub-leasing over pre-reserved DynamoDB blocks with single-flight refill mutex, `THROTTLED` state propagation, periodic crash/expiry checkpointing, per-reservation close retry safety, `MeterHoldTransport` adapter compatibility (`meterholdMiddleware` & `wrap_*`), and `LedgerRecord.receiptSummary` breakdown telemetry.

---

## 2. Hard Constraints & Packaging Rules

- **Zero Mandatory Dependencies:**
  - `@meterhold/sdk` retains `"dependencies": {}` (`packages/sdk/test/no-aws-dep.test.ts`).
  - `packages/python/pyproject.toml`: `requires-python = ">=3.11"`, `dependencies = []`, PEP 517 `[build-system]` (`setuptools>=68`, `setuptools.build_meta`), optional extras `async = ["httpx>=0.27,<1.0"]` and `aws = ["botocore>=1.34,<2.0"]`, and PEP 561 `src/meterhold/py.typed`.
- **Single-Sourced Rate Card:** Extend `scripts/sync-rate-cards.mjs` to emit `packages/sdk/src/default-rate-card.generated.ts` and `packages/python/src/meterhold/_default_rate_card.py` from `spec/default-rate-card.json` (checked via `--check` in CI).
- **Lockstep `0.5.0` Release Alignment:** Bump all workspace npm packages (`core`, `aws`, `sdk`, `cli`, `lambda-api`), `SERVICE_VERSION`, `dev.ts`, `mcp.ts`, and `packages/python/pyproject.toml` to `"0.5.0"` so `.github/workflows/publish.yml` publishes npm packages, GitHub Release `lambda.zip`, and PyPI `meterhold` without `EPUBLISHCONFLICT`.

---

## 3. Detailed Technical Specifications

### 3.1 Python Keep-Alive Transport, SigV4 Conformance & AWS Credential Chain (`packages/python`)

1. **Thread-Safe Keep-Alive HTTPS Pool (`meterhold._http_pool`):**
   - Implement `KeepAliveHttpPool` over stdlib `http.client.HTTPSConnection` / `HTTPConnection` keyed by `(scheme, host, port)` with thread-safe `queue.LifoQueue(maxsize=16)` per origin and `ssl.create_default_context()` (never one-off `urllib.request.urlopen`).
   - Retries once on stale keep-alive socket EOF/reset (`RemoteDisconnected`, `BrokenPipeError`, `ConnectionResetError`) before raising `MeterHoldUnavailableError`; supports `.close()` and context-manager cleanup.
2. **SigV4 Signer & Shared Conformance Vectors (`meterhold.sigv4` & `spec/sigv4-vectors.json`):**
   - Signs `host`, `x-amz-date`, `x-amz-content-sha256` (lowercase SHA-256 hex digest of UTF-8 body, matching `v0.4.0` `packages/aws/src/sigv4.ts`), and `x-amz-security-token` when present.
   - Uses identical decode-then-RFC-3986 path segment normalization and auto-infers `service="lambda"` / `service="execute-api"` and `<region>` from endpoint hostnames.
   - Verified in CI by running both `@meterhold/aws` and `packages/python` against `spec/sigv4-vectors.json`.
3. **AWS Credential Chain (`sigv4=True`):**
   1. Explicit `credentials` object or callable.
   2. Static env vars (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, optional `AWS_SESSION_TOKEN`).
   3. ECS / Fargate container credentials (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` at `http://169.254.170.2` or loopback/link-local `AWS_CONTAINER_CREDENTIALS_FULL_URI` with `AWS_CONTAINER_AUTHORIZATION_TOKEN` / `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`), cached until `Expiration - 60s`.
   4. Cached `botocore.session.Session` instance (created once per client when `botocore` is installed, calling `.get_credentials().get_frozen_credentials()` per request for EKS Pod Identity/IRSA, EC2 IMDSv2, and AWS SSO).
   5. Actionable `MeterHoldConfigError` instructing `pip install "meterhold[aws]"` when no credentials source is found.

### 3.2 Hardened Multi-Tenant Python Provider Wrappers (`meterhold.integrations`)

1. **Three Composable Multi-Tenant Context Mechanisms & Default `max_output_tokens`:**
   - Wrappers accept either a `MeterHoldClient` / `AsyncMeterHoldClient` **or** a `RunTranche` / `AsyncRunTranche` directly, and never mutate the underlying shared provider SDK client:
     1. **Bound view:** `wrap_openai(shared_client, gate_or_tranche, *, tenant_id="acme", default_max_output_tokens=4096, ...)` returns a lightweight proxy bound to those defaults.
     2. **`contextvars` override (for shared FastAPI/LangGraph singletons):** `with meterhold_context(tenant_id="acme", run_id="r1", run_hard_cap_micro_usd=1_500_000, cost_category="COGS"):` overrides/supplies per-request fields safely across concurrent `asyncio` tasks and worker threads.
     3. **Per-call `meterhold={...}` kwarg:** Popped before forwarding kwargs to OpenAI, Anthropic, or `botocore` (so strict SDK argument validators never reject it); highest precedence.
   - When the caller omits `max_tokens` / `max_completion_tokens` / `max_output_tokens` / `inferenceConfig.maxTokens`, the wrapper sends `default_max_output_tokens` (`4096` by default) to MeterHold `reserve` without forcing a provider truncation parameter unless salvaging.
   - **Salvage Turn Parameter Rewrite:** When `on_loop_or_run_cap="salvage-final-answer"` triggers a salvage turn, the wrapper automatically swaps `model` / `modelId` to `approved_model`, strips `tools` / `tool_choice` / `toolConfig`, and clamps `max_tokens` / `max_output_tokens` / `inferenceConfig.maxTokens` to `512` (matching `@meterhold/sdk/ai`).
2. **Multimodal-Safe Pre-Flight Token Heuristic (`meterhold.tokens`):**
   - Replaces inline base64 data URIs (`data:...;base64,...`), raw `bytes`/`bytearray`, and image/document content blocks with a flat `1_600`-token estimate per media block rather than `len(base64) // 4`.
3. **Provider Coverage:**
   - **OpenAI (`wrap_openai` / `wrap_async_openai`):** `chat.completions.create`, `responses.create`, `beta.chat.completions.parse`, and `.stream()` context managers; opt-out `inject_stream_usage: bool = True`.
   - **Anthropic (`wrap_anthropic` / `wrap_async_anthropic`):** `messages.create` and `messages.stream()`; merges `message_start.message.usage` (`input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`) with `message_delta.usage` (`output_tokens`).
   - **AWS Bedrock (`wrap_bedrock`):** `converse` and `converse_stream` (`usage.{inputTokens, outputTokens, cacheReadInputTokens, cacheWriteInputTokens}`).
4. **Partial-Stream Disconnect & Mid-Stream Error Policy:**
   - **Backwards Compatibility in `@meterhold/sdk`:** `wrapStream` and `wrapAsyncIterable` in `@meterhold/sdk` keep their existing `outcome: "CANCELLED"` default (preserving `wrap-stream.test.ts` contracts), adding opt-in `WrapStreamOptions`: `settlePartialOnAbort?: boolean`, `usageExtractor?: (chunk: T) => Partial<Usage> | undefined`, and `estimateChunkOutputChars?: (chunk: T) => number`.
   - **High-Level Python Provider Wrappers (`settle_partial_on_abort: bool = True` by default):**
     - Error *before* any content chunk is yielded -> `outcome="CANCELLED"` (`actualMicroUsd=0`).
     - Consumer abort (`GeneratorExit`, `CancelledError`, `.close()`) **or** mid-stream socket error *after* `>= 1` content chunk was yielded (and before terminal `usage` arrived) -> `outcome="COMPLETED"` with `inputTokens = estimatedInputTokens` and `outputTokens = max(1, ceil(accumulatedOutputChars / 4))`.

### 3.3 Checkpointed Single-Flight `RunTranche` (`@meterhold/sdk` & Python `meterhold`)

1. **Public API Surface & Transport Interoperability:**
   - **TypeScript (`@meterhold/sdk`):**
     - `client.openTranche(config: TrancheConfig): Promise<RunTranche>` (`RunTranche implements AsyncDisposable`).
     - `tranche.withStep<T>(request: CapRequest, fn: (view: LeaseView) => Promise<CapFnResult<T>>): Promise<CapSuccess<T>>` and `tranche.holdAction<T>(input, fn)` (supports heterogeneous LLM models and paid-tool actions inside the same pre-reserved micro-USD balance!).
     - `tranche.asTransport(): MeterHoldTransport` so `meterholdMiddleware(new MeterHoldClient({ transport: tranche.asTransport() }))` works out of the box with Vercel AI SDK.
   - **Python (`meterhold`):**
     - `gate.open_tranche(config)` / `with gate.tranche(...) as tranche:` and `await gate.aopen_tranche(config)` / `async with gate.atranche(...) as tranche:`.
     - `tranche.cap(...)` / `tranche.acap(...)`, `tranche.hold_action(...)` / `tranche.ahold_action(...)`, and direct acceptance by `wrap_openai` / `wrap_anthropic` / `wrap_bedrock`.
   - **Defaults & Custom Rate Cards:**
     - `trancheMicroUsd` defaults to `Math.min(250_000, runHardCapMicroUsd)` (`$0.25`); `maxRefills` defaults to `8`; `leaseTtlSeconds` defaults to `300` (`60..900`); `rateCard` defaults to generated `DEFAULT_RATE_CARD` merged with any custom client/tranche `rateCard` entries. If a step requests an unknown model without `estMicroUsd` and absent from `rateCard`, fails closed with `400 UNKNOWN_MODEL`.
2. **Backend Wire Contract & `THROTTLED` Tier-Down Handling:**
   - Reserves blocks via `POST /v1/reserve` with `kind: "action"`, `actionName: "meterhold.tranche"`, `estMicroUsd: blockMicroUsd`, `runId`, `runHardCapMicroUsd`, optional `rootRunId` / `maxRootRunMicroUsd`, optional `costCategory`, and `leaseTtlSeconds` (admitted cleanly under `v0.4.0`'s `THROTTLED` action rule!).
   - Reads `tenantStatus` from the reserve response: whenever `tenantStatus === "THROTTLED"` (or local tranche/run headroom cannot fit the primary model while a cheaper `fallbackModel` fits), `RunTranche` downgrades LLM steps locally to `fallbackModel` (`downgraded: true`).
   - If a backend block reserve (`trancheMicroUsd`) is denied with `429 BUDGET_EXCEEDED` because remaining monthly tenant headroom is smaller than `trancheMicroUsd` (e.g., `$0.08` left vs. `$0.25` tranche) while `remainingMicroUsd >= stepNeededMicroUsd`, `RunTranche` shrinks the requested block once to `remainingMicroUsd` from the `429` error body (`hardCapMicroUsd - spentMicroUsd - reservedMicroUsd`) before denying.
3. **Single-Flight Mutex, Age/Burn Checkpointing & Crash Safety:**
   - Single-flight lock (`Promise` queue in TS, `asyncio.Lock` in async Python, `threading.Lock` in sync Python) serializes block reserves, refills, checkpoints, and `close()`.
   - Checks `runHardCapMicroUsd - totalCommittedAndLoadedMicroUsd >= neededDelta` before calling `/v1/reserve`.
   - **Checkpointing & `maxRefills` Exemption:** When `unflushedActualMicroUsd >= maxUnflushedMicroUsd` (`ceil(0.5 * trancheMicroUsd)`) OR active block age `>= 0.6 * leaseTtlSeconds`, settles consumed/aged open blocks (`POST /v1/settle`). Acquiring a replacement block after an **age-triggered** flush (refunding unspent balance to avoid `GSI1` expiry) does **not** increment `refillsUsed` against `maxRefills`; only net-new spend refills increment `refillsUsed`.
   - **Loop Window Continuity:** The 6-step in-memory `recentFingerprints` sliding window persists across block checkpoints/refills for the lifetime of the `RunTranche`.
   - **Resilient Close & `LedgerRecord.receiptSummary` Breakdown:** Tracks `{ reservationId, reservedMicroUsd, allocatedActualMicroUsd, settled }` per block for safe `close()` retries, maintains full `salvage-final-answer` parity on `LOOP_DETECTED` and `RUN_BUDGET_EXCEEDED`, and attaches bounded JSON `receiptSummary` (`{ "kind": "meterhold.tranche.v1", "stepsCompleted", "downgradedSteps", "salvaged", "models": { ... } }`) on the final settled reservation (persisted to DynamoDB `LEDGER` items by `v0.4.0`).

### 3.4 CI & PyPI Release Pipeline

- `.github/workflows/ci.yml`: `actions/setup-python@v5` matrix (`3.11`, `3.12`), `node scripts/sync-rate-cards.mjs --check`, `python -m unittest discover -s packages/python/tests -v`, wheel build + `py.typed` verification, and `node scripts/test-polyglot-contract.mjs` against `meterhold dev --trust-baggage`.
- `.github/workflows/publish.yml`: `publish-pypi` job building `sdist` + `wheel` (`python -m build packages/python`) and publishing via `pypa/gh-action-pypi-publish` OIDC Trusted Publishing (`environment: pypi`).
