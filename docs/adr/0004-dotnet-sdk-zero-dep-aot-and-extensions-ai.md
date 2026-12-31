# ADR-0004: Zero-Dependency .NET 8 / .NET 10 LTS SDK, Native AOT Source Generation & `Microsoft.Extensions.AI` Middleware

- **Status:** Accepted
- **Date:** 2026-12-30
- **Owner:** Joshua Karr (Composite Logic LLC)
- **Related ADRs:** [ADR-0001](./0001-in-vpc-two-phase-dynamodb-ledger-and-zero-proxy-custody.md) · [ADR-0002](./0002-polyglot-monorepo-python-sdk-and-checkpointed-run-tranche.md)

---

## Context

Enterprise B2B SaaS, FinTech, healthcare, and cloud backend teams heavily run C# / `.NET` across ASP.NET Core, Worker Services, ECS Fargate, EKS, and Native AOT AWS Lambdas. Following `v0.6.0` (TypeScript + Python polyglot parity), bringing `.NET` to first-class status required solving four engineering constraints without introducing dependency bloat or cross-SDK drift:

1. **Zero-Dependency Core & AOT/Trimming Readiness:** Enterprise `.NET` services suffer acutely from transitive NuGet diamond conflicts (for example pulling legacy `Newtonsoft.Json` or mismatched `AWSSDK.Core` / `OpenTelemetry` versions), and serverless `.NET` Lambdas rely on Native AOT and IL trimming for sub-100ms cold starts.
2. **Exact Financial & Cryptographic Parity Across 3 Languages:** Model rate cards, `Int128` ceiling pricing, RFC 8785 / UTF-16 `StepHasher` SHA-256 digests, W3C `baggage`, `RunTranche` loop detection, `meterhold.tranche.v1` receipts, and AWS SigV4 signing must match TypeScript and Python bit-for-bit.
3. **Unified AI Provider Interception Without 5 Vendor Packages:** Maintaining separate provider wrappers for OpenAI, Azure OpenAI, Anthropic, AWS Bedrock, and Ollama fragments maintenance, whereas Microsoft's `Microsoft.Extensions.AI` (`IChatClient` / `DelegatingChatClient`) has converged the `.NET` ecosystem onto a single middleware abstraction.
4. **Inclusive vs. Additive Token Billing Semantics:** `Microsoft.Extensions.AI` `UsageDetails` defines `CachedInputTokenCount` and `ReasoningTokenCount` as *inclusive subsets* of `InputTokenCount` and `OutputTokenCount`, whereas MeterHold prices all 5 token buckets *additively*.

---

## Decisions

### 1. Target `net8.0;net10.0` (Active LTS Tracks Only) Inside the Polyglot Monorepo
- Place the `.NET` solution at `packages/dotnet/MeterHold.sln` inside `meterhold/meterhold` with Central Package Management (`Directory.Packages.props`), strict compiler enforcement (`<Nullable>enable</Nullable>`, `<TreatWarningsAsErrors>true</TreatWarningsAsErrors>`, `<AnalysisMode>Recommended</AnalysisMode>`, `<GenerateDocumentationFile>true</GenerateDocumentationFile>`), and lockstep `<Version>` verified by `scripts/check-docs.mjs`.
- Target **`net8.0;net10.0`** (the two Microsoft-supported LTS releases as of December 2026, after `.NET 9` STS reached EOL in November 2026). Applications still running `.NET 9` resolve the `net8.0` NuGet asset cleanly.
- Extend `scripts/sync-rate-cards.mjs` with `renderCSharp()` generating `DefaultRateCard.Generated.cs` backed by `FrozenDictionary<string, RateCardEntry>` (enforced via `--check` in CI), and extend `scripts/test-polyglot-contract.mjs` (`REQUIRE_DOTNET=1` in CI) to execute **TypeScript + Python + .NET** against the same live `meterhold dev` enforce and shadow servers.

### 2. Split Core (`MeterHold.Sdk`, 0 Dependencies) from Framework Adapter (`MeterHold.Sdk.Extensions.AI`)
- **`MeterHold.Sdk` (`0` third-party NuGet dependencies — verified in `PackageMetadataGuardTests` and CI `.nupkg` `.nuspec` inspection):**
  - **Value Objects & Overflow-Safe Math:** `readonly record struct MicroUsd` and `TranchePricing.CeilMicroUsd` using `.NET 8+` `Int128` intermediate math + `checked` / saturating accumulators so high-volume token billing (`> 10M` tokens × `\$75/1M`) never overflows `Int64` and matches TypeScript `BigInt` ceiling math to the exact micro-USD.
  - **100% AOT & Trim-Safe Serialization:** All wire models serialize through compile-time `[JsonSerializable]` `MeterHoldJsonContext` (zero reflection). CI runs a full IL Linker trim publish (`-p:PublishTrimmed=true -p:TrimMode=full -p:TreatWarningsAsErrors=true`) on `MeterHold.PolyglotHarness` to prove zero `IL2xxx`/`IL3xxx` warnings.
  - **Pure-BCL AWS SigV4 & Container Credentials:** `AwsSigV4Signer` uses `SHA256.HashData` and `HMACSHA256.HashData` (zero `SHA256`/`HMACSHA256` heap allocations), auto-infers API Gateway and Lambda Function URL targets, supports static env credentials + ECS/Fargate/EKS Pod Identity (`ContainerAwsCredentialsProvider` with strict SSRF host allowlist, `AllowAutoRedirect = false`, CR/LF injection guards, and `Volatile` immutable cache snapshots), plus a 1-method `IAwsCredentialsProvider` port for custom `AWSSDK.Core` bridges.
  - **Zero-Dependency Observability:** Built-in `ActivitySource("MeterHold.Sdk")` (exact `meterhold.*` span attributes matching `otel.ts`) and `Meter("MeterHold.Sdk")` counters & latency histograms.
  - **Safe Async Lifecycle & Concurrency:** `ReservationLease` (`IAsyncDisposable`) cancels unsettled holds using a fresh bounded timeout token (`CancellationToken.None` + 5s CTS) so canceled caller tokens never strand open holds. `RunTranche` serializes state transitions with `SemaphoreSlim(1, 1)` (intentionally leaving `SemaphoreSlim` undisposed in `DisposeAsync` because `AvailableWaitHandle` is never accessed, preventing `ObjectDisposedException` races with concurrent or in-flight steps) and exposes `AsTransport()` (`IMeterHoldTransport`) so any `MeterHoldClient` or `IChatClient` transparently amortizes through a local tranche.
  - **Idempotency-Aware Single Retry:** `HttpMeterHoldTransport` configures `SocketsHttpHandler { PooledConnectionLifetime = 2 min, AllowAutoRedirect = false }` and retries at most once (honoring `Retry-After`) strictly on idempotent endpoints (`settle`, `status`, and `reserve` with an explicit `IdempotencyKey` — never retrying unkeyed reserves).
- **`MeterHold.Sdk.Extensions.AI`:**
  - `MeterHoldChatClient : DelegatingChatClient` wraps any `IChatClient` (Azure OpenAI, OpenAI, Anthropic, AWS Bedrock, Ollama) without mutating caller `ChatOptions`, reuses `StreamWrapper.WrapAsync<T>` for leak-free streaming settlement, clears both `Tools` and `ToolMode` on single-turn salvage, and subtracts inclusive `CachedInputTokenCount` / `ReasoningTokenCount` from `InputTokenCount` / `OutputTokenCount` before settling so MeterHold's additive 5-bucket pricing never double-bills.
  - `AddMeterHold` / `AddKeyedMeterHold` register `IValidateOptions<MeterHoldClientOptions>` with `.ValidateOnStart()` (fail-fast host boot), DNS-rotating `IHttpClientFactory` handlers with `AllowAutoRedirect = false`, `MeterHoldBaggageHandler`, and compile-time `[LoggerMessage]` logging.

---

## Alternatives Considered

- **Backporting to `.NET Standard 2.0` / `.NET Framework 4.8`:** Rejected because it forfeits `Int128`, `FrozenDictionary`, `TimeProvider`, `SHA256.HashData`, `[GeneratedRegex]`, Native AOT `System.Text.Json` source generation, and `Microsoft.Extensions.AI` (which targets `.NET 8+`).
- **Taking Hard Dependencies on `AWSSDK.Core`, `OpenTelemetry`, or `Polly` in `MeterHold.Sdk`:** Rejected because pure BCL primitives cover 100% of required SigV4 signing, span/metric emission, and bounded single-retry behavior with zero transitive dependency footprint and zero diamond conflicts.
- **Shipping 5 Separate Provider Wrapper Packages (`MeterHold.OpenAI`, `MeterHold.AzureOpenAI`, `MeterHold.Bedrock`, etc.):** Rejected in favor of `Microsoft.Extensions.AI.DelegatingChatClient`, which unifies all major `.NET` AI SDKs behind one standard Liskov-substitutable middleware.
- **Disposing `SemaphoreSlim` in `RunTranche.DisposeAsync` / `ContainerAwsCredentialsProvider.Dispose`:** Rejected because calling `Dispose()` while an in-flight step or concurrent `CloseAsync` awaits or releases the lock causes `ObjectDisposedException` and leaks open holds; when `AvailableWaitHandle` is never accessed, `SemaphoreSlim` holds zero OS kernel handles.

---

## Consequences

- **Positive:** Enterprise `.NET 8/10` teams get a zero-bloat, AOT-verified SDK with full IntelliSense XML docs, `ValidateOnStart()` DI, 1-line `IChatClient` middleware, and live 3-way wire parity verified on every commit in GitHub Actions.
- **Trade-off:** Callers running on EC2 IMDSv2, EKS IRSA, or local AWS SSO (outside Lambda/ECS/EKS Pod Identity) must provide a 5-line `IAwsCredentialsProvider` adapter bridging `AWSSDK.Core` (documented in [docs/guides/dotnet-sdk.md](../guides/dotnet-sdk.md)), keeping `MeterHold.Sdk` strictly dependency-free for all other environments.
