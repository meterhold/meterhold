using System;
using System.Threading;
using System.Threading.Tasks;

namespace MeterHold.Sdk;

/// <summary>
/// Optional salvage metadata attached automatically when settling a lease.
/// </summary>
public sealed record SettleExtras
{
    /// <summary>Marks this lease as a single-turn salvage reservation.</summary>
    public bool? IsSalvageTurn { get; init; }

    /// <summary>Expected remaining loop steps prevented by salvage.</summary>
    public int? MaxExpectedLoopSteps { get; init; }

    /// <summary>Loop trigger step index.</summary>
    public int? SalvageTriggerStep { get; init; }

    /// <summary>Estimated micro-USD cost of the blocked pre-salvage step.</summary>
    public long? PreSalvageStepEstMicroUsd { get; init; }
}

/// <summary>
/// RAII <see cref="IAsyncDisposable"/> handle wrapping an active MeterHold budget reservation.
/// Automatically cancels and releases the hold on scope exit if not explicitly settled, using a bounded non-canceled token.
/// </summary>
public sealed class ReservationLease : IAsyncDisposable
{
    private static readonly TimeSpan DisposeCleanupTimeout = TimeSpan.FromSeconds(5);

    private readonly Func<SettleRequest, CancellationToken, Task<SettlementReceipt>> _settleFunc;
    private readonly SettleExtras? _extras;
    private readonly object _sync = new();
    private Task<SettlementReceipt>? _inflight;

    /// <summary>Reservation identifier.</summary>
    public string ReservationId { get; }

    /// <summary>Model approved by MeterHold.</summary>
    public string ApprovedModel { get; }

    /// <summary>Indicates whether the reservation was downgraded to a cheaper model.</summary>
    public bool Downgraded { get; }

    /// <summary>Tenant budget status observed when the reservation was created.</summary>
    public TenantBudgetStatus? TenantStatus { get; }

    /// <summary>
    /// Initializes a new <see cref="ReservationLease"/>.
    /// </summary>
    internal ReservationLease(
        string reservationId,
        string approvedModel,
        bool downgraded,
        Func<SettleRequest, CancellationToken, Task<SettlementReceipt>> settleFunc,
        SettleExtras? extras = null,
        TenantBudgetStatus? tenantStatus = null)
    {
        ReservationId = reservationId;
        ApprovedModel = approvedModel;
        Downgraded = downgraded;
        _settleFunc = settleFunc;
        _extras = extras;
        TenantStatus = tenantStatus;
    }

    /// <summary>
    /// Settles the reservation with observed token counts or explicit actual micro-USD. Idempotent across repeated calls.
    /// </summary>
    public Task<SettlementReceipt> SettleAsync(Usage? usage = null, CancellationToken cancellationToken = default) =>
        FinalizeAsync(SettlementOutcome.Completed, usage, cancellationToken);

    /// <summary>
    /// Cancels the reservation and releases its hold back to the tenant ledger. Idempotent across repeated calls.
    /// </summary>
    public Task<SettlementReceipt> CancelAsync(CancellationToken cancellationToken = default) =>
        FinalizeAsync(SettlementOutcome.Cancelled, usage: null, cancellationToken);

    /// <summary>
    /// Finalizes the reservation with an explicit <see cref="SettlementOutcome"/> and optional <see cref="Usage"/>.
    /// </summary>
    public Task<SettlementReceipt> FinalizeAsync(
        SettlementOutcome outcome,
        Usage? usage = null,
        CancellationToken cancellationToken = default)
    {
        TaskCompletionSource<SettlementReceipt>? createdTcs = null;
        SettleRequest? request = null;

        lock (_sync)
        {
            if (_inflight is not null)
            {
                return _inflight;
            }

            request = new SettleRequest
            {
                ReservationId = ReservationId,
                Outcome = outcome,
                InputTokens = outcome == SettlementOutcome.Completed ? usage?.InputTokens : null,
                OutputTokens = outcome == SettlementOutcome.Completed ? usage?.OutputTokens : null,
                CacheReadTokens = outcome == SettlementOutcome.Completed ? usage?.CacheReadTokens : null,
                CacheWriteTokens = outcome == SettlementOutcome.Completed ? usage?.CacheWriteTokens : null,
                ReasoningTokens = outcome == SettlementOutcome.Completed ? usage?.ReasoningTokens : null,
                ActualMicroUsd = outcome == SettlementOutcome.Completed ? usage?.ActualMicroUsd : null,
                IsSalvageTurn = _extras?.IsSalvageTurn,
                MaxExpectedLoopSteps = _extras?.MaxExpectedLoopSteps,
                SalvageTriggerStep = _extras?.SalvageTriggerStep,
                PreSalvageStepEstMicroUsd = _extras?.PreSalvageStepEstMicroUsd,
            };

            createdTcs = new TaskCompletionSource<SettlementReceipt>(TaskCreationOptions.RunContinuationsAsynchronously);
            _inflight = createdTcs.Task;
        }

        _ = ExecuteSettleAsync(request!, createdTcs!, cancellationToken);
        return createdTcs!.Task;
    }

    private async Task ExecuteSettleAsync(
        SettleRequest request,
        TaskCompletionSource<SettlementReceipt> tcs,
        CancellationToken cancellationToken)
    {
        try
        {
            var receipt = await _settleFunc(request, cancellationToken).ConfigureAwait(false);
            tcs.TrySetResult(receipt);
        }
        catch (OperationCanceledException ex)
        {
            tcs.TrySetCanceled(ex.CancellationToken.CanBeCanceled ? ex.CancellationToken : cancellationToken);
        }
#pragma warning disable CA1031 // Propagate settlement failure to all callers awaiting _inflight
        catch (Exception ex)
        {
            tcs.TrySetException(ex);
        }
#pragma warning restore CA1031
    }

    /// <summary>
    /// Releases any unsettled hold using a fresh bounded cleanup token so canceled caller scopes never leak budget holds.
    /// Swallows cleanup errors so original caller exceptions are preserved.
    /// </summary>
    public async ValueTask DisposeAsync()
    {
        try
        {
            Task<SettlementReceipt>? pending;
            lock (_sync)
            {
                pending = _inflight;
            }

            if (pending is not null)
            {
                await pending.ConfigureAwait(false);
                return;
            }

            using var cleanupCts = new CancellationTokenSource(DisposeCleanupTimeout);
            await FinalizeAsync(SettlementOutcome.Cancelled, usage: null, cleanupCts.Token).ConfigureAwait(false);
        }
#pragma warning disable CA1031 // Best-effort async disposal must never mask caller exceptions
        catch
        {
            // Disposal is intentionally best-effort to preserve caller exceptions.
        }
#pragma warning restore CA1031
    }
}
