# .NET 8 & .NET 10 LTS SDK, `Microsoft.Extensions.AI` Middleware & ASP.NET Core Guide

The `MeterHold.Sdk` NuGet package ships a **zero-third-party-dependency, Native AOT & full IL-trim verified core** targeting `net8.0;net10.0` (active LTS releases; `.NET 9` apps resolve the `net8.0` asset automatically). It pairs with the optional `MeterHold.Sdk.Extensions.AI` bridge for 1-line `Microsoft.Extensions.AI` (`IChatClient` / `DelegatingChatClient`) governance, fail-fast `ValidateOnStart()` DI, Keyed DI, and `[LoggerMessage]` zero-allocation logging.

---

## 1. Installation & Two-Package Architecture

```bash
# Core SDK: ZERO third-party NuGet dependencies (Lambda AOT, Workers, Semantic Kernel, raw HttpClient)
dotnet add package MeterHold.Sdk

# Optional Microsoft.Extensions.AI (IChatClient) + ASP.NET Core DI + IHttpClientFactory bridge
dotnet add package MeterHold.Sdk.Extensions.AI
```

| Package | NuGet Dependencies | Key Primitives |
| :--- | :--- | :--- |
| **`MeterHold.Sdk`** | **None (`0` dependencies)** | `MeterHoldClient`, `ReservationLease` (`IAsyncDisposable`), `WithCapAsync` + `SalvageHelper`, `HoldActionAsync`, `StreamWrapper.WrapAsync<T>`, `RunTranche` + `AsTransport()`, `MicroUsd`, `TranchePricing` (`Int128`), `StepHasher`, `MeterHoldContext` (`AsyncLocal`), `MeterHoldContextResolver`, `MeterHoldBaggage`, `MeterHoldBaggageHandler`, `AwsSigV4Signer`, `MeterHoldTelemetry` (`ActivitySource` + `Meter`) |
| **`MeterHold.Sdk.Extensions.AI`** | `MeterHold.Sdk`, `Microsoft.Extensions.AI`, `Microsoft.Extensions.Http`, `Microsoft.Extensions.Options` | `MeterHoldChatClient` (`DelegatingChatClient`), `AddMeterHold`, `AddKeyedMeterHold`, `MeterHoldClientOptionsValidator` (`ValidateOnStart()`), `.UseMeterHold()`, `.WithMeterHold(...)`, `[LoggerMessage]` |

---

## 2. AWS Compute & Pure-BCL SigV4 Auth Matrix

When `EnableAwsSigV4 = true`, `HttpMeterHoldTransport` auto-infers the target service (`lambda` for `*.lambda-url.<region>.on.aws`, `execute-api` for API Gateway) and AWS region from `Endpoint`, computes lowercase UTF-8 `x-amz-content-sha256` digests using zero-allocation `SHA256.HashData` / `HMACSHA256.HashData`, and resolves credentials through `AwsCredentialsChain`:

| Runtime Environment | Credential Source Used | Extra NuGet Needed? | Required Caller IAM Action(s) |
| :--- | :--- | :--- | :--- |
| **AWS Lambda (.NET 8/10 or Native AOT)** | `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN` | **No** | `lambda:InvokeFunctionUrl` + `lambda:InvokeFunction` (or `execute-api:Invoke`) |
| **AWS ECS Fargate / EKS Pod Identity** | `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` / allowlisted `FULL_URI` (cached with `Volatile` immutable snapshot until `Expiration - 60s`) | **No** | Same as above |
| **EC2 (IMDSv2), EKS IRSA, Local AWS SSO** | Custom `IAwsCredentialsProvider` bridging `AWSSDK.Core` (`FallbackCredentialsFactory`) | Only if your app already uses `AWSSDK.Core` | Same as above |
| **Local dev (`meterhold dev`) or shared-key mode** | `ApiKey = "..."` (`EnableAwsSigV4 = false`) | **No** | None |

> **Security hardening:** `ContainerAwsCredentialsProvider` enforces a strict SSRF host/scheme allowlist (`169.254.170.2`, `169.254.170.23`, `localhost`, `127.0.0.1`, `[::1]`), sets `AllowAutoRedirect = false` so a `3xx` redirect cannot bypass host allowlisting, rejects embedded userinfo (`@`) and CR/LF characters, and propagates explicit caller `CancellationToken` cancellations cleanly without converting them into `UnavailablePolicy` fail-open decisions.

### Bridging `AWSSDK.Core` for EC2 IMDSv2 / EKS IRSA / Local SSO (5 Lines)

Because `MeterHold.Sdk` intentionally avoids taking a hard dependency on `AWSSDK.Core`, apps that already reference `AWSSDK.Core` can plug in full AWS credential chain support in 5 lines:

```csharp
using Amazon.Runtime;
using MeterHold.Sdk;

public sealed class AwsSdkCredentialsAdapter(AWSCredentials inner) : IAwsCredentialsProvider
{
    public async ValueTask<AwsCredentials> GetCredentialsAsync(CancellationToken ct = default)
    {
        var c = await inner.GetCredentialsAsync().ConfigureAwait(false);
        return new AwsCredentials(c.AccessKey, c.SecretKey, string.IsNullOrEmpty(c.Token) ? null : c.Token);
    }
}

// Registration:
builder.Services.AddMeterHold(o =>
{
    o.Endpoint = "https://abc123.lambda-url.us-east-1.on.aws";
    o.EnableAwsSigV4 = true;
    o.AwsCredentialsProvider = new AwsSdkCredentialsAdapter(FallbackCredentialsFactory.GetCredentials());
});
```

---

## 3. Production Recipe: ASP.NET Core Minimal API + `IChatClient` + Anti-Spoofing Baggage + `RunTranche`

Never create a fresh `HttpClient` or AI provider client per request. Register `AddMeterHold` once with `ValidateOnStart()` (automatically configuring a `SocketsHttpHandler` with `PooledConnectionLifetime = 2 min` and `AllowAutoRedirect = false`), wrap your shared `IChatClient` via `.UseMeterHold()`, bind authenticated tenant context per request via `MeterHoldContextResolver`, and open a nested `RunTranche` for multi-step agent endpoints:

```csharp
using MeterHold.Sdk;
using MeterHold.Sdk.Extensions.AI;
using Microsoft.Extensions.AI;

var builder = WebApplication.CreateBuilder(args);

// 1. Fail-fast startup validation + DNS-rotating IHttpClientFactory + MeterHoldBaggageHandler
builder.Services.AddMeterHold(o =>
{
    o.Endpoint = builder.Configuration["MeterHold:Endpoint"];
    o.EnableAwsSigV4 = true;
    o.OnUnavailable = UnavailablePolicy.FailClosed;
});

// 2. Wrap ANY Microsoft.Extensions.AI IChatClient (OpenAI, Azure OpenAI, Anthropic, Bedrock)
builder.Services
    .AddChatClient(innerProviderChatClient)
    .UseMeterHold(new MeterHoldChatClientOptions
    {
        DefaultCostCategory = CostCategory.Cogs,
        DefaultLoopPolicy = LoopPolicy.SalvageFinalAnswer,
    });

// 3. Propagate W3C meterhold-* baggage automatically to trusted internal downstream microservices
builder.Services
    .AddHttpClient("DownstreamAgentService", c => c.BaseAddress = new Uri("https://agent-worker.internal"))
    .AddHttpMessageHandler<MeterHoldBaggageHandler>();

var app = builder.Build();

// 4. Anti-spoofing tenant context middleware (unauthenticated routes stay null; conflicting baggage -> HTTP 400)
app.Use(async (httpContext, next) =>
{
    var authenticatedTenantId = httpContext.User.FindFirst("tenant_id")?.Value;
    var rawBaggage = httpContext.Request.Headers["baggage"].ToString();

    MeterHoldContext? mhContext;
    try
    {
        mhContext = MeterHoldContextResolver.FromInboundRequest(
            authenticatedTenantId,
            rawBaggage,
            defaultCostCategory: CostCategory.Cogs);
    }
    catch (MeterHoldDeniedException ex) when (ex.StatusCode == 400)
    {
        httpContext.Response.StatusCode = StatusCodes.Status400BadRequest;
        await httpContext.Response.WriteAsJsonAsync(new { error = ex.Code, message = ex.Message });
        return;
    }

    using (mhContext is not null ? MeterHoldContext.Push(mhContext) : null)
    {
        await next();
    }
});

// Single-turn chat: inherits TenantId, CostCategory, RootRunId, and MaxRootRunMicroUsd automatically
app.MapPost("/chat", async (string prompt, IChatClient chatClient, CancellationToken ct) =>
{
    var response = await chatClient.GetResponseAsync(
        [new ChatMessage(ChatRole.User, prompt)],
        new ChatOptions { ModelId = "gpt-5.2", MaxOutputTokens = 1024 },
        ct);
    return Results.Ok(new { text = response.Text });
});

// Multi-step agent loop: amortize steps inside a local RunTranche bridged via AsTransport()
app.MapPost("/agent", async (string prompt, IChatClient innerChat, IMeterHoldClient gate, CancellationToken ct) =>
{
    var tenantId = MeterHoldContext.Current?.TenantId
        ?? throw new UnauthorizedAccessException("Missing authenticated tenant.");

    await using var tranche = gate.OpenTranche(new TrancheOptions
    {
        TenantId = tenantId,
        RunId = $"agent-{Guid.NewGuid():N}",
        RunHardCapMicroUsd = 1_000_000, // $1.00 hard cap
        TrancheMicroUsd = 250_000,      // $0.25 coarse server block
        CostCategory = CostCategory.Cogs,
    });

    using var trancheGate = new MeterHoldClient(new MeterHoldClientOptions { Transport = tranche.AsTransport() });
    using var agentChat = new ChatClientBuilder(innerChat)
        .UseMeterHold(trancheGate, new MeterHoldChatClientOptions
        {
            DefaultLoopPolicy = LoopPolicy.SalvageFinalAnswer,
        })
        .Build();

    var answer = await agentChat.GetResponseAsync(
        [new ChatMessage(ChatRole.User, prompt)],
        new ChatOptions { ModelId = "gpt-5.2", MaxOutputTokens = 1024 },
        ct);

    await tranche.CloseAsync(ct);
    return Results.Ok(new { text = answer.Text });
});

app.Run();
```

### Multi-Endpoint / Multi-Environment Keyed DI (`.NET 8+`)

When an application talks to both an **enforce** MeterHold deployment and a **shadow** deployment, register isolated keyed clients:

```csharp
builder.Services.AddKeyedMeterHold("prod", o =>
{
    o.Endpoint = "https://prod.lambda-url.us-east-1.on.aws";
    o.EnableAwsSigV4 = true;
    o.OnUnavailable = UnavailablePolicy.FailClosed;
});

builder.Services.AddKeyedMeterHold("eval-shadow", o =>
{
    o.Endpoint = "https://shadow.lambda-url.us-east-1.on.aws";
    o.EnableAwsSigV4 = true;
    o.OnUnavailable = UnavailablePolicy.FailOpen;
});

builder.Services.AddKeyedChatClient("prod-chat", innerProdClient).UseMeterHold("prod");
```

---

## 4. Provider Wiring Recipes (`Microsoft.Extensions.AI`)

Because `MeterHoldChatClient` extends `DelegatingChatClient`, one middleware covers every major `.NET` AI provider:

| Provider | Official `.NET` Adapter | One-Line Pipeline Wiring |
| :--- | :--- | :--- |
| **Azure OpenAI** | `Azure.AI.OpenAI` + `Microsoft.Extensions.AI.OpenAI` | `azureClient.GetChatClient("gpt-5.2").AsIChatClient().AsBuilder().UseMeterHold(gate).Build()` |
| **OpenAI** | `OpenAI` + `Microsoft.Extensions.AI.OpenAI` | `openAiClient.GetChatClient("gpt-5.2").AsIChatClient().AsBuilder().UseMeterHold(gate).Build()` |
| **AWS Bedrock** | `AWSSDK.BedrockRuntime` + `AWSSDK.Extensions.Bedrock.MEAI` | `bedrockClient.AsIChatClient("us.anthropic.claude-sonnet-4-5-20250929-v1:0").AsBuilder().UseMeterHold(gate).Build()` |
| **Ollama / Local** | `OllamaSharp` / `Microsoft.Extensions.AI.Ollama` | `ollamaChatClient.AsBuilder().UseMeterHold(gate).Build()` |

### `UsageDetails` Token Accounting & Zero Double-Billing Contract

Per the `Microsoft.Extensions.AI.Abstractions` `UsageDetails` contract:
- `CachedInputTokenCount` (and OpenAI `cached_tokens`) is **inclusive** inside `InputTokenCount`.
- `ReasoningTokenCount` (and OpenAI `reasoning_tokens`) is **inclusive** inside `OutputTokenCount`.

MeterHold's pricing engine (`TranchePricing` and server `estimator.ts`) prices all 5 buckets **additively** (`Input + Output + CacheRead + CacheWrite + Reasoning`) and computes `TotalContextInputTokens = Input + CacheRead + CacheWrite`.

`MeterHoldChatClient` automatically normalizes these semantics before calling `/v1/settle`:
- Example: `InputTokenCount = 400`, `CachedInputTokenCount = 100`, `OutputTokenCount = 120`, `ReasoningTokenCount = 25` settles as `inputTokens = 300`, `cacheReadTokens = 100`, `outputTokens = 95`, `reasoningTokens = 25` (exact total, **never double-billed**, and never falsely crossing a `200,000`-token long-context cliff!).
- Provider-exclusive Anthropic `cache_read_input_tokens` (when `CachedInputTokenCount` is `null`) is forwarded without subtracting from `InputTokenCount`.

### Streaming Early-Break & Cancellation Safety

When a consumer exits `await foreach` early via `break`, disconnects an HTTP response stream, or cancels a `CancellationToken`:
- `StreamWrapper.WrapAsync<T>` and `MeterHoldChatClient.GetStreamingResponseAsync` execute settlement inside `finally` with a **fresh bounded cleanup `CancellationTokenSource` (5s)** rather than the already-canceled caller token.
- If `>= 1` chunk was yielded, partial usage (`EstimatedInputTokens` + `max(1, ceil(chars / 4))`, merged with any `UsageContent` already observed) settles as `COMPLETED` so holds are never leaked or downgraded to `$0`.
- If `0` chunks were yielded (e.g., upstream threw before first token or token was pre-canceled), the hold cancels cleanly (`outcome: "CANCELLED"`, `0` micro-USD).

---

## 5. OpenTelemetry Traces, FinOps Metrics & `[LoggerMessage]`

`MeterHold.Sdk` instruments spans and metrics natively via the `.NET` BCL (`System.Diagnostics.ActivitySource` and `System.Diagnostics.Metrics.Meter`) with **zero OpenTelemetry NuGet dependencies**:

```csharp
builder.Services.AddOpenTelemetry()
    .WithTracing(tracing => tracing
        .AddSource(MeterHoldTelemetry.ActivitySourceName)) // "MeterHold.Sdk"
    .WithMetrics(metrics => metrics
        .AddMeter(MeterHoldTelemetry.MeterName));          // "MeterHold.Sdk"
```

### Emitted Canonical Span Attributes (`meterhold.reserve` & `meterhold.settle`)
`meterhold.reservation_id`, `meterhold.requested_model`, `meterhold.approved_model`, `meterhold.downgraded`, `meterhold.est_micro_usd`, `meterhold.actual_micro_usd`, `meterhold.prevented_micro_usd`, `meterhold.tenant_id`, `meterhold.cost_category`, `meterhold.shadow_mode`, `meterhold.shadow_decision`, `meterhold.shadow_reason`, `meterhold.suggested_model`, `meterhold.settled_after_expiry`.

### Emitted FinOps Metrics (`Meter("MeterHold.Sdk")`)

| Instrument | Type | Unit | Tags |
| :--- | :--- | :--- | :--- |
| `meterhold.reservations` | `Counter<long>` | `{reservation}` | `decision`, `downgraded`, `shadow_mode` |
| `meterhold.spend.micro_usd` | `Counter<long>` | `micro_usd` | `cost_category`, `model` |
| `meterhold.prevented.micro_usd` | `Counter<long>` | `micro_usd` | `reason` |
| `meterhold.reserve.duration` | `Histogram<double>` | `ms` | `decision`, `downgraded`, `shadow_mode` |

---

## 6. Native AOT, IL Trimming & Idempotency-Aware Retries

- **Zero runtime reflection:** Every wire DTO is registered on `[JsonSerializable]` `MeterHoldJsonContext`, every regex uses `[GeneratedRegex]`, and logging uses compile-time `[LoggerMessage]`.
- **Verified in CI on every PR:** `.github/workflows/ci.yml` (`dotnet-sdk`) compiles and runs `dotnet publish -c Release -r linux-x64 --self-contained true -p:PublishTrimmed=true -p:TrimMode=full -p:TreatWarningsAsErrors=true` against `MeterHold.PolyglotHarness` to prove zero `IL2xxx`/`IL3xxx` trim or AOT warnings.
- **Strict Idempotency-Aware Single Retry:** `HttpMeterHoldTransport` retries at most **once** (honoring `Retry-After` clamped to `MaxRetryDelay`) on HTTP `502`/`503`/`504` or transient `HttpRequestException` **strictly** for idempotent endpoints:
  - `POST /v1/settle` (idempotent by `reservationId`)
  - `GET /v1/tenants/{tenantId}/status` (read-only)
  - `POST /v1/reserve` **only when `IdempotencyKey` is explicitly set** — unkeyed `POST /v1/reserve` calls are **never** retried so a transient gateway hiccup can never double-hold tenant budget.
- **Try it locally in 10 seconds:** See the CI-compiled runnable walkthrough in [examples/dotnet-tranche-demo/Program.cs](../../examples/dotnet-tranche-demo/Program.cs).
