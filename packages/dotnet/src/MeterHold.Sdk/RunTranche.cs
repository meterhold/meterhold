using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace MeterHold.Sdk;

/// <summary>
/// Configuration options for opening a local <see cref="RunTranche"/>.
/// </summary>
public sealed record TrancheOptions
{
    /// <summary>Target tenant identifier.</summary>
    public required string TenantId { get; init; }

    /// <summary>Agent run identifier.</summary>
    public required string RunId { get; init; }

    /// <summary>Hard micro-USD budget cap for this run.</summary>
    public required long RunHardCapMicroUsd { get; init; }

    /// <summary>Coarse server block hold size in micro-USD. Defaults to <c>min(250_000, RunHardCapMicroUsd)</c>.</summary>
    public long? TrancheMicroUsd { get; init; }

    /// <summary>Maximum number of refill holds allowed per run. Defaults to 8.</summary>
    public int? MaxRefills { get; init; }

    /// <summary>Server block lease TTL in seconds (60..900). Defaults to 300.</summary>
    public int? LeaseTtlSeconds { get; init; }

    /// <summary>Unflushed spend threshold triggering a background checkpoint settle. Defaults to 50% of tranche size.</summary>
    public long? MaxUnflushedMicroUsd { get; init; }

    /// <summary>Optional cross-service root workflow run identifier.</summary>
    public string? RootRunId { get; init; }

    /// <summary>Optional cross-service root workflow hard cap in micro-USD.</summary>
    public long? MaxRootRunMicroUsd { get; init; }

    /// <summary>Optional GAAP accounting cost category.</summary>
    public CostCategory? CostCategory { get; init; }

    /// <summary>Optional tranche-level fallback model.</summary>
    public string? FallbackModel { get; init; }

    /// <summary>When <see langword="true"/>, forces local shadow mode regardless of server status.</summary>
    public bool ShadowMode { get; init; }

    /// <summary>Optional tranche-specific model rate-card overrides.</summary>
    public IReadOnlyDictionary<string, RateCardEntry>? RateCard { get; init; }

    /// <summary>Optional deterministic <see cref="TimeProvider"/> for TTL age-flush testing.</summary>
    public TimeProvider? TimeProvider { get; init; }
}

/// <summary>
/// Step request passed to <see cref="RunTranche.WithStepAsync{T}"/>.
/// </summary>
public sealed record TrancheStepRequest
{
    /// <summary>Optional tenant override (must match tranche tenant if set).</summary>
    public string? TenantId { get; init; }

    /// <summary>Optional run override (must match tranche run if set).</summary>
    public string? RunId { get; init; }

    /// <summary>Requested LLM model identifier.</summary>
    public string? Model { get; init; }

    /// <summary>Maximum output tokens budgeted for the step.</summary>
    public long? MaxOutputTokens { get; init; }

    /// <summary>Alias for <see cref="MaxOutputTokens"/>.</summary>
    public long? MaxTokens { get; init; }

    /// <summary>Estimated input prompt tokens.</summary>
    public long? EstimatedInputTokens { get; init; }

    /// <summary>Estimated cache read tokens.</summary>
    public long? CacheReadTokens { get; init; }

    /// <summary>Estimated cache write tokens.</summary>
    public long? CacheWriteTokens { get; init; }

    /// <summary>Estimated reasoning tokens.</summary>
    public long? ReasoningTokens { get; init; }

    /// <summary>Explicit micro-USD estimate override.</summary>
    public long? EstMicroUsd { get; init; }

    /// <summary>Optional idempotency key.</summary>
    public string? IdempotencyKey { get; init; }

    /// <summary>Canonical step fingerprint produced by <see cref="StepHasher.HashStep(StepIdentity)"/>.</summary>
    public string? StepFingerprint { get; init; }

    /// <summary>Maximum identical repeats before <c>LOOP_DETECTED</c>. Defaults to 3.</summary>
    public int? MaxIdenticalStepRepeats { get; init; }

    /// <summary>Reservation kind (<c>"llm"</c> or <c>"action"</c>).</summary>
    public string? Kind { get; init; }

    /// <summary>Paid action name when <see cref="Kind"/> is <c>"action"</c>.</summary>
    public string? ActionName { get; init; }

    /// <summary>Behavior on <c>LOOP_DETECTED</c> or <c>RUN_BUDGET_EXCEEDED</c>. Defaults to <see cref="LoopPolicy.Throw"/>.</summary>
    public LoopPolicy OnLoopOrRunCap { get; init; } = LoopPolicy.Throw;

    /// <summary>Optional step-level fallback model override.</summary>
    public string? FallbackModel { get; init; }
}

/// <summary>
/// Paid action hold parameters executed inside a <see cref="RunTranche"/>.
/// </summary>
public sealed record TrancheHoldActionRequest
{
    /// <summary>Paid tool or action name.</summary>
    public required string Action { get; init; }

    /// <summary>Positive estimated micro-USD cost.</summary>
    public required long EstMicroUsd { get; init; }

    /// <summary>Optional actual settled micro-USD cost.</summary>
    public long? ActualMicroUsd { get; init; }

    /// <summary>Optional canonical step fingerprint.</summary>
    public string? StepFingerprint { get; init; }

    /// <summary>When <see langword="true"/>, settles <see cref="SettlementOutcome.FailedRetryable"/> if the delegate throws.</summary>
    public bool RetryableOnThrow { get; init; }
}

/// <summary>
/// Result returned by <see cref="RunTranche.HoldActionAsync{T}"/>.
/// </summary>
/// <typeparam name="T">Action return value type.</typeparam>
public sealed record TrancheHoldActionResult<T>(
    HoldActionDecision Decision,
    T Value,
    SettlementReceipt Receipt,
    long ChargedMicroUsd);

/// <summary>
/// Local sub-millisecond budget tranche amortizing multi-step agent runs onto coarse server holds,
/// with sliding-window loop detection (<c>IDENTICAL_RETRY</c> / <c>PING_PONG</c>), age-ratio flushes,
/// shadow counterfactuals, single-turn salvage, and <see cref="AsTransport"/> bridging.
/// </summary>
public sealed class RunTranche : IAsyncDisposable
{
    private const int LoopWindow = 6;
    private const double AgeFlushRatio = 0.6d;
    private static readonly TimeSpan DisposeTimeout = TimeSpan.FromSeconds(5);

    private readonly IMeterHoldClient _client;
    private readonly TrancheOptions _options;
    private readonly IReadOnlyDictionary<string, RateCardEntry> _rateCard;
    private readonly TimeProvider _timeProvider;
    private readonly long _runHardCapMicroUsd;
    private readonly long? _maxRootRunMicroUsd;
    private readonly long _trancheMicroUsd;
    private readonly int _maxRefills;
    private readonly int _leaseTtlSeconds;
    private readonly long _maxUnflushedMicroUsd;
    private readonly TimeSpan _ageFlushThreshold;
    private readonly SemaphoreSlim _mutex = new(1, 1);

    private readonly List<TrancheBlock> _blocks = new();
    private readonly Dictionary<string, InFlightSubLease> _inFlightSubLeases = new(StringComparer.Ordinal);
    private readonly Dictionary<string, SettlementReceipt> _completedSubReceipts = new(StringComparer.Ordinal);
    private readonly Dictionary<string, MutableModelStats> _models = new(StringComparer.Ordinal);
    private readonly List<string> _recentFingerprints = new(LoopWindow + 1);
    private readonly List<PendingTransportSalvageTicket> _pendingTransportSalvages = new();

    private TenantBudgetStatus? _tenantStatus;
    private bool _shadowMode;
    private int _shadowWouldDenySteps;
    private int _shadowWouldDowngradeSteps;
    private string _latestPeriod;
    private string _latestExpiresAt = DateTimeOffset.UnixEpoch.ToString("O");
    private int _subSequence;

    private bool _hasOpenedInitialBlock;
    private int _refillsUsed;
    private int _ageReplacementCredits;
    private int _inFlightSteps;
    private int _inFlightScopedSteps;
    private int _inFlightUnscopedSteps;
    private long _inFlightScopedReservedMicroUsd;
    private long _inFlightUnscopedReservedMicroUsd;
    private long _totalScopedActualMicroUsd;
    private long _unallocatedScopedActualMicroUsd;
    private long _unallocatedUnscopedActualMicroUsd;

    private int _stepsCompleted;
    private int _downgradedSteps;
    private bool _salvaged;
    private bool _salvageAttempted;
    private int _salvageNonce;
    private bool _closing;
    private int _disposed;

    /// <summary>
    /// Initializes a new <see cref="RunTranche"/>. Prefer <see cref="IMeterHoldClient.OpenTranche"/>.
    /// </summary>
    internal RunTranche(
        IMeterHoldClient client,
        TrancheOptions options,
        IReadOnlyDictionary<string, RateCardEntry>? clientRateCard = null)
    {
        ArgumentNullException.ThrowIfNull(client);
        ArgumentNullException.ThrowIfNull(options);
        ValidateOptions(options);

        _client = client;
        _options = options;
        _rateCard = TranchePricing.MergeRateCards(clientRateCard, options.RateCard);
        _timeProvider = options.TimeProvider ?? TimeProvider.System;
        _runHardCapMicroUsd = options.RunHardCapMicroUsd;
        _maxRootRunMicroUsd = options.MaxRootRunMicroUsd;
        _trancheMicroUsd = options.TrancheMicroUsd ?? Math.Min(TranchePricing.DefaultTrancheMaxMicroUsd, _runHardCapMicroUsd);
        _maxRefills = options.MaxRefills ?? TranchePricing.DefaultMaxRefills;
        _leaseTtlSeconds = options.LeaseTtlSeconds ?? TranchePricing.DefaultTrancheLeaseTtlSeconds;
        _maxUnflushedMicroUsd = options.MaxUnflushedMicroUsd ?? ((_trancheMicroUsd / 2L) + (_trancheMicroUsd & 1L));
        _ageFlushThreshold = TimeSpan.FromSeconds(AgeFlushRatio * _leaseTtlSeconds);
        _latestPeriod = PeriodFrom(_timeProvider.GetUtcNow());
        _shadowMode = options.ShadowMode;
    }

    /// <summary>
    /// Executes a governed LLM step locally against the tranche budget with automatic cancel-on-throw and settlement.
    /// </summary>
    public async Task<CapSuccess<T>> WithStepAsync<T>(
        TrancheStepRequest request,
        Func<LeaseView, CancellationToken, Task<CapResult<T>>> action,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(action);

        var view = await RunExclusiveAsync(ct => AcquireSubLeaseAsync(request, allowInlineSalvage: true, ct), cancellationToken)
            .ConfigureAwait(false);

        CapResult<T> result;
        try
        {
            result = await action(view, cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            try
            {
                using var cancelCts = new CancellationTokenSource(DisposeTimeout);
                await view.Lease.CancelAsync(cancelCts.Token).ConfigureAwait(false);
            }
#pragma warning disable CA1031 // Preserve caller failure
            catch
            {
                // Best-effort cancel.
            }
#pragma warning restore CA1031
            throw;
        }

        var receipt = await view.Lease.SettleAsync(result.Usage, cancellationToken).ConfigureAwait(false);
        return new CapSuccess<T>(result.Output, receipt);
    }

    /// <summary>
    /// Executes a paid tool action locally against the tranche budget.
    /// </summary>
    public async Task<TrancheHoldActionResult<T>> HoldActionAsync<T>(
        TrancheHoldActionRequest request,
        Func<CancellationToken, Task<T>> action,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(action);

        if (string.IsNullOrEmpty(request.Action))
        {
            throw MeterHoldContext.ValidationError("action is required");
        }

        if (request.EstMicroUsd <= 0)
        {
            throw MeterHoldContext.ValidationError("estMicroUsd must be a positive integer");
        }

        if (request.ActualMicroUsd.HasValue && request.ActualMicroUsd.Value < 0)
        {
            throw MeterHoldContext.ValidationError("actualMicroUsd must be non-negative");
        }

        var stepReq = new TrancheStepRequest
        {
            Kind = "action",
            ActionName = request.Action,
            EstMicroUsd = request.EstMicroUsd,
            MaxOutputTokens = 0,
            StepFingerprint = request.StepFingerprint,
        };

        var view = await RunExclusiveAsync(ct => AcquireSubLeaseAsync(stepReq, allowInlineSalvage: false, ct), cancellationToken)
            .ConfigureAwait(false);

        T value;
        try
        {
            value = await action(cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            var outcome = request.RetryableOnThrow ? SettlementOutcome.FailedRetryable : SettlementOutcome.Cancelled;
            try
            {
                using var cleanupCts = new CancellationTokenSource(DisposeTimeout);
                await RunExclusiveAsync(
                    ct => SettleSubLeaseAsync(
                        view.ReservationId,
                        new SettleRequest { ReservationId = view.ReservationId, Outcome = outcome, ActualMicroUsd = 0 },
                        ct),
                    cleanupCts.Token).ConfigureAwait(false);
            }
#pragma warning disable CA1031 // Preserve action error
            catch
            {
                // Best-effort release.
            }
#pragma warning restore CA1031
            throw;
        }

        var charged = request.ActualMicroUsd ?? request.EstMicroUsd;
        var receipt = await RunExclusiveAsync(
            ct => SettleSubLeaseAsync(
                view.ReservationId,
                new SettleRequest { ReservationId = view.ReservationId, Outcome = SettlementOutcome.Completed, ActualMicroUsd = charged },
                ct),
            cancellationToken).ConfigureAwait(false);

        return new TrancheHoldActionResult<T>(HoldActionDecision.Held, value, receipt, charged);
    }

    /// <summary>
    /// Exposes this tranche as an <see cref="IMeterHoldTransport"/> so any <see cref="MeterHoldClient"/>
    /// or <c>IChatClient</c> middleware pipeline can transparently amortize steps inside this tranche.
    /// </summary>
    public IMeterHoldTransport AsTransport() => new TrancheTransportAdapter(this);

    /// <summary>
    /// Flushes eligible open tranche blocks back to the control plane without closing the tranche.
    /// </summary>
    public Task CheckpointAsync(CancellationToken cancellationToken = default) =>
        RunExclusiveAsync(async ct =>
        {
            await FlushEligibleOpenBlocksAsync(ct).ConfigureAwait(false);
            return true;
        }, cancellationToken);

    /// <summary>
    /// Closes the tranche, settling all remaining open server blocks and persisting the compact <c>meterhold.tranche.v1</c> receipt summary.
    /// Idempotent once closed.
    /// </summary>
    public Task<IReadOnlyList<SettlementReceipt>> CloseAsync(CancellationToken cancellationToken = default) =>
        RunExclusiveAsync(async ct =>
        {
            if (_inFlightSteps > 0)
            {
                var body = new Dictionary<string, JsonElement>(StringComparer.Ordinal)
                {
                    ["error"] = JsonSerializer.SerializeToElement("TRANCHE_BUSY", MeterHoldJsonContext.Default.String),
                    ["tenantId"] = JsonSerializer.SerializeToElement(_options.TenantId, MeterHoldJsonContext.Default.String),
                    ["runId"] = JsonSerializer.SerializeToElement(_options.RunId, MeterHoldJsonContext.Default.String),
                    ["inFlightSteps"] = JsonSerializer.SerializeToElement(_inFlightSteps, MeterHoldJsonContext.Default.Int32),
                };
                throw new MeterHoldDeniedException("TRANCHE_BUSY", 409, body, "Cannot close tranche while steps are in flight.");
            }

            _closing = true;
            var unsettled = _blocks.Where(b => !b.Settled).ToList();
            if (unsettled.Count > 0)
            {
                AssignRemainingOverageToFinalBlocks(unsettled);
                var summaryJson = SerializeSummary(BuildSummary());
                for (var i = 0; i < unsettled.Count; i++)
                {
                    var isFinal = i == unsettled.Count - 1;
                    await SettleBlockAsync(unsettled[i], isFinal ? summaryJson : null, grantAgeCredit: false, ct)
                        .ConfigureAwait(false);
                }
            }

            IReadOnlyList<SettlementReceipt> receipts = _blocks
                .Where(b => b.LastReceipt is not null)
                .Select(b => b.LastReceipt!)
                .ToList();
            return receipts;
        }, cancellationToken);

    /// <summary>
    /// Best-effort async disposal closing any open server blocks using a fresh bounded cleanup token.
    /// </summary>
#pragma warning disable CA2213 // _mutex never allocates AvailableWaitHandle; leaving undisposed prevents ObjectDisposedException races with concurrent or in-flight steps
    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        try
        {
            using var cleanupCts = new CancellationTokenSource(DisposeTimeout);
            await CloseAsync(cleanupCts.Token).ConfigureAwait(false);
        }
#pragma warning disable CA1031 // Disposal must not mask caller exception
        catch
        {
            // Best-effort cleanup.
        }
#pragma warning restore CA1031
    }
#pragma warning restore CA2213

    /// <summary>
    /// Serializes a <see cref="TrancheSummaryV1"/> to JSON guaranteed to fit within <see cref="TranchePricing.TrancheSummaryMaxBytes"/> UTF-8 bytes.
    /// </summary>
    public static string SerializeSummary(TrancheSummaryV1 summary)
    {
        ArgumentNullException.ThrowIfNull(summary);
        var full = JsonSerializer.Serialize(summary, MeterHoldJsonContext.Default.TrancheSummaryV1);
        if (Encoding.UTF8.GetByteCount(full) <= TranchePricing.TrancheSummaryMaxBytes)
        {
            return full;
        }

        var entries = summary.Models
            .OrderByDescending(kv => kv.Value.MicroUsd)
            .ToList();

        for (var keep = entries.Count - 1; keep >= 0; keep--)
        {
            var kept = new Dictionary<string, TrancheModelStats>(keep + 1, StringComparer.Ordinal);
            for (var i = 0; i < keep; i++)
            {
                kept[entries[i].Key] = entries[i].Value;
            }

            var otherCalls = 0;
            long otherIn = 0;
            long otherOut = 0;
            long otherMicro = 0;
            for (var i = keep; i < entries.Count; i++)
            {
                var st = entries[i].Value;
                otherCalls += st.Calls;
                otherIn += st.InputTokens;
                otherOut += st.OutputTokens;
                otherMicro += st.MicroUsd;
            }

            var otherKey = "other";
            if (kept.ContainsKey(otherKey))
            {
                otherKey = "__other__";
                var suffix = 1;
                while (kept.ContainsKey(otherKey))
                {
                    otherKey = string.Create(CultureInfo.InvariantCulture, $"__other_{suffix++}__");
                }
            }
            kept[otherKey] = new TrancheModelStats
            {
                Calls = otherCalls,
                InputTokens = otherIn,
                OutputTokens = otherOut,
                MicroUsd = otherMicro,
            };

            var candidate = summary with { Models = kept };
            var json = JsonSerializer.Serialize(candidate, MeterHoldJsonContext.Default.TrancheSummaryV1);
            if (Encoding.UTF8.GetByteCount(json) <= TranchePricing.TrancheSummaryMaxBytes)
            {
                return json;
            }
        }

        var minimal = summary with { Models = new Dictionary<string, TrancheModelStats>() };
        return JsonSerializer.Serialize(minimal, MeterHoldJsonContext.Default.TrancheSummaryV1);
    }

    private async Task<T> RunExclusiveAsync<T>(Func<CancellationToken, Task<T>> work, CancellationToken cancellationToken)
    {
        await _mutex.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            return await work(cancellationToken).ConfigureAwait(false);
        }
        finally
        {
            _mutex.Release();
        }
    }

    private TrancheSummaryV1 BuildSummary()
    {
        var models = new Dictionary<string, TrancheModelStats>(_models.Count, StringComparer.Ordinal);
        foreach (var kv in _models)
        {
            models[kv.Key] = new TrancheModelStats
            {
                Calls = kv.Value.Calls,
                InputTokens = kv.Value.InputTokens,
                OutputTokens = kv.Value.OutputTokens,
                MicroUsd = kv.Value.MicroUsd,
            };
        }

        return new TrancheSummaryV1
        {
            Kind = "meterhold.tranche.v1",
            StepsCompleted = _stepsCompleted,
            DowngradedSteps = _downgradedSteps,
            Salvaged = _salvaged,
            ShadowMode = _shadowMode ? true : null,
            ShadowWouldDenySteps = _shadowWouldDenySteps > 0 ? _shadowWouldDenySteps : null,
            ShadowWouldDowngradeSteps = _shadowWouldDowngradeSteps > 0 ? _shadowWouldDowngradeSteps : null,
            Models = models,
        };
    }

    private async Task<LeaseView> AcquireSubLeaseAsync(
        TrancheStepRequest request,
        bool allowInlineSalvage,
        CancellationToken cancellationToken)
    {
        if (_closing)
        {
            throw ClosedError();
        }

        if (!allowInlineSalvage &&
            _pendingTransportSalvages.Count > 0 &&
            !string.IsNullOrEmpty(request.IdempotencyKey))
        {
            var requestedSalvageModel = request.Model ?? string.Empty;
            var idx = _pendingTransportSalvages.FindIndex(t =>
                string.Equals(t.SalvageIdempotencyKey, request.IdempotencyKey, StringComparison.Ordinal) &&
                (string.Equals(t.ExpectedSalvageModel, requestedSalvageModel, StringComparison.Ordinal) ||
                 string.Equals(t.OriginalRequestedModel, requestedSalvageModel, StringComparison.Ordinal)));

            if (idx >= 0)
            {
                var ticket = _pendingTransportSalvages[idx];
                _pendingTransportSalvages.RemoveAt(idx);
                if (!ticket.Allow)
                {
                    throw ticket.TriggerError;
                }

                var salvageModel = ticket.ExpectedSalvageModel;
                ValidateNonNegativeStepTokens(request);
                var salvageTokens = new TokenCounts(
                    request.EstimatedInputTokens ?? 0,
                    request.MaxOutputTokens ?? request.MaxTokens ?? 512,
                    request.CacheReadTokens ?? 0,
                    request.CacheWriteTokens ?? 0,
                    request.ReasoningTokens ?? 0);
                var entry = TranchePricing.LookupRate(_rateCard, salvageModel);
                return await AcquireSalvageSubLeaseAsync(
                    request,
                    ticket.OriginalRequestedModel,
                    entry,
                    entry is null ? null : new ResolvedCandidateFallback(salvageModel, entry),
                    salvageTokens,
                    ticket.TriggerError,
                    cancellationToken).ConfigureAwait(false);
            }
        }

        if (!string.IsNullOrEmpty(request.TenantId) && !string.Equals(request.TenantId, _options.TenantId, StringComparison.Ordinal))
        {
            throw MeterHoldContext.ValidationError("step tenantId does not match tranche tenantId");
        }

        if (!string.IsNullOrEmpty(request.RunId) && !string.Equals(request.RunId, _options.RunId, StringComparison.Ordinal))
        {
            throw MeterHoldContext.ValidationError("step runId does not match tranche runId");
        }

        if (HasAgedOpenBlock())
        {
            try
            {
                await FlushEligibleOpenBlocksAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (MeterHoldUnavailableException)
            {
                // Keep step moving when optional age checkpoint fails transiently.
            }
        }

        if (string.Equals(request.Kind, "action", StringComparison.Ordinal))
        {
            return await AcquireActionSubLeaseAsync(request, cancellationToken).ConfigureAwait(false);
        }

        return await AcquireLlmSubLeaseAsync(request, allowInlineSalvage, cancellationToken).ConfigureAwait(false);
    }

    private async Task<LeaseView> AcquireActionSubLeaseAsync(TrancheStepRequest request, CancellationToken cancellationToken)
    {
        if (string.IsNullOrEmpty(request.ActionName))
        {
            throw MeterHoldContext.ValidationError("actionName is required for an action hold");
        }

        if (!request.EstMicroUsd.HasValue || request.EstMicroUsd.Value <= 0)
        {
            throw MeterHoldContext.ValidationError("estMicroUsd is required for an action hold");
        }

        var estMicroUsd = request.EstMicroUsd.Value;
        var requestedModel = !string.IsNullOrEmpty(request.Model) ? request.Model : $"action:{request.ActionName}";

        var loopDetected = false;
        if (!string.IsNullOrEmpty(request.StepFingerprint))
        {
            var maxRepeats = ValidateMaxIdenticalStepRepeats(request.MaxIdenticalStepRepeats);
            var verdict = EvaluateLoop(_recentFingerprints, request.StepFingerprint, maxRepeats);
            if (verdict is not null)
            {
                if (!_shadowMode)
                {
                    throw LoopDetectedError(verdict, suggestedRescueModel: null);
                }

                loopDetected = true;
            }
        }

        var exceedsLocalRunHeadroom = estMicroUsd > RemainingLocalRunHeadroom();
        var needsOverLimitRefill = WouldExceedMaxRefills(estMicroUsd);

        if (!_shadowMode && exceedsLocalRunHeadroom && _hasOpenedInitialBlock)
        {
            throw RunBudgetExceededError(estMicroUsd, suggestedRescueModel: null);
        }

        var wasShadowBeforeBlock = _shadowMode;
        await EnsureOpenBlockCapacityAsync(estMicroUsd, includeRunScope: true, cancellationToken).ConfigureAwait(false);

        if (_shadowMode)
        {
            if (loopDetected || exceedsLocalRunHeadroom || (wasShadowBeforeBlock && needsOverLimitRefill))
            {
                _shadowWouldDenySteps++;
            }
        }

        if (!string.IsNullOrEmpty(request.StepFingerprint))
        {
            AppendFingerprint(request.StepFingerprint);
        }

        return RegisterSubLease(
            kind: "action",
            requestedModel: requestedModel,
            approvedModel: requestedModel,
            estMicroUsd: estMicroUsd,
            scopedHoldMicroUsd: estMicroUsd,
            unscopedHoldMicroUsd: 0,
            usesUnscopedCapacity: false,
            downgraded: false,
            isSalvageTurn: false);
    }

    private async Task<LeaseView> AcquireLlmSubLeaseAsync(
        TrancheStepRequest request,
        bool allowInlineSalvage,
        CancellationToken cancellationToken)
    {
        var requestedModel = request.Model ?? string.Empty;
        if (string.IsNullOrEmpty(requestedModel))
        {
            throw MeterHoldContext.ValidationError("model is required");
        }

        ValidateNonNegativeStepTokens(request);

        var tokens = new TokenCounts(
            request.EstimatedInputTokens ?? 0,
            request.MaxOutputTokens ?? request.MaxTokens ?? TranchePricing.DefaultTrancheMaxOutputTokens,
            request.CacheReadTokens ?? 0,
            request.CacheWriteTokens ?? 0,
            request.ReasoningTokens ?? 0);

        var (primaryEstMicroUsd, primaryEntry) = TranchePricing.QuotePrimaryLlmMicroUsd(
            _rateCard,
            requestedModel,
            tokens,
            request.EstMicroUsd);
        var fallback = TranchePricing.ResolveCandidateFallback(
            _rateCard,
            requestedModel,
            request.FallbackModel,
            _options.FallbackModel,
            primaryEntry);
        long? fallbackEstMicroUsd = fallback is null ? null : TranchePricing.QuoteModelTokens(tokens, fallback.Entry);
        var suggestedRescueModel = fallback?.Model;
        var primaryHold = Math.Max(1L, primaryEstMicroUsd);

        var loopDetected = false;
        if (!string.IsNullOrEmpty(request.StepFingerprint))
        {
            var maxRepeats = ValidateMaxIdenticalStepRepeats(request.MaxIdenticalStepRepeats);
            var verdict = EvaluateLoop(_recentFingerprints, request.StepFingerprint, maxRepeats);
            if (verdict is not null)
            {
                if (!_shadowMode)
                {
                    var loopError = LoopDetectedError(verdict, suggestedRescueModel);
                    return await RouteLlmLoopOrRunCapDenialAsync(
                        request,
                        allowInlineSalvage,
                        requestedModel,
                        primaryEntry,
                        fallback,
                        tokens,
                        loopError,
                        cancellationToken).ConfigureAwait(false);
                }

                loopDetected = true;
            }
        }

        var remainingRunHeadroom = RemainingLocalRunHeadroom();

        if (_shadowMode)
        {
            var needsOverLimitRefill = WouldExceedMaxRefills(primaryHold);
            var fallbackFitsHeadroom = fallback is not null && fallbackEstMicroUsd.HasValue && Math.Max(1L, fallbackEstMicroUsd.Value) <= remainingRunHeadroom;
            var fallbackNeedsOverLimitRefill = fallback is not null && fallbackEstMicroUsd.HasValue && WouldExceedMaxRefills(Math.Max(1L, fallbackEstMicroUsd.Value));

            await EnsureOpenBlockCapacityAsync(primaryHold, includeRunScope: true, cancellationToken).ConfigureAwait(false);

            if (loopDetected)
            {
                _shadowWouldDenySteps++;
            }
            else if (primaryHold > remainingRunHeadroom)
            {
                if (fallbackFitsHeadroom && !fallbackNeedsOverLimitRefill)
                {
                    _shadowWouldDowngradeSteps++;
                }
                else
                {
                    _shadowWouldDenySteps++;
                }
            }
            else if (needsOverLimitRefill)
            {
                _shadowWouldDenySteps++;
            }
            else if (_tenantStatus == TenantBudgetStatus.Throttled && fallback is not null && fallbackEstMicroUsd.HasValue)
            {
                if (!fallbackFitsHeadroom || fallbackNeedsOverLimitRefill)
                {
                    _shadowWouldDenySteps++;
                }
                else
                {
                    _shadowWouldDowngradeSteps++;
                }
            }

            if (!string.IsNullOrEmpty(request.StepFingerprint))
            {
                AppendFingerprint(request.StepFingerprint);
            }

            return RegisterSubLease(
                kind: "llm",
                requestedModel: requestedModel,
                approvedModel: requestedModel,
                estMicroUsd: primaryEstMicroUsd,
                scopedHoldMicroUsd: primaryHold,
                unscopedHoldMicroUsd: 0,
                usesUnscopedCapacity: false,
                downgraded: false,
                isSalvageTurn: false);
        }

        var approvedModel = requestedModel;
        var estMicroUsd = primaryEstMicroUsd;
        var downgraded = false;
        var tentativeHeadroomDowngrade = false;
        var tentativeInitialRunOverflow = false;

        if (_tenantStatus == TenantBudgetStatus.Throttled && fallback is not null && fallbackEstMicroUsd.HasValue)
        {
            approvedModel = fallback.Model;
            estMicroUsd = fallbackEstMicroUsd.Value;
            downgraded = true;
        }
        else if (primaryHold > remainingRunHeadroom &&
                 fallback is not null &&
                 fallbackEstMicroUsd.HasValue &&
                 Math.Max(1L, fallbackEstMicroUsd.Value) <= remainingRunHeadroom)
        {
            approvedModel = fallback.Model;
            estMicroUsd = fallbackEstMicroUsd.Value;
            downgraded = true;
            tentativeHeadroomDowngrade = true;
        }

        var effectiveHoldMicroUsd = Math.Max(1L, estMicroUsd);

        if (effectiveHoldMicroUsd > remainingRunHeadroom)
        {
            if (_hasOpenedInitialBlock)
            {
                var runError = RunBudgetExceededError(effectiveHoldMicroUsd, suggestedRescueModel);
                return await RouteLlmLoopOrRunCapDenialAsync(
                    request,
                    allowInlineSalvage,
                    requestedModel,
                    primaryEntry,
                    fallback,
                    tokens,
                    runError,
                    cancellationToken).ConfigureAwait(false);
            }

            tentativeInitialRunOverflow = true;
        }

        try
        {
            await EnsureOpenBlockCapacityAsync(effectiveHoldMicroUsd, includeRunScope: true, cancellationToken)
                .ConfigureAwait(false);
        }
        catch (MeterHoldDeniedException capacityError) when (string.Equals(capacityError.Code, "RUN_BUDGET_EXCEEDED", StringComparison.Ordinal))
        {
            return await RouteLlmLoopOrRunCapDenialAsync(
                request,
                allowInlineSalvage,
                requestedModel,
                primaryEntry,
                fallback,
                tokens,
                WithSuggestedRescueModel(capacityError, suggestedRescueModel),
                cancellationToken).ConfigureAwait(false);
        }

        if (_shadowMode)
        {
            if (tentativeInitialRunOverflow)
            {
                _shadowWouldDenySteps++;
            }
            else if (tentativeHeadroomDowngrade ||
                     (_tenantStatus == TenantBudgetStatus.Throttled && fallback is not null && fallbackEstMicroUsd.HasValue))
            {
                _shadowWouldDowngradeSteps++;
            }

            if (downgraded)
            {
                approvedModel = requestedModel;
                estMicroUsd = primaryEstMicroUsd;
                downgraded = false;
                await EnsureOpenBlockCapacityAsync(primaryHold, includeRunScope: true, cancellationToken).ConfigureAwait(false);
            }
        }
        else if (!downgraded &&
                 _tenantStatus == TenantBudgetStatus.Throttled &&
                 fallback is not null &&
                 fallbackEstMicroUsd.HasValue)
        {
            var effectiveFallbackHold = Math.Max(1L, fallbackEstMicroUsd.Value);
            if (effectiveFallbackHold > remainingRunHeadroom)
            {
                var runError = RunBudgetExceededError(effectiveFallbackHold, suggestedRescueModel);
                return await RouteLlmLoopOrRunCapDenialAsync(
                    request,
                    allowInlineSalvage,
                    requestedModel,
                    primaryEntry,
                    fallback,
                    tokens,
                    runError,
                    cancellationToken).ConfigureAwait(false);
            }

            if (effectiveFallbackHold > effectiveHoldMicroUsd)
            {
                try
                {
                    await EnsureOpenBlockCapacityAsync(effectiveFallbackHold, includeRunScope: true, cancellationToken)
                        .ConfigureAwait(false);
                }
                catch (MeterHoldDeniedException capacityError) when (string.Equals(capacityError.Code, "RUN_BUDGET_EXCEEDED", StringComparison.Ordinal))
                {
                    return await RouteLlmLoopOrRunCapDenialAsync(
                        request,
                        allowInlineSalvage,
                        requestedModel,
                        primaryEntry,
                        fallback,
                        tokens,
                        WithSuggestedRescueModel(capacityError, suggestedRescueModel),
                        cancellationToken).ConfigureAwait(false);
                }
            }

            approvedModel = fallback.Model;
            estMicroUsd = fallbackEstMicroUsd.Value;
            downgraded = true;
        }

        if (!string.IsNullOrEmpty(request.StepFingerprint))
        {
            AppendFingerprint(request.StepFingerprint);
        }

        return RegisterSubLease(
            kind: "llm",
            requestedModel: requestedModel,
            approvedModel: approvedModel,
            estMicroUsd: estMicroUsd,
            scopedHoldMicroUsd: Math.Max(1L, estMicroUsd),
            unscopedHoldMicroUsd: 0,
            usesUnscopedCapacity: false,
            downgraded: downgraded,
            isSalvageTurn: false);
    }

    private async Task<LeaseView> RouteLlmLoopOrRunCapDenialAsync(
        TrancheStepRequest request,
        bool allowInlineSalvage,
        string requestedModel,
        RateCardEntry? primaryEntry,
        ResolvedCandidateFallback? fallback,
        TokenCounts tokens,
        MeterHoldDeniedException denialError,
        CancellationToken cancellationToken)
    {
        if (request.OnLoopOrRunCap == LoopPolicy.SalvageFinalAnswer)
        {
            if (allowInlineSalvage)
            {
                if (!_salvageAttempted)
                {
                    return await AcquireSalvageSubLeaseAsync(
                        request,
                        requestedModel,
                        primaryEntry,
                        fallback,
                        tokens,
                        denialError,
                        cancellationToken).ConfigureAwait(false);
                }
            }
            else
            {
                var allow = !_salvageAttempted;
                if (allow)
                {
                    _salvageAttempted = true;
                }

                var rawKey = string.Create(CultureInfo.InvariantCulture, $"mh_salvage_{++_salvageNonce}_{_options.RunId}");
                var salvageKey = rawKey.Length <= 128 ? rawKey : rawKey[..128];
                var expectedModel = fallback?.Model ?? request.FallbackModel ?? _options.FallbackModel ?? primaryEntry?.FallbackModel ?? requestedModel;

                _pendingTransportSalvages.Add(new PendingTransportSalvageTicket(
                    salvageKey,
                    allow,
                    denialError,
                    requestedModel,
                    expectedModel));

                var body = new Dictionary<string, JsonElement>(denialError.Body, StringComparer.Ordinal)
                {
                    ["salvageIdempotencyKey"] = JsonSerializer.SerializeToElement(salvageKey, MeterHoldJsonContext.Default.String),
                };
                throw new MeterHoldDeniedException(denialError.Code, denialError.StatusCode, body, denialError.Message);
            }
        }

        throw denialError;
    }

    private async Task<LeaseView> AcquireSalvageSubLeaseAsync(
        TrancheStepRequest request,
        string requestedModel,
        RateCardEntry? primaryEntry,
        ResolvedCandidateFallback? fallback,
        TokenCounts tokens,
        MeterHoldDeniedException triggerError,
        CancellationToken cancellationToken)
    {
        _salvageAttempted = true;
        var salvageModel = fallback?.Model ?? request.FallbackModel ?? _options.FallbackModel ?? primaryEntry?.FallbackModel ?? requestedModel;
        var salvageTokens = new TokenCounts(
            tokens.Input,
            Math.Min(request.MaxOutputTokens ?? request.MaxTokens ?? 512L, 512L),
            tokens.CacheRead,
            tokens.CacheWrite,
            Math.Min(tokens.Reasoning, 512L));

        var salvageEntry = TranchePricing.LookupRate(_rateCard, salvageModel);
        long salvageEstMicroUsd;
        if (salvageEntry is not null)
        {
            salvageEstMicroUsd = TranchePricing.QuoteModelTokens(salvageTokens, salvageEntry);
        }
        else if (string.Equals(salvageModel, requestedModel, StringComparison.Ordinal) && request.EstMicroUsd.HasValue)
        {
            salvageEstMicroUsd = request.EstMicroUsd.Value;
        }
        else
        {
            throw triggerError;
        }

        var effectiveSalvageHold = Math.Max(1L, salvageEstMicroUsd);
        var remainingRunHeadroom = RemainingLocalRunHeadroom();
        long scopedHoldMicroUsd = 0;
        long unscopedHoldMicroUsd = 0;
        var usesUnscopedCapacity = false;

        async Task AssignUnscopedOrMixedSalvageAsync()
        {
            var usableOpenScoped = HasUnsettledBlock(true)
                ? Math.Max(0L, Math.Min(remainingRunHeadroom, NetOpenAvailable(true)))
                : 0L;
            scopedHoldMicroUsd = Math.Min(effectiveSalvageHold, usableOpenScoped);
            unscopedHoldMicroUsd = effectiveSalvageHold - scopedHoldMicroUsd;
            if (unscopedHoldMicroUsd > 0)
            {
                usesUnscopedCapacity = true;
                await EnsureOpenBlockCapacityAsync(unscopedHoldMicroUsd, includeRunScope: false, cancellationToken)
                    .ConfigureAwait(false);
            }
        }

        try
        {
            if (HasUnsettledBlock(true) && NetOpenAvailable(true) >= effectiveSalvageHold && effectiveSalvageHold <= remainingRunHeadroom)
            {
                scopedHoldMicroUsd = effectiveSalvageHold;
            }
            else if (!string.Equals(triggerError.Code, "RUN_BUDGET_EXCEEDED", StringComparison.Ordinal) &&
                     effectiveSalvageHold <= remainingRunHeadroom)
            {
                try
                {
                    await EnsureOpenBlockCapacityAsync(effectiveSalvageHold, includeRunScope: true, cancellationToken)
                        .ConfigureAwait(false);
                    scopedHoldMicroUsd = effectiveSalvageHold;
                }
                catch (MeterHoldDeniedException scopedErr) when (
                    string.Equals(scopedErr.Code, "RUN_BUDGET_EXCEEDED", StringComparison.Ordinal) &&
                    !string.Equals(scopedErr.TryGetBodyString("reason"), "MAX_REFILLS_EXCEEDED", StringComparison.Ordinal))
                {
                    await AssignUnscopedOrMixedSalvageAsync().ConfigureAwait(false);
                }
            }
            else
            {
                await AssignUnscopedOrMixedSalvageAsync().ConfigureAwait(false);
            }
        }
        catch (MeterHoldException)
        {
            throw triggerError;
        }

        return RegisterSubLease(
            kind: "llm",
            requestedModel: requestedModel,
            approvedModel: salvageModel,
            estMicroUsd: salvageEstMicroUsd,
            scopedHoldMicroUsd: scopedHoldMicroUsd,
            unscopedHoldMicroUsd: unscopedHoldMicroUsd,
            usesUnscopedCapacity: usesUnscopedCapacity,
            downgraded: true,
            isSalvageTurn: true);
    }

    private LeaseView RegisterSubLease(
        string kind,
        string requestedModel,
        string approvedModel,
        long estMicroUsd,
        long scopedHoldMicroUsd,
        long unscopedHoldMicroUsd,
        bool usesUnscopedCapacity,
        bool downgraded,
        bool isSalvageTurn)
    {
        var subId = string.Create(CultureInfo.InvariantCulture, $"tranche_sub_{++_subSequence}");
        var expiresAt = _latestExpiresAt;
        var subLease = new InFlightSubLease(
            subId,
            kind,
            requestedModel,
            approvedModel,
            estMicroUsd,
            scopedHoldMicroUsd,
            unscopedHoldMicroUsd,
            usesUnscopedCapacity,
            downgraded,
            isSalvageTurn,
            expiresAt);

        _inFlightSubLeases[subId] = subLease;
        _inFlightSteps++;
        if (!usesUnscopedCapacity || scopedHoldMicroUsd > 0)
        {
            _inFlightScopedSteps++;
        }

        if (usesUnscopedCapacity)
        {
            _inFlightUnscopedSteps++;
        }

        _inFlightScopedReservedMicroUsd += scopedHoldMicroUsd;
        _inFlightUnscopedReservedMicroUsd += unscopedHoldMicroUsd;

        var lease = new ReservationLease(
            subId,
            approvedModel,
            downgraded,
            (settleReq, ct) => RunExclusiveAsync(token => SettleSubLeaseAsync(subId, settleReq, token), ct),
            isSalvageTurn ? new SettleExtras { IsSalvageTurn = true } : null,
            _tenantStatus);

        return new LeaseView
        {
            ReservationId = subId,
            ApprovedModel = approvedModel,
            Downgraded = downgraded,
            EstMicroUsd = estMicroUsd,
            ExpiresAt = expiresAt,
            IsSalvageTurn = isSalvageTurn,
            DisableTools = isSalvageTurn,
            Lease = lease,
        };
    }

    private async Task<SettlementReceipt> SettleSubLeaseAsync(
        string subReservationId,
        SettleRequest request,
        CancellationToken cancellationToken)
    {
        if (_completedSubReceipts.TryGetValue(subReservationId, out var cached))
        {
            return cached;
        }

        if (_closing)
        {
            throw ClosedError(subReservationId);
        }

        if (!_inFlightSubLeases.TryGetValue(subReservationId, out var subLease))
        {
            var body = new Dictionary<string, JsonElement>(StringComparer.Ordinal)
            {
                ["error"] = JsonSerializer.SerializeToElement("RESERVATION_NOT_FOUND", MeterHoldJsonContext.Default.String),
                ["reservationId"] = JsonSerializer.SerializeToElement(subReservationId, MeterHoldJsonContext.Default.String),
            };
            throw new MeterHoldDeniedException("RESERVATION_NOT_FOUND", 404, body);
        }

        var outcome = request.Outcome;
        var inputTokens = Math.Max(0L, request.InputTokens ?? 0L);
        var outputTokens = Math.Max(0L, request.OutputTokens ?? 0L);
        var cacheReadTokens = Math.Max(0L, request.CacheReadTokens ?? 0L);
        var cacheWriteTokens = Math.Max(0L, request.CacheWriteTokens ?? 0L);
        var reasoningTokens = Math.Max(0L, request.ReasoningTokens ?? 0L);

        long actualMicroUsd = 0;
        if (outcome == SettlementOutcome.Completed)
        {
            if (request.ActualMicroUsd.HasValue && request.ActualMicroUsd.Value >= 0)
            {
                actualMicroUsd = request.ActualMicroUsd.Value;
            }
            else if (string.Equals(subLease.Kind, "action", StringComparison.Ordinal))
            {
                actualMicroUsd = subLease.EstMicroUsd;
            }
            else if (!request.ActualMicroUsd.HasValue &&
                     !request.InputTokens.HasValue &&
                     !request.OutputTokens.HasValue &&
                     !request.CacheReadTokens.HasValue &&
                     !request.CacheWriteTokens.HasValue &&
                     !request.ReasoningTokens.HasValue)
            {
                actualMicroUsd = subLease.EstMicroUsd;
            }
            else
            {
                var entry = TranchePricing.LookupRate(_rateCard, subLease.ApprovedModel);
                if (entry is null)
                {
                    var body = new Dictionary<string, JsonElement>(StringComparer.Ordinal)
                    {
                        ["error"] = JsonSerializer.SerializeToElement("UNKNOWN_MODEL", MeterHoldJsonContext.Default.String),
                        ["model"] = JsonSerializer.SerializeToElement(subLease.ApprovedModel, MeterHoldJsonContext.Default.String),
                    };
                    throw new MeterHoldDeniedException("UNKNOWN_MODEL", 400, body);
                }

                actualMicroUsd = TranchePricing.QuoteModelTokens(
                    new TokenCounts(inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens),
                    entry);
            }
        }

        _inFlightSubLeases.Remove(subReservationId);
        _inFlightSteps = Math.Max(0, _inFlightSteps - 1);
        if (!subLease.UsesUnscopedCapacity || subLease.ScopedHoldMicroUsd > 0)
        {
            _inFlightScopedSteps = Math.Max(0, _inFlightScopedSteps - 1);
        }

        if (subLease.UsesUnscopedCapacity)
        {
            _inFlightUnscopedSteps = Math.Max(0, _inFlightUnscopedSteps - 1);
        }

        _inFlightScopedReservedMicroUsd = Math.Max(0L, _inFlightScopedReservedMicroUsd - subLease.ScopedHoldMicroUsd);
        _inFlightUnscopedReservedMicroUsd = Math.Max(0L, _inFlightUnscopedReservedMicroUsd - subLease.UnscopedHoldMicroUsd);

        if (outcome == SettlementOutcome.Completed)
        {
            _stepsCompleted++;
            if (!string.Equals(subLease.ApprovedModel, subLease.RequestedModel, StringComparison.Ordinal))
            {
                _downgradedSteps++;
            }

            if (subLease.IsSalvageTurn || request.IsSalvageTurn == true)
            {
                _salvaged = true;
                _salvageAttempted = true;
            }

            if (!_models.TryGetValue(subLease.ApprovedModel, out var stats))
            {
                stats = new MutableModelStats();
                _models[subLease.ApprovedModel] = stats;
            }

            stats.Calls++;
            stats.InputTokens += inputTokens;
            stats.OutputTokens += outputTokens;
            stats.MicroUsd += actualMicroUsd;

            if (!subLease.UsesUnscopedCapacity)
            {
                _totalScopedActualMicroUsd = SaturatingAdd(_totalScopedActualMicroUsd, actualMicroUsd);
                _unallocatedScopedActualMicroUsd = SaturatingAdd(_unallocatedScopedActualMicroUsd, actualMicroUsd);
                AllocatePendingActualsWithinReserved(includeRunScope: true);
            }
            else if (subLease.ScopedHoldMicroUsd == 0)
            {
                _unallocatedUnscopedActualMicroUsd = SaturatingAdd(_unallocatedUnscopedActualMicroUsd, actualMicroUsd);
                AllocatePendingActualsWithinReserved(includeRunScope: false);
            }
            else
            {
                var scopedPortion = Math.Min(actualMicroUsd, subLease.ScopedHoldMicroUsd);
                var unscopedPortion = actualMicroUsd - scopedPortion;
                _totalScopedActualMicroUsd = SaturatingAdd(_totalScopedActualMicroUsd, scopedPortion);
                _unallocatedScopedActualMicroUsd = SaturatingAdd(_unallocatedScopedActualMicroUsd, scopedPortion);
                AllocatePendingActualsWithinReserved(includeRunScope: true);
                _unallocatedUnscopedActualMicroUsd = SaturatingAdd(_unallocatedUnscopedActualMicroUsd, unscopedPortion);
                AllocatePendingActualsWithinReserved(includeRunScope: false);
            }
        }

        var receipt = new SettlementReceipt
        {
            ReservationId = subReservationId,
            TenantId = _options.TenantId,
            Period = _latestPeriod,
            RequestedModel = subLease.RequestedModel,
            ApprovedModel = subLease.ApprovedModel,
            ActualMicroUsd = actualMicroUsd,
            SettledAt = _timeProvider.GetUtcNow().ToString("O"),
            CostCategory = _options.CostCategory,
        };
        _completedSubReceipts[subReservationId] = receipt;

        if (ShouldTriggerCheckpoint())
        {
            try
            {
                await FlushEligibleOpenBlocksAsync(cancellationToken).ConfigureAwait(false);
            }
            catch (MeterHoldUnavailableException)
            {
                // Checkpoint settlement is best-effort on transient control-plane hiccups.
            }
        }

        return receipt;
    }

    private bool WouldExceedMaxRefills(long requiredEstMicroUsd)
    {
        var effective = Math.Max(1L, requiredEstMicroUsd);
        if (HasUnsettledBlock(true) && NetOpenAvailable(true) >= effective)
        {
            return false;
        }

        return _hasOpenedInitialBlock && _ageReplacementCredits == 0 && _refillsUsed >= _maxRefills;
    }

    private async Task EnsureOpenBlockCapacityAsync(
        long requiredEstMicroUsd,
        bool includeRunScope,
        CancellationToken cancellationToken)
    {
        var effectiveRequired = Math.Max(1L, requiredEstMicroUsd);
        var netOpenAvailable = NetOpenAvailable(includeRunScope);
        if (HasUnsettledBlock(includeRunScope) && netOpenAvailable >= effectiveRequired)
        {
            return;
        }

        var delta128 = (Int128)effectiveRequired - (Int128)netOpenAvailable;
        var neededDelta = delta128 <= 1 ? 1L : (delta128 >= long.MaxValue ? long.MaxValue : (long)delta128);
        var isInitialBlock = !_hasOpenedInitialBlock;

        if (!_shadowMode && !isInitialBlock && _ageReplacementCredits == 0 && _refillsUsed >= _maxRefills)
        {
            var body = new Dictionary<string, JsonElement>(StringComparer.Ordinal)
            {
                ["error"] = JsonSerializer.SerializeToElement("RUN_BUDGET_EXCEEDED", MeterHoldJsonContext.Default.String),
                ["reason"] = JsonSerializer.SerializeToElement("MAX_REFILLS_EXCEEDED", MeterHoldJsonContext.Default.String),
                ["tenantId"] = JsonSerializer.SerializeToElement(_options.TenantId, MeterHoldJsonContext.Default.String),
                ["runId"] = JsonSerializer.SerializeToElement(_options.RunId, MeterHoldJsonContext.Default.String),
                ["maxRefills"] = JsonSerializer.SerializeToElement(_maxRefills, MeterHoldJsonContext.Default.Int32),
                ["refillsUsed"] = JsonSerializer.SerializeToElement(_refillsUsed, MeterHoldJsonContext.Default.Int32),
            };
            throw new MeterHoldDeniedException("RUN_BUDGET_EXCEEDED", 429, body);
        }

        var blockMicroUsd = includeRunScope ? Math.Max(_trancheMicroUsd, neededDelta) : neededDelta;
        if (includeRunScope)
        {
            var backendRunHeadroom = BackendRunHeadroom();
            if (backendRunHeadroom < neededDelta)
            {
                if (!_shadowMode && !isInitialBlock)
                {
                    throw RunBudgetExceededError(neededDelta, suggestedRescueModel: null);
                }
            }
            else
            {
                blockMicroUsd = Math.Min(blockMicroUsd, backendRunHeadroom);
            }

            if (_options.RootRunId is not null && _maxRootRunMicroUsd.HasValue)
            {
                var backendRootHeadroom = BackendRootRunHeadroom();
                if (backendRootHeadroom < neededDelta)
                {
                    if (!_shadowMode && !isInitialBlock)
                    {
                        throw RootRunBudgetExceededError(neededDelta, suggestedRescueModel: null);
                    }
                }
                else
                {
                    blockMicroUsd = Math.Min(blockMicroUsd, backendRootHeadroom);
                }
            }
        }

        var reserveReq = new ReserveRequest
        {
            TenantId = _options.TenantId,
            Kind = "action",
            ActionName = "meterhold.tranche",
            EstMicroUsd = blockMicroUsd,
            MaxOutputTokens = 0,
            RunId = includeRunScope ? _options.RunId : null,
            RunHardCapMicroUsd = includeRunScope ? _runHardCapMicroUsd : null,
            RootRunId = includeRunScope && _options.RootRunId is not null && _maxRootRunMicroUsd.HasValue ? _options.RootRunId : null,
            MaxRootRunMicroUsd = includeRunScope && _options.RootRunId is not null && _maxRootRunMicroUsd.HasValue ? _maxRootRunMicroUsd : null,
            CostCategory = _options.CostCategory,
            LeaseTtlSeconds = _leaseTtlSeconds,
        };

        var reserved = await ReserveBlockWithShrinkAsync(reserveReq, blockMicroUsd, neededDelta, cancellationToken)
            .ConfigureAwait(false);

        if (isInitialBlock)
        {
            _hasOpenedInitialBlock = true;
        }
        else if (_ageReplacementCredits > 0)
        {
            _ageReplacementCredits--;
        }
        else
        {
            _refillsUsed++;
        }

        if (reserved.TenantStatus.HasValue)
        {
            _tenantStatus = reserved.TenantStatus;
        }

        if (reserved.ShadowMode == true || reserved.TenantStatus == TenantBudgetStatus.Shadow)
        {
            _shadowMode = true;
        }

        if (!string.IsNullOrEmpty(reserved.Period))
        {
            _latestPeriod = reserved.Period;
        }

        _latestExpiresAt = reserved.ExpiresAt;

        _blocks.Add(new TrancheBlock(
            reserved.ReservationId,
            reserved.EstMicroUsd,
            _timeProvider.GetUtcNow(),
            includeRunScope));

        AllocatePendingActualsWithinReserved(includeRunScope);
    }

    private async Task<ReserveResponse> ReserveBlockWithShrinkAsync(
        ReserveRequest request,
        long blockMicroUsd,
        long stepNeededMicroUsd,
        CancellationToken cancellationToken)
    {
        try
        {
            return await _client.ReserveAsync(request, skipRunScope: true, cancellationToken).ConfigureAwait(false);
        }
        catch (MeterHoldDeniedException ex) when (ex.StatusCode == 429 && string.Equals(ex.Code, "BUDGET_EXCEEDED", StringComparison.Ordinal))
        {
            var remaining = ExtractRemainingTenantHeadroom(ex);
            if (remaining.HasValue && remaining.Value >= stepNeededMicroUsd && remaining.Value < blockMicroUsd)
            {
                return await _client.ReserveAsync(
                    request with { EstMicroUsd = remaining.Value },
                    skipRunScope: true,
                    cancellationToken).ConfigureAwait(false);
            }

            throw;
        }
    }

    private void AllocatePendingActualsWithinReserved(bool includeRunScope)
    {
        var pending = includeRunScope ? _unallocatedScopedActualMicroUsd : _unallocatedUnscopedActualMicroUsd;
        if (pending <= 0)
        {
            return;
        }

        foreach (var block in _blocks)
        {
            if (block.Settled || block.IncludesRunScope != includeRunScope)
            {
                continue;
            }

            var capacity = Math.Max(0L, block.ReservedMicroUsd - block.AllocatedActualMicroUsd);
            if (capacity <= 0)
            {
                continue;
            }

            var take = Math.Min(pending, capacity);
            block.AllocatedActualMicroUsd += take;
            pending -= take;
            if (pending <= 0)
            {
                break;
            }
        }

        if (includeRunScope)
        {
            _unallocatedScopedActualMicroUsd = pending;
        }
        else
        {
            _unallocatedUnscopedActualMicroUsd = pending;
        }
    }

    private void AssignRemainingOverageToFinalBlocks(List<TrancheBlock> unsettled)
    {
        if (unsettled.Count == 0)
        {
            return;
        }

        if (_unallocatedScopedActualMicroUsd > 0)
        {
            var target = unsettled.FindLast(b => b.IncludesRunScope) ?? unsettled[^1];
            target.AllocatedActualMicroUsd += _unallocatedScopedActualMicroUsd;
            _unallocatedScopedActualMicroUsd = 0;
        }

        if (_unallocatedUnscopedActualMicroUsd > 0)
        {
            var target = unsettled.FindLast(b => !b.IncludesRunScope) ?? unsettled[^1];
            target.AllocatedActualMicroUsd += _unallocatedUnscopedActualMicroUsd;
            _unallocatedUnscopedActualMicroUsd = 0;
        }
    }

    private bool HasUnsettledBlock(bool includeRunScope) =>
        _blocks.Any(b => !b.Settled && b.IncludesRunScope == includeRunScope);

    private bool HasAgedOpenBlock()
    {
        var now = _timeProvider.GetUtcNow();
        return _blocks.Any(b => !b.Settled && now - b.OpenedAt >= _ageFlushThreshold);
    }

    private long UnflushedActualMicroUsd()
    {
        var total = _unallocatedScopedActualMicroUsd + _unallocatedUnscopedActualMicroUsd;
        foreach (var block in _blocks)
        {
            if (!block.Settled)
            {
                total += block.AllocatedActualMicroUsd;
            }
        }

        return total;
    }

    private bool ShouldTriggerCheckpoint() =>
        UnflushedActualMicroUsd() >= _maxUnflushedMicroUsd || HasAgedOpenBlock();

    private async Task FlushEligibleOpenBlocksAsync(CancellationToken cancellationToken)
    {
        var unsettled = _blocks.Where(b => !b.Settled).ToList();
        if (unsettled.Count == 0)
        {
            return;
        }

        if (_inFlightSteps == 0)
        {
            AssignRemainingOverageToFinalBlocks(unsettled);
            foreach (var block in unsettled)
            {
                await SettleBlockAsync(block, receiptSummary: null, grantAgeCredit: true, cancellationToken)
                    .ConfigureAwait(false);
            }

            return;
        }

        var remainingScopedCount = 0;
        var remainingUnscopedCount = 0;
        long remainingScopedUnalloc = 0;
        long remainingUnscopedUnalloc = 0;

        foreach (var block in unsettled)
        {
            var unalloc = Math.Max(0L, block.ReservedMicroUsd - block.AllocatedActualMicroUsd);
            if (block.IncludesRunScope)
            {
                remainingScopedCount++;
                remainingScopedUnalloc += unalloc;
            }
            else
            {
                remainingUnscopedCount++;
                remainingUnscopedUnalloc += unalloc;
            }
        }

        foreach (var block in unsettled)
        {
            var blockUnalloc = Math.Max(0L, block.ReservedMicroUsd - block.AllocatedActualMicroUsd);
            var canSettle = block.IncludesRunScope
                ? (_inFlightScopedSteps == 0 || remainingScopedCount - 1 >= 1) &&
                  remainingScopedUnalloc - blockUnalloc - _unallocatedScopedActualMicroUsd >= _inFlightScopedReservedMicroUsd
                : (_inFlightUnscopedSteps == 0 || remainingUnscopedCount - 1 >= 1) &&
                  remainingUnscopedUnalloc - blockUnalloc - _unallocatedUnscopedActualMicroUsd >= _inFlightUnscopedReservedMicroUsd;

            if (!canSettle)
            {
                break;
            }

            await SettleBlockAsync(block, receiptSummary: null, grantAgeCredit: true, cancellationToken)
                .ConfigureAwait(false);

            if (block.IncludesRunScope)
            {
                remainingScopedCount--;
                remainingScopedUnalloc -= blockUnalloc;
            }
            else
            {
                remainingUnscopedCount--;
                remainingUnscopedUnalloc -= blockUnalloc;
            }
        }
    }

    private async Task<SettlementReceipt> SettleBlockAsync(
        TrancheBlock block,
        string? receiptSummary,
        bool grantAgeCredit,
        CancellationToken cancellationToken)
    {
        var agedWithUnspentHeadroom =
            grantAgeCredit &&
            block.IncludesRunScope &&
            _timeProvider.GetUtcNow() - block.OpenedAt >= _ageFlushThreshold &&
            block.AllocatedActualMicroUsd < block.ReservedMicroUsd;

        var receipt = await _client.SettleAsync(
            new SettleRequest
            {
                ReservationId = block.ReservationId,
                ActualMicroUsd = block.AllocatedActualMicroUsd,
                Outcome = SettlementOutcome.Completed,
                ReceiptSummary = receiptSummary,
            },
            cancellationToken).ConfigureAwait(false);

        block.Settled = true;
        block.LastReceipt = receipt;
        if (agedWithUnspentHeadroom)
        {
            _ageReplacementCredits++;
        }

        return receipt;
    }

    private long NetOpenAvailable(bool includeRunScope)
    {
        long openUnallocated = 0;
        foreach (var block in _blocks)
        {
            if (!block.Settled && block.IncludesRunScope == includeRunScope)
            {
                openUnallocated += Math.Max(0L, block.ReservedMicroUsd - block.AllocatedActualMicroUsd);
            }
        }

        var unallocatedActual = includeRunScope ? _unallocatedScopedActualMicroUsd : _unallocatedUnscopedActualMicroUsd;
        var inFlightReserved = includeRunScope ? _inFlightScopedReservedMicroUsd : _inFlightUnscopedReservedMicroUsd;
        return openUnallocated - unallocatedActual - inFlightReserved;
    }

    private long RemainingLocalRunHeadroom()
    {
        var runRemaining = (Int128)_runHardCapMicroUsd - (Int128)_totalScopedActualMicroUsd - (Int128)_inFlightScopedReservedMicroUsd;
        if (_maxRootRunMicroUsd.HasValue)
        {
            var rootRemaining = (Int128)_maxRootRunMicroUsd.Value - (Int128)_totalScopedActualMicroUsd - (Int128)_inFlightScopedReservedMicroUsd;
            var minRem = runRemaining < rootRemaining ? runRemaining : rootRemaining;
            return minRem <= 0 ? 0L : (minRem >= long.MaxValue ? long.MaxValue : (long)minRem);
        }

        return runRemaining <= 0 ? 0L : (runRemaining >= long.MaxValue ? long.MaxValue : (long)runRemaining);
    }

    private static long SaturatingAdd(long a, long b)
    {
        var sum = (Int128)a + (Int128)b;
        return sum >= long.MaxValue ? long.MaxValue : (sum <= 0 ? 0L : (long)sum);
    }

    private static void ValidateNonNegativeStepTokens(TrancheStepRequest request)
    {
        if (request.EstimatedInputTokens < 0 ||
            request.MaxOutputTokens < 0 ||
            request.MaxTokens < 0 ||
            request.CacheReadTokens < 0 ||
            request.CacheWriteTokens < 0 ||
            request.ReasoningTokens < 0)
        {
            throw MeterHoldContext.ValidationError("token counts must be non-negative integers");
        }
    }

    private static int ValidateMaxIdenticalStepRepeats(int? value)
    {
        var repeats = value ?? 3;
        if (repeats < 2 || repeats > 10)
        {
            throw MeterHoldContext.ValidationError("maxIdenticalStepRepeats must be between 2 and 10");
        }

        return repeats;
    }

    private long BackendRunHeadroom()
    {
        long committedOrReserved = 0;
        foreach (var block in _blocks)
        {
            if (!block.IncludesRunScope)
            {
                continue;
            }

            committedOrReserved += block.Settled ? block.AllocatedActualMicroUsd : block.ReservedMicroUsd;
        }

        return Math.Max(0L, _runHardCapMicroUsd - committedOrReserved);
    }

    private long BackendRootRunHeadroom()
    {
        if (!_maxRootRunMicroUsd.HasValue)
        {
            return long.MaxValue;
        }

        long committedOrReserved = 0;
        foreach (var block in _blocks)
        {
            if (!block.IncludesRunScope)
            {
                continue;
            }

            committedOrReserved += block.Settled ? block.AllocatedActualMicroUsd : block.ReservedMicroUsd;
        }

        return Math.Max(0L, _maxRootRunMicroUsd.Value - committedOrReserved);
    }

    private void AppendFingerprint(string fingerprint)
    {
        _recentFingerprints.Add(fingerprint);
        if (_recentFingerprints.Count > LoopWindow)
        {
            _recentFingerprints.RemoveRange(0, _recentFingerprints.Count - LoopWindow);
        }
    }

    private static string? EvaluateLoop(List<string> recent, string fingerprint, int maxIdenticalRepeats)
    {
        var identicalNeed = maxIdenticalRepeats - 1;
        if (identicalNeed > 0 && recent.Count >= identicalNeed)
        {
            var allMatch = true;
            for (var i = recent.Count - identicalNeed; i < recent.Count; i++)
            {
                if (!string.Equals(recent[i], fingerprint, StringComparison.Ordinal))
                {
                    allMatch = false;
                    break;
                }
            }

            if (allMatch)
            {
                return "IDENTICAL_RETRY";
            }
        }

        if (recent.Count >= 4)
        {
            var first = recent[^4];
            var second = recent[^3];
            var third = recent[^2];
            var fourth = recent[^1];
            if (string.Equals(first, third, StringComparison.Ordinal) &&
                string.Equals(second, fourth, StringComparison.Ordinal) &&
                !string.Equals(first, second, StringComparison.Ordinal) &&
                string.Equals(fingerprint, first, StringComparison.Ordinal))
            {
                return "PING_PONG";
            }
        }

        return null;
    }

    private MeterHoldDeniedException LoopDetectedError(string pattern, string? suggestedRescueModel)
    {
        var body = new Dictionary<string, JsonElement>(StringComparer.Ordinal)
        {
            ["error"] = JsonSerializer.SerializeToElement("LOOP_DETECTED", MeterHoldJsonContext.Default.String),
            ["pattern"] = JsonSerializer.SerializeToElement(pattern, MeterHoldJsonContext.Default.String),
            ["tenantId"] = JsonSerializer.SerializeToElement(_options.TenantId, MeterHoldJsonContext.Default.String),
            ["runId"] = JsonSerializer.SerializeToElement(_options.RunId, MeterHoldJsonContext.Default.String),
        };
        if (!string.IsNullOrEmpty(suggestedRescueModel))
        {
            body["suggestedRescueModel"] = JsonSerializer.SerializeToElement(suggestedRescueModel, MeterHoldJsonContext.Default.String);
        }

        return new MeterHoldDeniedException("LOOP_DETECTED", 429, body);
    }

    private MeterHoldDeniedException RunBudgetExceededError(long requestedMicroUsd, string? suggestedRescueModel)
    {
        var body = new Dictionary<string, JsonElement>(StringComparer.Ordinal)
        {
            ["error"] = JsonSerializer.SerializeToElement("RUN_BUDGET_EXCEEDED", MeterHoldJsonContext.Default.String),
            ["tenantId"] = JsonSerializer.SerializeToElement(_options.TenantId, MeterHoldJsonContext.Default.String),
            ["runId"] = JsonSerializer.SerializeToElement(_options.RunId, MeterHoldJsonContext.Default.String),
            ["hardCapMicroUsd"] = JsonSerializer.SerializeToElement(_runHardCapMicroUsd, MeterHoldJsonContext.Default.Int64),
            ["spentMicroUsd"] = JsonSerializer.SerializeToElement(_totalScopedActualMicroUsd, MeterHoldJsonContext.Default.Int64),
            ["reservedMicroUsd"] = JsonSerializer.SerializeToElement(_inFlightScopedReservedMicroUsd, MeterHoldJsonContext.Default.Int64),
            ["requestedMicroUsd"] = JsonSerializer.SerializeToElement(requestedMicroUsd, MeterHoldJsonContext.Default.Int64),
        };
        if (!string.IsNullOrEmpty(suggestedRescueModel))
        {
            body["suggestedRescueModel"] = JsonSerializer.SerializeToElement(suggestedRescueModel, MeterHoldJsonContext.Default.String);
        }

        return new MeterHoldDeniedException("RUN_BUDGET_EXCEEDED", 429, body);
    }

    private MeterHoldDeniedException RootRunBudgetExceededError(long requestedMicroUsd, string? suggestedRescueModel)
    {
        var body = new Dictionary<string, JsonElement>(StringComparer.Ordinal)
        {
            ["error"] = JsonSerializer.SerializeToElement("RUN_BUDGET_EXCEEDED", MeterHoldJsonContext.Default.String),
            ["tenantId"] = JsonSerializer.SerializeToElement(_options.TenantId, MeterHoldJsonContext.Default.String),
            ["runId"] = JsonSerializer.SerializeToElement(_options.RunId, MeterHoldJsonContext.Default.String),
            ["scope"] = JsonSerializer.SerializeToElement("root_run", MeterHoldJsonContext.Default.String),
            ["hardCapMicroUsd"] = JsonSerializer.SerializeToElement(_maxRootRunMicroUsd ?? 0L, MeterHoldJsonContext.Default.Int64),
            ["spentMicroUsd"] = JsonSerializer.SerializeToElement(_totalScopedActualMicroUsd, MeterHoldJsonContext.Default.Int64),
            ["reservedMicroUsd"] = JsonSerializer.SerializeToElement(_inFlightScopedReservedMicroUsd, MeterHoldJsonContext.Default.Int64),
            ["requestedMicroUsd"] = JsonSerializer.SerializeToElement(requestedMicroUsd, MeterHoldJsonContext.Default.Int64),
        };
        if (_options.RootRunId is not null)
        {
            body["rootRunId"] = JsonSerializer.SerializeToElement(_options.RootRunId, MeterHoldJsonContext.Default.String);
        }

        if (!string.IsNullOrEmpty(suggestedRescueModel))
        {
            body["suggestedRescueModel"] = JsonSerializer.SerializeToElement(suggestedRescueModel, MeterHoldJsonContext.Default.String);
        }

        return new MeterHoldDeniedException("RUN_BUDGET_EXCEEDED", 429, body);
    }

    private MeterHoldDeniedException ClosedError(string? reservationId = null)
    {
        var body = new Dictionary<string, JsonElement>(StringComparer.Ordinal)
        {
            ["error"] = JsonSerializer.SerializeToElement("TRANCHE_CLOSED", MeterHoldJsonContext.Default.String),
            ["tenantId"] = JsonSerializer.SerializeToElement(_options.TenantId, MeterHoldJsonContext.Default.String),
            ["runId"] = JsonSerializer.SerializeToElement(_options.RunId, MeterHoldJsonContext.Default.String),
        };
        if (reservationId is not null)
        {
            body["reservationId"] = JsonSerializer.SerializeToElement(reservationId, MeterHoldJsonContext.Default.String);
        }

        return new MeterHoldDeniedException("TRANCHE_CLOSED", 409, body);
    }

    private static MeterHoldDeniedException WithSuggestedRescueModel(
        MeterHoldDeniedException error,
        string? suggestedRescueModel)
    {
        if (string.IsNullOrEmpty(suggestedRescueModel) || error.Body.ContainsKey("suggestedRescueModel"))
        {
            return error;
        }

        var body = new Dictionary<string, JsonElement>(error.Body, StringComparer.Ordinal)
        {
            ["suggestedRescueModel"] = JsonSerializer.SerializeToElement(suggestedRescueModel, MeterHoldJsonContext.Default.String),
        };
        return new MeterHoldDeniedException(error.Code, error.StatusCode, body, error.Message);
    }

    private static long? ExtractRemainingTenantHeadroom(MeterHoldDeniedException error)
    {
        var explicitRemaining = error.TryGetBodyInt64("remainingMicroUsd");
        if (explicitRemaining.HasValue)
        {
            return explicitRemaining.Value;
        }

        var hardCap = error.TryGetBodyInt64("hardCapMicroUsd");
        var spent = error.TryGetBodyInt64("spentMicroUsd");
        var reserved = error.TryGetBodyInt64("reservedMicroUsd");
        if (hardCap.HasValue && spent.HasValue && reserved.HasValue)
        {
            return hardCap.Value - spent.Value - reserved.Value;
        }

        return null;
    }

    private static string PeriodFrom(DateTimeOffset utc) =>
        utc.ToUniversalTime().ToString("yyyy-MM", CultureInfo.InvariantCulture);

    private static void ValidateOptions(TrancheOptions options)
    {
        if (string.IsNullOrWhiteSpace(options.TenantId))
        {
            throw MeterHoldContext.ValidationError("tenantId is required");
        }

        if (string.IsNullOrWhiteSpace(options.RunId))
        {
            throw MeterHoldContext.ValidationError("runId is required");
        }

        if (options.RunHardCapMicroUsd <= 0)
        {
            throw MeterHoldContext.ValidationError("runHardCapMicroUsd must be positive");
        }

        if (options.TrancheMicroUsd.HasValue && options.TrancheMicroUsd.Value <= 0)
        {
            throw MeterHoldContext.ValidationError("trancheMicroUsd must be positive");
        }

        if (options.MaxRefills.HasValue && options.MaxRefills.Value < 0)
        {
            throw MeterHoldContext.ValidationError("maxRefills must be a non-negative integer");
        }

        if (options.LeaseTtlSeconds.HasValue &&
            (options.LeaseTtlSeconds.Value < TranchePricing.MinTrancheLeaseTtlSeconds ||
             options.LeaseTtlSeconds.Value > TranchePricing.MaxTrancheLeaseTtlSeconds))
        {
            throw MeterHoldContext.ValidationError(
                $"leaseTtlSeconds must be between {TranchePricing.MinTrancheLeaseTtlSeconds} and {TranchePricing.MaxTrancheLeaseTtlSeconds}");
        }

        if (options.MaxUnflushedMicroUsd.HasValue && options.MaxUnflushedMicroUsd.Value <= 0)
        {
            throw MeterHoldContext.ValidationError("maxUnflushedMicroUsd must be positive");
        }

        var hasRoot = options.RootRunId is not null;
        var hasRootCap = options.MaxRootRunMicroUsd.HasValue;
        if (hasRoot != hasRootCap)
        {
            throw MeterHoldContext.ValidationError("rootRunId and maxRootRunMicroUsd must both be set or both omitted");
        }

        if (hasRoot && (string.IsNullOrWhiteSpace(options.RootRunId) || options.MaxRootRunMicroUsd!.Value <= 0))
        {
            throw MeterHoldContext.ValidationError("rootRunId must be non-empty and maxRootRunMicroUsd must be positive");
        }
    }

    private sealed class TrancheBlock(string reservationId, long reservedMicroUsd, DateTimeOffset openedAt, bool includesRunScope)
    {
        public string ReservationId { get; } = reservationId;
        public long ReservedMicroUsd { get; } = reservedMicroUsd;
        public long AllocatedActualMicroUsd { get; set; }
        public bool Settled { get; set; }
        public DateTimeOffset OpenedAt { get; } = openedAt;
        public bool IncludesRunScope { get; } = includesRunScope;
        public SettlementReceipt? LastReceipt { get; set; }
    }

    private sealed record InFlightSubLease(
        string ReservationId,
        string Kind,
        string RequestedModel,
        string ApprovedModel,
        long EstMicroUsd,
        long ScopedHoldMicroUsd,
        long UnscopedHoldMicroUsd,
        bool UsesUnscopedCapacity,
        bool Downgraded,
        bool IsSalvageTurn,
        string ExpiresAt);

    private sealed record PendingTransportSalvageTicket(
        string SalvageIdempotencyKey,
        bool Allow,
        MeterHoldDeniedException TriggerError,
        string OriginalRequestedModel,
        string ExpectedSalvageModel);

    private sealed class MutableModelStats
    {
        public int Calls { get; set; }
        public long InputTokens { get; set; }
        public long OutputTokens { get; set; }
        public long MicroUsd { get; set; }
    }

    private sealed class TrancheTransportAdapter(RunTranche tranche) : IMeterHoldTransport
    {
        public async Task<TransportResult<ReserveResponse>> ReserveAsync(
            ReserveRequest request,
            CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(request);
            try
            {
                var stepReq = new TrancheStepRequest
                {
                    TenantId = request.TenantId,
                    RunId = request.RunId,
                    Model = request.Model,
                    MaxOutputTokens = request.MaxOutputTokens,
                    MaxTokens = request.MaxTokens,
                    EstimatedInputTokens = request.EstimatedInputTokens,
                    CacheReadTokens = request.CacheReadTokens,
                    CacheWriteTokens = request.CacheWriteTokens,
                    ReasoningTokens = request.ReasoningTokens,
                    EstMicroUsd = request.EstMicroUsd,
                    IdempotencyKey = request.IdempotencyKey,
                    StepFingerprint = request.StepFingerprint,
                    MaxIdenticalStepRepeats = request.MaxIdenticalStepRepeats,
                    Kind = request.Kind,
                    ActionName = request.ActionName,
                    OnLoopOrRunCap = request.OnLoopOrRunCap ?? LoopPolicy.Throw,
                    FallbackModel = request.FallbackModel,
                };

                var response = await tranche.RunExclusiveAsync(
                    async ct =>
                    {
                        var view = await tranche.AcquireSubLeaseAsync(stepReq, allowInlineSalvage: false, ct)
                            .ConfigureAwait(false);

                        string requestedModel;
                        if (tranche._inFlightSubLeases.TryGetValue(view.ReservationId, out var sub))
                        {
                            requestedModel = sub.RequestedModel;
                        }
                        else
                        {
                            requestedModel = string.Equals(request.Kind, "action", StringComparison.Ordinal)
                                ? (request.Model ?? $"action:{request.ActionName ?? "unknown"}")
                                : (request.Model ?? string.Empty);
                        }

                        return new ReserveResponse
                        {
                            ReservationId = view.ReservationId,
                            TenantId = tranche._options.TenantId,
                            Period = tranche._latestPeriod,
                            RequestedModel = requestedModel,
                            ApprovedModel = view.ApprovedModel,
                            EstMicroUsd = view.EstMicroUsd,
                            Downgraded = view.Downgraded,
                            TenantStatus = tranche._tenantStatus,
                            ShadowMode = tranche._shadowMode ? true : null,
                            ExpiresAt = view.ExpiresAt,
                            Idempotent = false,
                        };
                    },
                    cancellationToken).ConfigureAwait(false);

                return TransportResult.Success(response);
            }
            catch (MeterHoldDeniedException ex)
            {
                return TransportResult.Failure<ReserveResponse>(ex.Code, ex.StatusCode, ex.Body);
            }
            catch (MeterHoldUnavailableException ex)
            {
                return TransportResult.Failure<ReserveResponse>(ex.Code, ex.StatusCode, ex.Body);
            }
        }

        public async Task<TransportResult<SettlementReceipt>> SettleAsync(
            SettleRequest request,
            CancellationToken cancellationToken = default)
        {
            ArgumentNullException.ThrowIfNull(request);
            if (string.IsNullOrEmpty(request.ReservationId))
            {
                return TransportResult.Failure<SettlementReceipt>("VALIDATION_ERROR", 400);
            }

            try
            {
                var receipt = await tranche.RunExclusiveAsync(
                    ct => tranche.SettleSubLeaseAsync(request.ReservationId, request, ct),
                    cancellationToken).ConfigureAwait(false);
                return TransportResult.Success(receipt);
            }
            catch (MeterHoldDeniedException ex)
            {
                return TransportResult.Failure<SettlementReceipt>(ex.Code, ex.StatusCode, ex.Body);
            }
            catch (MeterHoldUnavailableException ex)
            {
                return TransportResult.Failure<SettlementReceipt>(ex.Code, ex.StatusCode, ex.Body);
            }
        }

        public async Task<TransportResult<TenantStatus>> GetStatusAsync(
            string tenantId,
            CancellationToken cancellationToken = default)
        {
            try
            {
                var status = await tranche._client.GetStatusAsync(tenantId, cancellationToken).ConfigureAwait(false);
                return TransportResult.Success(status);
            }
            catch (MeterHoldDeniedException ex)
            {
                return TransportResult.Failure<TenantStatus>(ex.Code, ex.StatusCode, ex.Body);
            }
            catch (MeterHoldUnavailableException ex)
            {
                return TransportResult.Failure<TenantStatus>(ex.Code, ex.StatusCode, ex.Body);
            }
        }
    }
}
