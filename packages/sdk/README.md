# @meterhold/sdk

Zero-dependency (`"dependencies": {}`), browser- and edge-isolate-safe TypeScript SDK for MeterHold pre-execution LLM and paid-tool budget holds, Shadow / Observe-Only rollout parity, single-flight `RunTranche` sub-leasing, streaming settlement (`wrapStream`), W3C `baggage`, RFC 8785 `hashStep`, structural OpenTelemetry span helpers, Vercel AI SDK middleware (`@meterhold/sdk/ai`), and Node.js `AsyncLocalStorage` multi-tenant context (`@meterhold/sdk/node`).

## Installation

```bash
npm install @meterhold/sdk
# For AWS IAM SigV4 signing or same-account inProcessTransport:
npm install @meterhold/aws
```

## Quick Start

```ts
import { MeterHoldClient, hashStep } from "@meterhold/sdk";

const gate = new MeterHoldClient({
  endpoint: process.env.METERHOLD_ENDPOINT!,
  apiKey: process.env.METERHOLD_SHARED_KEY, // or fetchImpl: createSigV4Fetch(...) from @meterhold/aws
  onUnavailable: "fail-closed",
});

// 1) Single-call reserve + automatic salvage
await gate.withCap(
  {
    tenantId: "acme-corp",
    model: "claude-sonnet-4-5",
    maxTokens: 4096,
    runId: "ticket-42",
    runHardCapMicroUsd: 1_500_000,
    costCategory: "COGS",
    onLoopOrRunCap: "salvage-final-answer",
    stepFingerprint: hashStep({ toolName: "crm.upsert", canonicalArgs: { id: "1" } }),
  },
  async ({ approvedModel, disableTools }) => {
    const res = await callYourLlm(approvedModel, { disableTools });
    return { output: res.text, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
  },
);

// 2) Sub-millisecond multi-step RunTranche sub-leasing
await using tranche = await gate.openTranche({
  tenantId: "acme-corp",
  runId: "agent-run-42",
  runHardCapMicroUsd: 1_000_000,
  trancheMicroUsd: 250_000,
  costCategory: "COGS",
});

await tranche.withStep(
  { model: "gpt-5.2", estimatedInputTokens: 2_000, maxOutputTokens: 1_000, onLoopOrRunCap: "salvage-final-answer" },
  async ({ approvedModel, disableTools }) => {
    const res = await callYourLlm(approvedModel, { disableTools });
    return { output: res.text, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
  },
);

await tranche.holdAction({ action: "exa.search", estMicroUsd: 10_000 }, () => runExaSearch());
```

## Node.js Multi-Tenant Context (`@meterhold/sdk/node`) & Vercel AI SDK (`@meterhold/sdk/ai`)

Isolate concurrent requests with `AsyncLocalStorage` (isolated to `@meterhold/sdk/node` so root `@meterhold/sdk` and `@meterhold/sdk/ai` stay Edge-safe), compose automatically with `meterholdMiddleware`, and attach zero-dep OpenTelemetry span attributes:

```ts
import { meterholdMiddleware } from "@meterhold/sdk/ai";
import { withRequestContext } from "@meterhold/sdk/node";
import { recordReserveAttributes, recordSettlementAttributes } from "@meterhold/sdk";
import { wrapLanguageModel } from "ai";

// Ambient tenantId hydrates automatically from withRequestContext / createMeterHoldMiddleware
const model = wrapLanguageModel({
  model: yourLanguageModel,
  middleware: meterholdMiddleware(gate, {
    model: "claude-sonnet-4-5",
    onLoopOrRunCap: "salvage-final-answer",
  }),
});

export async function POST(request: Request) {
  return withRequestContext(
    request,
    {
      extractTenant: (req) => req.headers.get("x-authenticated-tenant") ?? undefined,
      parseBaggage: true, // rejects mismatched meterhold-tenant with HTTP 400
    },
    () => runAgentWithModel(model),
  );
}
```

> Use `recordReserveAttributes(span, reserveRes)` and `recordSettlementAttributes(span, receipt)` on any duck-typed OTel span (`setAttributes` / `setAttribute`) with zero `@opentelemetry/api` dependency.

## Documentation

- [MeterHold Overview & Quick Start](https://github.com/meterhold/meterhold#readme)
- [`RunTranche` Sub-Leasing & DynamoDB Streams Guide](https://github.com/meterhold/meterhold/blob/main/docs/guides/run-tranche-and-streams.md)
- [Troubleshooting & Failure Modes](https://github.com/meterhold/meterhold/blob/main/docs/guides/troubleshooting.md)
- [Changelog](https://github.com/meterhold/meterhold/blob/main/CHANGELOG.md)

## License and trademarks

The source code in this package is released under the [MIT License](https://github.com/meterhold/meterhold/blob/main/LICENSE) and is provided **"AS IS", WITHOUT WARRANTY OF ANY KIND**.

© 2026 Composite Logic LLC. MeterHold™ is a trademark of Composite Logic LLC. The MIT License covers the software source code only. See [TRADEMARK.md](https://github.com/meterhold/meterhold/blob/main/TRADEMARK.md).
