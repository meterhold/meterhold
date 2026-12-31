using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace MeterHold.Sdk;

/// <summary>
/// High-level governed request passed to <see cref="IMeterHoldClient.WithCapAsync{T}"/> or <see cref="IMeterHoldClient.OpenGovernedLeaseAsync"/>.
/// </summary>
public sealed record CapRequest
{
    /// <summary>Target tenant identifier (or omitted to inherit from active <see cref="MeterHoldContext"/>).</summary>
    public string? TenantId { get; init; }

    /// <summary>Requested LLM model identifier.</summary>
    public string? Model { get; init; }

    /// <summary>Maximum output tokens budgeted for the step.</summary>
    public long? MaxOutputTokens { get; init; }

    /// <summary>Alias for <see cref="MaxOutputTokens"/>.</summary>
    public long? MaxTokens { get; init; }

    /// <summary>Estimated input prompt tokens.</summary>
    public long? EstimatedInputTokens { get; init; }

    /// <summary>Estimated cached input read tokens.</summary>
    public long? CacheReadTokens { get; init; }

    /// <summary>Estimated cache creation tokens.</summary>
    public long? CacheWriteTokens { get; init; }

    /// <summary>Estimated reasoning tokens.</summary>
    public long? ReasoningTokens { get; init; }

    /// <summary>Explicit micro-USD hold estimate.</summary>
    public long? EstMicroUsd { get; init; }

    /// <summary>Caller-supplied idempotency key.</summary>
    public string? IdempotencyKey { get; init; }

    /// <summary>Agent run identifier.</summary>
    public string? RunId { get; init; }

    /// <summary>Hard cap for <see cref="RunId"/> in micro-USD.</summary>
    public long? RunHardCapMicroUsd { get; init; }

    /// <summary>Canonical step fingerprint produced by <see cref="StepHasher.HashStep(StepIdentity)"/>.</summary>
    public string? StepFingerprint { get; init; }

    /// <summary>Maximum identical repeats before <c>LOOP_DETECTED</c>.</summary>
    public int? MaxIdenticalStepRepeats { get; init; }

    /// <summary>Cross-service root workflow run identifier.</summary>
    public string? RootRunId { get; init; }

    /// <summary>Cross-service root workflow hard cap in micro-USD.</summary>
    public long? MaxRootRunMicroUsd { get; init; }

    /// <summary>GAAP accounting bucket.</summary>
    public CostCategory? CostCategory { get; init; }

    /// <summary>Reservation lease TTL in seconds.</summary>
    public int? LeaseTtlSeconds { get; init; }

    /// <summary>Behavior when a loop or per-run cap denial occurs. Defaults to <see cref="LoopPolicy.Throw"/>.</summary>
    public LoopPolicy OnLoopOrRunCap { get; init; } = LoopPolicy.Throw;

    /// <summary>Optional fallback model used on salvage when the server does not suggest a rescue model.</summary>
    public string? FallbackModel { get; init; }

    /// <summary>Optional per-request HTTP headers.</summary>
    public IReadOnlyDictionary<string, string>? Headers { get; init; }

    internal ReserveRequest ToReserveRequest() => new()
    {
        TenantId = TenantId,
        Model = Model,
        MaxOutputTokens = MaxOutputTokens,
        MaxTokens = MaxTokens,
        EstimatedInputTokens = EstimatedInputTokens,
        CacheReadTokens = CacheReadTokens,
        CacheWriteTokens = CacheWriteTokens,
        ReasoningTokens = ReasoningTokens,
        EstMicroUsd = EstMicroUsd,
        IdempotencyKey = IdempotencyKey,
        RunId = RunId,
        RunHardCapMicroUsd = RunHardCapMicroUsd,
        StepFingerprint = StepFingerprint,
        MaxIdenticalStepRepeats = MaxIdenticalStepRepeats,
        RootRunId = RootRunId,
        MaxRootRunMicroUsd = MaxRootRunMicroUsd,
        CostCategory = CostCategory,
        LeaseTtlSeconds = LeaseTtlSeconds,
        Headers = Headers,
        OnLoopOrRunCap = OnLoopOrRunCap,
        FallbackModel = FallbackModel,
    };
}

/// <summary>
/// Active reservation view supplied to callbacks inside <see cref="IMeterHoldClient.WithCapAsync{T}"/>.
/// </summary>
public sealed record LeaseView
{
    /// <summary>Reservation identifier.</summary>
    public required string ReservationId { get; init; }

    /// <summary>Model approved for execution (use this model identifier for the downstream LLM call).</summary>
    public required string ApprovedModel { get; init; }

    /// <summary>Indicates whether the call was downgraded or routed to a salvage model.</summary>
    public bool Downgraded { get; init; }

    /// <summary>Reserved hold amount in micro-USD.</summary>
    public long EstMicroUsd { get; init; }

    /// <summary>ISO-8601 UTC hold expiration timestamp.</summary>
    public required string ExpiresAt { get; init; }

    /// <summary>Indicates whether this call is executing a single-turn salvage rescue.</summary>
    public bool IsSalvageTurn { get; init; }

    /// <summary>When <see langword="true"/>, callers should disable tool calling to produce a final answer.</summary>
    public bool DisableTools { get; init; }

    /// <summary>Underlying <see cref="ReservationLease"/>.</summary>
    public required ReservationLease Lease { get; init; }
}

/// <summary>
/// Callback output and optional observed usage returned from a <see cref="IMeterHoldClient.WithCapAsync{T}"/> delegate.
/// </summary>
/// <typeparam name="T">Application output type.</typeparam>
/// <param name="Output">Result produced by the LLM call.</param>
/// <param name="Usage">Optional observed token/micro-USD usage to settle.</param>
public sealed record CapResult<T>(T Output, Usage? Usage = null);

/// <summary>
/// Final settled outcome returned by <see cref="IMeterHoldClient.WithCapAsync{T}"/>.
/// </summary>
/// <typeparam name="T">Application output type.</typeparam>
/// <param name="Output">Result produced by the LLM call.</param>
/// <param name="Receipt">Immutable settlement receipt.</param>
public sealed record CapSuccess<T>(T Output, SettlementReceipt Receipt);

/// <summary>
/// Decision returned by <see cref="IMeterHoldClient.HoldActionAsync{T}"/>.
/// </summary>
public enum HoldActionDecision
{
    /// <summary>Action was held, executed, and settled.</summary>
    Held,

    /// <summary>Action was deduplicated against a prior completed receipt; the delegate was not re-executed.</summary>
    DedupedReplay,

    /// <summary>Another worker currently holds an active lease for the same action key.</summary>
    InFlightConflict,
}

/// <summary>
/// Request parameters for guarding a paid external tool or side-effecting action via <see cref="IMeterHoldClient.HoldActionAsync{T}"/>.
/// </summary>
public sealed record HoldActionRequest
{
    /// <summary>Tenant identifier (or omitted to inherit from active <see cref="MeterHoldContext"/>).</summary>
    public string? TenantId { get; init; }

    /// <summary>Run identifier (or omitted to inherit from active <see cref="MeterHoldContext"/>).</summary>
    public string? RunId { get; init; }

    /// <summary>Paid action or tool name (for example <c>"exa.search"</c>).</summary>
    public required string Action { get; init; }

    /// <summary>Estimated micro-USD cost of the action.</summary>
    public required long EstMicroUsd { get; init; }

    /// <summary>Optional actual settled micro-USD cost (defaults to effective estimate).</summary>
    public long? ActualMicroUsd { get; init; }

    /// <summary>Optional explicit hold micro-USD override.</summary>
    public long? HoldMicroUsd { get; init; }

    /// <summary>Optional per-action rate-card overrides keyed by action name.</summary>
    public IReadOnlyDictionary<string, long>? RateCardOverride { get; init; }

    /// <summary>Optional cross-service root run identifier.</summary>
    public string? RootRunId { get; init; }

    /// <summary>Optional cross-service root run hard cap in micro-USD.</summary>
    public long? MaxRootRunMicroUsd { get; init; }

    /// <summary>Optional run hard cap override (defaults to effective estimate).</summary>
    public long? MaxRunMicroUsd { get; init; }

    /// <summary>Optional step fingerprint for loop detection.</summary>
    public string? StepFingerprint { get; init; }

    /// <summary>Optional idempotency key.</summary>
    public string? IdempotencyKey { get; init; }

    /// <summary>Optional stable action identifier for deduplication.</summary>
    public string? ActionId { get; init; }

    /// <summary>Optional external tool vendor label.</summary>
    public string? ToolVendor { get; init; }

    /// <summary>Optional structured JSON arguments for action deduplication.</summary>
    public JsonElement? Args { get; init; }

    /// <summary>Optional GAAP cost category.</summary>
    public CostCategory? CostCategory { get; init; }

    /// <summary>Optional lease TTL in seconds.</summary>
    public int? LeaseTtlSeconds { get; init; }

    /// <summary>Optional paid-action idempotency policy.</summary>
    public IdempotencyOptions? Idempotency { get; init; }

    /// <summary>Optional compact receipt summary.</summary>
    public string? ReceiptSummary { get; init; }

    /// <summary>When <see langword="true"/>, settles <see cref="SettlementOutcome.FailedRetryable"/> if the delegate throws.</summary>
    public bool RetryableOnThrow { get; init; }

    /// <summary>Optional per-request HTTP headers.</summary>
    public IReadOnlyDictionary<string, string>? Headers { get; init; }
}

/// <summary>
/// Outcome returned by <see cref="IMeterHoldClient.HoldActionAsync{T}"/>.
/// </summary>
/// <typeparam name="T">Action return type.</typeparam>
public sealed record HoldActionResult<T>
{
    /// <summary>Action hold decision.</summary>
    public required HoldActionDecision Decision { get; init; }

    /// <summary>Returned value when <see cref="Decision"/> is <see cref="HoldActionDecision.Held"/>.</summary>
    public T? Value { get; init; }

    /// <summary>Settlement receipt when <see cref="Decision"/> is <see cref="HoldActionDecision.Held"/>.</summary>
    public SettlementReceipt? Receipt { get; init; }

    /// <summary>Settled micro-USD amount (<c>0</c> on deduped replay).</summary>
    public long ChargedMicroUsd { get; init; }

    /// <summary>Spend prevented on <see cref="HoldActionDecision.DedupedReplay"/>.</summary>
    public long PreventedMicroUsd { get; init; }

    /// <summary>Cached receipt JSON returned on <see cref="HoldActionDecision.DedupedReplay"/>.</summary>
    public JsonElement? CachedReceipt { get; init; }

    /// <summary>Suggested retry delay in milliseconds on <see cref="HoldActionDecision.InFlightConflict"/>.</summary>
    public long RetryAfterMs { get; init; }
}

/// <summary>
/// Primary abstraction for governing LLM calls and paid tool actions against the MeterHold control plane.
/// </summary>
public interface IMeterHoldClient
{
    /// <summary>Configured unavailable degradation policy.</summary>
    UnavailablePolicy OnUnavailable { get; }

    /// <summary>Optional custom rate-card overrides.</summary>
    IReadOnlyDictionary<string, RateCardEntry>? RateCard { get; }

    /// <summary>Places a pre-flight budget hold (<c>POST /v1/reserve</c>).</summary>
    Task<ReserveResponse> ReserveAsync(
        ReserveRequest request,
        bool skipRunScope = false,
        CancellationToken cancellationToken = default);

    /// <summary>Settles or cancels a budget hold (<c>POST /v1/settle</c>).</summary>
    Task<SettlementReceipt> SettleAsync(
        SettleRequest request,
        CancellationToken cancellationToken = default);

    /// <summary>Retrieves a tenant's live GAAP spend and status snapshot (<c>GET /v1/tenants/{tenantId}/status</c>).</summary>
    Task<TenantStatus> GetStatusAsync(
        string tenantId,
        CancellationToken cancellationToken = default);

    /// <summary>Wraps a <see cref="ReserveResponse"/> in an <see cref="IAsyncDisposable"/> <see cref="ReservationLease"/>.</summary>
    ReservationLease OpenLease(ReserveResponse response, SettleExtras? extras = null);

    /// <summary>Creates a local no-op <see cref="ReservationLease"/> used during fail-open or fallback degradation.</summary>
    ReservationLease CreateNoopLease(string model, bool downgraded = false);

    /// <summary>
    /// Reserves a governed lease, automatically applying <see cref="OnUnavailable"/> and optional single-turn salvage.
    /// </summary>
    Task<LeaseView> OpenGovernedLeaseAsync(
        CapRequest request,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// Executes an LLM operation inside a governed budget reservation with automatic cancellation on error and settlement on completion.
    /// </summary>
    Task<CapSuccess<T>> WithCapAsync<T>(
        CapRequest request,
        Func<LeaseView, CancellationToken, Task<CapResult<T>>> action,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// Guards a paid external tool or side-effecting action with budget holds, deduplication, and retryable-failure release.
    /// </summary>
    Task<HoldActionResult<T>> HoldActionAsync<T>(
        HoldActionRequest request,
        Func<CancellationToken, Task<T>> action,
        CancellationToken cancellationToken = default);

    /// <summary>
    /// Opens a local <see cref="RunTranche"/> that amortizes high-frequency agent steps onto coarse server budget holds.
    /// </summary>
    RunTranche OpenTranche(TrancheOptions options);
}

/// <summary>
/// Thread-safe MeterHold SDK client coordinating transport, ambient context hydration, telemetry, leases, salvage, and paid actions.
/// </summary>
public sealed class MeterHoldClient : IMeterHoldClient, IDisposable
{
    private readonly IMeterHoldTransport _transport;
    private readonly bool _ownsTransport;
    private readonly Action<Exception>? _onDegraded;
    private int _disposed;

    /// <inheritdoc />
    public UnavailablePolicy OnUnavailable { get; }

    /// <inheritdoc />
    public IReadOnlyDictionary<string, RateCardEntry>? RateCard { get; }

    /// <summary>
    /// Initializes a new <see cref="MeterHoldClient"/>.
    /// </summary>
    public MeterHoldClient(MeterHoldClientOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (options.Transport is null && string.IsNullOrWhiteSpace(options.Endpoint))
        {
            throw new MeterHoldConfigException("MeterHoldClient requires either Endpoint or Transport.");
        }

        if (options.Transport is not null)
        {
            _transport = options.Transport;
            _ownsTransport = options.DisposeTransport;
        }
        else
        {
            _transport = new HttpMeterHoldTransport(options);
            _ownsTransport = true;
        }

        OnUnavailable = options.OnUnavailable ?? UnavailablePolicy.FailClosed;
        _onDegraded = options.OnDegraded;
        RateCard = options.RateCard;
    }

    /// <inheritdoc />
    public async Task<ReserveResponse> ReserveAsync(
        ReserveRequest request,
        bool skipRunScope = false,
        CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ArgumentNullException.ThrowIfNull(request);

        var hydrated = HydrateReserveRequest(request, skipRunScope);
        using var activity = MeterHoldTelemetry.StartReserveActivity();
        var startTs = Stopwatch.GetTimestamp();

        var result = await _transport.ReserveAsync(hydrated, cancellationToken).ConfigureAwait(false);
        var elapsedMs = Stopwatch.GetElapsedTime(startTs).TotalMilliseconds;

        if (!result.Ok || result.Value is null)
        {
            var code = result.ErrorCode ?? "UNAVAILABLE";
            var isUnavailable = IsUnavailableFailure(result.StatusCode, code);
            MeterHoldTelemetry.RecordReserveMetrics(response: null, elapsedMs, isUnavailable ? "unavailable" : "denied");
            activity?.SetStatus(ActivityStatusCode.Error, code);
            if (isUnavailable)
            {
                throw new MeterHoldUnavailableException(code, result.StatusCode, result.ErrorBody);
            }

            throw new MeterHoldDeniedException(code, result.StatusCode, result.ErrorBody);
        }

        var response = result.Value;
        MeterHoldTelemetry.RecordReserveAttributes(activity, response, hydrated.CostCategory);
        MeterHoldTelemetry.RecordReserveMetrics(response, elapsedMs, response.Decision ?? "admitted");
        return response;
    }

    /// <inheritdoc />
    public async Task<SettlementReceipt> SettleAsync(
        SettleRequest request,
        CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ArgumentNullException.ThrowIfNull(request);

        using var activity = MeterHoldTelemetry.StartSettleActivity();
        var result = await _transport.SettleAsync(request, cancellationToken).ConfigureAwait(false);

        if (!result.Ok || result.Value is null)
        {
            var code = result.ErrorCode ?? "UNAVAILABLE";
            activity?.SetStatus(ActivityStatusCode.Error, code);
            if (IsUnavailableFailure(result.StatusCode, code))
            {
                throw new MeterHoldUnavailableException(code, result.StatusCode, result.ErrorBody);
            }

            throw new MeterHoldDeniedException(code, result.StatusCode, result.ErrorBody);
        }

        var receipt = result.Value;
        MeterHoldTelemetry.RecordSettlementAttributes(activity, receipt);
        MeterHoldTelemetry.RecordSettlementMetrics(receipt);
        return receipt;
    }

    /// <inheritdoc />
    public async Task<TenantStatus> GetStatusAsync(
        string tenantId,
        CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ArgumentException.ThrowIfNullOrWhiteSpace(tenantId);

        var result = await _transport.GetStatusAsync(tenantId, cancellationToken).ConfigureAwait(false);
        if (!result.Ok || result.Value is null)
        {
            var code = result.ErrorCode ?? "UNAVAILABLE";
            if (IsUnavailableFailure(result.StatusCode, code))
            {
                throw new MeterHoldUnavailableException(code, result.StatusCode, result.ErrorBody);
            }

            throw new MeterHoldDeniedException(code, result.StatusCode, result.ErrorBody);
        }

        return result.Value;
    }

    /// <inheritdoc />
    public ReservationLease OpenLease(ReserveResponse response, SettleExtras? extras = null)
    {
        ArgumentNullException.ThrowIfNull(response);
        return new ReservationLease(
            response.ReservationId,
            response.ApprovedModel,
            response.Downgraded,
            (req, ct) => SettleAsync(req, ct),
            extras,
            response.TenantStatus);
    }

    /// <inheritdoc />
    public ReservationLease CreateNoopLease(string model, bool downgraded = false)
    {
        var receipt = new SettlementReceipt
        {
            ReservationId = "res_unavailable",
            TenantId = string.Empty,
            Period = string.Empty,
            RequestedModel = model,
            ApprovedModel = model,
            ActualMicroUsd = 0,
            SettledAt = DateTimeOffset.UnixEpoch.ToString("O"),
        };

        return new ReservationLease(
            "res_unavailable",
            model,
            downgraded,
            (_, _) => Task.FromResult(receipt));
    }

    /// <inheritdoc />
    public async Task<LeaseView> OpenGovernedLeaseAsync(
        CapRequest request,
        CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ArgumentNullException.ThrowIfNull(request);

        var ctx = MeterHoldContext.Current;
        var reserveRequest = HydrateReserveRequest(request.ToReserveRequest(), skipRunScope: false);
        var fallbackModel = request.FallbackModel ?? ctx?.FallbackModel;

        try
        {
            return await CreateReservedViewAsync(reserveRequest, isSalvage: false, denial: null, cancellationToken)
                .ConfigureAwait(false);
        }
        catch (MeterHoldUnavailableException ex)
        {
            return CreateDegradedView(reserveRequest, ex);
        }
        catch (MeterHoldDeniedException ex) when (request.OnLoopOrRunCap == LoopPolicy.SalvageFinalAnswer && ex.IsLoopOrRunCap)
        {
            try
            {
                var salvageBody = SalvageHelper.BuildSalvageRequest(reserveRequest, ex, fallbackModel);
                return await CreateReservedViewAsync(salvageBody, isSalvage: true, denial: ex, cancellationToken)
                    .ConfigureAwait(false);
            }
            catch (MeterHoldException)
            {
                throw ex;
            }
        }
    }

    /// <inheritdoc />
    public async Task<CapSuccess<T>> WithCapAsync<T>(
        CapRequest request,
        Func<LeaseView, CancellationToken, Task<CapResult<T>>> action,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(action);

        var view = await OpenGovernedLeaseAsync(request, cancellationToken).ConfigureAwait(false);
        CapResult<T> result;
        try
        {
            result = await action(view, cancellationToken).ConfigureAwait(false);
        }
        catch
        {
            try
            {
                using var cancelCts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                await view.Lease.CancelAsync(cancelCts.Token).ConfigureAwait(false);
            }
#pragma warning disable CA1031 // Preserve caller exception
            catch
            {
                // Best-effort cancellation.
            }
#pragma warning restore CA1031
            throw;
        }

        var receipt = await view.Lease.SettleAsync(result.Usage, cancellationToken).ConfigureAwait(false);
        return new CapSuccess<T>(result.Output, receipt);
    }

    /// <inheritdoc />
    public async Task<HoldActionResult<T>> HoldActionAsync<T>(
        HoldActionRequest request,
        Func<CancellationToken, Task<T>> action,
        CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(action);

        var ctx = MeterHoldContext.Current;
        var tenantId = MeterHoldContext.ResolveTenantId(request.TenantId, ctx);
        var runId = request.RunId ?? ctx?.RunId;
        if (string.IsNullOrWhiteSpace(runId))
        {
            throw MeterHoldContext.ValidationError("runId is required");
        }

        var rootRunId = request.RootRunId ?? ctx?.RootRunId;
        var maxRootRunMicroUsd = request.MaxRootRunMicroUsd ??
            (rootRunId is not null && string.Equals(rootRunId, ctx?.RootRunId, StringComparison.Ordinal)
                ? ctx?.MaxRootRunMicroUsd
                : null);
        var costCategory = request.CostCategory ?? ctx?.CostCategory;
        var estMicroUsd = ResolveActionEstimate(request);

        ReserveResponse reserved;
        try
        {
            reserved = await ReserveAsync(
                new ReserveRequest
                {
                    TenantId = tenantId,
                    Kind = "action",
                    ActionName = request.Action,
                    EstMicroUsd = estMicroUsd,
                    MaxOutputTokens = 0,
                    RunId = runId,
                    RunHardCapMicroUsd = request.MaxRunMicroUsd ?? estMicroUsd,
                    RootRunId = rootRunId,
                    MaxRootRunMicroUsd = maxRootRunMicroUsd,
                    StepFingerprint = request.StepFingerprint,
                    IdempotencyKey = request.IdempotencyKey,
                    ActionId = request.ActionId,
                    ToolVendor = request.ToolVendor,
                    Args = request.Args,
                    CostCategory = costCategory,
                    LeaseTtlSeconds = request.LeaseTtlSeconds,
                    Idempotency = request.Idempotency,
                    Headers = request.Headers,
                },
                skipRunScope: false,
                cancellationToken).ConfigureAwait(false);
        }
        catch (MeterHoldDeniedException ex) when (string.Equals(ex.Code, "IN_FLIGHT_CONFLICT", StringComparison.Ordinal))
        {
            return new HoldActionResult<T>
            {
                Decision = HoldActionDecision.InFlightConflict,
                RetryAfterMs = ex.RetryAfterMs ?? 0,
            };
        }

        if (string.Equals(reserved.Decision, "DEDUPED_REPLAY", StringComparison.Ordinal))
        {
            return new HoldActionResult<T>
            {
                Decision = HoldActionDecision.DedupedReplay,
                ChargedMicroUsd = 0,
                PreventedMicroUsd = reserved.PreventedMicroUsd ?? estMicroUsd,
                CachedReceipt = reserved.CachedReceipt,
            };
        }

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
                using var cleanupCts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                await SettleAsync(
                    new SettleRequest
                    {
                        ReservationId = reserved.ReservationId,
                        ActualMicroUsd = 0,
                        Outcome = outcome,
                    },
                    cleanupCts.Token).ConfigureAwait(false);
            }
#pragma warning disable CA1031 // Preserve action exception
            catch
            {
                // Best-effort cleanup.
            }
#pragma warning restore CA1031
            throw;
        }

        var chargedMicroUsd = request.ActualMicroUsd ?? estMicroUsd;
        var settleReq = new SettleRequest
        {
            ReservationId = reserved.ReservationId,
            ActualMicroUsd = chargedMicroUsd,
            Outcome = SettlementOutcome.Completed,
            ReceiptSummary = request.ReceiptSummary,
        };

        SettlementReceipt receipt;
        try
        {
            receipt = await SettleAsync(settleReq, cancellationToken).ConfigureAwait(false);
        }
        catch (MeterHoldUnavailableException)
        {
            receipt = await SettleAsync(settleReq, cancellationToken).ConfigureAwait(false);
        }

        return new HoldActionResult<T>
        {
            Decision = HoldActionDecision.Held,
            Value = value,
            Receipt = receipt,
            ChargedMicroUsd = chargedMicroUsd,
        };
    }

    /// <inheritdoc />
    public RunTranche OpenTranche(TrancheOptions options)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
        ArgumentNullException.ThrowIfNull(options);
        return new RunTranche(this, options, RateCard);
    }

    /// <inheritdoc />
    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        if (_ownsTransport && _transport is IDisposable disposableTransport)
        {
            disposableTransport.Dispose();
        }
    }

    internal static ReserveRequest HydrateReserveRequest(ReserveRequest request, bool skipRunScope)
    {
        var ctx = MeterHoldContext.Current;
        var tenantId = MeterHoldContext.ResolveTenantId(request.TenantId, ctx);
        var costCategory = request.CostCategory ?? ctx?.CostCategory;
        var runId = skipRunScope ? request.RunId : (request.RunId ?? ctx?.RunId);
        var rootRunId = skipRunScope ? request.RootRunId : (request.RootRunId ?? ctx?.RootRunId);
        var maxRootRunMicroUsd = skipRunScope
            ? request.MaxRootRunMicroUsd
            : (request.MaxRootRunMicroUsd ??
               (rootRunId is not null && string.Equals(rootRunId, ctx?.RootRunId, StringComparison.Ordinal)
                   ? ctx?.MaxRootRunMicroUsd
                   : null));

        return request with
        {
            TenantId = tenantId,
            CostCategory = costCategory,
            RunId = runId,
            RootRunId = rootRunId,
            MaxRootRunMicroUsd = maxRootRunMicroUsd,
        };
    }

    private async Task<LeaseView> CreateReservedViewAsync(
        ReserveRequest request,
        bool isSalvage,
        MeterHoldDeniedException? denial,
        CancellationToken cancellationToken)
    {
        var reserved = await ReserveAsync(request, skipRunScope: isSalvage, cancellationToken).ConfigureAwait(false);
        var downgraded = isSalvage || reserved.Downgraded;
        var extras = isSalvage
            ? new SettleExtras
            {
                IsSalvageTurn = true,
                MaxExpectedLoopSteps = 10,
                SalvageTriggerStep = 3,
                PreSalvageStepEstMicroUsd = denial?.RequestedMicroUsd ?? reserved.EstMicroUsd,
            }
            : null;

        var lease = OpenLease(reserved with { Downgraded = downgraded }, extras);
        return new LeaseView
        {
            ReservationId = reserved.ReservationId,
            ApprovedModel = reserved.ApprovedModel,
            Downgraded = downgraded,
            EstMicroUsd = reserved.EstMicroUsd,
            ExpiresAt = reserved.ExpiresAt,
            IsSalvageTurn = isSalvage,
            DisableTools = isSalvage,
            Lease = lease,
        };
    }

    private LeaseView CreateDegradedView(ReserveRequest request, MeterHoldUnavailableException error)
    {
        var model = OnUnavailable switch
        {
            UnavailablePolicy.FailClosedPolicy => throw error,
            UnavailablePolicy.FailOpenPolicy => request.Model ?? string.Empty,
            UnavailablePolicy.FallbackModelPolicy fb => fb.Model,
            _ => throw error,
        };

        _onDegraded?.Invoke(error);
        var downgraded = !string.Equals(model, request.Model, StringComparison.Ordinal);
        var lease = CreateNoopLease(model, downgraded);
        return new LeaseView
        {
            ReservationId = lease.ReservationId,
            ApprovedModel = model,
            Downgraded = downgraded,
            EstMicroUsd = 0,
            ExpiresAt = DateTimeOffset.UnixEpoch.ToString("O"),
            IsSalvageTurn = false,
            DisableTools = false,
            Lease = lease,
        };
    }

    private static bool IsUnavailableFailure(int statusCode, string code) =>
        statusCode < 400 ||
        statusCode >= 500 ||
        string.Equals(code, "UNAVAILABLE", StringComparison.Ordinal) ||
        string.Equals(code, "TIMEOUT", StringComparison.Ordinal);

    private static long ResolveActionEstimate(HoldActionRequest request)
    {
        if (request.HoldMicroUsd.HasValue)
        {
            return request.HoldMicroUsd.Value;
        }

        if (request.RateCardOverride is not null &&
            request.RateCardOverride.TryGetValue(request.Action, out var overridden))
        {
            return overridden;
        }

        return request.EstMicroUsd;
    }
}
