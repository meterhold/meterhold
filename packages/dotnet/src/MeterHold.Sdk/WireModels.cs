using System.Collections.Generic;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace MeterHold.Sdk;

/// <summary>
/// Idempotency policy attached to a paid-action reservation.
/// </summary>
public sealed record IdempotencyOptions
{
    /// <summary>Deduplication scope: <c>"off"</c>, <c>"step"</c>, or <c>"run"</c>.</summary>
    public string? Mode { get; init; }

    /// <summary>Optional caller-supplied step key.</summary>
    public string? StepKey { get; init; }

    /// <summary>Lease TTL override in seconds.</summary>
    public int? LeaseTtlSeconds { get; init; }

    /// <summary>Receipt deduplication TTL in seconds.</summary>
    public int? ReceiptTtlSeconds { get; init; }
}

/// <summary>
/// Request body sent to <c>POST /v1/reserve</c>.
/// </summary>
public sealed record ReserveRequest
{
    /// <summary>Target tenant identifier (or omitted to inherit from active <see cref="MeterHoldContext"/>).</summary>
    public string? TenantId { get; init; }

    /// <summary>Requested LLM model identifier.</summary>
    public string? Model { get; init; }

    /// <summary>Maximum output tokens budgeted for the step.</summary>
    public long? MaxOutputTokens { get; init; }

    /// <summary>Alias for <see cref="MaxOutputTokens"/> accepted by the wire schema.</summary>
    public long? MaxTokens { get; init; }

    /// <summary>Estimated prompt input tokens.</summary>
    public long? EstimatedInputTokens { get; init; }

    /// <summary>Estimated cached prompt read tokens.</summary>
    public long? CacheReadTokens { get; init; }

    /// <summary>Estimated prompt cache creation tokens.</summary>
    public long? CacheWriteTokens { get; init; }

    /// <summary>Estimated reasoning tokens.</summary>
    public long? ReasoningTokens { get; init; }

    /// <summary>Explicit estimated hold amount in micro-USD.</summary>
    public long? EstMicroUsd { get; init; }

    /// <summary>Caller-supplied idempotency key for safe retries or salvage reservations.</summary>
    public string? IdempotencyKey { get; init; }

    /// <summary>Agent run identifier scoping per-run caps and loop detection.</summary>
    public string? RunId { get; init; }

    /// <summary>Hard micro-USD budget cap for <see cref="RunId"/>.</summary>
    public long? RunHardCapMicroUsd { get; init; }

    /// <summary>Canonical SHA-256 fingerprint produced by <see cref="StepHasher.HashStep(StepIdentity)"/>.</summary>
    public string? StepFingerprint { get; init; }

    /// <summary>Maximum identical consecutive step repeats before <c>LOOP_DETECTED</c>.</summary>
    public int? MaxIdenticalStepRepeats { get; init; }

    /// <summary>Reservation kind: <c>"llm"</c> or <c>"action"</c>.</summary>
    public string? Kind { get; init; }

    /// <summary>Paid tool or external action name when <see cref="Kind"/> is <c>"action"</c>.</summary>
    public string? ActionName { get; init; }

    /// <summary>Cross-service root workflow run identifier.</summary>
    public string? RootRunId { get; init; }

    /// <summary>Cross-service root workflow hard cap in micro-USD.</summary>
    public long? MaxRootRunMicroUsd { get; init; }

    /// <summary>Stable paid action identifier for run/step deduplication.</summary>
    public string? ActionId { get; init; }

    /// <summary>Optional external tool vendor tag.</summary>
    public string? ToolVendor { get; init; }

    /// <summary>Opaque action argument JSON used for action deduplication hashing.</summary>
    public JsonElement? Args { get; init; }

    /// <summary>GAAP accounting cost category.</summary>
    public CostCategory? CostCategory { get; init; }

    /// <summary>Reservation lease TTL in seconds.</summary>
    public int? LeaseTtlSeconds { get; init; }

    /// <summary>Optional paid-action idempotency configuration.</summary>
    public IdempotencyOptions? Idempotency { get; init; }

    /// <summary>Optional per-request HTTP headers (for example <c>baggage</c>) excluded from JSON serialization.</summary>
    [JsonIgnore]
    public IReadOnlyDictionary<string, string>? Headers { get; init; }

    /// <summary>Optional local loop/run-cap policy preserved across in-process transports (such as <c>RunTranche.AsTransport()</c>).</summary>
    [JsonIgnore]
    internal LoopPolicy? OnLoopOrRunCap { get; init; }

    /// <summary>Optional fallback model preserved across in-process transports (such as <c>RunTranche.AsTransport()</c>).</summary>
    [JsonIgnore]
    internal string? FallbackModel { get; init; }
}

/// <summary>
/// Response returned by <c>POST /v1/reserve</c>.
/// </summary>
public sealed record ReserveResponse
{
    /// <summary>Unique reservation identifier.</summary>
    public string ReservationId { get; init; } = string.Empty;

    /// <summary>Tenant identifier billed by this hold.</summary>
    public string TenantId { get; init; } = string.Empty;

    /// <summary>Billing period (<c>YYYY-MM</c>).</summary>
    public string Period { get; init; } = string.Empty;

    /// <summary>Model originally requested by the caller.</summary>
    public string RequestedModel { get; init; } = string.Empty;

    /// <summary>Model approved by MeterHold (may differ when <see cref="Downgraded"/> is <see langword="true"/>).</summary>
    public string ApprovedModel { get; init; } = string.Empty;

    /// <summary>Reserved hold amount in integer micro-USD.</summary>
    public long EstMicroUsd { get; init; }

    /// <summary>Indicates whether the request was downgraded to a lower-cost fallback model.</summary>
    public bool Downgraded { get; init; }

    /// <summary>Current tenant ledger status reported by the server.</summary>
    public TenantBudgetStatus? TenantStatus { get; init; }

    /// <summary>Indicates whether the server evaluated this request in shadow mode.</summary>
    public bool? ShadowMode { get; init; }

    /// <summary>Counterfactual shadow decision when <see cref="ShadowMode"/> is <see langword="true"/>.</summary>
    public ShadowDecision? ShadowDecision { get; init; }

    /// <summary>Counterfactual shadow reason code.</summary>
    public ShadowReason? ShadowReason { get; init; }

    /// <summary>Suggested fallback model under shadow mode.</summary>
    public string? SuggestedModel { get; init; }

    /// <summary>ISO-8601 UTC expiration timestamp for the reservation hold.</summary>
    public string ExpiresAt { get; init; } = string.Empty;

    /// <summary>Indicates whether this response satisfied an idempotent retry.</summary>
    public bool Idempotent { get; init; }

    /// <summary>Optional paid-action replay marker (<c>"DEDUPED_REPLAY"</c>).</summary>
    public string? Decision { get; init; }

    /// <summary>Charged micro-USD for a deduped replay (always 0).</summary>
    public long? ChargedMicroUsd { get; init; }

    /// <summary>Spend prevented by deduplication or downgrade in micro-USD.</summary>
    public long? PreventedMicroUsd { get; init; }

    /// <summary>Cached receipt JSON returned on <c>DEDUPED_REPLAY</c>.</summary>
    public JsonElement? CachedReceipt { get; init; }

    /// <summary>Suggested retry delay in milliseconds on conflict.</summary>
    public long? RetryAfterMs { get; init; }
}

/// <summary>
/// Observed token counts and/or explicit micro-USD cost settled against a reservation.
/// </summary>
public sealed record Usage
{
    /// <summary>Actual input tokens consumed.</summary>
    public long? InputTokens { get; init; }

    /// <summary>Actual output tokens generated.</summary>
    public long? OutputTokens { get; init; }

    /// <summary>Actual cached input read tokens.</summary>
    public long? CacheReadTokens { get; init; }

    /// <summary>Actual prompt cache write tokens.</summary>
    public long? CacheWriteTokens { get; init; }

    /// <summary>Actual reasoning tokens generated.</summary>
    public long? ReasoningTokens { get; init; }

    /// <summary>Explicit actual cost in integer micro-USD.</summary>
    public long? ActualMicroUsd { get; init; }
}

/// <summary>
/// Request body sent to <c>POST /v1/settle</c>.
/// </summary>
public sealed record SettleRequest
{
    /// <summary>Reservation identifier to settle or cancel.</summary>
    public required string ReservationId { get; init; }

    /// <summary>Settlement outcome (<c>COMPLETED</c>, <c>CANCELLED</c>, or <c>FAILED_RETRYABLE</c>).</summary>
    public SettlementOutcome Outcome { get; init; } = SettlementOutcome.Completed;

    /// <summary>Actual input tokens consumed.</summary>
    public long? InputTokens { get; init; }

    /// <summary>Actual output tokens generated.</summary>
    public long? OutputTokens { get; init; }

    /// <summary>Actual cached prompt read tokens.</summary>
    public long? CacheReadTokens { get; init; }

    /// <summary>Actual prompt cache write tokens.</summary>
    public long? CacheWriteTokens { get; init; }

    /// <summary>Actual reasoning tokens generated.</summary>
    public long? ReasoningTokens { get; init; }

    /// <summary>Explicit settled micro-USD amount.</summary>
    public long? ActualMicroUsd { get; init; }

    /// <summary>Optional compact JSON summary (such as <c>meterhold.tranche.v1</c>).</summary>
    public string? ReceiptSummary { get; init; }

    /// <summary>Marks this settlement as a single-turn salvage completion.</summary>
    public bool? IsSalvageTurn { get; init; }

    /// <summary>Expected remaining loop steps saved by salvage.</summary>
    public int? MaxExpectedLoopSteps { get; init; }

    /// <summary>Step index where loop salvage triggered.</summary>
    public int? SalvageTriggerStep { get; init; }

    /// <summary>Estimated micro-USD cost of the blocked pre-salvage step.</summary>
    public long? PreSalvageStepEstMicroUsd { get; init; }
}

/// <summary>
/// Immutable settlement receipt returned by <c>POST /v1/settle</c>.
/// </summary>
public sealed record SettlementReceipt
{
    /// <summary>Settled reservation identifier.</summary>
    public string ReservationId { get; init; } = string.Empty;

    /// <summary>Tenant identifier billed.</summary>
    public string TenantId { get; init; } = string.Empty;

    /// <summary>Billing period (<c>YYYY-MM</c>).</summary>
    public string Period { get; init; } = string.Empty;

    /// <summary>Model originally requested.</summary>
    public string RequestedModel { get; init; } = string.Empty;

    /// <summary>Model executed and billed.</summary>
    public string ApprovedModel { get; init; } = string.Empty;

    /// <summary>Actual settled amount in integer micro-USD.</summary>
    public long ActualMicroUsd { get; init; }

    /// <summary>ISO-8601 UTC settlement timestamp.</summary>
    public string SettledAt { get; init; } = string.Empty;

    /// <summary>GAAP accounting bucket.</summary>
    public CostCategory? CostCategory { get; init; }

    /// <summary>Indicates whether settlement arrived after the reservation lease had already expired.</summary>
    public bool? SettledAfterExpiry { get; init; }

    /// <summary>Receipt schema identifier.</summary>
    public string? Schema { get; init; }

    /// <summary>Estimated micro-USD saved by model downgrade fallback.</summary>
    public long? FallbackSavingsMicroUsd { get; init; }

    /// <summary>Estimated micro-USD saved by interrupting an agent loop.</summary>
    public long? EstimatedLoopSavingsMicroUsd { get; init; }

    /// <summary>Total prevented micro-USD attributed to this receipt.</summary>
    public long? PreventedMicroUsd { get; init; }
}

/// <summary>
/// Live tenant ledger and GAAP bucket snapshot returned by <c>GET /v1/tenants/{tenantId}/status</c>.
/// </summary>
public sealed record TenantStatus
{
    /// <summary>Tenant identifier.</summary>
    public string TenantId { get; init; } = string.Empty;

    /// <summary>Billing period (<c>YYYY-MM</c>).</summary>
    public string Period { get; init; } = string.Empty;

    /// <summary>Configured tenant period hard cap in micro-USD.</summary>
    public long HardCapMicroUsd { get; init; }

    /// <summary>Total settled spend in micro-USD across all GAAP buckets.</summary>
    public long SpentMicroUsd { get; init; }

    /// <summary>Total currently open in-flight reservation holds in micro-USD.</summary>
    public long ReservedMicroUsd { get; init; }

    /// <summary>Remaining micro-USD headroom (<c>HardCap - Spent - Reserved</c>; may be negative in shadow mode).</summary>
    public long RemainingMicroUsd { get; init; }

    /// <summary>Current tenant enforcement state.</summary>
    public TenantBudgetStatus Status { get; init; } = TenantBudgetStatus.Active;

    /// <summary>Settled COGS spend in micro-USD.</summary>
    public long? CogsSpentMicroUsd { get; init; }

    /// <summary>Settled R&amp;D spend in micro-USD.</summary>
    public long? RndSpentMicroUsd { get; init; }

    /// <summary>Settled Eval spend in micro-USD.</summary>
    public long? EvalSpentMicroUsd { get; init; }

    /// <summary>Settled unclassified spend in micro-USD.</summary>
    public long? UnclassifiedSpentMicroUsd { get; init; }

    /// <summary>Cumulative micro-USD blocked during burst denials.</summary>
    public long? BlockedBurstMicroUsd { get; init; }

    /// <summary>Total denied reservation requests in the period.</summary>
    public long? DeniedRequestsCount { get; init; }

    /// <summary>Counterfactual micro-USD that would have been blocked in shadow mode.</summary>
    public long? WouldBlockMicroUsd { get; init; }

    /// <summary>Counterfactual denied request count in shadow mode.</summary>
    public long? ShadowDeniedCount { get; init; }

    /// <summary>Counterfactual downgraded request count in shadow mode.</summary>
    public long? ShadowDowngradedCount { get; init; }
}

/// <summary>
/// Per-model usage rollup inside <see cref="TrancheSummaryV1"/>.
/// </summary>
public sealed record TrancheModelStats
{
    /// <summary>Number of completed calls on this model or action.</summary>
    public int Calls { get; init; }

    /// <summary>Total input tokens across completed calls.</summary>
    public long InputTokens { get; init; }

    /// <summary>Total output tokens across completed calls.</summary>
    public long OutputTokens { get; init; }

    /// <summary>Total settled micro-USD across completed calls.</summary>
    public long MicroUsd { get; init; }
}

/// <summary>
/// Compact tranche ledger receipt summary (<c>meterhold.tranche.v1</c>) serialized into <c>receiptSummary</c>.
/// </summary>
public sealed record TrancheSummaryV1
{
    /// <summary>Schema discriminator, always <c>"meterhold.tranche.v1"</c>.</summary>
    public string Kind { get; init; } = "meterhold.tranche.v1";

    /// <summary>Number of completed local tranche steps.</summary>
    public int StepsCompleted { get; init; }

    /// <summary>Number of completed steps that were downgraded to a fallback model.</summary>
    public int DowngradedSteps { get; init; }

    /// <summary>Indicates whether a salvage turn completed inside this tranche.</summary>
    public bool Salvaged { get; init; }

    /// <summary>Indicates whether the tranche operated in shadow mode.</summary>
    public bool? ShadowMode { get; init; }

    /// <summary>Number of shadow-mode steps that would have been denied under enforce mode.</summary>
    public int? ShadowWouldDenySteps { get; init; }

    /// <summary>Number of shadow-mode steps that would have been downgraded under enforce mode.</summary>
    public int? ShadowWouldDowngradeSteps { get; init; }

    /// <summary>Per-model / per-action rollup statistics.</summary>
    public Dictionary<string, TrancheModelStats> Models { get; init; } = new();
}

internal sealed record SettleResponseEnvelope
{
    public SettlementReceipt? Receipt { get; init; }
}

internal sealed record ContainerCredentialsResponse
{
    [JsonPropertyName("AccessKeyId")]
    public string? AccessKeyId { get; init; }

    [JsonPropertyName("SecretAccessKey")]
    public string? SecretAccessKey { get; init; }

    [JsonPropertyName("Token")]
    public string? Token { get; init; }

    [JsonPropertyName("SessionToken")]
    public string? SessionToken { get; init; }

    [JsonPropertyName("Expiration")]
    public string? Expiration { get; init; }
}
