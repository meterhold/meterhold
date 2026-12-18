# spendgate

**A credit-card pre-authorization for AI calls.** Hold estimated cost against your own monthly budget, call the model directly, then capture what you actually used.

Stop a runaway agent *before* OpenAI, Anthropic, Amazon Bedrock, or Gemini spends the money. The hold lives in your AWS account. Prompts, completions, and provider keys never pass through spendgate.

> Built by [Composite Logic LLC](https://www.compositelogic.com) · MIT License

The hold is against an **internal integer budget counter**. It is not a charge, card authorization, or invoice at the model provider.

| Card concept | spendgate |
| :--- | :--- |
| Authorization hold | `POST /v1/reserve` locks estimated micro-USD |
| Capture | `POST /v1/settle` records actual usage |
| Void when the auth expires | An open hold releases itself after 15 minutes |
| Statement line | Ledger row on `TENANT#{tenant}#LEDGER#{period}` |

Two caps, checked before the model call: a monthly tenant cap, and an optional per-run cap that also stops identical-retry and ping-pong loops.

## 30-second model

1. **Reserve.** Ask spendgate whether this call fits.
2. **Call the provider yourself.** No proxy hop on the prompt or the stream.
3. **Settle or cancel.** Capture real token usage, or release the hold if the call failed.

```mermaid
sequenceDiagram
  participant App
  participant Gate as spendgate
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

Unknown models fail closed with `400 UNKNOWN_MODEL` unless you send `estMicroUsd` or add the model to your rate card. Azure OpenAI and open-weight endpoints are just extra entries in `spendgate.config.json`.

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
| TypeScript | `@spendgate/sdk` with `await using` |
| Vercel AI SDK | `@spendgate/sdk/ai` — `wrapLanguageModel(spendgateMiddleware(client))` |
| Anything else | The HTTP contract below. No SDK required |

## Who it is for

Spendgate is for platform and FinOps owners at roughly 10–150 person AWS B2B teams spending about $2,000–$50,000 a month on model APIs, who want a hard stop inside their own account and do not want to operate Postgres and Redis just to enforce a budget.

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

spendgate stores tenant ids, model ids, token counts, and integer micro-USD. It does not store prompts, completions, tool arguments, or provider API keys. Step fingerprints are a pure SHA-256 of canonical JSON, so `hashStep` runs in Node and in edge isolates.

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
pnpm -r --filter spendgate build
node packages/cli/dist/index.js demo
node packages/cli/dist/index.js dev --port 8787
```

`spendgate dev` serves the HTTP API on an in-memory budget. `spendgate demo` prints an unguarded snowball next to a protected run that stops on the third identical step and answers once on the fallback model.

Deploy:

```bash
cd infra/terraform
terraform init
terraform apply -var="environment=prod" -var="default_hard_cap_usd=500"
```

Use `-var="api_auth_mode=NONE"` for a public Function URL, or `-var="shared_key_secret_arn=arn:aws:secretsmanager:..."` when the key lives in Secrets Manager. The module never puts that key in a Lambda environment variable or in Terraform state. `-var="ingress_type=function_url"` skips API Gateway.

```ts
import { SpendGateClient, hashStep } from "@spendgate/sdk";
import { spendgateMiddleware } from "@spendgate/sdk/ai";
import { wrapLanguageModel } from "ai";

const gate = new SpendGateClient({
  endpoint: process.env.SPENDGATE_ENDPOINT!,
  apiKey: process.env.SPENDGATE_SHARED_KEY,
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
  middleware: spendgateMiddleware(gate, {
    tenantId: "acme-corp",
    model: "claude-sonnet-4-5",
    onLoopOrRunCap: "salvage-final-answer",
  }),
});
```

`onLoopOrRunCap: "salvage-final-answer"` spends one more monthly hold on the fallback model, with tools removed and output capped at 512 tokens. It does not bypass a frozen tenant or an exhausted monthly cap. If you already hold an `await using` lease and leave the block without `settle`, disposal cancels the hold.

The default Terraform auth mode is `AWS_IAM`. Plain `fetch` gets `403`. Sign with `createSigV4Fetch` from `@spendgate/aws`, or skip HTTP when the caller is already in the account:

```ts
import { createSigV4Fetch, defaultAwsCredentials, inProcessTransport, createSpendGate } from "@spendgate/aws";
import { SpendGateClient } from "@spendgate/sdk";

const signed = new SpendGateClient({
  endpoint: process.env.SPENDGATE_ENDPOINT!,
  fetchImpl: createSigV4Fetch({ region: "us-east-1", credentials: defaultAwsCredentials }),
});

const { repo } = createSpendGate({ tableName: "spendgate", eventBusName: "spendgate" });
const local = new SpendGateClient({ transport: inProcessTransport(repo) });
```

`@spendgate/sdk` does not depend on `@spendgate/aws`. The transport object is structural, so browser and edge builds stay free of the AWS SDK.

Pass `providerOptions.spendgate` (`tenantId`, `model`, `runId`, `runHardCapMicroUsd`, `stepFingerprint`, `onLoopOrRunCap`) when you want per-call overrides on the middleware.

## HTTP contract

Full schemas are in [the v0.2 spec](docs/superpowers/specs/2026-12-17-spendgate-design.md), section 5.3. Amounts are integer micro-USD.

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

The HTTP sidecar is the Lambda plus DynamoDB round trip, not the raw write. On the `spendgate-smoke` stack in us-east-1 (256 MB ARM64 Lambda, on-demand DynamoDB), a warm reserve took **89–112 ms** and a warm settle took **45 ms**. Cold starts were **157–737 ms**. An in-process `@spendgate/aws` caller skips the Lambda hop. The DynamoDB transaction by itself is commonly around 5 ms, but this repository's benchmark does not call AWS and the smoke test did not time that path alone.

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

AWS Budgets and most cost dashboards tell you after the loop has already run. spendgate refuses the next call while the hold would break the cap.

A self-hosted gateway that stores budget in Postgres and Redis can do the same job, and it adds a database cluster, a cache, and a proxy on the hot path. spendgate is a Lambda and one DynamoDB table.

## Commands

```bash
pnpm install
pnpm -r lint
pnpm -r typecheck
pnpm -r test
pnpm -r build
node packages/lambda-api/src/build.mjs
node packages/cli/dist/index.js init
node packages/cli/dist/index.js audit --region us-east-1
```

`spendgate audit` is a read-only AWS cost check: redundant WAFv2 WebACLs, NAT gateways, NAT without S3 or DynamoDB gateway endpoints, and CloudWatch log groups with no retention.

Engineering detail: [docs/superpowers/specs/2026-12-17-spendgate-design.md](docs/superpowers/specs/2026-12-17-spendgate-design.md).

## License

MIT © [Composite Logic LLC](https://www.compositelogic.com) — Sandy, Utah
