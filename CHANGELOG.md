# Changelog

All notable changes to **MeterHold** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

---

## [0.5.1] — 2026-12-27

> **Upgrade notes (`v0.5.0` → `v0.5.1`):**
> - **DynamoDB `GSI1` projection (`"rootRunId"`):** `infra/terraform/dynamodb.tf` and `terraform-aws-meterhold/dynamodb.tf` add `"rootRunId"` to `GSI1` `non_key_attributes` so expired multi-agent root-run holds reclaim cleanly without extra base-table reads. Applying Terraform on an existing table performs an in-place update/recreation of sparse `GSI1` (which stores only ephemeral open-lease pointers); `reclaimExpired` safely treats missing `rootRunId` on pre-upgrade projections as `undefined`.
> - **Tenant-scoped paid-action dedupe key (`TENANT#<tenantId>#DEDUPE#<dedupeKey>`):** Paid-action dedupe locks are now partitioned per tenant in DynamoDB (`TENANT#<tenantId>#DEDUPE#<dedupeKey>`) and hashed over JSON tuple framing instead of `:`-joined strings. Pre-existing `v0.5.0` `DEDUPE#` items are ephemeral and age out automatically via DynamoDB TTL.
> - **Opt-in soft-warn auto-throttling (`auto_throttle_on_soft_warn = false`):** Both Terraform modules add `auto_throttle_on_soft_warn` defaulting to `false` (`AUTO_THROTTLE_ON_SOFT_WARN = "false"`), preserving 100% backward-compatible admission behavior until explicitly enabled.

### Added
- **Expanded Production Default Rate Card & Deterministic Suffix Matching (`spec/default-rate-card.json` `2026-12-27`):**
  - Added 10 mainstream production models (`gpt-4o`, `gpt-4o-mini`, `gpt-4.1`, `gpt-4.1-mini`, `o3-mini`, `o4-mini`, `claude-3-7-sonnet`, `anthropic.claude-3-7-sonnet`, `gemini-2.5-pro`, `gemini-2.5-flash`) across `@meterhold/core`, `@meterhold/sdk`, and Python `meterhold`.
  - Added cross-language Bedrock region (`us.`/`eu.`/`apac.`/`global.`), version (`-v1:0`, `:0`), and date-snapshot (`-YYYYMMDD`, `-YYYY-MM-DD`) suffix normalization with prototype-pollution rejection while keeping unrecognized base models fail-closed (`400 UNKNOWN_MODEL`).
- **Native Opt-In `autoThrottleOnSoftWarn` & Bounded `WarnProbeCache`:**
  - Added `autoThrottleOnSoftWarn` across `InMemoryBudgetRepository`, `DynamoBudgetRepository`, Lambda (`AUTO_THROTTLE_ON_SOFT_WARN`), `meterhold dev --auto-throttle-on-soft-warn`, and Terraform (`auto_throttle_on_soft_warn = false`), atomically transitioning `ACTIVE` monthly caps to `THROTTLED` on soft-warn claim (never un-freezing `FROZEN` tenants) and capping `WarnProbeCache` at `10,000` FIFO entries.
- **Zero-Dependency Structured JSON Logging & EventBridge Observability:**
  - Added structured single-line JSON logging (`HandlerLogEntry`, `HandlerDeps.logger`) in `@meterhold/lambda-api` for `401`, `400`/`413`, `429`, `500`, `late_settlement`, and `event_publish_failed` events without logging prompts, headers, or secrets.
  - Added `FailedEntryCount > 0` detection in `EventBridgeBus` and optional `bus` event forwarding in `inProcessTransport(repo, bus?, options?)`.
- **Terraform Air-Gapped S3 Deploy Support & `lambda.zip` SHA-256 Verification:**
  - Added nullable `lambda_s3_bucket` and `lambda_s3_key` inputs with `lifecycle { precondition }` validation across `infra/terraform` and `terraform-aws-meterhold`, plus POSIX `openssl` Base64 SHA-256 verification inside `terraform-aws-meterhold`'s `local-exec` download.

### Fixed
- **Expired-Hold Reclamation on `rootRunId` & Pre-Denial Run Reclaim:** Reclaimed expired holds against both `runId` and distinct `rootRunId` envelopes (via `GSI1` `"rootRunId"` projection) and triggered expired-hold reclamation before returning `429 RUN_BUDGET_EXCEEDED` in both `InMemoryBudgetRepository` and `DynamoBudgetRepository`.
- **Slot-Aware `TransactWriteItems` Cancellation Classification:** Eliminated slot-index aliasing between `RUN`/`ROOT_RUN` and `DEDUPE` clauses via `reserveTransactLayout`, retrying transient dedupe-slot races cleanly instead of misclassifying them as `RUN_BUDGET_EXCEEDED`.
- **Tenant-Partitioned Action Dedupe & Late-Settlement Durability:** Partitioned dedupe locks per tenant (`TENANT#<tenantId>#DEDUPE#<dedupeKey>`), guarded `dedupeSettle` / `syncSettledDedupe` by `reservationId`, and added `includeDedupe: false` fallback retry on `commitSettlement` so late settlements of expired action holds still record spend and ledger receipts (`settledAfterExpiry: true`) without clobbering a newer worker's dedupe lock.
- **Atomic Optimistic-Concurrency `meterhold set-cap` & Hardened `meterhold mcp`:** Replaced read-modify-write cap updates with an atomic delta `UpdateExpression` (`headroomMicroUsd = headroomMicroUsd + :delta`, `hardCapMicroUsd = :oldHard`, up to 3 retries), added MCP `2024-11-05` `inputSchema` definitions and strict argument validation on all tools, and handled malformed JSON-RPC lines with `-32700 Parse error`.
- **SigV4 Binary Bodies, Python Helpers & Docs Alignment:** Supported `Uint8Array` / `ArrayBuffer` / `ArrayBufferView` / `URLSearchParams` bodies in `createSigV4Fetch` (throwing `TypeError` on unhashable streams), fixed case-insensitive embedded `DATA:...;BASE64,` token estimation in Python `tokens.py`, raised `AttributeError` on unknown attributes in `MeterHoldBaggage.__getattr__`, prevented `meterhold dev` CLI defaults from shadowing `meterhold.config.json` `autoThrottleOnSoftWarn`, and aligned `16,384`-byte (`16 KB`) payload limit documentation across `docs/SECURITY_REVIEW.md` and `docs/guides/http-cookbook.md`.

---

## [0.5.0] — 2026-12-22

> **Upgrade notes (`v0.4.0` → `v0.5.0`):** **Zero DynamoDB schema changes and zero Terraform changes required.** `RunTranche` operates over `v0.4.0`'s existing `kind: "action"` (`actionName: "meterhold.tranche"`) and `LedgerRecord.receiptSummary` fields, so `v0.5.0` SDKs are 100% backward-compatible with deployed `v0.4.0` control planes.

### Added
- **Zero-Dependency Python 3.11+ SDK (`packages/python`, PyPI `meterhold`):**
  - `dependencies = []`, PEP 639 `license = "MIT"`, `[build-system].requires = ["setuptools>=77.0.0"]`, PEP 561 `py.typed`, and optional `meterhold[async]` (`httpx`) & `meterhold[aws]` (`botocore`) extras.
  - Thread-safe stdlib `KeepAliveHttpPool` (`http.client`) with single-retry stale-socket recovery including OpenSSL 3.x `ssl.SSLEOFError` and `ssl.SSLZeroReturnError`.
  - Pure-Python AWS SigV4 signer matching `spec/sigv4-vectors.json` byte-for-byte + SSRF-hardened 5-step AWS credential discovery (explicit -> env -> allowlisted ECS/Fargate metadata -> cached `botocore` session).
  - Exact RFC 8785 UTF-16BE `hash_step`, W3C `baggage` helpers, `O(1)` `1,600`-token multimodal base64 estimation, and context-managed sync/async leases & clients.
- **1-Line Structural Python Provider Wrappers (`meterhold.integrations`) & `meterhold_context`:**
  - Non-mutating proxies `wrap_openai`, `wrap_async_openai`, `wrap_anthropic`, `wrap_async_anthropic`, and `wrap_bedrock` (`chat.completions`, `responses`, `beta.chat.completions.parse`, `.stream()`, `messages`, `converse`, `converse_stream`).
  - Automatic Anthropic `message_start` + `message_delta` usage merging, terminal stream-helper interception (`.get_final_message()`, `.get_final_text()`, `.get_final_completion()`, `.get_final_response()`, `.until_done()`), partial-stream disconnect billing (`GeneratorExit` / `.close()`), and nested `meterhold_context` + `RunTranche` composition.
- **Checkpointed Single-Flight `RunTranche` Sub-Leasing (`@meterhold/sdk` & Python `meterhold`):**
  - Sub-millisecond (`~0.005 ms`) in-memory sub-leasing with single-flight lock serialization (Promise queue in TS; sans-I/O `_TrancheCore` + `threading.Lock` / `asyncio.Lock` in Python), `>= 50%` burn / `>= 60%` TTL opportunistic checkpoints (tolerant of transient mid-run `503`s while keeping `checkpoint()` and `close()` strict), age-flush `maxRefills` exemption, unscoped salvage-block isolation, `asTransport()`, and bounded `meterhold.tranche.v1` `receiptSummary` JSON.
- **Polyglot Contract Harness, CI & Docs:**
  - Multi-target `scripts/sync-rate-cards.mjs` (`@meterhold/core`, `@meterhold/sdk`, `packages/python`), `spec/sigv4-vectors.json`, `scripts/test-polyglot-contract.mjs` (`pnpm run test:polyglot`), Python `3.11`/`3.12` CI matrix, tag-gated PyPI OIDC Trusted Publishing (`publish-pypi`), ADRs (`docs/adr/0001` & `0002`), user guides (`docs/guides/`), `docs/SECURITY_REVIEW.md`, `docs/DATA_MODEL.md`, `docs/RELEASE_RUNBOOK.md`, and runnable `examples/`.

### Fixed
- Guarded `RunTranche.close()` / `aclose()` against in-flight steps (`409 TRANCHE_BUSY`), correlated transport salvage tickets via one-time nonces (`salvageIdempotencyKey`), kept `UNKNOWN_MODEL` sub-leases retryable with explicit `actualMicroUsd`, charged reserved estimate when a completed LLM step omits all usage fields, and prevented post-callback `settle(COMPLETED)` failures from voiding completed work to `$0`.
- Defaulted partial-stream disconnect billing (`settlePartialOnAbort` / `settle_partial_on_abort`) to `true` across TypeScript `wrapStream` / `wrapAsyncIterable`, Vercel AI `meterholdMiddleware`, Python `wrap_iterator` / `wrap_async_iterator`, and observed-usage stream aborts (e.g., Anthropic `message_start`).
- Restricted Python `KeepAliveHttpPool` stale-socket retries strictly to idempotent requests (`GET`, `POST /v1/settle`, `POST /v1/reserve` with `idempotencyKey`), kept Python leases retryable on transient `MeterHoldUnavailableError`, collapsed sequential spaces/tabs in TS & Python AWS SigV4 header canonicalization (`spec/sigv4-vectors.json`), added 5-minute default container-credential TTL when `Expiration` is omitted, and enforced nonnegative ceiling token normalization across TS and Python.

---

## [0.4.0] — 2026-12-21

### Added
- Single-sourced `spec/default-rate-card.json` + `scripts/sync-rate-cards.mjs` with total-context `>200K` scaling (`input + cacheRead + cacheWrite`) across both input (`2.0x`) and output (`1.5x`) multipliers.
- 100% reconciling GAAP `costCategory` (`"COGS" | "R_AND_D" | "EVAL"`) + `unclassifiedSpentMicroUsd` tracking on `/v1/tenants/{tenantId}/status`.
- Configurable `leaseTtlSeconds` (`60..900s`, default `900s`) and late-settlement audit (`settledAfterExpiry: true`) without dropping spend or corrupting `reservedMicroUsd`.
- `THROTTLED` tenant fast-tier fallback admission + `tenantStatus` on `POST /v1/reserve` responses.
- Opt-in `TRUST_BAGGAGE_HEADERS=false` default (post-auth W3C `baggage` validation; never hydrates `tenantId`), mandatory `x-amz-content-sha256` SigV4 signing, and contract-tested `openapi.yaml` (`3.1.0`).
- Terraform `enable_ledger_stream` (`table_stream_arn`), `trust_baggage_headers`, and `scripts/check-terraform-sync.mjs`.
- Constant-memory zero-network `npx meterhold replay` CLI for Normalized, LiteLLM, and AWS Bedrock JSONL/CSV logs + `meterhold status --sigv4`.

---

## [0.3.1] — 2026-12-18

### Added
- Paid-tool `kind: "action"` holds with RFC 8785 JCS canonical `dedupeKey` deduplication and `x402` quote helpers.
- 3-turn identical-retry and ping-pong loop detector with `salvage-final-answer` single-shot rescue.
- Read-only editor MCP server (`meterhold mcp`, `--allow-write` off by default) and `meterhold init --cursor --claude`.
- Initial npm publish (`@meterhold/core`, `@meterhold/aws`, `@meterhold/sdk`, `meterhold`) and live AWS `smoke:live` harness.
