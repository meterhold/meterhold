# `RunTranche` Sub-Leasing, Salvage & DynamoDB Streams Guide

A 15-step agent workflow making individual `POST /v1/reserve` + `POST /v1/settle` calls performs **30 DynamoDB transactions** (`~570 ms` cumulative control-plane latency at `19 ms` p50). `RunTranche` amortizes those steps into **1–2 checkpointed block holds** (`kind: "action"`, `actionName: "meterhold.tranche"`) with **`~0.005 ms` in-memory sub-leases**—with **zero DynamoDB schema changes**.

## 1. How `RunTranche` Works

```mermaid
stateDiagram-v2
    [*] --> OpenBlock: POST /v1/reserve (kind=action, meterhold.tranche)
    OpenBlock --> SubLease: withStep / holdAction / wrap_* (~0.005ms local)
    SubLease --> OpenBlock: settle sub-lease locally
    OpenBlock --> Checkpoint: burn >= 50% OR age >= 60% TTL
    Checkpoint --> OpenBlock: POST /v1/settle + refill (age-flush exempt from maxRefills)
    SubLease --> Salvage: LOOP_DETECTED or RUN_BUDGET_EXCEEDED
    Salvage --> Close: single-shot fallback (tools stripped, <=512 tokens)
    OpenBlock --> Close: tranche.close() / exit context
    Close --> [*]: POST /v1/settle + meterhold.tranche.v1 receiptSummary
```

## 2. Sizing `trancheMicroUsd`, `runHardCapMicroUsd` & `maxRefills`

| Parameter (TS / Python) | Default | Guidance |
| :--- | :--- | :--- |
| `runHardCapMicroUsd` / `run_hard_cap_micro_usd` | *(Required)* | Hard ceiling for the entire agent run (e.g., `1_000_000` = `\$1.00`). |
| `trancheMicroUsd` / `tranche_micro_usd` | `min(runHardCapMicroUsd, 250_000)` | Block hold size per DynamoDB reserve. Smaller blocks limit worst-case unbilled exposure on process crash; larger blocks reduce DynamoDB round trips. Sweet spot: `20–35%` of `runHardCapMicroUsd`. |
| `maxRefills` / `max_refills` / `MaxRefills` | `8` | Caps net-new spend refills. **Age-triggered replacement blocks** (flushing at `>= 60%` TTL to refund unused headroom before `GSI1` expiry) are **exempt** from `maxRefills`. |
| `leaseTtlSeconds` / `lease_ttl_seconds` | `300` | `60..900s`. Must exceed the longest single LLM/tool step duration. |
| `maxUnflushedMicroUsd` / `max_unflushed_micro_usd` | `ceil(0.5 * trancheMicroUsd)` | Opportunistic burn checkpoint threshold. |

- **Block-shrink on tight monthly cap:** If a tenant's remaining monthly headroom is smaller than `trancheMicroUsd`, `RunTranche` automatically retries with a smaller shrunk block (or switches to fast-tier fallback if `tenantStatus === "THROTTLED"`).
- **Concurrency safety:** TypeScript (`Promise` queue), Python (`threading.Lock` on `RunTranche`, `asyncio.Lock` on `AsyncRunTranche`), and .NET (`SemaphoreSlim(1, 1)` on `RunTranche`) serialize block reserves/checkpoints/refills behind a single-flight lock while **releasing the lock during upstream LLM/tool I/O** so `Promise.all` / `asyncio.gather` / `Task.WhenAll` run in parallel without over-reserving.
- **Opportunistic vs. strict durability:** Mid-run opportunistic checkpoints swallow transient `MeterHoldUnavailableError` (`503` / timeout) so completed LLM/tool outputs are never discarded (leaving `block.settled = false` for retry), while explicit `tranche.checkpoint()` and `tranche.close()` / `aclose()` stay strict and idempotently retryable per block reservation ID.

## 3. TypeScript, Python & .NET Examples

### TypeScript (`@meterhold/sdk`)

```ts
import { MeterHoldClient, hashStep } from "@meterhold/sdk";

const gate = new MeterHoldClient({ endpoint: process.env.METERHOLD_ENDPOINT! });

await using tranche = await gate.openTranche({
  tenantId: "acme-corp",
  runId: "agent-run-42",
  rootRunId: "workflow-9",          // optional hierarchical workflow envelope
  maxRootRunMicroUsd: 5_000_000,
  runHardCapMicroUsd: 1_000_000,
  trancheMicroUsd: 250_000,
  costCategory: "COGS",
});

const step = await tranche.withStep(
  {
    model: "claude-sonnet-4-5",
    estimatedInputTokens: 2_000,
    maxOutputTokens: 1_000,
    stepFingerprint: hashStep({ toolName: "crm.upsert", canonicalArgs: { id: "1" } }),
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

You can also pass `tranche.asTransport()` into `new MeterHoldClient({ transport: tranche.asTransport() })` to back `@meterhold/sdk/ai` (`meterholdMiddleware`) transparently with a single `RunTranche`.

### Python (`meterhold`)

```python
with gate.tranche(
    tenant_id="acme-corp",
    run_id="agent-run-42",
    run_hard_cap_micro_usd=1_000_000,
    tranche_micro_usd=250_000,
    cost_category="COGS",
) as tranche:
    oai = wrap_openai(openai_client, tranche)
    anth = wrap_anthropic(anthropic_client, tranche)

    draft = oai.chat.completions.create(
        model="gpt-5.2",
        messages=[{"role": "user", "content": "Draft renewal summary"}],
    )
    reviewed = anth.messages.create(
        model="claude-sonnet-4-5",
        max_tokens=1024,
        messages=[{"role": "user", "content": draft.choices[0].message.content}],
    )
    tranche.hold_action({"action": "exa.search", "est_micro_usd": 10_000}, run_exa_search)
```

### .NET 8 & .NET 10 (`MeterHold.Sdk`)

```csharp
await using var tranche = gate.OpenTranche(new TrancheOptions
{
    TenantId = "acme-corp",
    RunId = "agent-run-42",
    RootRunId = "workflow-9",         // optional hierarchical workflow envelope
    MaxRootRunMicroUsd = 5_000_000,
    RunHardCapMicroUsd = 1_000_000,
    TrancheMicroUsd = 250_000,
    CostCategory = CostCategory.Cogs,
});

var step = await tranche.WithStepAsync(
    new TrancheStepRequest
    {
        Model = "claude-sonnet-4-5",
        EstimatedInputTokens = 2_000,
        MaxOutputTokens = 1_000,
        StepFingerprint = StepHasher.HashStep("crm.upsert", """{"id":"1"}"""),
        OnLoopOrRunCap = LoopPolicy.SalvageFinalAnswer,
    },
    async (view, ct) =>
    {
        var reply = await CallYourLlmAsync(view.ApprovedModel, disableTools: view.DisableTools, ct);
        return new CapResult<string>(reply.Text, new Usage
        {
            InputTokens = reply.InputTokens,
            OutputTokens = reply.OutputTokens,
        });
    });

await tranche.HoldActionAsync(
    new TrancheHoldActionRequest { Action = "exa.search", EstMicroUsd = 10_000 },
    ct => RunExaSearchAsync(ct));

await tranche.CloseAsync();
```

You can also pass `tranche.AsTransport()` into `new MeterHoldClient(new MeterHoldClientOptions { Transport = tranche.AsTransport() })` to back `MeterHoldChatClient` (`Microsoft.Extensions.AI`) transparently with a single `RunTranche` (see [examples/dotnet-tranche-demo/Program.cs](../../examples/dotnet-tranche-demo/Program.cs)).

## 4. Consuming `meterhold.tranche.v1` `receiptSummary` from DynamoDB Streams

Enable DynamoDB Streams in Terraform (`enable_ledger_stream = true`, exporting `table_stream_arn`) to feed Stripe Billing Meters, ClickHouse, or Snowflake out-of-band.

When `tranche.close()` settles the final block, MeterHold persists a compact JSON `receiptSummary` (`<= 4,096` UTF-8 bytes) on the immutable `TENANT#{tenantId}#LEDGER#{YYYY-MM}` item:

```json
{
  "kind": "meterhold.tranche.v1",
  "stepsCompleted": 7,
  "downgradedSteps": 2,
  "salvaged": false,
  "models": {
    "gpt-5.2": { "calls": 3, "inputTokens": 6400, "outputTokens": 1250, "microUsd": 34500 },
    "claude-haiku-4-5": { "calls": 2, "inputTokens": 4100, "outputTokens": 820, "microUsd": 8200 },
    "action:exa.search": { "calls": 2, "inputTokens": 0, "outputTokens": 0, "microUsd": 20000 }
  }
}
```

Filter stream events where `eventName === "INSERT"` and `PK` contains `#LEDGER#`, and skip `costCategory === "R_AND_D" || costCategory === "EVAL"` before emitting billable customer usage to Stripe Billing Meters (see runnable example in [examples/stripe-stream-consumer.mjs](../../examples/stripe-stream-consumer.mjs)).
