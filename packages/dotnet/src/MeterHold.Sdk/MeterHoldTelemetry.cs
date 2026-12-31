using System.Collections.Generic;
using System.Diagnostics;
using System.Diagnostics.Metrics;

namespace MeterHold.Sdk;

/// <summary>
/// Built-in, zero-dependency OpenTelemetry tracing (<see cref="ActivitySource"/>) and metrics (<see cref="Meter"/>)
/// emitting canonical <c>meterhold.*</c> semantic attributes matching <c>@meterhold/sdk</c> and Python <c>meterhold</c>.
/// </summary>
public static class MeterHoldTelemetry
{
    /// <summary>Canonical OpenTelemetry <see cref="ActivitySource"/> name (<c>"MeterHold.Sdk"</c>).</summary>
    public const string ActivitySourceName = "MeterHold.Sdk";

    /// <summary>Canonical OpenTelemetry <see cref="Meter"/> name (<c>"MeterHold.Sdk"</c>).</summary>
    public const string MeterName = "MeterHold.Sdk";

    private const string InstrumentationVersion = "0.6.0";

    /// <summary>Shared <see cref="ActivitySource"/> for MeterHold spans.</summary>
    public static ActivitySource ActivitySource { get; } = new(ActivitySourceName, InstrumentationVersion);

    /// <summary>Shared <see cref="Meter"/> for MeterHold FinOps counters and histograms.</summary>
    public static Meter Meter { get; } = new(MeterName, InstrumentationVersion);

    private static readonly Counter<long> ReservationsCounter =
        Meter.CreateCounter<long>("meterhold.reservations", unit: "{reservation}", description: "Total MeterHold reservation attempts.");

    private static readonly Counter<long> SpendMicroUsdCounter =
        Meter.CreateCounter<long>("meterhold.spend.micro_usd", unit: "micro_usd", description: "Cumulative settled AI spend in micro-USD.");

    private static readonly Counter<long> PreventedMicroUsdCounter =
        Meter.CreateCounter<long>("meterhold.prevented.micro_usd", unit: "micro_usd", description: "Cumulative prevented AI spend in micro-USD.");

    private static readonly Histogram<double> ReserveDurationMs =
        Meter.CreateHistogram<double>("meterhold.reserve.duration", unit: "ms", description: "MeterHold reserve round-trip latency in milliseconds.");

    /// <summary>Starts an optional OpenTelemetry span for a MeterHold reserve call.</summary>
    public static Activity? StartReserveActivity() =>
        ActivitySource.StartActivity("meterhold.reserve", ActivityKind.Client);

    /// <summary>Starts an optional OpenTelemetry span for a MeterHold settle call.</summary>
    public static Activity? StartSettleActivity() =>
        ActivitySource.StartActivity("meterhold.settle", ActivityKind.Client);

    /// <summary>
    /// Attaches canonical <c>meterhold.*</c> reservation attributes to <paramref name="activity"/>.
    /// </summary>
    public static void RecordReserveAttributes(
        Activity? activity,
        ReserveResponse response,
        CostCategory? costCategory = null)
    {
        if (activity is null || response is null)
        {
            return;
        }

        activity.SetTag("meterhold.reservation_id", response.ReservationId);
        activity.SetTag("meterhold.requested_model", response.RequestedModel);
        activity.SetTag("meterhold.approved_model", response.ApprovedModel);
        activity.SetTag("meterhold.downgraded", response.Downgraded);
        activity.SetTag("meterhold.est_micro_usd", response.EstMicroUsd);

        if (!string.IsNullOrEmpty(response.TenantId))
        {
            activity.SetTag("meterhold.tenant_id", response.TenantId);
        }

        if (costCategory.HasValue)
        {
            activity.SetTag("meterhold.cost_category", costCategory.Value.ToWire());
        }

        if (response.ShadowMode == true)
        {
            activity.SetTag("meterhold.shadow_mode", true);
        }

        if (response.ShadowDecision.HasValue)
        {
            activity.SetTag("meterhold.shadow_decision", response.ShadowDecision.Value.ToWire());
        }

        if (response.ShadowReason.HasValue)
        {
            activity.SetTag("meterhold.shadow_reason", response.ShadowReason.Value.ToWire());
        }

        if (!string.IsNullOrEmpty(response.SuggestedModel))
        {
            activity.SetTag("meterhold.suggested_model", response.SuggestedModel);
        }
    }

    /// <summary>
    /// Attaches canonical <c>meterhold.*</c> settlement attributes to <paramref name="activity"/>.
    /// </summary>
    public static void RecordSettlementAttributes(Activity? activity, SettlementReceipt receipt)
    {
        if (activity is null || receipt is null)
        {
            return;
        }

        activity.SetTag("meterhold.reservation_id", receipt.ReservationId);
        activity.SetTag("meterhold.requested_model", receipt.RequestedModel);
        activity.SetTag("meterhold.approved_model", receipt.ApprovedModel);
        activity.SetTag("meterhold.actual_micro_usd", receipt.ActualMicroUsd);

        if (!string.IsNullOrEmpty(receipt.TenantId))
        {
            activity.SetTag("meterhold.tenant_id", receipt.TenantId);
        }

        if (receipt.PreventedMicroUsd.HasValue)
        {
            activity.SetTag("meterhold.prevented_micro_usd", receipt.PreventedMicroUsd.Value);
        }

        if (receipt.CostCategory.HasValue)
        {
            activity.SetTag("meterhold.cost_category", receipt.CostCategory.Value.ToWire());
        }

        if (receipt.SettledAfterExpiry.HasValue)
        {
            activity.SetTag("meterhold.settled_after_expiry", receipt.SettledAfterExpiry.Value);
        }
    }

    /// <summary>Records reservation counter and latency histogram metrics.</summary>
    public static void RecordReserveMetrics(ReserveResponse? response, double durationMs, string decision)
    {
        var tags = new TagList
        {
            new KeyValuePair<string, object?>("decision", decision),
            new KeyValuePair<string, object?>("downgraded", response?.Downgraded ?? false),
            new KeyValuePair<string, object?>("shadow_mode", response?.ShadowMode ?? false),
        };
        ReservationsCounter.Add(1, tags);
        ReserveDurationMs.Record(durationMs, tags);

        if (response?.PreventedMicroUsd is > 0)
        {
            PreventedMicroUsdCounter.Add(
                response.PreventedMicroUsd.Value,
                new KeyValuePair<string, object?>("reason", response.Decision ?? "reserve"));
        }
    }

    /// <summary>Records settled spend and prevented spend metrics.</summary>
    public static void RecordSettlementMetrics(SettlementReceipt receipt)
    {
        if (receipt is null)
        {
            return;
        }

        if (receipt.ActualMicroUsd > 0)
        {
            var tags = new TagList
            {
                new KeyValuePair<string, object?>("cost_category", receipt.CostCategory?.ToWire() ?? "UNCLASSIFIED"),
                new KeyValuePair<string, object?>("model", receipt.ApprovedModel),
            };
            SpendMicroUsdCounter.Add(receipt.ActualMicroUsd, tags);
        }

        if (receipt.PreventedMicroUsd is > 0)
        {
            PreventedMicroUsdCounter.Add(
                receipt.PreventedMicroUsd.Value,
                new KeyValuePair<string, object?>("reason", "settlement"));
        }
    }
}
