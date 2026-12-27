# Raw HTTP & `curl --aws-sigv4` Cookbook

Using Go, Rust, Java, Ruby, C#, or shell scripts? MeterHold exposes a 4-endpoint JSON HTTP API documented in [openapi.yaml](../../openapi.yaml). Every monetary amount is an integer in **micro-USD** (`1 USD = 1_000_000` micro-USD).

## Authentication Headers

- **AWS IAM (default in Terraform — `api_auth_mode = "AWS_IAM"`):**
  - Sign requests with SigV4 including **`x-amz-content-sha256`** set to the lowercase hex SHA-256 of the UTF-8 request body (`lambda` service for `*.lambda-url.<region>.on.aws`, `execute-api` for API Gateway HTTP API).
  - Cross-language test vectors live in [spec/sigv4-vectors.json](../../spec/sigv4-vectors.json).
- **Shared Key (`api_auth_mode = "NONE"` with `shared_key_secret_arn`):**
  - Send `x-meterhold-key: <secret>` (verified via constant-time comparison).
- **Local Dev (`npx meterhold dev --port 8787`):**
  - No auth required on `http://127.0.0.1:8787`.

---

## 1. Reserve an LLM Call (`POST /v1/reserve`)

### Local Dev

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/reserve \
  -H "content-type: application/json" \
  -d '{
    "tenantId": "acme-corp",
    "model": "claude-sonnet-4-5",
    "estimatedInputTokens": 2000,
    "maxOutputTokens": 1024,
    "cacheReadTokens": 0,
    "cacheWriteTokens": 0,
    "reasoningTokens": 0,
    "runId": "ticket-42",
    "runHardCapMicroUsd": 1500000,
    "costCategory": "COGS",
    "leaseTtlSeconds": 300,
    "idempotencyKey": "req-42-step-1"
  }'
```

### AWS Lambda Function URL (`curl` 7.75+ with `--aws-sigv4`)

```bash
curl -sS -X POST "https://abc123.lambda-url.us-east-1.on.aws/v1/reserve" \
  --aws-sigv4 "aws:amz:us-east-1:lambda" \
  --user "$AWS_ACCESS_KEY_ID:$AWS_SECRET_ACCESS_KEY" \
  -H "x-amz-security-token: $AWS_SESSION_TOKEN" \
  -H "content-type: application/json" \
  -d '{"tenantId":"acme-corp","model":"gpt-5.2","estimatedInputTokens":1200,"maxOutputTokens":512,"costCategory":"COGS"}'
```

### `200 OK` Response

```json
{
  "reservationId": "res_01j...",
  "tenantId": "acme-corp",
  "period": "2026-12",
  "requestedModel": "claude-sonnet-4-5",
  "approvedModel": "claude-sonnet-4-5",
  "estMicroUsd": 21360,
  "downgraded": false,
  "tenantStatus": "ACTIVE",
  "expiresAt": "2026-12-22T16:45:00.000Z",
  "idempotent": false
}
```

## 2. Reserve a Non-LLM Paid Action (`kind: "action"`)

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/reserve \
  -H "content-type: application/json" \
  -d '{
    "tenantId": "acme-corp",
    "kind": "action",
    "actionName": "exa.search",
    "estMicroUsd": 10000,
    "costCategory": "COGS",
    "dedupeKey": "sha256_canonical_action_key"
  }'
```

## 3. Settle or Cancel a Reservation (`POST /v1/settle`)

### Capture Actual Spend (`outcome: "COMPLETED"`)

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/settle \
  -H "content-type: application/json" \
  -d '{
    "reservationId": "res_01j...",
    "outcome": "COMPLETED",
    "inputTokens": 1850,
    "outputTokens": 412,
    "cacheReadTokens": 0,
    "cacheWriteTokens": 0,
    "reasoningTokens": 0
  }'
```

### Void Hold on Upstream Failure (`outcome: "CANCELLED"`)

```bash
curl -sS -X POST http://127.0.0.1:8787/v1/settle \
  -H "content-type: application/json" \
  -d '{"reservationId":"res_01j...","outcome":"CANCELLED"}'
```

## 4. Check Reconciling Tenant Status (`GET /v1/tenants/{tenantId}/status`)

```bash
curl -sS "http://127.0.0.1:8787/v1/tenants/acme-corp/status?period=2026-12"
```

```json
{
  "tenantId": "acme-corp",
  "period": "2026-12",
  "hardCapMicroUsd": 500000000,
  "spentMicroUsd": 11730,
  "reservedMicroUsd": 0,
  "remainingMicroUsd": 499988270,
  "status": "ACTIVE",
  "cogsSpentMicroUsd": 11730,
  "rndSpentMicroUsd": 0,
  "evalSpentMicroUsd": 0,
  "unclassifiedSpentMicroUsd": 0
}
```

## 5. Opt-In W3C `baggage` Propagation

Include `baggage: meterhold-tenant=acme-corp,meterhold-root-run=wf-9,meterhold-root-cap=5000000` across sub-agent RPCs:

- `tenantId` is **never** hydrated from `baggage` (must be in the JSON body; mismatches always fail closed with `400 VALIDATION_ERROR`).
- Omitted `rootRunId` / `maxRootRunMicroUsd` hydrate from `baggage` **only** when `TRUST_BAGGAGE_HEADERS="true"` (`trust_baggage_headers = true` in Terraform or `meterhold dev --trust-baggage`).

## 6. HTTP Error Reference

| HTTP Status | `error` Code | Meaning | Caller Action |
| ---: | :--- | :--- | :--- |
| `400` | `UNKNOWN_MODEL` | Model not in rate card and no `estMicroUsd` supplied | Add model to `RATE_CARD_JSON` or pass `estMicroUsd` |
| `400` | `VALIDATION_ERROR` | Schema error, bad `baggage` encoding, or body/header mismatch | Fix request payload/headers; do not blindly retry |
| `401` | `UNAUTHORIZED` | Invalid/missing `x-meterhold-key` | Check secret / IAM config |
| `404` | `TENANT_CAP_NOT_FOUND` | No monthly cap seeded (`default_hard_cap_usd = 0`) | Provision cap via `meterhold set-cap` |
| `404` | `RESERVATION_NOT_FOUND` | Unknown `reservationId` on `/v1/settle` | Verify reservation ID |
| `409` | `IDEMPOTENCY_CONFLICT` | Same `idempotencyKey` reused with different payload or settled hold | Generate fresh `idempotencyKey` for distinct calls |
| `409` | `IN_FLIGHT_CONFLICT` | Paid action `dedupeKey` already in flight | Back off and retry or await prior result |
| `413` | `PAYLOAD_TOO_LARGE` | Request body exceeded `16,384` bytes (`16 KB`) | Never send prompts/completions to MeterHold |
| `429` | `BUDGET_EXCEEDED` | Monthly `CAP#{YYYY-MM}` exhausted | Stop or prompt upgrade |
| `429` | `RUN_BUDGET_EXCEEDED` | `runId` or `rootRunId` cap exhausted | Trigger single-shot salvage or stop run |
| `429` | `LOOP_DETECTED` | 3-turn identical-retry or ping-pong loop tripped | Trigger single-shot salvage with tools stripped |
| `429` | `TENANT_FROZEN` | Tenant explicitly frozen (`meterhold freeze`) | Hard stop; never salvage |
