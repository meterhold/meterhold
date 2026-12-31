# MeterHold.Sdk (.NET 8 & .NET 10 LTS)

Zero-dependency, Native AOT-safe .NET SDK for [MeterHold](https://github.com/meterhold/meterhold) — per-tenant integer micro-USD budget holds, automatic flagship-to-fast model tier-down, 3-turn loop salvage, sub-millisecond `RunTranche` local amortization, W3C `baggage` propagation, built-in OpenTelemetry traces & metrics, and pure-BCL AWS SigV4 signing.

## Packages

| Package | Dependencies | Use Case |
| :--- | :--- | :--- |
| **`MeterHold.Sdk`** | **Zero third-party NuGet dependencies** (`net8.0;net10.0`, Native AOT & trim-safe) | Direct holds (`ReserveAsync`/`SettleAsync`/`GetStatusAsync`), `ReservationLease`, `WithCapAsync`, `HoldActionAsync`, `StreamWrapper`, `RunTranche`, W3C `MeterHoldBaggage`, `MeterHoldBaggageHandler`, `ActivitySource` + `Meter`, pure-BCL AWS SigV4 (static env + ECS/EKS container credentials) |
| **`MeterHold.Sdk.Extensions.AI`** | `MeterHold.Sdk` + `Microsoft.Extensions.AI` + `Microsoft.Extensions.Http` + `Microsoft.Extensions.Options` | `MeterHoldChatClient` (`DelegatingChatClient`), `AddMeterHold()` / `AddKeyedMeterHold()` with `ValidateOnStart()`, `.UseMeterHold()` pipeline middleware, and `[LoggerMessage]` logging |

## Install

```bash
dotnet add package MeterHold.Sdk
dotnet add package MeterHold.Sdk.Extensions.AI
```

## 1. ASP.NET Core DI + `Microsoft.Extensions.AI` (`IChatClient`)

Works transparently with OpenAI, Azure OpenAI, Anthropic, AWS Bedrock, and Ollama:

```csharp
using MeterHold.Sdk;
using MeterHold.Sdk.Extensions.AI;
using Microsoft.Extensions.AI;

builder.Services.AddMeterHold(options =>
{
    options.Endpoint = builder.Configuration["MeterHold:Endpoint"];
    options.EnableAwsSigV4 = true; // Auto-infers Lambda URL / API Gateway service & region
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

Bind authenticated tenant context per request with anti-spoofing W3C `baggage` validation:

```csharp
var ctx = MeterHoldContextResolver.FromInboundRequest(
    authenticatedTenantId: user.TenantId,
    baggageHeader: httpContext.Request.Headers["baggage"].ToString(),
    defaultCostCategory: CostCategory.Cogs);

using (ctx is not null ? MeterHoldContext.Push(ctx) : null)
{
    var response = await chatClient.GetResponseAsync(messages, new ChatOptions
    {
        ModelId = "gpt-5.2",
        MaxOutputTokens = 1024,
    });
}
```

## 2. Standalone Lease (`await using`) & Single-Turn Loop Salvage

```csharp
using var client = new MeterHoldClient(new MeterHoldClientOptions
{
    Endpoint = "https://abc123.lambda-url.us-east-1.on.aws",
    EnableAwsSigV4 = true,
});

var result = await client.WithCapAsync(
    new CapRequest
    {
        TenantId = "acme-corp",
        Model = "claude-sonnet-4-5",
        EstimatedInputTokens = 2_000,
        MaxOutputTokens = 1_024,
        RunId = "ticket-42",
        RunHardCapMicroUsd = 1_500_000,
        StepFingerprint = StepHasher.HashStep("crm.upsert", """{"id":42}""", "CONFLICT"),
        FallbackModel = "claude-haiku-4-5",
        OnLoopOrRunCap = LoopPolicy.SalvageFinalAnswer,
        CostCategory = CostCategory.Cogs,
    },
    async (view, ct) =>
    {
        var reply = await CallProviderAsync(view.ApprovedModel, disableTools: view.DisableTools, ct);
        return new CapResult<string>(reply.Text, new Usage
        {
            InputTokens = reply.InputTokens,
            OutputTokens = reply.OutputTokens,
            CacheReadTokens = reply.CacheReadTokens,
        });
    });
```

## 3. Sub-Millisecond `RunTranche` + `AsTransport()` Bridging

Amortize multi-step agent loops onto coarse server holds while enforcing local `Int128` ceiling pricing, `THROTTLED` model tier-down, 6-step loop detection (`IDENTICAL_RETRY` & `PING_PONG`), and `meterhold.tranche.v1` receipts:

```csharp
await using var tranche = client.OpenTranche(new TrancheOptions
{
    TenantId = "acme-corp",
    RunId = "agent-run-42",
    RunHardCapMicroUsd = 1_000_000,
    TrancheMicroUsd = 250_000,
    CostCategory = CostCategory.Cogs,
});

// Plug the local tranche straight into any MeterHoldClient / IChatClient pipeline!
using var trancheClient = new MeterHoldClient(new MeterHoldClientOptions
{
    Transport = tranche.AsTransport(),
});
```

## 4. Zero-Dependency OpenTelemetry Traces & Metrics

`MeterHold.Sdk` emits canonical `meterhold.*` span attributes and FinOps metrics via the built-in BCL (`ActivitySource` + `Meter`):

```csharp
builder.Services.AddOpenTelemetry()
    .WithTracing(t => t.AddSource(MeterHoldTelemetry.ActivitySourceName))
    .WithMetrics(m => m.AddMeter(MeterHoldTelemetry.MeterName));
```

## Documentation & Source

- [MeterHold Repository & Architecture](https://github.com/meterhold/meterhold)
- [RunTranche & Streaming Guide](https://github.com/meterhold/meterhold/blob/main/docs/guides/run-tranche-and-streams.md)
- [OpenAPI 3.1 Contract](https://github.com/meterhold/meterhold/blob/main/openapi.yaml)
- [MIT License](https://github.com/meterhold/meterhold/blob/main/LICENSE)
