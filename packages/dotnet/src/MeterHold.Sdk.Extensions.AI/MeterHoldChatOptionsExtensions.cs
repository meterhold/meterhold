using System;
using Microsoft.Extensions.AI;

namespace MeterHold.Sdk.Extensions.AI;

/// <summary>
/// Per-request MeterHold governance metadata attached to <see cref="ChatOptions.AdditionalProperties"/>.
/// </summary>
public sealed record MeterHoldChatRequestMetadata
{
    /// <summary>Explicit tenant identifier (or omitted to inherit from active <see cref="MeterHoldContext"/>).</summary>
    public string? TenantId { get; init; }

    /// <summary>Agent run identifier scoping per-run caps and loop detection.</summary>
    public string? RunId { get; init; }

    /// <summary>Hard cap for <see cref="RunId"/> in micro-USD.</summary>
    public long? RunHardCapMicroUsd { get; init; }

    /// <summary>Cross-service root workflow run identifier.</summary>
    public string? RootRunId { get; init; }

    /// <summary>Cross-service root workflow hard cap in micro-USD.</summary>
    public long? MaxRootRunMicroUsd { get; init; }

    /// <summary>GAAP accounting cost category.</summary>
    public CostCategory? CostCategory { get; init; }

    /// <summary>Canonical step fingerprint produced by <see cref="StepHasher.HashStep(StepIdentity)"/>.</summary>
    public string? StepFingerprint { get; init; }

    /// <summary>Maximum identical step repeats before <c>LOOP_DETECTED</c>.</summary>
    public int? MaxIdenticalStepRepeats { get; init; }

    /// <summary>Caller-supplied idempotency key.</summary>
    public string? IdempotencyKey { get; init; }

    /// <summary>Explicit estimated prompt input tokens (auto-estimated from message text when omitted).</summary>
    public long? EstimatedInputTokens { get; init; }

    /// <summary>Behavior on <c>LOOP_DETECTED</c> or <c>RUN_BUDGET_EXCEEDED</c>.</summary>
    public LoopPolicy? OnLoopOrRunCap { get; init; }

    /// <summary>Optional fallback model override for salvage turns.</summary>
    public string? FallbackModel { get; init; }
}

/// <summary>
/// Fluent helpers for attaching <see cref="MeterHoldChatRequestMetadata"/> onto <see cref="ChatOptions"/>.
/// </summary>
public static class MeterHoldChatOptionsExtensions
{
    /// <summary>Key used in <see cref="ChatOptions.AdditionalProperties"/> to store <see cref="MeterHoldChatRequestMetadata"/>.</summary>
    public const string MetadataPropertyKey = "meterhold.metadata";

    /// <summary>
    /// Attaches <paramref name="metadata"/> to <paramref name="options"/> and returns <paramref name="options"/> for fluent chaining.
    /// </summary>
    public static ChatOptions WithMeterHold(this ChatOptions options, MeterHoldChatRequestMetadata metadata)
    {
        ArgumentNullException.ThrowIfNull(options);
        ArgumentNullException.ThrowIfNull(metadata);

        options.AdditionalProperties ??= new AdditionalPropertiesDictionary();
        options.AdditionalProperties[MetadataPropertyKey] = metadata;
        return options;
    }

    /// <summary>
    /// Reads <see cref="MeterHoldChatRequestMetadata"/> from <paramref name="options"/> if present.
    /// </summary>
    public static MeterHoldChatRequestMetadata? GetMeterHoldMetadata(this ChatOptions? options)
    {
        if (options?.AdditionalProperties is null)
        {
            return null;
        }

        return options.AdditionalProperties.TryGetValue(MetadataPropertyKey, out var value) &&
               value is MeterHoldChatRequestMetadata typed
            ? typed
            : null;
    }
}
