# meterhold

**A credit-card pre-authorization for AI calls.** Hold estimated cost against your own monthly budget, call the model directly, then capture what you actually used.

Stop a runaway agent *before* OpenAI, Anthropic, Amazon Bedrock, or Gemini spends the money. The hold lives in your AWS account. Prompts, completions, and provider keys never pass through meterhold.

> Built by [Composite Logic LLC](https://www.compositelogic.com) · MIT License

The hold is against an **internal integer budget counter**. It is not a charge, card authorization, or invoice at the model provider.

## Limits

- The default rate card is a flat, hand-written list. It has no long-context price cliffs.
- Prompts, completions, and provider keys are not stored.
- The open-source build writes a receipt. It does not settle that receipt to Stripe.
- Salvage runs once.
- The default auth mode is IAM.

| Card concept | meterhold |
| :--- | :--- |
| Authorization hold | `POST /v1/reserve` locks estimated micro-USD |
| Capture | `POST /v1/settle` records actual usage |
| Void when the auth expires | An open hold releases itself after 15 minutes |
| Statement line | Ledger row on `TENANT#{tenant}#LEDGER#{period}` |

Two caps, checked before the model call: a monthly tenant cap, and an optional per-run cap that also stops identical-retry and ping-pong loops.

## 30-second model

1. **Reserve.** Ask meterhold whether this call fits.
2. **Call the provider yourself.** No proxy hop on the prompt or the stream.
3. **Settle or cancel.** Capture real token usage, or release the hold if the call failed.

```mermaid
sequenceDiagram
  participant App
  participant Gate as meterhold
  participant DDB as DynamoDB
  participant LLM as Model provider
  App->>Gate: POST /v1/reserve
  Gate->>DDB: conditional hold
  DDB-->>Gate: reservation
  Gate-->>App: approvedModel
  App->>LLM: direct request
  LLM-->>App: usage
  App->>Gate: POST /v1/settle
  Gate->>DDB: capture or void
```

Unknown models fail closed with `400 UNKNOWN_MODEL` unless you send `estMicroUsd` or add the model to your rate card. Azure OpenAI and open-weight endpoints are just extra entries in `meterhold.config.json`.

## Where it runs

| Models | What you configure |
| :--- | :--- |
| OpenAI, Anthropic, Amazon Bedrock, Gemini | Default December 2026 flagship and fast pairs, overridable with `RATE_CARD_JSON` |
| Prompt cache and reasoning | `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens` on reserve and settle |

| Cloud | What Terraform creates |
| :--- | :--- |
| Your AWS account | On-demand DynamoDB, ARM64 Node.js 22 Lambda, EventBridge, 14-day logs |
| Ingress | HTTP API by default, or a Lambda Function URL (`ingress_type`) |

| Frameworks | How you call it |
| :--- | :--- |
| TypeScript | `@meterhold/sdk` with `await using` |
| Vercel AI SDK | `@meterhold/sdk/ai` — `wrapLanguageModel(meterholdMiddleware(client))` |
| Anything else | The HTTP contract below. No SDK required |

## Who it is for

MeterHold is for platform and FinOps owners at roughly 10–150 person AWS B2B teams spending about $2,000–$50,000 a month on model APIs, who want a hard stop inside their own account and do not want to operate Postgres and Redis just to enforce a budget.

It is not a hosted prompt proxy, a chat UI, or an IDE config scanner. Prepaid wallets and Stripe meter forwarding are a later Pro feature. The settlement receipt is already shaped for that, and v0.2 does not call Stripe.

## Events

| Signal | When |
| :--- | :--- |
| `BudgetBreached` | Monthly cap deny only, and at most once per 300 seconds |
| `BudgetThresholdReached` | The first time monthly utilization crosses 80% |
| `429 LOOP_DETECTED` | Synchronous. The SDK can salvage one cheap final answer. No monthly alert |
| `429 RUN_BUDGET_EXCEEDED` | Synchronous per-run cap. No monthly alert |

Loop and run denies stay on the request. They do not page the tenant channel.

## Trust boundary

meterhold stores tenant ids, model ids, token counts, and integer micro-USD. It does not store prompts, completions, tool arguments, or provider API keys. Step fingerprints are a pure SHA-256 of canonical JSON, so `hashStep` runs in Node and in edge isolates.

There is no DynamoDB `Scan` in the runtime or in the Lambda policy. There is no Postgres, no Redis, and no customer-managed KMS key. Amounts are integers: `1 USD = 1,000,000` micro-USD.

That boundary is the practical control for [OWASP LLM10 Unbounded Consumption](https://genai.owasp.org/) and [MITRE ATLAS AML.T0034](https://atlas.mitre.org/) (cost harvesting): the model call does not start unless the hold fits. Velocity buckets and compliance report generators are out of scope for v0.2.

## Quick start

Node.js 22 or newer, Terraform 1.7 or newer, and pnpm 9 (`npm i -g pnpm` if you do not have it).

```bash
pnpm install
pnpm -r test
pnpm -r build
node packages/lambda-api/src/build.mjs
```

Try the loop locally with no AWS credentials:

```bash
pnpm -r --filter meterhold build
node packages/cli/dist/index.js demo
node packages/cli/dist/index.js dev --port 8787
```

`meterhold dev` serves the HTTP API on an in-memory budget. `meterhold demo` needs no AWS account. Its printed lines are:

```text
Unguarded Agent          meterhold Protected
25-turn crm.upsert snowball     turns 1-2 pass, turn 3 LOOP_DETECTED
user gets timeout/500            salvage isSalvageTurn tools stripped
Unguarded total: $65.2500
Protected total: $0.0302
```

Deploy:

```bash
cd infra/terraform
terraform init
terraform apply -var="environment=prod" -var="default_hard_cap_usd=500"
```

Use `-var="api_auth_mode=NONE"` for a public Function URL, or `-var="shared_key_secret_arn=arn:aws:secretsmanager:..."` when the key lives in Secrets Manager. The module never puts that key in a Lambda environment variable or in Terraform state. `-var="ingress_type=function_url"` skips API Gateway.

```ts
import { MeterHoldClient, hashStep } from "@meterhold/sdk";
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

const model = wrapLanguageModel({
  model: yourLanguageModel,
  middleware: meterholdMiddleware(gate, {
    tenantId: "acme-corp",
    model: "claude-sonnet-4-5",
    onLoopOrRunCap: "salvage-final-answer",
  }),
});
```

`onLoopOrRunCap: "salvage-final-answer"` spends one more monthly hold on the fallback model, with tools removed and output capped at 512 tokens. It does not bypass a frozen tenant or an exhausted monthly cap. If you already hold an `await using` lease and leave the block without `settle`, disposal cancels the hold.

The default Terraform auth mode is `AWS_IAM`. Plain `fetch` gets `403`. Sign with `createSigV4Fetch` from `@meterhold/aws`, or skip HTTP when the caller is already in the account:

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

`@meterhold/sdk` does not depend on `@meterhold/aws`. The transport object is structural, so browser and edge builds stay free of the AWS SDK.

Pass `providerOptions.meterhold` (`tenantId`, `model`, `runId`, `runHardCapMicroUsd`, `stepFingerprint`, `onLoopOrRunCap`) when you want per-call overrides on the middleware.

## HTTP contract

Amounts are integer micro-USD. `1 USD = 1_000_000`.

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
  "stepFingerprint": "0123456789abcdef"
}
```

`200` returns `reservationId`, `approvedModel`, `estMicroUsd`, `downgraded`, `expiresAt`, and `idempotent`. A retry of the same idempotency key and the same raw request returns `200`, including when the first call was downgraded.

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

`outcome: "CANCELLED"` forces the capture to 0. The receipt is `{ reservationId, tenantId, period, requestedModel, approvedModel, actualMicroUsd, settledAt }`.

| Status | `error` |
| ---: | :--- |
| 400 | `UNKNOWN_MODEL`, `VALIDATION_ERROR` |
| 401 | `UNAUTHORIZED` |
| 404 | `TENANT_CAP_NOT_FOUND`, `RESERVATION_NOT_FOUND` |
| 409 | `IDEMPOTENCY_CONFLICT` |
| 413 | `PAYLOAD_TOO_LARGE` |
| 429 | `BUDGET_EXCEEDED`, `RUN_BUDGET_EXCEEDED`, `LOOP_DETECTED`, `TENANT_FROZEN` |
| 500 | `INTERNAL` |

## Latency

A reserve is one conditional write in your region, not a proxy in front of the token stream. The local harness measures the part we can reproduce without AWS: a reserve body of **164 bytes** versus **2268 bytes** for a small proxied prompt (**2104 bytes** of payload you do not have to ship through the gate), and ceiling math around **0.0003 ms** p50 in-process.

```bash
node benchmarks/compare-overhead.mjs
```

The HTTP sidecar is the Lambda plus DynamoDB round trip, not the proxy in front of the token stream. `pnpm smoke:live` applies an isolated on-demand stack, measures it, and destroys it. It does not run unless `CONFIRM_LIVE_AWS=1`.

On 2026-12-18 the smoke used a 512 MB ARM64 Node.js 22 Lambda in us-east-1 and IAM SigV4. Percentiles are nearest-rank over 20 steady reserves after one cold call and two warmups, on a tenant capped at $100 with $0.01 holds so the warn probe stays cached. `Server-Timing` is the Lambda handler duration in us-east-1, including DynamoDB. Client time is this workstation's round trip to us-east-1, so it includes WAN. That run admitted **10**, denied **10**, and overshot by **0 micro-USD**.

| Check | In-region handler | Client round trip |
| :--- | :--- | :--- |
| Signed HTTP API reserve | p50 **21.2 ms**, p95 **26.8 ms**, cold **352.4 ms** | p50 **121.3 ms**, p95 **141.3 ms**, cold **1850.9 ms** |
| Signed Function URL reserve | p50 **19.0 ms**, p95 **25.4 ms**, cold **17.9 ms** | p50 **109.5 ms**, p95 **125.4 ms**, cold **276.3 ms** |
| In-process reserve | — | p50 **82.4 ms**, p95 **90.2 ms**, cold **1048.3 ms** |
| 20 parallel reserves on a $1 cap | 10 admitted, 10 `429 BUDGET_EXCEEDED`, 0 micro-USD overshoot | |
| Root-run fan-out | 2 admitted, 3 `429 RUN_BUDGET_EXCEEDED` (`scope: root_run`) | |
| 80% warning | 1 `BudgetThresholdReached` on the EventBridge rule's SQS target | |
| Monthly breach | 1 `BudgetBreached` on the EventBridge rule's SQS target | |
| Fallback | `claude-sonnet-4-5` downgraded to `claude-haiku-4-5`; settle recorded `preventedMicroUsd` **10** | |
| Idempotent retry | same reservation, `idempotent: true` | |
| Salvage | three identical steps, one salvage, `estimatedLoopSavingsMicroUsd` **1121** | |
| Tool hold | `holdAction` for `exa.search` settled | |

**Cold start.** The signed HTTP API and the Function URL call the same Lambda. `smoke:live` probes the HTTP API first, so **352.4 ms** is the 512 MB ARM64 Node.js and AWS SDK container cold init. The Function URL's **17.9 ms** is the first invoke through that ingress after the container is already up. The **276.3 ms** client cold time is this workstation opening a new TLS session to `*.lambda-url.us-east-1.on.aws`.

**In-process versus in-region.** **19.0 ms** ran inside us-east-1. **82.4 ms** ran from this workstation to DynamoDB in us-east-1, across about 2,000 miles of residential WAN. The **1048.3 ms** in-process cold sample includes local AWS credential-chain resolution and the first TLS handshake to `dynamodb.us-east-1.amazonaws.com`. A co-located us-east-1 workload using a VPC gateway endpoint does not pay that WAN hop.

## OSS and Pro

| | OSS (MIT) | Pro ($199–$399/mo) |
| :--- | :--- | :--- |
| Terraform module in your account | Included | Included |
| Atomic reserve, settle, 15-minute void | Included | Included |
| Loop rescue and run caps | Included | Included |
| Rate card | Your JSON | Daily sync across the major catalogs |
| Budgets | Static config | Dashboard |
| Kill-switch routing and CSV chargeback | Your EventBridge rule | Turnkey |
| Prepaid wallets and Stripe meters | Receipt is ready | After the Day-21 pilot check |

The Pro control-plane hook is `control_plane_event_bus_arn`. Leave it null and nothing extra is granted.

[Join the early-access list](https://www.compositelogic.com/#contact).

## Compared with the usual options

AWS Budgets and most cost dashboards tell you after the loop has already run. meterhold refuses the next call while the hold would break the cap.

A self-hosted gateway that stores budget in Postgres and Redis can do the same job, and it adds a database cluster, a cache, and a proxy on the hot path. meterhold is a Lambda and one DynamoDB table.

## Commands

```bash
pnpm install
pnpm -r lint
pnpm -r typecheck
pnpm -r test
pnpm -r build
node packages/lambda-api/src/build.mjs
CONFIRM_LIVE_AWS=1 pnpm smoke:live
node packages/cli/dist/index.js init
node packages/cli/dist/index.js audit --region us-east-1
```

`meterhold audit` is a read-only AWS cost check: redundant WAFv2 WebACLs, NAT gateways, NAT without S3 or DynamoDB gateway endpoints, and CloudWatch log groups with no retention.

## License and trademarks

The source code in this repository is released under the [MIT License](./LICENSE).

© 2026 Composite Logic LLC. MeterHold™ and Composite Logic™ are trademarks of Composite Logic LLC. The MIT License covers the software source code only and does not grant rights to use the MeterHold name, package namespaces, or Composite Logic trademarks for forks or commercial hosted offerings. See [TRADEMARK.md](./TRADEMARK.md).
