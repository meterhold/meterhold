using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Logging;

namespace MeterHold.Sdk.Extensions.AI;

/// <summary>
/// <see cref="DelegatingChatClient"/> middleware that wraps any <c>Microsoft.Extensions.AI</c> <see cref="IChatClient"/>
/// (OpenAI, Azure OpenAI, Anthropic, AWS Bedrock, Ollama) with pre-flight MeterHold budget holds, automatic model downgrade,
/// single-turn loop salvage, and leak-free streaming settlement.
/// </summary>
public sealed class MeterHoldChatClient : DelegatingChatClient
{
    private readonly IMeterHoldClient _meterHoldClient;
    private readonly MeterHoldChatClientOptions _options;
    private readonly ILogger<MeterHoldChatClient>? _logger;

    /// <summary>
    /// Initializes a new <see cref="MeterHoldChatClient"/>.
    /// </summary>
    public MeterHoldChatClient(
        IChatClient innerClient,
        IMeterHoldClient meterHoldClient,
        MeterHoldChatClientOptions? options = null,
        ILogger<MeterHoldChatClient>? logger = null)
        : base(innerClient)
    {
        ArgumentNullException.ThrowIfNull(meterHoldClient);
        _meterHoldClient = meterHoldClient;
        _options = options ?? new MeterHoldChatClientOptions();
        _logger = logger;
    }

    /// <inheritdoc />
    public override async Task<ChatResponse> GetResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(messages);

        var materialized = messages as IList<ChatMessage> ?? new List<ChatMessage>(messages);
        var (capRequest, effectiveMaxTokens) = BuildCapRequest(materialized, options);

        var view = await _meterHoldClient.OpenGovernedLeaseAsync(capRequest, cancellationToken).ConfigureAwait(false);

        ChatResponse response;
        try
        {
            LogGovernanceDecision(capRequest.Model ?? string.Empty, view);
            var effectiveOptions = BuildEffectiveChatOptions(options, view, effectiveMaxTokens);
            response = await base.GetResponseAsync(materialized, effectiveOptions, cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            await CancelLeaseBestEffortAsync(view.Lease).ConfigureAwait(false);
            throw;
        }

        var usage = ExtractUsage(response.Usage);
        using var settleCts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        await view.Lease.SettleAsync(usage, settleCts.Token).ConfigureAwait(false);
        return response;
    }

    /// <inheritdoc />
    public override async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
        IEnumerable<ChatMessage> messages,
        ChatOptions? options = null,
        [EnumeratorCancellation] CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(messages);

        var materialized = messages as IList<ChatMessage> ?? new List<ChatMessage>(messages);
        var (capRequest, effectiveMaxTokens) = BuildCapRequest(materialized, options);

        var view = await _meterHoldClient.OpenGovernedLeaseAsync(capRequest, cancellationToken).ConfigureAwait(false);

        IAsyncEnumerable<ChatResponseUpdate> innerStream;
        try
        {
            LogGovernanceDecision(capRequest.Model ?? string.Empty, view);
            var effectiveOptions = BuildEffectiveChatOptions(options, view, effectiveMaxTokens);
            innerStream = base.GetStreamingResponseAsync(materialized, effectiveOptions, cancellationToken);
        }
        catch
        {
            await CancelLeaseBestEffortAsync(view.Lease).ConfigureAwait(false);
            throw;
        }

        var wrapped = StreamWrapper.WrapAsync(
            view.Lease,
            innerStream,
            new WrapStreamOptions<ChatResponseUpdate>
            {
                SettlePartialOnAbort = _options.SettlePartialOnAbort,
                EstimatedInputTokens = capRequest.EstimatedInputTokens,
                UsageExtractor = ExtractStreamingUsage,
                EstimateChunkOutputChars = EstimateUpdateChars,
            },
            cancellationToken);

        await foreach (var update in wrapped.ConfigureAwait(false))
        {
            yield return update;
        }
    }

    private (CapRequest Request, int EffectiveMaxTokens) BuildCapRequest(
        IList<ChatMessage> messages,
        ChatOptions? options)
    {
        var metadata = options.GetMeterHoldMetadata();
        var model = options?.ModelId ?? _options.DefaultModel;
        var maxOutputTokens = options?.MaxOutputTokens ?? _options.DefaultMaxOutputTokens;
        var estimatedInput = metadata?.EstimatedInputTokens ?? EstimateInputTokens(messages);

        var req = new CapRequest
        {
            TenantId = metadata?.TenantId,
            Model = model,
            MaxOutputTokens = maxOutputTokens,
            EstimatedInputTokens = estimatedInput,
            RunId = metadata?.RunId,
            RunHardCapMicroUsd = metadata?.RunHardCapMicroUsd,
            RootRunId = metadata?.RootRunId,
            MaxRootRunMicroUsd = metadata?.MaxRootRunMicroUsd,
            CostCategory = metadata?.CostCategory ?? _options.DefaultCostCategory,
            StepFingerprint = metadata?.StepFingerprint,
            MaxIdenticalStepRepeats = metadata?.MaxIdenticalStepRepeats,
            IdempotencyKey = metadata?.IdempotencyKey,
            OnLoopOrRunCap = metadata?.OnLoopOrRunCap ?? _options.DefaultLoopPolicy,
            FallbackModel = metadata?.FallbackModel ?? _options.DefaultFallbackModel,
        };

        return (req, maxOutputTokens);
    }

    private static ChatOptions? BuildEffectiveChatOptions(
        ChatOptions? original,
        LeaseView view,
        int effectiveMaxTokens)
    {
        if (!view.Downgraded && !view.DisableTools && original is not null &&
            string.Equals(original.ModelId, view.ApprovedModel, StringComparison.Ordinal))
        {
            return original;
        }

        var cloned = original?.Clone() ?? new ChatOptions();
        if (!string.IsNullOrEmpty(view.ApprovedModel))
        {
            cloned.ModelId = view.ApprovedModel;
        }

        if (view.DisableTools)
        {
            cloned.Tools = null;
            cloned.ToolMode = null;
            cloned.MaxOutputTokens = Math.Min(effectiveMaxTokens, 512);
        }

        return cloned;
    }

    private void LogGovernanceDecision(string requestedModel, LeaseView view)
    {
        if (_logger is null)
        {
            return;
        }

        if (view.IsSalvageTurn)
        {
            MeterHoldLog.SalvageTriggered(_logger, view.ApprovedModel, view.ReservationId);
        }
        else if (view.Downgraded && !string.Equals(requestedModel, view.ApprovedModel, StringComparison.Ordinal))
        {
            MeterHoldLog.ModelDowngraded(_logger, requestedModel, view.ApprovedModel, view.ReservationId);
        }
    }

    private static long EstimateInputTokens(IList<ChatMessage> messages)
    {
        long total = 0;
        foreach (var message in messages)
        {
            if (!string.IsNullOrEmpty(message.Text))
            {
                total += TokenEstimator.EstimateFromText(message.Text);
            }
        }

        return total;
    }

    private static async Task CancelLeaseBestEffortAsync(ReservationLease lease)
    {
        try
        {
            using var cancelCts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            await lease.CancelAsync(cancelCts.Token).ConfigureAwait(false);
        }
#pragma warning disable CA1031 // Preserve inner provider exception
        catch
        {
            // Best-effort lease cancellation.
        }
#pragma warning restore CA1031
    }

    private static Usage? ExtractStreamingUsage(ChatResponseUpdate update)
    {
        if (update?.Contents is null)
        {
            return null;
        }

        long? input = null;
        long? output = null;
        long? cacheRead = null;
        long? cacheWrite = null;
        long? reasoning = null;
        var found = false;

        foreach (var content in update.Contents)
        {
            if (content is UsageContent usageContent && usageContent.Details is not null)
            {
                var extracted = ExtractUsage(usageContent.Details);
                if (extracted is not null)
                {
                    found = true;
                    if (extracted.InputTokens.HasValue) input = extracted.InputTokens;
                    if (extracted.OutputTokens.HasValue) output = extracted.OutputTokens;
                    if (extracted.CacheReadTokens.HasValue) cacheRead = extracted.CacheReadTokens;
                    if (extracted.CacheWriteTokens.HasValue) cacheWrite = extracted.CacheWriteTokens;
                    if (extracted.ReasoningTokens.HasValue) reasoning = extracted.ReasoningTokens;
                }
            }
        }

        return found
            ? new Usage
            {
                InputTokens = input,
                OutputTokens = output,
                CacheReadTokens = cacheRead,
                CacheWriteTokens = cacheWrite,
                ReasoningTokens = reasoning,
            }
            : null;
    }

    private static int EstimateUpdateChars(ChatResponseUpdate update)
    {
        if (update is null)
        {
            return 0;
        }

        if (!string.IsNullOrEmpty(update.Text))
        {
            return update.Text.Length;
        }

        var count = 0;
        if (update.Contents is not null)
        {
            foreach (var content in update.Contents)
            {
                if (content is TextContent textContent && !string.IsNullOrEmpty(textContent.Text))
                {
                    count += textContent.Text.Length;
                }
            }
        }

        return count;
    }

    private static Usage? ExtractUsage(UsageDetails? details)
    {
        if (details is null)
        {
            return null;
        }

        // Per Microsoft.Extensions.AI.Abstractions UsageDetails contract:
        // CachedInputTokenCount (and OpenAI cached_tokens) is INCLUDED in InputTokenCount,
        // and ReasoningTokenCount (and reasoning_tokens) is INCLUDED in OutputTokenCount.
        // MeterHold prices all 5 buckets additively (Input + Output + CacheRead + CacheWrite + Reasoning),
        // so subtract inclusive sub-buckets to avoid double-billing and false long-context scaling.
        long? inclusiveCacheRead = details.CachedInputTokenCount
            ?? TryReadAdditionalCount(details, "CachedInputTokenCount", "cached_tokens");
        long? exclusiveCacheRead = inclusiveCacheRead is null
            ? TryReadAdditionalCount(details, "cache_read_input_tokens")
            : null;
        var cacheRead = inclusiveCacheRead ?? exclusiveCacheRead;

        var cacheWrite = TryReadAdditionalCount(details, "CacheCreationInputTokenCount", "cache_creation_input_tokens", "cache_write_tokens");

        long? inclusiveReasoning = details.ReasoningTokenCount
            ?? TryReadAdditionalCount(details, "ReasoningTokenCount", "reasoning_tokens");

        long? nonCachedInput = details.InputTokenCount.HasValue
            ? (inclusiveCacheRead.HasValue
                ? Math.Max(0L, details.InputTokenCount.Value - inclusiveCacheRead.Value)
                : details.InputTokenCount.Value)
            : null;

        long? nonReasoningOutput = details.OutputTokenCount.HasValue
            ? (inclusiveReasoning.HasValue
                ? Math.Max(0L, details.OutputTokenCount.Value - inclusiveReasoning.Value)
                : details.OutputTokenCount.Value)
            : null;

        return new Usage
        {
            InputTokens = nonCachedInput,
            OutputTokens = nonReasoningOutput,
            CacheReadTokens = cacheRead,
            CacheWriteTokens = cacheWrite,
            ReasoningTokens = inclusiveReasoning,
        };
    }

    private static long? TryReadAdditionalCount(UsageDetails details, params string[] keys)
    {
        if (details.AdditionalCounts is null)
        {
            return null;
        }

        foreach (var key in keys)
        {
            if (details.AdditionalCounts.TryGetValue(key, out var val) && val >= 0)
            {
                return val;
            }
        }

        return null;
    }
}
