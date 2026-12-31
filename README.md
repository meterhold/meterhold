# MeterHold™

[![CI](https://img.shields.io/github/actions/workflow/status/meterhold/meterhold/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/meterhold/meterhold/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/meterhold?style=flat-square&label=npm&color=0ea5e9)](https://www.npmjs.com/package/meterhold)
[![PyPI](https://img.shields.io/pypi/v/meterhold?style=flat-square&label=PyPI&color=0ea5e9)](https://pypi.org/project/meterhold/)
[![Terraform Registry](https://img.shields.io/badge/Terraform-meterhold%2Fmeterhold%2Faws-7B42BC?style=flat-square&logo=terraform&logoColor=white)](https://registry.terraform.io/modules/meterhold/meterhold/aws/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-22c55e?style=flat-square)](./LICENSE)

**In-account B2B AI gross-margin, per-tenant credit holds, and agent cost circuit breakers on AWS DynamoDB.**

Enforce pre-execution integer micro-USD holds (`TENANT#{id}`), automatic flagship-to-fast model tier-down, paid-tool action deduplication, and deterministic 3-turn loop salvage inside your own AWS account—before OpenAI, Anthropic, Amazon Bedrock, Gemini, or paid agent tools spend the budget. Prompts, completions, and provider API keys never pass through meterhold.

> Built by [Composite Logic LLC](https://www.compositelogic.com/meterhold) · MIT License

```mermaid
flowchart LR
  App["Your App / Agent\n(TypeScript, Python, or .NET)"]
  Gate["MeterHold Lambda + DynamoDB\nAtomic Micro-USD Ledger\n(Zero Prompts / Zero API Keys)"]
  LLM["OpenAI / Anthropic /\nBedrock / Paid Tools"]
  FinOps["Immutable LEDGER &\nEventBridge / CloudWatch"]

  App -->|"1. Reserve hold or RunTranche block"| Gate
  Gate -->|"approvedModel (or tier-down / shadow verdict)"| App
  App <-->|"2. Direct prompt & SSE stream (no proxy hop)"| LLM
  App -->|"3. Settle actual tokens / tool spend"| Gate
  Gate -->|"TX# receipts & threshold alerts"| FinOps
```

**Try it in 60 seconds with zero AWS credentials:**

```bash
# Generate an offline executive HTML Margin Autopsy report from the built-in 5-tenant B2B dataset
npx meterhold@latest replay --sample --html ./margin-autopsy.html

# Or replay your own OpenAI Usage CSV, Anthropic, Langfuse, LiteLLM, or AWS Bedrock logs offline
npx meterhold@latest replay ./openai-usage.csv --unit-revenue-usd 99 --html ./margin-autopsy.html
```

The hold operates against an **internal integer budget or tenant credit counter** in DynamoDB (`1 USD = 1_000_000` micro-USD). It is not a payment-card authorization or an invoice at the model provider.

## Scope and boundaries

- **Zero-risk Shadow / Observe-Only rollout (`enforcement_mode = "shadow"`):** Observe real production traffic before flipping hard `429` cutoffs. Under global `ENFORCEMENT_MODE="shadow"` or per-tenant `"SHADOW"` state (`meterhold set-state`), over-cap, loop, and frozen requests admit `200` with `shadowMode: true`, `shadowDecision` (`WOULD_DENY` | `WOULD_DOWNGRADE`), and `shadowReason` (recording `wouldBlockMicroUsd` on `/status` and mirroring locally inside `RunTranche`) without mutating `ACTIVE` status on soft-warn—while keeping auth, validation, and paid-action deduplication (`DEDUPED_REPLAY` / `409 IN_FLIGHT_CONFLICT`) strictly enforced.
- **Long-context cliff scaling included:** Rate-card entries support `longContextThresholdTokens`, `longContextInputMultiplierBps`, and `longContextOutputMultiplierBps` (`scaleLongContext` over `totalContextInputTokens`: `input + cacheRead + cacheWrite`), alongside `reasoning` token dimensions. Override defaults with `RATE_CARD_JSON` or `meterhold.config.json`.
- **GAAP cost attribution (`costCategory`):** Tag holds as `"COGS"`, `"R_AND_D"`, or `"EVAL"` (omitted calls bucket into `unclassifiedSpentMicroUsd`) so settled spend reconciles cleanly and internal R&D/evaluation runs never pollute customer gross-margin reporting.
- **Configurable hold leases (`leaseTtlSeconds`):** Tune reservation expiry per call (`60..900` seconds; default `900` / 15 minutes). Late settlements after lease reclamation record `settledAfterExpiry: true` on the ledger receipt.
- **Zero prompt or key custody:** Prompts, completions, raw tool arguments, and provider keys are never sent to or stored in meterhold.
- **Stripe-ready settlement receipts:** Every completed settlement emits a structured receipt (`actualMicroUsd`, `preventedMicroUsd`, `fallbackSavingsMicroUsd`, `costCategory`). The MIT runtime writes receipts to DynamoDB and does not call Stripe directly.
- **Single-shot salvage:** When a per-run cap or 3-turn loop trips, salvage executes at most once on the fallback model with tools stripped and output capped.
- **IAM-first auth & strict W3C `baggage`:** Terraform defaults to `AWS_IAM` (`createSigV4Fetch` or in-process transport) and `trust_baggage_headers = false` (`TRUST_BAGGAGE_HEADERS`). Malformed or conflicting `meterhold-*` baggage members always fail closed with `400 VALIDATION_ERROR`; omitted `rootRunId` / `maxRootRunMicroUsd` hydrate from `baggage` only when `TRUST_BAGGAGE_HEADERS="true"` (or `meterhold dev --trust-baggage`) is enabled behind a trusted caller boundary.

| Financial primitive | meterhold |
| :--- | :--- |
| Pre-authorization hold | `POST /v1/reserve` locks estimated micro-USD against `TENANT#{tenant}` |
| Graceful tier-down | Automatically downgrades flagship requests to `fallbackModel` when budget is tight |
| Capture | `POST /v1/settle` records actual token or action spend and refunds unused hold headroom |
| Expiry void | Unsettled open holds expire after `leaseTtlSeconds` (`60..900s`, default 15 minutes) |
| Ledger receipt | Immutable row on `TENANT#{tenant}#LEDGER#{period}` |

Three budget scopes can be enforced atomically in a single DynamoDB transaction: a **monthly tenant envelope**, an optional **per-run cap** (with identical-retry and ping-pong loop detection), and an optional **hierarchical `rootRunId` envelope** propagated across sub-agents via W3C `baggage`.

## 30-second model

1. **Reserve.** Check whether the tenant's credit/budget envelope admits the estimated LLM or paid-tool call (or downgrades it to your configured fast model).
2. **Call the provider directly.** No inline proxy hop on the prompt or token stream.
3. **Settle or cancel.** Capture actual token/tool usage, or void the hold to `0` if the upstream call failed.

```mermaid
sequenceDiagram
  participant App
  participant Gate as meterhold
  participant DDB as DynamoDB
  participant LLM as Model / Tool API
  App->>Gate: POST /v1/reserve
  Gate->>DDB: TransactWriteItems conditional hold
  DDB-->>Gate: reservation + approvedModel
  Gate-->>App: reservationId + approvedModel
  App->>LLM: direct request (no proxy)
  LLM-->>App: stream / usage
  App->>Gate: POST /v1/settle
  Gate->>DDB: capture actualMicroUsd or void
```

Unknown models fail closed with `400 UNKNOWN_MODEL` unless the caller supplies `estMicroUsd` or adds the SKU to the rate card. Non-LLM paid agent actions (`exa.search`, `firecrawl`, OCR, sandboxes, or `x402`-quoted HTTP endpoints) reserve through the same ledger via `kind: "action"` / `quoteToolHold` and RFC 8785 JCS canonical `dedupeKey` action deduplication.

## Why not AWS native budgets or an inline prompt proxy?

| Dimension | AWS Native Budgets & Identity Gateways | Inline Prompt Proxies (Postgres + Redis) | meterhold (In-VPC Engine) |
| :--- | :--- | :--- | :--- |
| **Multi-tenant SaaS isolation** | Scoped to IAM roles, Okta/Entra users, or async billing tags; 1,000 SaaS tenants sharing one app role pool together | Virtual keys backed by polling Redis/Postgres caches that can overshoot under parallel fan-out | Synchronous atomic `TransactWriteItems` per end-customer (`TENANT#{id}`), `runId`, and `rootRunId` |
| **Prompt & secret custody** | Bedrock-only; misses direct OpenAI, Anthropic, Gemini, and paid tool APIs | Terminates every prompt, completion stream, and provider API key inside a central proxy cluster | Zero prompt transit; your service streams directly from Bedrock, OpenAI, Anthropic, Gemini, and tools |
| **Idle infrastructure cost** | Native alerts are async post-hoc | Always-on Postgres + Redis + proxy containers + NAT egress | `~$0/mo` idle (one on-demand DynamoDB table + 512 MB ARM64 Node.js 22 Lambda; zero `Scan`) |
| **Behavior at budget ceiling** | Hard error cutoff or delayed CloudWatch alarm | Hard `429` error breaking active user workflows | Automatic flagship-to-fast model tier-down, 3-turn loop salvage, and modeled `preventedMicroUsd` receipts |

## Where it runs

| Layer | Configuration |
| :--- | :--- |
| Models & paid tools | Default December 2026 flagship/fast pairs + long-context multipliers (`RATE_CARD_JSON`), plus paid tool rate cards & `x402` quotes |
| Prompt cache & reasoning | `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens` on both reserve and settle |
| Your AWS account | Single on-demand DynamoDB table, 512 MB ARM64 Node.js 22 Lambda, EventBridge bus, 14-day CloudWatch logs, opt-in `enable_ops_alarms` (`notBreaching`); deploy via Terraform or [AWS CDK v2](./docs/guides/aws-cdk-blueprint.md) |
| Ingress | API Gateway HTTP API (`http_api`) by default, or IAM-signed Lambda Function URL (`function_url`) |
| SDKs & protocols | `@meterhold/sdk` (`dependencies: {}`, `RunTranche`, OTel span helpers), `@meterhold/sdk/node` (`AsyncLocalStorage` HTTP/Fetch middleware), `@meterhold/sdk/ai` (Vercel AI SDK middleware), `@meterhold/aws` (in-process or SigV4), `meterhold` on PyPI (zero-dependency Python 3.11+ SDK, `RunTranche`, `MeterHoldAsgiMiddleware`, `@guard_agent_step`, `wrap_openai` / `wrap_anthropic` / `wrap_bedrock`), **`MeterHold.Sdk` & `MeterHold.Sdk.Extensions.AI`** (zero-dependency, Native AOT-safe .NET 8 / .NET 10 LTS SDK with `RunTranche`, `DelegatingChatClient`, `AddMeterHold` DI, `ActivitySource` + `Meter`, pure-BCL SigV4), stdio MCP (`meterhold mcp`), or raw JSON over HTTP |

## Who it is for

MeterHold is built for platform, product, and FinOps owners at 10–150 person AWS B2B SaaS teams spending $2,000–$100,000+/month across LLMs and paid agent APIs who need **per-tenant gross-margin protection and enforceable usage-credit ceilings** inside their own AWS account—without operating a dedicated Postgres + Redis proxy cluster or routing customer prompts through a third-party gateway.

## Events

| Signal | When |
| :--- | :--- |
| `BudgetBreached` | Monthly `CAP#{YYYY-MM}` deny only, cooldown-gated (at most once per 300 seconds) |
| `BudgetThresholdReached` | First crossing of monthly soft-warn utilization (`soft_warn_pct`, default `80%`) |
| `429 LOOP_DETECTED` | Synchronous 3-turn identical-retry or ping-pong circuit breaker; SDK can salvage one cheap final answer |
| `429 RUN_BUDGET_EXCEEDED` | Synchronous `runId` or hierarchical `rootRunId` envelope limit; stays on request without paging monthly FinOps channels |

## Trust boundary

meterhold stores tenant IDs, model/action IDs, token counts, canonical step hashes, and integer micro-USD. It never receives or stores prompts, completions, raw tool payloads, or provider API keys. Step fingerprints and action dedupe keys use deterministic SHA-256 over RFC 8785 JCS canonical JSON, so `hashStep` runs identically in Node.js and edge isolates.

There is zero `dynamodb:Scan` in runtime code or IAM policy, zero Postgres, zero Redis, and zero customer-managed KMS key requirement. Pre-flight reservation bounding provides a practical in-account control for [OWASP LLM10 Unbounded Consumption](https://genai.owasp.org/) and [MITRE ATLAS AML.T0034](https://atlas.mitre.org/) (cost harvesting) across configured rate-card calls.

## Quick start

Requires Node.js 22+, Terraform 1.7+, and pnpm 9 (`npm i -g pnpm`).

```bash
pnpm install
pnpm -r test
pnpm -r build
node packages/lambda-api/src/build.mjs
```

Run the deterministic loop-salvage simulation locally with no AWS credentials:

```bash
pnpm -r --filter meterhold build
node packages/cli/dist/index.js demo
node packages/cli/dist/index.js dev --port 8787
```

`meterhold dev` serves the HTTP contract over an in-memory repository. `meterhold demo` compares an unguarded 25-turn retry loop against meterhold's 3-turn circuit breaker and single-shot salvage:

```text
Unguarded Agent          meterhold Protected
25-turn crm.upsert snowball     turns 1-2 pass, turn 3 LOOP_DETECTED
user gets timeout/500            salvage isSalvageTurn tools stripped
Unguarded total: $65.2500
Protected total: $0.0302
```

Deploy to your AWS account with Terraform (or use the single-page [TypeScript & Python AWS CDK v2 Blueprint](./docs/guides/aws-cdk-blueprint.md)):

```bash
cd infra/terraform
terraform init
# Optional Day-1 observe-only rollout: add -var="enforcement_mode=shadow"
terraform apply -var="environment=prod" -var="default_hard_cap_usd=500"
```

Use `-var="ingress_type=function_url"` to skip API Gateway per-request fees on IAM-signed internal traffic. If you set `-var="api_auth_mode=NONE"`, Terraform enforces providing `-var="shared_key_secret_arn=arn:aws:secretsmanager:..."` so the key is read at cold start and never stored in Lambda environment variables or Terraform state.

```ts
import { MeterHoldClient, formatMeterHoldBaggage, hashStep } from "@meterhold/sdk";
import { meterholdMiddleware } from "@meterhold/sdk/ai";
import { wrapLanguageModel } from "ai";

const gate = new MeterHoldClient({
  endpoint: process.env.METERHOLD_ENDPOINT!,
  apiKey: process.env.METERHOLD_SHARED_KEY,
  onUnavailable: "fail-closed",
});

const reserved = await gate.reserve({
  tenantId: "acme-corp",
  model: "claude-sonnet-4-5",
  maxTokens: 4096,
  estimatedInputTokens: 2000,
  cacheReadTokens: 12_000,
  reasoningTokens: 0,
  runId: "ticket-42",
  runHardCapMicroUsd: 1_500_000,
  rootRunId: "workflow-9",
  maxRootRunMicroUsd: 5_000_000,
  stepFingerprint: hashStep({
    toolName: "crm.upsert",
    canonicalArgs: { id: "1" },
    errorCode: "CONFLICT",
  }),
});

await using lease = gate.openLease(reserved);
const response = await callYourLlm(lease.approvedModel, prompt);
await lease.settle({
  inputTokens: response.usage.input_tokens,
  outputTokens: response.usage.output_tokens,
  cacheReadTokens: response.usage.cache_read_tokens ?? 0,
  reasoningTokens: response.usage.reasoning_tokens ?? 0,
});

await gate.withCap(
  {
    tenantId: "acme-corp",
    model: "claude-sonnet-4-5",
    maxTokens: 4096,
    runId: "ticket-42",
    runHardCapMicroUsd: 1_500_000,
    fallbackModel: "claude-haiku-4-5",
    onLoopOrRunCap: "salvage-final-answer",
  },
  async ({ approvedModel, isSalvageTurn, disableTools }) => {
    const completion = await callYourLlm(approvedModel, { disableTools: disableTools || isSalvageTurn });
    return {
      output: completion.text,
      inputTokens: completion.usage.input_tokens,
      outputTokens: completion.usage.output_tokens,
    };
  },
);

const baggageHeader = formatMeterHoldBaggage({
  tenantId: "acme-corp",
  rootRunId: "workflow-9",
  maxRootRunMicroUsd: 5_000_000,
});

const model = wrapLanguageModel({
  model: yourLanguageModel,
  middleware: meterholdMiddleware(gate, {
    tenantId: "acme-corp",
    model: "claude-sonnet-4-5",
    onLoopOrRunCap: "salvage-final-answer",
  }),
});
```

`onLoopOrRunCap: "salvage-final-answer"` reserves one final hold on the fallback model with tools stripped and output capped at 512 tokens. It never overrides a `FROZEN` tenant or an exhausted monthly cap. Leaving an `await using` block without calling `settle` automatically cancels the hold.

Because Terraform defaults to `AWS_IAM`, sign Function URL / HTTP API requests with `createSigV4Fetch` from `@meterhold/aws`, or bypass HTTP entirely when running inside the same AWS account:

```ts
import { createSigV4Fetch, defaultAwsCredentials, inProcessTransport, createMeterHold } from "@meterhold/aws";
import { MeterHoldClient } from "@meterhold/sdk";

const signed = new MeterHoldClient({
  endpoint: process.env.METERHOLD_ENDPOINT!,
  fetchImpl: createSigV4Fetch({ region: "us-east-1", credentials: defaultAwsCredentials }),
});

const { repo } = createMeterHold({ tableName: "meterhold", eventBusName: "meterhold" });
const local = new MeterHoldClient({ transport: inProcessTransport(repo) });
```

`@meterhold/sdk` has zero runtime dependencies (`"dependencies": {}`), keeping browser and edge bundles free of `@aws-sdk/*` and `node:*` built-ins. Node.js servers (Express, Fastify, Hono, Next.js Route Handlers) can import `@meterhold/sdk/node` (`withMeterHoldContext`, `createMeterHoldMiddleware`, `withRequestContext`) to bind per-request `tenantId` / `costCategory` via `AsyncLocalStorage` so `gate.withCap(...)` and `@meterhold/sdk/ai` `meterholdMiddleware(gate, { model: "..." })` hydrate `tenantId` automatically without global cross-tenant bleed.

### Python 3.11+ SDK (`pip install meterhold`)

The `meterhold` PyPI package has zero mandatory runtime dependencies (`KeepAliveHttpPool` + stdlib AWS SigV4 credential discovery) and ships `py.typed` annotations for `mypy --strict`:

```bash
pip install meterhold
pip install "meterhold[aws,async]"  # optional httpx AsyncMeterHoldClient + botocore SSO/IMDSv2 fallback
```

Wrap shared OpenAI, Anthropic, or AWS Bedrock Runtime clients once without mutating them, and scope per-tenant / per-run holds safely across concurrent requests or tasks with `meterhold_context`:

```python
from meterhold import (
    MeterHoldClient,
    meterhold_context,
    wrap_anthropic,
    wrap_bedrock,
    wrap_openai,
)

gate = MeterHoldClient("https://abc123.lambda-url.us-east-1.on.aws", sigv4=True)
oai = wrap_openai(openai_client, gate)
anth = wrap_anthropic(anthropic_client, gate)
bedrock = wrap_bedrock(bedrock_runtime_client, gate)

with meterhold_context(
    tenant_id="acme-corp",
    run_id="ticket-42",
    run_hard_cap_micro_usd=1_500_000,
    cost_category="COGS",
    on_loop_or_run_cap="salvage-final-answer",
):
    stream = oai.chat.completions.create(
        model="gpt-5.2",
        messages=[{"role": "user", "content": "Summarize Q4 margin"}],
        stream=True,
    )
    for chunk in stream:
        ...

    msg = anth.messages.create(
        model="claude-sonnet-4-5",
        max_tokens=1024,
        messages=[{"role": "user", "content": "Check renewal terms"}],
    )
    conv = bedrock.converse(
        modelId="anthropic.claude-sonnet-4-5",
        messages=[{"role": "user", "content": [{"text": "Verify policy"}]}],
    )
```

Streaming calls automatically merge split usage events (OpenAI `stream_options={"include_usage": True}` and Anthropic `message_start` + `message_delta`) and settle partial output tokens if the caller breaks or disconnects mid-stream.

### .NET 8 & .NET 10 LTS SDK (`MeterHold.Sdk` & `MeterHold.Sdk.Extensions.AI`)

`MeterHold.Sdk` has **zero third-party NuGet dependencies**, targets `net8.0;net10.0`, is Native AOT and IL-trimming verified (`System.Text.Json` source generation, `Int128` ceiling pricing, pure-BCL AWS SigV4 with ECS/EKS container credentials, and zero-dependency `ActivitySource` + `Meter` OpenTelemetry), and pairs with `MeterHold.Sdk.Extensions.AI` for 1-line `Microsoft.Extensions.AI` (`DelegatingChatClient`) middleware across OpenAI, Azure OpenAI, Anthropic, and AWS Bedrock:

```csharp
using MeterHold.Sdk;
using MeterHold.Sdk.Extensions.AI;
using Microsoft.Extensions.AI;

builder.Services.AddMeterHold(options =>
{
    options.Endpoint = builder.Configuration["MeterHold:Endpoint"];
    options.EnableAwsSigV4 = true; // Pure-BCL SigV4 (Lambda Function URL / API Gateway)
    options.OnUnavailable = UnavailablePolicy.FailClosed;
});

builder.Services
    .AddChatClient(innerProviderChatClient)
    .UseMeterHold(new MeterHoldChatClientOptions
    {
        DefaultCostCategory = CostCategory.Cogs,
        DefaultLoopPolicy = LoopPolicy.SalvageFinalAnswer,
    });
```

See the full [.NET 8 & .NET 10 SDK Guide](./docs/guides/dotnet-sdk.md), [ADR-0004](./docs/adr/0004-dotnet-sdk-zero-dep-aot-and-extensions-ai.md), [packages/dotnet/README.md](./packages/dotnet/README.md), and the runnable [examples/dotnet-tranche-demo](./examples/dotnet-tranche-demo/Program.cs) walkthrough for standalone `await using` leases, `RunTranche.AsTransport()` bridging, `MeterHoldContextResolver` anti-spoofing W3C `baggage` handling, Azure OpenAI / AWS Bedrock wiring, and OpenTelemetry setup.

### Sub-millisecond `RunTranche` sub-leasing (TypeScript, Python & .NET)

Multi-step agent loops can amortize DynamoDB round trips into checkpointed block reservations (`kind: "action"`, `actionName: "meterhold.tranche"`) while enforcing sub-millisecond local step sub-leases, automatic fast-tier downgrade when a tenant enters `THROTTLED`, 6-step loop detection + single-shot salvage, and a `meterhold.tranche.v1` JSON `receiptSummary` persisted on the final settled ledger row.

**TypeScript (`@meterhold/sdk`):**

```ts
await using tranche = await gate.openTranche({
  tenantId: "acme-corp",
  runId: "agent-run-42",
  runHardCapMicroUsd: 1_000_000,
  trancheMicroUsd: 250_000,
  costCategory: "COGS",
});

await tranche.withStep(
  {
    model: "gpt-5.2",
    estimatedInputTokens: 2_000,
    maxOutputTokens: 1_000,
    onLoopOrRunCap: "salvage-final-answer",
  },
  async ({ approvedModel, isSalvageTurn, disableTools }) => {
    const res = await callYourLlm(approvedModel, { disableTools: disableTools || isSalvageTurn });
    return {
      output: res.text,
      inputTokens: res.usage.input_tokens,
      outputTokens: res.usage.output_tokens,
    };
  },
);

await tranche.holdAction({ action: "exa.search", estMicroUsd: 10_000 }, () => runExaSearch());
```

**Python (`meterhold`):**

```python
with gate.tranche(
    tenant_id="acme-corp",
    run_id="agent-run-42",
    run_hard_cap_micro_usd=1_000_000,
    tranche_micro_usd=250_000,
    cost_category="COGS",
) as tranche:
    step = tranche.with_step(
        {
            "model": "claude-sonnet-4-5",
            "estimated_input_tokens": 2_000,
            "max_output_tokens": 1_000,
            "on_loop_or_run_cap": "salvage-final-answer",
        },
        lambda view: {
            "output": call_llm(view.approved_model, disable_tools=view.disable_tools),
            "input_tokens": 1_450,
            "output_tokens": 380,
        },
    )
    tranche.hold_action({"action": "exa.search", "est_micro_usd": 10_000}, run_exa_search)
```

## HTTP contract

All monetary fields are integer micro-USD (`1 USD = 1_000_000`).

`POST /v1/reserve`

```json
{
  "tenantId": "acme-corp",
  "model": "claude-sonnet-4-5",
  "maxOutputTokens": 4096,
  "estimatedInputTokens": 2000,
  "cacheReadTokens": 0,
  "cacheWriteTokens": 0,
  "reasoningTokens": 0,
  "idempotencyKey": "order-1",
  "runId": "ticket-42",
  "runHardCapMicroUsd": 1500000,
  "rootRunId": "workflow-9",
  "maxRootRunMicroUsd": 5000000,
  "stepFingerprint": "0123456789abcdef",
  "costCategory": "COGS",
  "leaseTtlSeconds": 300
}
```

`200` returns `reservationId`, `approvedModel`, `estMicroUsd`, `downgraded`, `tenantStatus` (`"ACTIVE" | "THROTTLED" | "SHADOW"`), `expiresAt`, and `idempotent` (plus `shadowMode: true` and optional `shadowDecision`, `shadowReason`, `suggestedModel` during Shadow Mode). Retrying the same `idempotencyKey` and payload returns the original reservation idempotently.

`POST /v1/settle`

```json
{
  "reservationId": "res_…",
  "inputTokens": 1800,
  "outputTokens": 400,
  "cacheReadTokens": 0,
  "cacheWriteTokens": 0,
  "reasoningTokens": 0,
  "outcome": "COMPLETED"
}
```

`outcome: "CANCELLED"` releases the hold at `0` actual spend.

| Status | `error` |
| ---: | :--- |
| 400 | `UNKNOWN_MODEL`, `VALIDATION_ERROR` |
| 401 | `UNAUTHORIZED` |
| 404 | `TENANT_CAP_NOT_FOUND`, `RESERVATION_NOT_FOUND` |
| 409 | `IDEMPOTENCY_CONFLICT`, `IN_FLIGHT_CONFLICT` |
| 413 | `PAYLOAD_TOO_LARGE` |
| 429 | `BUDGET_EXCEEDED`, `RUN_BUDGET_EXCEEDED`, `LOOP_DETECTED`, `TENANT_FROZEN` |
| 500 | `INTERNAL` |

## Observed latency and concurrency benchmarks

A reservation is a single conditional DynamoDB write in your region rather than an inline proxy buffering the token stream. The local benchmark measures payload and arithmetic overhead without AWS (`164 bytes` reserve payload vs. `2268 bytes` for a small proxied prompt, and `~0.0003 ms` p50 integer ceiling math):

```bash
node benchmarks/compare-overhead.mjs
node benchmarks/burst-overshoot.mjs --markdown
node benchmarks/tranche-amortization.mjs --markdown
```

`burst-overshoot.mjs` demonstrates 20 concurrent `$1.00` reserves against a `$5.00` cap (`0` micro-USD overshoot on MeterHold's atomic ledger vs. naive async read-check-write overshoot), and `tranche-amortization.mjs` runs an identical 30-step multi-model agent workflow comparing per-step HTTP calls (`60` calls) against `RunTranche` (`>= 80%` call reduction with exact micro-USD spend parity).

`CONFIRM_LIVE_AWS=1 pnpm smoke:live` provisions an isolated on-demand AWS stack, benchmarks steady-state and parallel burst behavior, and tears every resource down.

In the observed **2026-12-18** run on a **512 MB ARM64 Node.js 22 Lambda** in `us-east-1` using IAM SigV4 (nearest-rank percentiles across 20 steady reserves following 1 cold invoke and 2 warmups, on a `$100` tenant cap with `$0.01` holds):

| Check | In-region handler (`us-east-1`) | Workstation client round trip (WAN) |
| :--- | :--- | :--- |
| Signed HTTP API reserve | p50 **21.2 ms**, p95 **26.8 ms**, cold **352.4 ms** | p50 **121.3 ms**, p95 **141.3 ms**, cold **1850.9 ms** |
| Signed Function URL reserve | p50 **19.0 ms**, p95 **25.4 ms**, first-ingress **17.9 ms** | p50 **109.5 ms**, p95 **125.4 ms**, cold TLS **276.3 ms** |
| In-process reserve | — | p50 **82.4 ms**, p95 **90.2 ms**, cold **1048.3 ms** |
| 20 parallel reserves on a $1.00 cap | **10 admitted**, **10 `429 BUDGET_EXCEEDED`**, **0 micro-USD overshoot** (observed run) | |
| Hierarchical `rootRunId` fan-out | **2 admitted**, **3 `429 RUN_BUDGET_EXCEEDED`** (`scope: root_run`) | |
| 80% threshold & monthly breach | `1` `BudgetThresholdReached` + `1` `BudgetBreached` delivered to EventBridge SQS target | |
| Automatic model tier-down | `claude-sonnet-4-5` downgraded to `claude-haiku-4-5`; settle recorded `preventedMicroUsd` **10** | |
| 3-turn loop salvage | Three identical steps -> single salvage turn; `estimatedLoopSavingsMicroUsd` **1121** | |
| Non-LLM paid tool hold | `holdAction` for `exa.search` reserved and settled | |

**Benchmark notes:**
- **Cold init vs. ingress:** HTTP API and Function URL invoke the same Lambda container. `smoke:live` hits HTTP API first, so **352.4 ms** reflects the full 512 MB ARM64 Node.js + AWS SDK container initialization; **17.9 ms** is the first invoke through Function URL on that warm container.
- **Co-located vs. WAN:** **19.0 ms** p50 is measured inside `us-east-1` (`Server-Timing` including DynamoDB). Client round-trip columns include ~2,000 miles of residential WAN RTT to `us-east-1`; workloads co-located in `us-east-1` over a DynamoDB VPC Gateway Endpoint avoid external WAN hops.
- **Counterfactual savings (`preventedMicroUsd`):** Modeled estimate derived from configured rate-card inputs, fallback pricing deltas, and loop-window assumptions; actual provider billing can differ due to upstream tokenizer variance, streaming disconnects, or vendor rate changes.

## Open-source core & commercial in-VPC rollouts

| Capability | Open-Source Core (`MIT`) | Commercial In-VPC Architecture ([Composite Logic](https://www.compositelogic.com/meterhold)) |
| :--- | :--- | :--- |
| Deployment boundary | 100% in your AWS account (`infra/terraform` / [`terraform-aws-meterhold`](https://github.com/meterhold/terraform-aws-meterhold) / [AWS CDK v2](./docs/guides/aws-cdk-blueprint.md)) | 100% in your AWS account (PR-delivered IaC; zero vendor prompt or prod IAM write custody) |
| Atomic tenant, `runId`, and `rootRunId` holds + Shadow Mode | Included | Included |
| Model tier-down, 3-turn loop salvage, `x402` tool holds & RFC 8785 action dedupe | Included | Included |
| Operator CLI & stdio MCP (`--allow-write` off by default) | Included (`replay`, `status`, `set-cap`, `set-state`, `export-ledger`, `freeze`, `unfreeze`, `audit`, `mcp`) | Multi-account AWS Organizations FinOps rollups & RBAC workflows |
| Multi-account EventBridge forwarding (`control_plane_event_bus_arn`) | Optional secondary bus ARN inside your AWS Org (`null` by default) | Pre-wired cross-account FinOps aggregation & anomaly routing |
| B2B prepaid usage-credit wallets & Stripe Billing Meters / Credit Grants settlement | Structured DynamoDB receipt ready | Fixed-scope 48-Hour AI Margin Diagnostics & 10-Day In-VPC Production Rollouts |

Learn more or book an **AI Margin & Blast-Radius Diagnostic** at [compositelogic.com/meterhold](https://www.compositelogic.com/meterhold).

## CLI and operator commands

```bash
pnpm install
pnpm -r lint
pnpm -r typecheck
pnpm -r test
pnpm -r build
node packages/lambda-api/src/build.mjs
CONFIRM_LIVE_AWS=1 pnpm smoke:live

# Offline gross-margin replay, local dev (enforce or shadow), status, GAAP export & AWS FinOps checks
npx meterhold replay --sample --html ./margin-autopsy.html
npx meterhold replay ./spend-logs.jsonl --unit-revenue-usd 99 --cap-usd 99 --revenue-map ./org-revenue.csv --html ./margin-autopsy.html
npx meterhold init --cursor --claude
npx meterhold dev --port 8787 --trust-baggage --enforcement-mode shadow
npx meterhold status --tenant acme-corp --table meterhold-prod
npx meterhold status --tenant acme-corp --endpoint https://xyz.lambda-url.us-east-1.on.aws --sigv4
npx meterhold set-cap --tenant acme-corp --usd 250 --table meterhold-prod
npx meterhold set-state --tenant acme-corp --state SHADOW --table meterhold-prod
npx meterhold export-ledger --tenant acme-corp --table meterhold-prod --format csv
npx meterhold freeze --tenant acme-corp --table meterhold-prod
npx meterhold unfreeze --tenant acme-corp --table meterhold-prod
npx meterhold mcp --table meterhold-prod
npx meterhold audit --region us-east-1
```

- `meterhold replay [<file> | --sample]` streams OpenAI Usage CSV/JSONL, Anthropic, Langfuse, LiteLLM SpendLogs, AWS Bedrock Model Invocation, or Normalized logs locally in constant memory with zero network calls, reconciling `COGS`, `R_AND_D`, `EVAL`, and `unclassified` spend and rendering terminal, `--json`, `--markdown`, or offline print-friendly `--html <out.html>` Margin Autopsy reports (`--unit-revenue-usd`, `--revenue-map`, `--cap-usd`, `--fallback`, `--soft-warn-pct`).
- `meterhold export-ledger` paginates `TENANT#<id>#LEDGER#<period>` (`Query` only — zero `Scan`), reconciles settled spend against `CAP#<period>` (unfiltered or `--category COGS|R_AND_D|EVAL|UNCLASSIFIED`), and emits JSON or formula-injection-neutralized RFC 4180 CSV.
- `meterhold set-state` toggles per-tenant `ACTIVE`, `THROTTLED`, `FROZEN`, or `SHADOW` governance state live without redeploying Lambda.
- `meterhold status --sigv4` signs IAM requests against Lambda Function URLs or API Gateway HTTP APIs (auto-inferring target service and AWS region from the endpoint hostname when `--region` is omitted).
- `meterhold init --cursor --claude` generates `meterhold.config.json`, `meterhold.auto.tfvars.json`, and **read-only** editor MCP configurations (`--allow-write` omitted by default).
- `meterhold audit` runs a read-only AWS infrastructure cost check flagging redundant WAFv2 WebACLs, NAT Gateways missing S3/DynamoDB VPC Gateway Endpoints, and CloudWatch log groups without retention limits.

## Documentation & Architecture Decision Records

- **[Documentation Hub & Integration Flowchart](./docs/README.md)**
- **User Guides:** [Python 3.11+ SDK, Pure-ASGI FastAPI & `@guard_agent_step`](./docs/guides/python-sdk.md) · [`RunTranche` Sub-Leasing & DynamoDB Streams](./docs/guides/run-tranche-and-streams.md) · [AWS CDK v2 Blueprint (TypeScript & Python)](./docs/guides/aws-cdk-blueprint.md) · [Raw HTTP & `curl --aws-sigv4` Cookbook](./docs/guides/http-cookbook.md) · [Troubleshooting & Failure-Mode Truth Table](./docs/guides/troubleshooting.md)
- **Operations, Security & Data Model:** [Security Review & Least-Privilege IAM](./docs/SECURITY_REVIEW.md) · [Single-Table DynamoDB Data Model](./docs/DATA_MODEL.md) · [Release Runbook](./docs/RELEASE_RUNBOOK.md) · [Runnable Examples](./examples/README.md)
- **ADRs & Contracts:** [ADR-0001 (In-VPC Two-Phase DynamoDB Ledger)](./docs/adr/0001-in-vpc-two-phase-dynamodb-ledger-and-zero-proxy-custody.md) · [ADR-0002 (Polyglot Python SDK & `RunTranche`)](./docs/adr/0002-polyglot-monorepo-python-sdk-and-checkpointed-run-tranche.md) · [ADR-0003 (Roadmap & Schema Boundaries)](./docs/adr/0003-post-v0.5.1-roadmap-sequencing-and-schema-boundaries.md) · [OpenAPI 3.1](./openapi.yaml) · [CHANGELOG](./CHANGELOG.md) · [CONTRIBUTING](./CONTRIBUTING.md) · [llms.txt](./llms.txt) / [llms-full.txt](./llms-full.txt)

## License and trademarks

The source code in this repository is released under the [MIT License](./LICENSE) and is provided **"AS IS", WITHOUT WARRANTY OF ANY KIND**.

© 2026 Composite Logic LLC. MeterHold™ and Composite Logic™ are trademarks of Composite Logic LLC. The MIT License covers software source code only and does not grant rights to use the MeterHold name, `@meterhold/*` package namespaces, or Composite Logic trademarks for forks or commercial hosted offerings. See [TRADEMARK.md](./TRADEMARK.md) and [SECURITY.md](./SECURITY.md).

Composite Logic LLC is an independent software and systems architecture studio and is not affiliated with, endorsed by, or sponsored by Amazon Web Services, Inc., Anthropic, PBC, OpenAI, Google LLC, Stripe, Inc., or Cloudflare, Inc. All third-party product and company names are trademarks of their respective holders and are used solely for nominative compatibility identification.
