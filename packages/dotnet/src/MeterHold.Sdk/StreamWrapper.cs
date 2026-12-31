using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;

namespace MeterHold.Sdk;

/// <summary>
/// Options controlling chunk usage extraction and partial-abort settlement in <see cref="StreamWrapper"/>.
/// </summary>
/// <typeparam name="TChunk">Streamed chunk item type.</typeparam>
public sealed class WrapStreamOptions<TChunk>
{
    /// <summary>Optional baseline usage values merged before per-chunk extracted usage.</summary>
    public Usage? BaseUsage { get; init; }

    /// <summary>
    /// When <see langword="true"/> (default), settles partial estimated usage if the stream aborts after yielding at least one chunk.
    /// When <see langword="false"/>, cancels the lease on abort or error.
    /// </summary>
    public bool SettlePartialOnAbort { get; init; } = true;

    /// <summary>Fallback input token count used for partial settlement if provider usage never arrived.</summary>
    public long? EstimatedInputTokens { get; init; }

    /// <summary>Optional extractor pulling incremental or final <see cref="Usage"/> from each streamed chunk.</summary>
    public Func<TChunk, Usage?>? UsageExtractor { get; init; }

    /// <summary>Optional character counter for chunks when estimating partial output tokens (<c>ceil(chars / 4)</c>).</summary>
    public Func<TChunk, int>? EstimateChunkOutputChars { get; init; }
}

/// <summary>
/// Wraps <see cref="IAsyncEnumerable{T}"/> streams so early <c>break</c>, <see cref="OperationCanceledException"/>,
/// or upstream exceptions settle partial usage cleanly without leaking an open budget hold.
/// </summary>
public static class StreamWrapper
{
    private static readonly TimeSpan FinalizeTimeout = TimeSpan.FromSeconds(5);

    /// <summary>
    /// Wraps <paramref name="source"/> with automatic settlement on normal completion and partial-usage settlement on early exit.
    /// </summary>
    public static async IAsyncEnumerable<TChunk> WrapAsync<TChunk>(
        ReservationLease lease,
        IAsyncEnumerable<TChunk> source,
        WrapStreamOptions<TChunk>? options = null,
        [EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(lease);
        ArgumentNullException.ThrowIfNull(source);

        var opts = options ?? new WrapStreamOptions<TChunk>();
        var finalized = false;
        var yieldedChunks = 0;
        long totalChars = 0;

        long? mergedInput = NormalizeNonNegative(opts.BaseUsage?.InputTokens);
        long? mergedOutput = NormalizeNonNegative(opts.BaseUsage?.OutputTokens);
        long? mergedCacheRead = NormalizeNonNegative(opts.BaseUsage?.CacheReadTokens);
        long? mergedCacheWrite = NormalizeNonNegative(opts.BaseUsage?.CacheWriteTokens);
        long? mergedReasoning = NormalizeNonNegative(opts.BaseUsage?.ReasoningTokens);
        long? mergedActual = NormalizeNonNegative(opts.BaseUsage?.ActualMicroUsd);

        var hasAnyUsage = mergedInput.HasValue || mergedOutput.HasValue || mergedCacheRead.HasValue ||
                          mergedCacheWrite.HasValue || mergedReasoning.HasValue || mergedActual.HasValue;

        try
        {
            cancellationToken.ThrowIfCancellationRequested();

            await foreach (var chunk in source.WithCancellation(cancellationToken).ConfigureAwait(false))
            {
                cancellationToken.ThrowIfCancellationRequested();

                if (opts.UsageExtractor is not null)
                {
                    var patch = opts.UsageExtractor(chunk);
                    if (patch is not null)
                    {
                        if (NormalizeNonNegative(patch.InputTokens) is { } i) { mergedInput = i; hasAnyUsage = true; }
                        if (NormalizeNonNegative(patch.OutputTokens) is { } o) { mergedOutput = o; hasAnyUsage = true; }
                        if (NormalizeNonNegative(patch.CacheReadTokens) is { } cr) { mergedCacheRead = cr; hasAnyUsage = true; }
                        if (NormalizeNonNegative(patch.CacheWriteTokens) is { } cw) { mergedCacheWrite = cw; hasAnyUsage = true; }
                        if (NormalizeNonNegative(patch.ReasoningTokens) is { } r) { mergedReasoning = r; hasAnyUsage = true; }
                        if (NormalizeNonNegative(patch.ActualMicroUsd) is { } a) { mergedActual = a; hasAnyUsage = true; }
                    }
                }

                if (opts.EstimateChunkOutputChars is not null)
                {
                    var count = opts.EstimateChunkOutputChars(chunk);
                    if (count > 0)
                    {
                        totalChars += count;
                    }
                }
                else if (chunk is string text)
                {
                    totalChars += text.Length;
                }

                yieldedChunks++;
                yield return chunk;
            }

            finalized = true;
            var finalOutput = mergedOutput;
            if (opts.EstimateChunkOutputChars is not null && !finalOutput.HasValue)
            {
                finalOutput = (long)Math.Ceiling(totalChars / 4.0d);
                hasAnyUsage = true;
            }

            var finalUsage = hasAnyUsage
                ? new Usage
                {
                    InputTokens = mergedInput,
                    OutputTokens = finalOutput,
                    CacheReadTokens = mergedCacheRead,
                    CacheWriteTokens = mergedCacheWrite,
                    ReasoningTokens = mergedReasoning,
                    ActualMicroUsd = mergedActual,
                }
                : null;

            using var finishCts = new CancellationTokenSource(FinalizeTimeout);
            await lease.SettleAsync(finalUsage, finishCts.Token).ConfigureAwait(false);
        }
        finally
        {
            if (!finalized)
            {
                finalized = true;
                try
                {
                    using var cleanupCts = new CancellationTokenSource(FinalizeTimeout);
                    if (!opts.SettlePartialOnAbort || yieldedChunks == 0)
                    {
                        await lease.CancelAsync(cleanupCts.Token).ConfigureAwait(false);
                    }
                    else
                    {
                        var partialInput = mergedInput ?? NormalizeNonNegative(opts.EstimatedInputTokens);
                        var partialOutput = mergedOutput ?? Math.Max(1L, (long)Math.Ceiling(totalChars / 4.0d));
                        var partialUsage = new Usage
                        {
                            InputTokens = partialInput,
                            OutputTokens = partialOutput,
                            CacheReadTokens = mergedCacheRead,
                            CacheWriteTokens = mergedCacheWrite,
                            ReasoningTokens = mergedReasoning,
                            ActualMicroUsd = mergedActual,
                        };
                        await lease.SettleAsync(partialUsage, cleanupCts.Token).ConfigureAwait(false);
                    }
                }
#pragma warning disable CA1031 // Best-effort stream cleanup must never mask consumer break or upstream errors
                catch
                {
                    // Best-effort partial settlement during stream abort/dispose.
                }
#pragma warning restore CA1031
            }
        }
    }

    private static long? NormalizeNonNegative(long? value) =>
        value.HasValue && value.Value >= 0 ? value.Value : null;
}
