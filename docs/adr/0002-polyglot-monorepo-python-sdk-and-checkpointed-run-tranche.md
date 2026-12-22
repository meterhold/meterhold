# ADR-0002: Polyglot Monorepo Python SDK, Hardened Provider Wrappers & Checkpointed `RunTranche` Sub-Leasing

- **Status:** Accepted
- **Date:** 2026-12-22
- **Owner:** Joshua Karr (Composite Logic LLC)
- **Related Specs:** [2026-12-21-meterhold-v0.5.0-python-sdk-and-tranche-design.md](../specs/2026-12-21-meterhold-v0.5.0-python-sdk-and-tranche-design.md)

---

## Context

Most production AI agent backends (FastAPI, LangGraph, CrewAI, PydanticAI, Celery/worker fleets) are authored in Python 3.11+, while full-stack TypeScript teams run Next.js / Vercel AI SDK / Cloudflare Workers. Following `v0.4.0` ([ADR-0001](./0001-in-vpc-two-phase-dynamodb-ledger-and-zero-proxy-custody.md)), two adoption and performance challenges remained:

1. **Polyglot SDK & Drift Risk:** Shipping a Python SDK in a separate repository risks rate-card pricing divergence, subtle AWS SigV4 canonicalization mismatches against Lambda Function URLs / API Gateway, and untested HTTP wire changes against the TypeScript server.
2. **Multi-Step Agent Latency Amplification:** A 15-step tool-calling agent making 30 synchronous DynamoDB HTTP round trips (`15 × reserve` + `15 × settle` at `~19 ms` p50 each) adds `~570 ms` of cumulative control-plane overhead per run, whereas holding spend purely in memory until run completion risks total spend loss on worker crash or lease expiry.

## Decisions

### 1. Monorepo Placement (`packages/python` inside `meterhold/meterhold`) & Lockstep Release Gates
- House the PyPI `meterhold` distribution inside `meterhold/meterhold` at `packages/python/` rather than creating a separate `meterhold-python` repository.
- **Single-Sourced Cross-Language Artifacts:**
  - `scripts/sync-rate-cards.mjs` compiles `spec/default-rate-card.json` into `@meterhold/core`, standalone `@meterhold/sdk` (`default-rate-card.generated.ts`), and Python (`packages/python/src/meterhold/_default_rate_card.py`), enforced in CI via `--check`.
  - `spec/sigv4-vectors.json` pins byte-for-byte SigV4 headers (`x-amz-content-sha256`, STS `x-amz-security-token`, RFC 3986 `!()*'` query encoding, pre-encoded `%2D` path normalization, and endpoint service/region inference) across both `@meterhold/aws` and `meterhold.sigv4`.
  - `scripts/test-polyglot-contract.mjs` (`pnpm run test:polyglot`, resolving `PYTHON_BIN` portably across Windows `python` and POSIX `python3`) runs live TypeScript and Python clients, tranches, and provider wrappers against a real `meterhold dev --trust-baggage` HTTP server and verifies 100% GAAP bucket reconciliation (`COGS + R_AND_D + EVAL + unclassified === spentMicroUsd`).
- **Immutable PyPI Release Safety:** `.github/workflows/publish.yml` (`publish-pypi`) uses SHA-pinned GitHub Actions (`actions/setup-python` and `pypa/gh-action-pypi-publish` via OIDC Trusted Publishing) and verifies `GITHUB_REF_NAME == f"v{pyproject['project']['version']}"` via `tomllib` plus full `unittest` execution before building wheels, preventing mismatched git tags from burning an immutable PyPI version.

### 2. Zero Mandatory Runtime Dependencies Across Both SDKs
- **TypeScript (`@meterhold/sdk`):** Retains `"dependencies": {}`, zero `node:*` imports (enforced by ESLint for Cloudflare Workers / browser / edge-isolate compatibility), and zero `@meterhold/core` imports in compiled `dist/*.{js,d.ts}` (`no-aws-dep.test.ts`).
- **Python (`packages/python`, `requires-python = ">=3.11"`):** Retains `dependencies = []`, PEP 639 `license = "MIT"` with `[build-system].requires = ["setuptools>=77.0.0"]`, and PEP 561 `py.typed`.
  - **Stdlib `KeepAliveHttpPool`:** Uses a thread-safe `http.client.HTTPSConnection` / `HTTPConnection` origin pool (avoiding `urllib.request`'s per-call TCP+TLS handshake tax) with single-retry recovery on stale idle sockets, explicitly including OpenSSL 3.x `ssl.SSLEOFError` and `ssl.SSLZeroReturnError`. HTTP/2 multiplexing and `HTTP_PROXY` `CONNECT` tunneling are intentionally omitted from the zero-dependency stdlib pool; callers needing proxy tunneling or HTTP/2 inject a custom `transport=` callable or install `meterhold[async]` (`httpx`).
  - **5-Step AWS Credential Discovery:** Resolves explicit provider -> `AWS_ACCESS_KEY_ID` env vars -> SSRF-hardened ECS/Fargate container credentials (`169.254.170.2`, `169.254.170.23`, `localhost` / loopback allowlist, cached until `Expiration - 60s`) -> cached `botocore.session.Session` (`meterhold[aws]`, calling `.get_frozen_credentials()` per request for rotating STS/SSO/IRSA/IMDSv2 tokens).
  - **RFC 8785 JCS Parity:** `meterhold.hash_step` sorts JSON object keys by `key.encode("utf-16-be")` so surrogate-pair / Astral-plane keys hash identically to JavaScript UTF-16 code-unit ordering.

### 3. Single-Process Checkpointed `RunTranche` over Unchanged `v0.4.0` DynamoDB Ledger
- Implement `RunTranche` (`@meterhold/sdk` and Python `RunTranche` / `AsyncRunTranche`) on top of `kind: "action"` (`actionName: "meterhold.tranche"`) block holds, requiring **zero DynamoDB schema or Lambda changes**:
  - **Sans-I/O Core in Python:** Factor `_TrancheCore` as a pure generator-driven state machine shared by `RunTranche` (`threading.Lock`) and `AsyncRunTranche` (`asyncio.Lock`), releasing locks during upstream LLM/tool execution while serializing block reserves, refills, checkpoints, and `close()`.
  - **Single-Process Scope:** `RunTranche` sub-leases (`~0.005 ms` in memory) are intentionally scoped to a single process; cross-process multi-worker budgets are enforced at DynamoDB block-reserve boundaries via shared `runId` and `rootRunId`.
  - **Opportunistic vs. Explicit Checkpoints:** Flush consumed or aged blocks when `unflushedActualMicroUsd >= ceil(0.5 * trancheMicroUsd)` OR block age `>= 0.6 * leaseTtlSeconds` (exempting age-only replacement reserves from `maxRefills`). Opportunistic mid-run flushes swallow transient `MeterHoldUnavailableError` (`503` / timeout) so completed LLM/tool outputs are never discarded mid-step (leaving `block.settled = false` for subsequent flushes), while explicit `tranche.checkpoint()` and `tranche.close()` remain strict durability barriers.
  - **Unscoped Salvage Isolation:** When `LOOP_DETECTED` or `RUN_BUDGET_EXCEEDED` triggers single-shot `salvage-final-answer`, any unscoped salvage block (`includesRunScope: false`, minimum `1`-micro-USD effective hold) is isolated from run-scoped capacity and never grants `#ageReplacementCredits`.
  - **Deterministic `meterhold.tranche.v1` Ledger Breakdown:** Final settlement attaches a bounded (`<= 4,096` UTF-8 bytes, deterministically compacted to top-spend models + `"other"` when needed) `receiptSummary` JSON (`{ "kind": "meterhold.tranche.v1", "stepsCompleted", "downgradedSteps", "salvaged", "models": { ... } }`) persisted onto the `v0.4.0` DynamoDB `LEDGER` row.

### 4. Structural Provider Wrappers, Stream-Handle Terminal Interception & Nested `ContextVar` Scoping
- **Non-Mutating Structural Proxies (`wrap_openai`, `wrap_async_openai`, `wrap_anthropic`, `wrap_async_anthropic`, `wrap_bedrock`):**
  - Wrap `openai` (`chat.completions.create`, `responses.create`, `beta.chat.completions.parse`, `.stream()`), `anthropic` (`messages.create`, `messages.stream()`), and synchronous `boto3` `bedrock-runtime` (`converse`, `converse_stream`) without mutating shared client singletons or importing provider SDKs at `meterhold` install time.
  - `wrap_async_bedrock` for third-party `aioboto3` / `aiobotocore` is intentionally omitted because AWS does not publish an official first-party async Python SDK; async applications either wrap sync `boto3` via `asyncio.to_thread` or call `AsyncMeterHoldClient.acap` directly.
- **Stream Accounting Hardening:**
  - Merge split Anthropic `message_start` (input/cache tokens) + `message_delta` (output tokens) events and opt-in OpenAI `stream_options={"include_usage": True}`.
  - Intercept **every** stream-draining terminal helper on `.stream(...)` context-manager handles (`get_final_message`, `get_final_text`, `get_final_completion`, `get_final_response`, and `until_done`) and settle `COMPLETED` immediately so neither `__getattr__` fallthrough nor post-return user exceptions inside `with ...stream()` can downgrade consumed completions to `$0` (`CANCELLED`).
  - Settle early stream disconnects (`GeneratorExit` / `.close()` after `>= 1` output chunk) as `COMPLETED` using `estimatedInputTokens + max(1, ceil(outputChars / 4))`, while pre-first-chunk upstream failures settle `CANCELLED` (`0`).
  - Cap inline base64/data-URI media blocks at `1,600` estimated tokens per block in `O(1)` without copying multi-megabyte image payloads, validate uncoerced `model` / `modelId` strings, and guard `NaN` / non-finite stream callbacks across both TypeScript and Python.
- **3-Tier Scoping & Nested `RunTranche` Composition:**
  - Governance resolves across Tier 0 (bound `RunTranche`) -> Tier 1 (wrapper defaults) -> Tier 2 (`meterhold_context` `ContextVar`) -> Tier 3 (per-call `meterhold={...}`).
  - Strict `tenant_id` mismatch checks execute across all tiers (failing closed on cross-tenant misuse), while a bound `RunTranche`'s `run_id` is seeded at Tier 0 and protected from ambient request-level `meterhold_context(run_id=...)` overrides so outer HTTP middleware contexts compose cleanly with inner sub-agent tranches.

## Alternatives Considered

- **Separate `meterhold-python` Repository:** Rejected because cross-repo rate-card sync, SigV4 vector drift, and mocking the MeterHold HTTP server instead of running `test-polyglot-contract.mjs` against `meterhold dev` would introduce recurring release-drift defects.
- **Mandatory `httpx` + `pydantic` + `tiktoken` Dependencies in `meterhold`:** Rejected because heavy transitive C/Rust wheel trees cause version conflicts in customer ML containers and slow Lambda cold starts, whereas stdlib `http.client` + `dataclasses` + `O(1)` base64-aware heuristics keep base installs instantaneous and conflict-free.
- **New DynamoDB `TRANCHE#` Entity & `/v1/tranche/*` Endpoints:** Rejected because modeling tranches as `kind: "action"` (`actionName: "meterhold.tranche"`) with `v0.4.0`'s `receiptSummary` required zero DynamoDB table migrations, zero new IAM permissions, and full backward compatibility with deployed `v0.4.0` control planes.

## Consequences

- **Positive:** Python and TypeScript applications share one verified wire, rate-card, SigV4, JCS, and `receiptSummary` contract; 10–20 step agent runs amortize DynamoDB calls by `~80–90%` while bounding crash/expiry unbilled exposure via mid-run checkpoints.
- **Trade-off:** When an opportunistic mid-run checkpoint encounters a transient `/v1/settle` `503` on a block whose single-step actual spend already exceeded `block.reservedMicroUsd`, that unsettled block's available balance clamps to `0` until the next successful flush or strict `close()` (while `runHardCapMicroUsd`, `maxRootRunMicroUsd`, and final `close()` ledger totals remain exact).
