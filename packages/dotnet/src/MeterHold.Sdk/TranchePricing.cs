using System;
using System.Collections.Generic;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace MeterHold.Sdk;

/// <summary>
/// Five-bucket LLM token counts used for deterministic micro-USD pricing.
/// </summary>
/// <param name="Input">Prompt input tokens.</param>
/// <param name="Output">Completion output tokens.</param>
/// <param name="CacheRead">Prompt cache-read tokens.</param>
/// <param name="CacheWrite">Prompt cache-creation tokens.</param>
/// <param name="Reasoning">Reasoning tokens.</param>
public readonly record struct TokenCounts(
    long Input,
    long Output,
    long CacheRead,
    long CacheWrite,
    long Reasoning);

/// <summary>
/// Resolved fallback model and its rate-card entry.
/// </summary>
/// <param name="Model">Fallback model identifier.</param>
/// <param name="Entry">Resolved rate-card entry.</param>
public sealed record ResolvedCandidateFallback(string Model, RateCardEntry Entry);

/// <summary>
/// Overflow-safe (<see cref="Int128"/>) integer ceiling pricing and model lookup engine matching <c>@meterhold/sdk</c> bit-for-bit.
/// </summary>
public static partial class TranchePricing
{
    /// <summary>Default tranche hold size cap in micro-USD ($0.25).</summary>
    public const long DefaultTrancheMaxMicroUsd = 250_000L;

    /// <summary>Default maximum tranche refill holds per run.</summary>
    public const int DefaultMaxRefills = 8;

    /// <summary>Default tranche server lease TTL in seconds.</summary>
    public const int DefaultTrancheLeaseTtlSeconds = 300;

    /// <summary>Minimum allowed tranche lease TTL in seconds.</summary>
    public const int MinTrancheLeaseTtlSeconds = 60;

    /// <summary>Maximum allowed tranche lease TTL in seconds.</summary>
    public const int MaxTrancheLeaseTtlSeconds = 900;

    /// <summary>Default assumed max output tokens when omitted on a step.</summary>
    public const long DefaultTrancheMaxOutputTokens = 4_096L;

    /// <summary>Maximum UTF-8 byte length of serialized <see cref="TrancheSummaryV1"/> JSON.</summary>
    public const int TrancheSummaryMaxBytes = 4_096;

    [GeneratedRegex(@"^(?:us|eu|apac|global)\.", RegexOptions.CultureInvariant)]
    private static partial Regex BedrockRegionPrefixRegex();

    [GeneratedRegex(@"(?:-v\d+(?::\d+)?|:\d+)$", RegexOptions.CultureInvariant)]
    private static partial Regex BedrockVersionSuffixRegex();

    [GeneratedRegex(@"-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$", RegexOptions.CultureInvariant)]
    private static partial Regex DateSnapshotSuffixRegex();

    /// <summary>
    /// Merges <see cref="DefaultRateCard.Models"/> with optional client and tranche overrides.
    /// </summary>
    public static IReadOnlyDictionary<string, RateCardEntry> MergeRateCards(
        params IReadOnlyDictionary<string, RateCardEntry>?[] cards)
    {
        var merged = new Dictionary<string, RateCardEntry>(DefaultRateCard.Models.Count + 8, StringComparer.Ordinal);
        foreach (var kv in DefaultRateCard.Models)
        {
            merged[kv.Key] = kv.Value;
        }

        if (cards is not null)
        {
            foreach (var card in cards)
            {
                if (card is null)
                {
                    continue;
                }

                foreach (var kv in card)
                {
                    if (!string.IsNullOrEmpty(kv.Key) && kv.Value is not null)
                    {
                        merged[kv.Key] = kv.Value;
                    }
                }
            }
        }

        return merged;
    }

    /// <summary>
    /// Resolves a model entry with Bedrock regional prefix, version suffix, and ISO date-snapshot stripping.
    /// </summary>
    public static RateCardEntry? LookupRate(IReadOnlyDictionary<string, RateCardEntry> card, string model)
    {
        ArgumentNullException.ThrowIfNull(card);
        if (string.IsNullOrEmpty(model))
        {
            return null;
        }

        if (card.TryGetValue(model, out var exact))
        {
            return exact;
        }

        var noRegion = BedrockRegionPrefixRegex().Replace(model, string.Empty);
        if (card.TryGetValue(noRegion, out var regionMatch))
        {
            return regionMatch;
        }

        var noVersion = BedrockVersionSuffixRegex().Replace(noRegion, string.Empty);
        if (card.TryGetValue(noVersion, out var versionMatch))
        {
            return versionMatch;
        }

        var noDate = DateSnapshotSuffixRegex().Replace(noVersion, string.Empty);
        return card.TryGetValue(noDate, out var dateMatch) ? dateMatch : null;
    }

    /// <summary>
    /// Computes total prompt context tokens (<c>Input + CacheRead + CacheWrite</c>).
    /// </summary>
    public static long TotalContextInputTokens(TokenCounts tokens) =>
        checked(tokens.Input + tokens.CacheRead + tokens.CacheWrite);

    /// <summary>
    /// Scales a rate card entry when total context tokens exceed <see cref="RateCardEntry.LongContextThresholdTokens"/>.
    /// </summary>
    public static RateCardEntry ScaleLongContext(RateCardEntry entry, long totalInputTokens)
    {
        ArgumentNullException.ThrowIfNull(entry);
        if (!entry.LongContextThresholdTokens.HasValue || totalInputTokens <= entry.LongContextThresholdTokens.Value)
        {
            return entry;
        }

        var inBps = entry.LongContextInputMultiplierBps;
        var outBps = entry.LongContextOutputMultiplierBps;
        var scaleIn = inBps.HasValue && inBps.Value != 10_000L;
        var scaleOut = outBps.HasValue && outBps.Value != 10_000L;
        if (!scaleIn && !scaleOut)
        {
            return entry;
        }

        return entry with
        {
            InputMicroUsdPer1M = scaleIn ? ScaleRateBps(entry.InputMicroUsdPer1M, inBps!.Value) : entry.InputMicroUsdPer1M,
            CacheReadMicroUsdPer1M = scaleIn ? ScaleRateBps(entry.CacheReadMicroUsdPer1M, inBps!.Value) : entry.CacheReadMicroUsdPer1M,
            CacheWriteMicroUsdPer1M = scaleIn ? ScaleRateBps(entry.CacheWriteMicroUsdPer1M, inBps!.Value) : entry.CacheWriteMicroUsdPer1M,
            OutputMicroUsdPer1M = scaleOut ? ScaleRateBps(entry.OutputMicroUsdPer1M, outBps!.Value) : entry.OutputMicroUsdPer1M,
            ReasoningMicroUsdPer1M = scaleOut ? ScaleRateBps(entry.ReasoningMicroUsdPer1M, outBps!.Value) : entry.ReasoningMicroUsdPer1M,
        };
    }

    /// <summary>
    /// Exact <see cref="Int128"/> ceiling division for converting token counts and micro-USD-per-1M rates to integer micro-USD.
    /// </summary>
    public static long CeilMicroUsd(long tokens, long rateMicroUsdPer1M)
    {
        if (tokens <= 0 || rateMicroUsdPer1M <= 0)
        {
            return 0;
        }

        var product = (Int128)tokens * (Int128)rateMicroUsdPer1M;
        var result = (product + 999_999) / 1_000_000;
        return checked((long)result);
    }

    /// <summary>
    /// Quotes total integer micro-USD for a 5-bucket token breakdown, applying long-context scaling when applicable.
    /// </summary>
    public static long QuoteModelTokens(TokenCounts tokens, RateCardEntry entry)
    {
        ArgumentNullException.ThrowIfNull(entry);
        var scaled = ScaleLongContext(entry, TotalContextInputTokens(tokens));
        return checked(
            CeilMicroUsd(tokens.Input, scaled.InputMicroUsdPer1M) +
            CeilMicroUsd(tokens.Output, scaled.OutputMicroUsdPer1M) +
            CeilMicroUsd(tokens.CacheRead, scaled.CacheReadMicroUsdPer1M) +
            CeilMicroUsd(tokens.CacheWrite, scaled.CacheWriteMicroUsdPer1M) +
            CeilMicroUsd(tokens.Reasoning, scaled.ReasoningMicroUsdPer1M));
    }

    /// <summary>
    /// Prices a primary LLM step, failing closed with <c>400 UNKNOWN_MODEL</c> when <paramref name="explicitEstMicroUsd"/> is omitted and the model is unknown.
    /// </summary>
    public static (long EstMicroUsd, RateCardEntry? PrimaryEntry) QuotePrimaryLlmMicroUsd(
        IReadOnlyDictionary<string, RateCardEntry> card,
        string model,
        TokenCounts tokens,
        long? explicitEstMicroUsd)
    {
        var primaryEntry = LookupRate(card, model);
        if (explicitEstMicroUsd.HasValue)
        {
            if (explicitEstMicroUsd.Value < 0)
            {
                throw MeterHoldContext.ValidationError("estMicroUsd must be a non-negative integer");
            }

            return (explicitEstMicroUsd.Value, primaryEntry);
        }

        if (primaryEntry is null)
        {
            var body = new Dictionary<string, JsonElement>(StringComparer.Ordinal)
            {
                ["error"] = JsonSerializer.SerializeToElement("UNKNOWN_MODEL", MeterHoldJsonContext.Default.String),
                ["model"] = JsonSerializer.SerializeToElement(model, MeterHoldJsonContext.Default.String),
            };
            throw new MeterHoldDeniedException("UNKNOWN_MODEL", 400, body, $"Unknown model '{model}'.");
        }

        return (QuoteModelTokens(tokens, primaryEntry), primaryEntry);
    }

    /// <summary>
    /// Resolves the highest-priority valid fallback model and its rate-card entry.
    /// </summary>
    public static ResolvedCandidateFallback? ResolveCandidateFallback(
        IReadOnlyDictionary<string, RateCardEntry> card,
        string requestedModel,
        string? stepFallbackModel,
        string? trancheFallbackModel,
        RateCardEntry? primaryEntry)
    {
        var candidate = !string.IsNullOrEmpty(stepFallbackModel)
            ? stepFallbackModel
            : (!string.IsNullOrEmpty(trancheFallbackModel) ? trancheFallbackModel : primaryEntry?.FallbackModel);
        if (string.IsNullOrEmpty(candidate) || string.Equals(candidate, requestedModel, StringComparison.Ordinal))
        {
            return null;
        }

        var entry = LookupRate(card, candidate);
        return entry is null ? null : new ResolvedCandidateFallback(candidate, entry);
    }

    private static long ScaleRateBps(long rate, long bps)
    {
        var scaled = ((Int128)rate * (Int128)bps + 9_999) / 10_000;
        return checked((long)scaled);
    }
}
