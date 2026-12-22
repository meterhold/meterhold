# @meterhold/sdk

Zero-dependency (`"dependencies": {}`), browser- and edge-isolate-safe TypeScript SDK for MeterHold pre-execution LLM and paid-tool budget holds, single-flight `RunTranche` sub-leasing, streaming settlement (`wrapStream`), W3C `baggage`, RFC 8785 `hashStep`, and Vercel AI SDK middleware (`@meterhold/sdk/ai`).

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

## Vercel AI SDK Middleware

```ts
import { meterholdMiddleware } from "@meterhold/sdk/ai";
import { wrapLanguageModel } from "ai";

const model = wrapLanguageModel({
  model: yourLanguageModel,
  middleware: meterholdMiddleware(gate, {
    tenantId: "acme-corp",
    model: "claude-sonnet-4-5",
    onLoopOrRunCap: "salvage-final-answer",
  }),
});
```

## Documentation

- [MeterHold Overview & Quick Start](https://github.com/meterhold/meterhold#readme)
- [`RunTranche` Sub-Leasing & DynamoDB Streams Guide](https://github.com/meterhold/meterhold/blob/main/docs/guides/run-tranche-and-streams.md)
- [Troubleshooting & Failure Modes](https://github.com/meterhold/meterhold/blob/main/docs/guides/troubleshooting.md)
- [Changelog](https://github.com/meterhold/meterhold/blob/main/CHANGELOG.md)

## License and trademarks

The source code in this package is released under the [MIT License](https://github.com/meterhold/meterhold/blob/main/LICENSE) and is provided **"AS IS", WITHOUT WARRANTY OF ANY KIND**.

© 2026 Composite Logic LLC. MeterHold™ is a trademark of Composite Logic LLC. The MIT License covers the software source code only. See [TRADEMARK.md](https://github.com/meterhold/meterhold/blob/main/TRADEMARK.md).
