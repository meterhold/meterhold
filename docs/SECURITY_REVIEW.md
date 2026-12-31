# Security Review, Threat Model & Least-Privilege IAM

This document is designed for **InfoSec, Platform Security, and SOC2 reviewers** evaluating MeterHold for in-account AWS deployment.

## 1. Data Custody & Zero-Prompt Guarantee

MeterHold operates strictly as a **sidecar pre-authorization ledger**, never as an inline LLM proxy:

| Data Category | Sent to MeterHold? | Stored in DynamoDB? |
| :--- | :---: | :---: |
| User prompts, system prompts, PII, RAG documents | **Never** | **Never** |
| Model completions, SSE token streams, tool outputs | **Never** | **Never** |
| Raw tool arguments | **Never** (hashed client-side via SHA-256 over RFC 8785 JCS) | **Only 16–64 char hex digest** (`recentFingerprints` / `dedupeKey`) |
| LLM provider API keys (OpenAI / Anthropic / Gemini) | **Never** | **Never** |
| Tenant IDs, model/action names, token counts, integer micro-USD, `costCategory` | Yes (`<= 16 KB` JSON payload cap) | Yes (`AES-256` SSE + PITR enabled by default) |

- **Zero external telemetry / zero phone-home:** Neither the Lambda runtime, the `@meterhold/*` / Python / `.NET` SDKs, nor `npx meterhold replay` makes any outbound network call to Composite Logic LLC or third-party servers.
- **Zero VPC NAT Gateway required:** In-account Lambda + DynamoDB runs with zero outbound internet access (pair with a `$0/mo` DynamoDB VPC Gateway Endpoint if callers run inside private subnets).

---

## 2. Exact Least-Privilege IAM Policies

### A. MeterHold Lambda Execution Role (`infra/terraform/iam.tf`)

Note: **`dynamodb:Scan` is absent from both code and IAM policy**, and `dynamodb:Query` is scoped strictly to `GSI1` (open-lease expiration index):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "TableItemWrites",
      "Effect": "Allow",
      "Action": [
        "dynamodb:GetItem",
        "dynamodb:PutItem",
        "dynamodb:UpdateItem",
        "dynamodb:TransactWriteItems"
      ],
      "Resource": "arn:aws:dynamodb:<region>:<account>:table/<prefix>-<env>"
    },
    {
      "Sid": "OpenLeaseIndex",
      "Effect": "Allow",
      "Action": ["dynamodb:Query"],
      "Resource": "arn:aws:dynamodb:<region>:<account>:table/<prefix>-<env>/index/GSI1"
    },
    {
      "Sid": "BudgetEvents",
      "Effect": "Allow",
      "Action": ["events:PutEvents"],
      "Resource": "arn:aws:events:<region>:<account>:event-bus/<prefix>-<env>"
    },
    {
      "Sid": "FunctionLogs",
      "Effect": "Allow",
      "Action": ["logs:CreateLogStream", "logs:PutLogEvents"],
      "Resource": "arn:aws:logs:<region>:<account>:log-group:/aws/lambda/<prefix>-<env>:*"
    }
  ]
}
```

*(Optional statements are added only when `shared_key_secret_arn` or `control_plane_event_bus_arn` is explicitly configured.)*

### B. Application Caller IAM Role (Invoking MeterHold via `AWS_IAM`)

For **Lambda Function URL** (`ingress_type = "function_url"`, `api_auth_mode = "AWS_IAM"` — AWS requires both `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction` when invoked via Function URL):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "InvokeMeterHoldFunctionUrl",
      "Effect": "Allow",
      "Action": [
        "lambda:InvokeFunctionUrl",
        "lambda:InvokeFunction"
      ],
      "Resource": "arn:aws:lambda:<region>:<account>:function:<prefix>-<env>"
    }
  ]
}
```

For **API Gateway HTTP API** (`ingress_type = "http_api"`, `api_auth_mode = "AWS_IAM"`):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "InvokeMeterHoldHttpApi",
      "Effect": "Allow",
      "Action": ["execute-api:Invoke"],
      "Resource": "arn:aws:execute-api:<region>:<account>:<api-id>/*/*"
    }
  ]
}
```

---

## 3. Threat Model & Verified Mitigations

| Threat / Attack Vector | Mitigation in MeterHold | Enforcement & Verification |
| :--- | :--- | :--- |
| **Ingress W3C `baggage` tenant spoofing or cap tampering** | `TRUST_BAGGAGE_HEADERS` defaults to `false`; `tenantId` is **never** hydrated from `baggage`; header evaluation runs strictly **after** auth; any mismatch or malformed encoding returns `400 VALIDATION_ERROR`. | `packages/lambda-api/test/handler.test.ts`, `packages/core/test/baggage.test.ts` |
| **Cross-tenant attribution bleed in async Python, Node.js & .NET services** | Python `meterhold_context` / `MeterHoldAsgiMiddleware` (`contextvars.ContextVar`), Node `@meterhold/sdk/node` (`AsyncLocalContextProvider` over `AsyncLocalStorage`, with root `@meterhold/sdk` keeping `NullContextProvider` and zero `node:*` imports), and .NET `MeterHoldContext` (`AsyncLocal`) / `MeterHoldContextResolver` pass through unauthenticated requests with zero context bound, never hydrate `tenantId` from `baggage`, reject conflicting or duplicate-smuggled `baggage` `meterhold-tenant` members with HTTP `400`, and fail closed (`400 VALIDATION_ERROR`) when any explicit per-call `tenantId` conflicts with active context. | `packages/python/tests/test_integrations.py`, `packages/sdk/test/context-and-node.test.ts`, `packages/sdk/test/no-aws-dep.test.ts`, `packages/dotnet/tests/MeterHold.Sdk.Tests/TelemetryAndContextTests.cs` |
| **Duplicate paid-action side effects or auth bypass during Shadow Mode rollout** | Shadow Mode (`ENFORCEMENT_MODE="shadow"` or tenant `SHADOW` status) relaxes **only** budget, run/root-run, loop, and freeze cutoffs (`ENFORCEMENT_MODE` fails closed to `"enforce"` on any unrecognized value). Auth (`401`), validation (`400`/`413`), missing-cap (`404`), idempotency conflicts (`409 IDEMPOTENCY_CONFLICT`), and **paid-action deduplication (`DEDUPED_REPLAY` / `409 IN_FLIGHT_CONFLICT`)** remain strictly enforced so duplicate external side effects (such as double tool charges) are never admitted. | `packages/core/test/shadow-policy.test.ts`, `packages/core/test/state-machine.test.ts`, `packages/aws/test/dynamo-reserve.test.ts`, `packages/lambda-api/test/handler.test.ts` |
| **CSV spreadsheet formula injection in CFO ledger exports (`meterhold export-ledger`)** | `FormulaSafeCsvLedgerFormatter` applies RFC 4180 quoting and neutralizes leading `=`, `+`, `-`, `@`, `\t`, and `\r` characters on string cells so untrusted `reservationId` / `receiptSummary` strings cannot execute formulas in Excel or Google Sheets. | `packages/cli/test/export-ledger.test.ts` |
| **ECS container credential SSRF & HTTP redirect/header leakage (`AWS_CONTAINER_CREDENTIALS_FULL_URI`)** | Strict allowlist permitting only `http`/`https` to `169.254.170.2`, `169.254.170.23`, `localhost`, `127.0.0.1`, or `[::1]`; rejects userinfo (`@`), arbitrary hosts, and CRLF header injection; .NET `SocketsHttpHandler` also enforces `AllowAutoRedirect = false` (preventing `3xx` SSRF or `x-meterhold-key` header leaks) and `GetStatusAsync` rejects `.` / `..` / slash path traversal. | `packages/python/tests/test_http_pool_and_creds.py`, `packages/dotnet/tests/MeterHold.Sdk.Tests/AwsSigV4VectorsTests.cs`, `packages/dotnet/tests/MeterHold.Sdk.Tests/ClientAndLeaseTests.cs` |
| **Timing side-channel on shared-key mode (`x-meterhold-key`)** | Constant-time `crypto.timingSafeEqual` comparison; Terraform refuses `api_auth_mode = "NONE"` without `shared_key_secret_arn` (loaded from Secrets Manager at cold start, never stored in Lambda env vars or Terraform state). | `packages/aws/test/shared-key.test.ts`, `infra/terraform/lambda.tf` |
| **Stream-helper `$0` billing bypass (`.get_final_text()` / `.until_done()`)** | All terminal stream-draining helpers are explicitly intercepted on sync and async OpenAI/Anthropic stream proxies and finalize `COMPLETED` immediately before returning. | `packages/python/tests/test_integrations.py` |
| **Parallel burst budget overshoot (OWASP LLM10 / MITRE ATLAS AML.T0034)** | Atomic conditional `TransactWriteItems` on `headroomMicroUsd >= :est`; verified `0` micro-USD overshoot under 20-way parallel burst on live AWS DynamoDB. | `packages/aws/test/dynamo-reserve.test.ts`, `smoke:live` |
| **Oversized payload DoS** | Handler enforces a `16,384`-byte (`16 KB`) JSON body cap (`413 PAYLOAD_TOO_LARGE`); `receiptSummary` is deterministically compacted to `<= 4,096` UTF-8 bytes. | `packages/lambda-api/test/handler.test.ts`, `packages/sdk/test/tranche.test.ts` |
| **Supply-chain CI/CD tampering** | All GitHub Actions are commit-SHA pinned; PyPI publishing uses short-lived OIDC Trusted Publishing (`id-token: write`, no long-lived API tokens), NuGet publishing uses an isolated `nuget` GitHub environment with tag-vs-`Directory.Build.props` version verification, and CI enforces zero third-party dependencies in `@meterhold/sdk`, Python `meterhold`, and `.NET` `MeterHold.Sdk` `.nupkg` plus full IL Trimmer verification. | `.github/workflows/ci.yml`, `.github/workflows/publish.yml` |

See also [SECURITY.md](../SECURITY.md) for vulnerability disclosure instructions.
