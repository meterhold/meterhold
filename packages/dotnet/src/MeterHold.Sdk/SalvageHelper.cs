using System;

namespace MeterHold.Sdk;

/// <summary>
/// Builds single-turn salvage reservation requests when a loop or per-run cap denial occurs.
/// </summary>
public static class SalvageHelper
{
    private const string SalvageSuffix = ":salvage";
    private const int MaxIdempotencyKeyLength = 128;

    /// <summary>
    /// Constructs a reduced-budget, run-unscoped salvage <see cref="ReserveRequest"/> matching <c>@meterhold/sdk</c>.
    /// </summary>
    public static ReserveRequest BuildSalvageRequest(
        ReserveRequest original,
        MeterHoldDeniedException denial,
        string? fallbackModel = null)
    {
        ArgumentNullException.ThrowIfNull(original);
        ArgumentNullException.ThrowIfNull(denial);

        var maxTokens = original.MaxOutputTokens ?? original.MaxTokens ?? 512L;
        var model = !string.IsNullOrEmpty(denial.SuggestedRescueModel)
            ? denial.SuggestedRescueModel
            : (!string.IsNullOrEmpty(fallbackModel) ? fallbackModel : original.Model);

        string? idempotencyKey;
        if (!string.IsNullOrEmpty(denial.SalvageIdempotencyKey))
        {
            idempotencyKey = denial.SalvageIdempotencyKey;
        }
        else if (!string.IsNullOrEmpty(original.IdempotencyKey))
        {
            var maxPrefix = MaxIdempotencyKeyLength - SalvageSuffix.Length;
            var prefix = original.IdempotencyKey.Length <= maxPrefix
                ? original.IdempotencyKey
                : original.IdempotencyKey[..maxPrefix];
            idempotencyKey = prefix + SalvageSuffix;
        }
        else
        {
            idempotencyKey = null;
        }

        var reasoningCapped = Math.Min(original.ReasoningTokens ?? 0L, 512L);
        long? estMicroUsd = string.Equals(model, original.Model, StringComparison.Ordinal) && original.EstMicroUsd.HasValue
            ? original.EstMicroUsd
            : null;

        return new ReserveRequest
        {
            TenantId = original.TenantId,
            Model = model,
            MaxOutputTokens = Math.Min(maxTokens, 512L),
            EstimatedInputTokens = original.EstimatedInputTokens,
            CacheReadTokens = original.CacheReadTokens,
            CacheWriteTokens = original.CacheWriteTokens,
            ReasoningTokens = reasoningCapped,
            EstMicroUsd = estMicroUsd,
            IdempotencyKey = idempotencyKey,
            CostCategory = original.CostCategory,
            LeaseTtlSeconds = original.LeaseTtlSeconds,
            Headers = original.Headers,
        };
    }
}
