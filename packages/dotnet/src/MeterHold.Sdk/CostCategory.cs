using System;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace MeterHold.Sdk;

/// <summary>
/// GAAP accounting bucket assigned to MeterHold spend reservations and settlements.
/// </summary>
[JsonConverter(typeof(CostCategoryJsonConverter))]
public enum CostCategory
{
    /// <summary>Cost of Goods Sold (production customer-facing inference).</summary>
    Cogs,

    /// <summary>Research and Development (internal prototyping and engineering).</summary>
    RAndD,

    /// <summary>Evaluation and automated quality benchmark spend.</summary>
    Eval,
}

/// <summary>
/// Policy controlling how the SDK reacts to <c>LOOP_DETECTED</c> or <c>RUN_BUDGET_EXCEEDED</c> denials.
/// </summary>
public enum LoopPolicy
{
    /// <summary>Propagate <see cref="MeterHoldDeniedException"/> directly to the caller.</summary>
    Throw,

    /// <summary>Attempt a single reduced-budget salvage turn on a cheaper model with tools disabled.</summary>
    SalvageFinalAnswer,
}

/// <summary>
/// Current budget enforcement state of a tenant ledger.
/// </summary>
[JsonConverter(typeof(TenantBudgetStatusJsonConverter))]
public enum TenantBudgetStatus
{
    /// <summary>Tenant is operating within normal budget thresholds.</summary>
    Active,

    /// <summary>Tenant crossed soft-warn threshold and auto-downgrades to fallback models.</summary>
    Throttled,

    /// <summary>Tenant is administratively frozen and all reservations are denied.</summary>
    Frozen,

    /// <summary>Tenant is in shadow observation mode (counterfactual telemetry without enforcement).</summary>
    Shadow,
}

/// <summary>
/// Counterfactual decision recorded when the control plane runs in shadow mode.
/// </summary>
[JsonConverter(typeof(ShadowDecisionJsonConverter))]
public enum ShadowDecision
{
    /// <summary>Request would have been denied under enforce mode.</summary>
    WouldDeny,

    /// <summary>Request would have been downgraded to a fallback model under enforce mode.</summary>
    WouldDowngrade,
}

/// <summary>
/// Counterfactual reason code emitted in shadow mode.
/// </summary>
[JsonConverter(typeof(ShadowReasonJsonConverter))]
public enum ShadowReason
{
    /// <summary>Tenant period hard cap would have been exceeded.</summary>
    BudgetExceeded,

    /// <summary>Per-run or root-run cap would have been exceeded.</summary>
    RunBudgetExceeded,

    /// <summary>Agent step loop would have been blocked.</summary>
    LoopDetected,

    /// <summary>Tenant is frozen.</summary>
    TenantFrozen,

    /// <summary>Throttled tenant would have been downgraded.</summary>
    ThrottledDowngrade,

    /// <summary>Cap overflow would have triggered model downgrade.</summary>
    CapOverflowDowngrade,
}

/// <summary>
/// Final settlement outcome for a reservation lease.
/// </summary>
[JsonConverter(typeof(SettlementOutcomeJsonConverter))]
public enum SettlementOutcome
{
    /// <summary>Call completed and actual usage/cost is settled.</summary>
    Completed,

    /// <summary>Call was cancelled or aborted before completion; hold is released.</summary>
    Cancelled,

    /// <summary>Paid action failed with a retryable error; hold is released while allowing retry.</summary>
    FailedRetryable,
}

internal static class WireEnumMappings
{
    public static string ToWire(this CostCategory category) => category switch
    {
        CostCategory.Cogs => "COGS",
        CostCategory.RAndD => "R_AND_D",
        CostCategory.Eval => "EVAL",
        _ => throw new ArgumentOutOfRangeException(nameof(category), category, "Unknown CostCategory."),
    };

    public static bool TryParseCostCategory(string? value, out CostCategory category)
    {
        switch (value)
        {
            case "COGS":
                category = CostCategory.Cogs;
                return true;
            case "R_AND_D":
                category = CostCategory.RAndD;
                return true;
            case "EVAL":
                category = CostCategory.Eval;
                return true;
            default:
                category = default;
                return false;
        }
    }

    public static string ToWire(this TenantBudgetStatus status) => status switch
    {
        TenantBudgetStatus.Active => "ACTIVE",
        TenantBudgetStatus.Throttled => "THROTTLED",
        TenantBudgetStatus.Frozen => "FROZEN",
        TenantBudgetStatus.Shadow => "SHADOW",
        _ => throw new ArgumentOutOfRangeException(nameof(status), status, "Unknown TenantBudgetStatus."),
    };

    public static bool TryParseTenantBudgetStatus(string? value, out TenantBudgetStatus status)
    {
        switch (value)
        {
            case "ACTIVE":
                status = TenantBudgetStatus.Active;
                return true;
            case "THROTTLED":
                status = TenantBudgetStatus.Throttled;
                return true;
            case "FROZEN":
                status = TenantBudgetStatus.Frozen;
                return true;
            case "SHADOW":
                status = TenantBudgetStatus.Shadow;
                return true;
            default:
                status = default;
                return false;
        }
    }

    public static string ToWire(this ShadowDecision decision) => decision switch
    {
        ShadowDecision.WouldDeny => "WOULD_DENY",
        ShadowDecision.WouldDowngrade => "WOULD_DOWNGRADE",
        _ => throw new ArgumentOutOfRangeException(nameof(decision), decision, "Unknown ShadowDecision."),
    };

    public static bool TryParseShadowDecision(string? value, out ShadowDecision decision)
    {
        switch (value)
        {
            case "WOULD_DENY":
                decision = ShadowDecision.WouldDeny;
                return true;
            case "WOULD_DOWNGRADE":
                decision = ShadowDecision.WouldDowngrade;
                return true;
            default:
                decision = default;
                return false;
        }
    }

    public static string ToWire(this ShadowReason reason) => reason switch
    {
        ShadowReason.BudgetExceeded => "BUDGET_EXCEEDED",
        ShadowReason.RunBudgetExceeded => "RUN_BUDGET_EXCEEDED",
        ShadowReason.LoopDetected => "LOOP_DETECTED",
        ShadowReason.TenantFrozen => "TENANT_FROZEN",
        ShadowReason.ThrottledDowngrade => "THROTTLED_DOWNGRADE",
        ShadowReason.CapOverflowDowngrade => "CAP_OVERFLOW_DOWNGRADE",
        _ => throw new ArgumentOutOfRangeException(nameof(reason), reason, "Unknown ShadowReason."),
    };

    public static bool TryParseShadowReason(string? value, out ShadowReason reason)
    {
        switch (value)
        {
            case "BUDGET_EXCEEDED":
                reason = ShadowReason.BudgetExceeded;
                return true;
            case "RUN_BUDGET_EXCEEDED":
                reason = ShadowReason.RunBudgetExceeded;
                return true;
            case "LOOP_DETECTED":
                reason = ShadowReason.LoopDetected;
                return true;
            case "TENANT_FROZEN":
                reason = ShadowReason.TenantFrozen;
                return true;
            case "THROTTLED_DOWNGRADE":
                reason = ShadowReason.ThrottledDowngrade;
                return true;
            case "CAP_OVERFLOW_DOWNGRADE":
                reason = ShadowReason.CapOverflowDowngrade;
                return true;
            default:
                reason = default;
                return false;
        }
    }

    public static string ToWire(this SettlementOutcome outcome) => outcome switch
    {
        SettlementOutcome.Completed => "COMPLETED",
        SettlementOutcome.Cancelled => "CANCELLED",
        SettlementOutcome.FailedRetryable => "FAILED_RETRYABLE",
        _ => throw new ArgumentOutOfRangeException(nameof(outcome), outcome, "Unknown SettlementOutcome."),
    };

    public static bool TryParseSettlementOutcome(string? value, out SettlementOutcome outcome)
    {
        switch (value)
        {
            case "COMPLETED":
                outcome = SettlementOutcome.Completed;
                return true;
            case "CANCELLED":
                outcome = SettlementOutcome.Cancelled;
                return true;
            case "FAILED_RETRYABLE":
                outcome = SettlementOutcome.FailedRetryable;
                return true;
            default:
                outcome = default;
                return false;
        }
    }
}

internal sealed class CostCategoryJsonConverter : JsonConverter<CostCategory>
{
    public override CostCategory Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        var raw = reader.GetString();
        if (WireEnumMappings.TryParseCostCategory(raw, out var value))
        {
            return value;
        }

        throw new JsonException($"Invalid CostCategory value '{raw}'.");
    }

    public override void Write(Utf8JsonWriter writer, CostCategory value, JsonSerializerOptions options) =>
        writer.WriteStringValue(value.ToWire());
}

internal sealed class TenantBudgetStatusJsonConverter : JsonConverter<TenantBudgetStatus>
{
    public override TenantBudgetStatus Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        var raw = reader.GetString();
        if (WireEnumMappings.TryParseTenantBudgetStatus(raw, out var value))
        {
            return value;
        }

        throw new JsonException($"Invalid TenantBudgetStatus value '{raw}'.");
    }

    public override void Write(Utf8JsonWriter writer, TenantBudgetStatus value, JsonSerializerOptions options) =>
        writer.WriteStringValue(value.ToWire());
}

internal sealed class ShadowDecisionJsonConverter : JsonConverter<ShadowDecision>
{
    public override ShadowDecision Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        var raw = reader.GetString();
        if (WireEnumMappings.TryParseShadowDecision(raw, out var value))
        {
            return value;
        }

        throw new JsonException($"Invalid ShadowDecision value '{raw}'.");
    }

    public override void Write(Utf8JsonWriter writer, ShadowDecision value, JsonSerializerOptions options) =>
        writer.WriteStringValue(value.ToWire());
}

internal sealed class ShadowReasonJsonConverter : JsonConverter<ShadowReason>
{
    public override ShadowReason Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        var raw = reader.GetString();
        if (WireEnumMappings.TryParseShadowReason(raw, out var value))
        {
            return value;
        }

        throw new JsonException($"Invalid ShadowReason value '{raw}'.");
    }

    public override void Write(Utf8JsonWriter writer, ShadowReason value, JsonSerializerOptions options) =>
        writer.WriteStringValue(value.ToWire());
}

internal sealed class SettlementOutcomeJsonConverter : JsonConverter<SettlementOutcome>
{
    public override SettlementOutcome Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        var raw = reader.GetString();
        if (WireEnumMappings.TryParseSettlementOutcome(raw, out var value))
        {
            return value;
        }

        throw new JsonException($"Invalid SettlementOutcome value '{raw}'.");
    }

    public override void Write(Utf8JsonWriter writer, SettlementOutcome value, JsonSerializerOptions options) =>
        writer.WriteStringValue(value.ToWire());
}
