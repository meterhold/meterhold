# Troubleshooting & Failure-Mode Truth Table

## 1. Failure-Mode & Financial Integrity Truth Table

Every failure mode below is tested in CI across both TypeScript and Python SDKs:

| Failure Scenario | What MeterHold Does | Recorded Spend (`actualMicroUsd`) | Caller Recovery |
| :--- | :--- | :--- | :--- |
| **Upstream LLM throws before first token** | Context-managed lease / wrapper automatically settles `outcome: "CANCELLED"` | `0` (100% hold refunded) | Re-raises upstream provider exception |
| **User closes SSE stream mid-response (`GeneratorExit` / `.close()`)** | After `>= 1` output chunk, settles `outcome: "COMPLETED"` using `estimatedInputTokens + max(1, ceil(outputChars / 4))` | Partial estimated spend (never `$0` leak) | Clean exit; hold released immediately |
| **Caller uses `.get_final_text()` / `.get_final_message()` / `.until_done()` then raises an exception inside `with`** | Terminal stream helper settles `COMPLETED` immediately upon completion before returning | Exact provider usage tokens | Post-return user exception propagates without downgrading to `CANCELLED` |
| **Slow reasoning model finishes *after* `leaseTtlSeconds` expired and `GSI1` reclaimed the hold** | `settleTransact` accepts `status = "EXPIRED"`, sets `settledAfterExpiry: true`, increments `spentMicroUsd` **without** double-subtracting `reservedMicroUsd` | Exact actual spend (zero silent drop, zero negative `reservedMicroUsd`) | Tune `leaseTtlSeconds` (`60..900s`) above p99 reasoning latency |
| **Worker crashes / OOMs mid-`RunTranche`** | Prior opportunistic checkpoints (`>= 50%` burn or `>= 60%` TTL) are already durable; remaining open block expires via `GSI1` at `leaseTtlSeconds` | Prior checkpoints preserved; uncheckpointed tail bounded to `< maxUnflushedMicroUsd` | Size `trancheMicroUsd` to 20–35% of `runHardCapMicroUsd` |
| **Control plane returns `503` / timeout during normal `reserve`** | Follows `onUnavailable` / `on_unavailable`: `"fail-closed"` (raises `MeterHoldUnavailableError`), `"fail-open"` (runs requested model unbilled), or `{ fallbackModel }` (runs cheap model) | `0` if failed-open / degraded | Choose `"fail-closed"` for strict credit enforcement; `{ fallbackModel }` for high-availability chat |
| **Control plane returns `503` during opportunistic mid-run `RunTranche` checkpoint** | Swallows `MeterHoldUnavailableError` ONLY so completed LLM/tool output is **not** discarded; `block.settled` remains `false` | Deferred until next flush or strict `close()` | Explicit `tranche.checkpoint()` and `tranche.close()` remain strict and idempotently retryable |
| **Tenant crosses soft-warn / enters `THROTTLED`** | Admits terminal fast-tier fallback models and bounded `kind: "action"` holds; returns `tenantStatus: "THROTTLED"` so `RunTranche` downgrades subsequent steps locally | Fast-tier actual spend + `fallbackSavingsMicroUsd` | Increase cap (`meterhold set-cap`) or leave throttled until period rollover |
| **Tenant is `FROZEN` (`meterhold freeze`)** | Returns `429 TENANT_FROZEN` immediately | `0` | Hard stop; **never** salvaged even when `onLoopOrRunCap: "salvage-final-answer"` |
| **Idle HTTPS keep-alive socket dropped by AWS API Gateway / Lambda URL / NAT (OpenSSL 3.x `ssl.SSLEOFError`)** | Python `KeepAliveHttpPool` detects stale reused socket and transparently retries **once** on a fresh TLS connection | Unchanged (idempotent) | Automatic; fresh-socket failures still fail fast |

---

## 2. Common Errors & Exact Fixes

| Error / Symptom | Root Cause | Exact Fix |
| :--- | :--- | :--- |
| **`400 UNKNOWN_MODEL`** | Model string is not in `spec/default-rate-card.json` (and no `estMicroUsd` was supplied). | Add the SKU to `RATE_CARD_JSON` (Lambda env / `rate_card_json` Terraform variable), pass `rateCard` / `rate_card` to `RunTranche`, or supply `estMicroUsd` for custom actions. Note: Bedrock regional prefixes (`us.`, `eu.`, `apac.`, `global.`) are stripped automatically. |
| **`403 Forbidden` on Lambda Function URL with `sigv4=True`** | Missing `lambda:InvokeFunctionUrl` **or** `lambda:InvokeFunction` (`invoked_via_function_url = true`), or unsigned/mismatched `x-amz-content-sha256` body hash. | Verify caller IAM role allows both `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction` on the Lambda ARN, and verify `function_url_principal` in Terraform includes the caller account/role. |
| **`MeterHoldConfigError: AsyncMeterHoldClient requires httpx`** | Installed base `pip install meterhold` without the `async` extra. | Install `pip install "meterhold[async]"` (or pass a custom `async_transport=` callable). |
| **`MeterHoldConfigError: No AWS credentials found` on EC2 / EKS / local SSO** | Outside AWS Lambda and ECS Fargate, AWS does not populate env vars or ECS container URIs. | Install `pip install "meterhold[aws]"` so MeterHold's cached `botocore` session resolves IMDSv2, EKS IRSA/Pod Identity, or SSO credentials. |
| **`400 VALIDATION_ERROR` with `baggage` header** | Mismatch between `baggage` `meterhold-tenant` / `meterhold-root-run` / `meterhold-root-cap` and JSON body fields, or invalid percent-encoding. | Ensure JSON body `tenantId` matches `meterhold-tenant`. Remember `tenantId` is never hydrated from `baggage`, and `rootRunId` / `maxRootRunMicroUsd` only hydrate when `TRUST_BAGGAGE_HEADERS="true"` (`meterhold dev --trust-baggage`). |
| **`400 VALIDATION_ERROR: step runId does not match tranche runId`** | Explicitly passed a mismatched `defaults.run_id` or `meterhold={"run_id": "..."}` into a wrapper backed by a `RunTranche`. | Remove the explicit mismatched `run_id` override (ambient `meterhold_context(run_id=...)` from outer middleware is automatically isolated from an inner `RunTranche`, whereas explicit per-call mismatches intentionally fail closed). |
| **`400` from an older OpenAI-compatible gateway (vLLM / proxy) on streaming** | Upstream proxy rejects `stream_options={"include_usage": True}`. | Pass `include_usage=False` to `wrap_openai(client, gate, include_usage=False)` (or per-call `meterhold={"include_usage": False}`). |
| **`409 IDEMPOTENCY_CONFLICT`** | Reused the same `idempotencyKey` with a different request payload (model, tokens, cap, `costCategory`, or `leaseTtlSeconds`) or after the reservation was already settled. | Derive `idempotencyKey` uniquely per logical attempt (e.g., `f"{run_id}:step-{step_index}"`). |
| **`404 TENANT_CAP_NOT_FOUND`** | Deployed with `default_hard_cap_usd = 0` and no cap row exists for `TENANT#{id} / CAP#{YYYY-MM}`. | Seed a tenant cap via `npx meterhold set-cap --tenant <id> --usd 250 --table <table-name>` or set `default_hard_cap_usd > 0` in Terraform. |
| **`meterhold replay` reports `loopsDetected: "not observable"`** | Bedrock Invocation Logs with body logging disabled do not contain `runId` or tool call arguments. | Expected—MeterHold distinguishes `"not observable in log format"` from `0` loops so CFO reports stay audit-defensible. |
