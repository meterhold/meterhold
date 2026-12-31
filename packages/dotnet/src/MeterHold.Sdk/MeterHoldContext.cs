using System;
using System.Collections.Generic;
using System.Text.Json;
using System.Threading;

namespace MeterHold.Sdk;

/// <summary>
/// Immutable ambient execution context propagated across async flows via <see cref="AsyncLocal{T}"/>.
/// </summary>
public sealed record MeterHoldContext
{
    private static readonly AsyncLocal<MeterHoldContext?> Ambient = new();

    /// <summary>Authenticated tenant identifier bound to the current async execution flow.</summary>
    public string? TenantId { get; init; }

    /// <summary>Optional agent run identifier.</summary>
    public string? RunId { get; init; }

    /// <summary>Optional cross-service root workflow run identifier.</summary>
    public string? RootRunId { get; init; }

    /// <summary>Optional cross-service root workflow hard cap in micro-USD.</summary>
    public long? MaxRootRunMicroUsd { get; init; }

    /// <summary>Optional default GAAP cost category.</summary>
    public CostCategory? CostCategory { get; init; }

    /// <summary>Optional default fallback model for salvage/degradation.</summary>
    public string? FallbackModel { get; init; }

    /// <summary>
    /// Gets the active <see cref="MeterHoldContext"/> for the current async execution flow, or <see langword="null"/>.
    /// </summary>
    public static MeterHoldContext? Current => Ambient.Value;

    /// <summary>
    /// Pushes a scoped <see cref="MeterHoldContext"/> onto the current async flow, restoring the previous context on disposal.
    /// </summary>
    /// <param name="overrides">Context fields to bind in the new scope.</param>
    /// <param name="mergeWithParent">When <see langword="true"/>, unset fields inherit from <see cref="Current"/>.</param>
    /// <returns>An idempotent <see cref="IDisposable"/> scope handle.</returns>
    public static IDisposable Push(MeterHoldContext overrides, bool mergeWithParent = true)
    {
        ArgumentNullException.ThrowIfNull(overrides);
        var previous = Ambient.Value;
        var next = mergeWithParent && previous is not null
            ? new MeterHoldContext
            {
                TenantId = overrides.TenantId ?? previous.TenantId,
                RunId = overrides.RunId ?? previous.RunId,
                RootRunId = overrides.RootRunId ?? previous.RootRunId,
                MaxRootRunMicroUsd = overrides.MaxRootRunMicroUsd ?? previous.MaxRootRunMicroUsd,
                CostCategory = overrides.CostCategory ?? previous.CostCategory,
                FallbackModel = overrides.FallbackModel ?? previous.FallbackModel,
            }
            : overrides;

        Ambient.Value = next;
        return new ContextScope(previous);
    }

    /// <summary>
    /// Resolves the effective tenant identifier from an explicit request parameter and active context, enforcing strict tenant isolation.
    /// </summary>
    /// <param name="explicitTenantId">Optional tenant identifier supplied on the request.</param>
    /// <param name="context">Optional active <see cref="MeterHoldContext"/>.</param>
    /// <returns>Validated non-empty tenant identifier.</returns>
    /// <exception cref="MeterHoldDeniedException">
    /// Thrown with HTTP <c>400</c> / <c>VALIDATION_ERROR</c> when missing or conflicting with <paramref name="context"/>.
    /// </exception>
    public static string ResolveTenantId(string? explicitTenantId, MeterHoldContext? context)
    {
        var ctxTenant = !string.IsNullOrWhiteSpace(context?.TenantId) ? context!.TenantId : null;

        if (explicitTenantId is not null)
        {
            if (string.IsNullOrWhiteSpace(explicitTenantId))
            {
                throw ValidationError("tenantId is required");
            }

            if (ctxTenant is not null && !string.Equals(explicitTenantId, ctxTenant, StringComparison.Ordinal))
            {
                throw ValidationError("tenantId conflicts with active MeterHold context");
            }

            return explicitTenantId;
        }

        if (ctxTenant is null)
        {
            throw ValidationError("tenantId is required");
        }

        return ctxTenant;
    }

    internal static MeterHoldDeniedException ValidationError(string message)
    {
        var body = new Dictionary<string, JsonElement>(StringComparer.Ordinal)
        {
            ["error"] = JsonSerializer.SerializeToElement("VALIDATION_ERROR", MeterHoldJsonContext.Default.String),
            ["message"] = JsonSerializer.SerializeToElement(message, MeterHoldJsonContext.Default.String),
        };
        return new MeterHoldDeniedException("VALIDATION_ERROR", 400, body, message);
    }

    private sealed class ContextScope(MeterHoldContext? previous) : IDisposable
    {
        private int _disposed;

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _disposed, 1) == 0)
            {
                Ambient.Value = previous;
            }
        }
    }
}

/// <summary>
/// Anti-spoofing inbound HTTP request helper that reconciles authenticated tenant identity with W3C <c>baggage</c>.
/// </summary>
public static class MeterHoldContextResolver
{
    /// <summary>
    /// Builds a validated <see cref="MeterHoldContext"/> from an authenticated server-side tenant identifier and optional W3C <c>baggage</c> header.
    /// </summary>
    /// <remarks>
    /// Unauthenticated requests (<paramref name="authenticatedTenantId"/> null/whitespace) return <see langword="null"/> and NEVER trust
    /// <c>meterhold-tenant</c> from an untrusted incoming <c>baggage</c> header.
    /// When <paramref name="authenticatedTenantId"/> is present and <c>baggage</c> carries a conflicting <c>meterhold-tenant</c>,
    /// throws <see cref="MeterHoldDeniedException"/> (<c>400 VALIDATION_ERROR</c>).
    /// </remarks>
    /// <param name="authenticatedTenantId">Trusted tenant identifier extracted from auth claims or server middleware.</param>
    /// <param name="baggageHeader">Optional raw W3C <c>baggage</c> header value.</param>
    /// <param name="defaultCostCategory">Optional default GAAP cost category for the route.</param>
    /// <param name="fallbackModel">Optional default fallback model for the route.</param>
    /// <returns>A validated <see cref="MeterHoldContext"/>, or <see langword="null"/> when unauthenticated.</returns>
    public static MeterHoldContext? FromInboundRequest(
        string? authenticatedTenantId,
        string? baggageHeader,
        CostCategory? defaultCostCategory = null,
        string? fallbackModel = null)
    {
        if (string.IsNullOrWhiteSpace(authenticatedTenantId))
        {
            return null;
        }

        var trimmedTenant = authenticatedTenantId.Trim();
        var baggage = MeterHoldBaggage.Parse(baggageHeader);

        if (baggage.HasConflictingTenants ||
            (baggage.TenantId is not null && !string.Equals(baggage.TenantId, trimmedTenant, StringComparison.Ordinal)))
        {
            throw MeterHoldContext.ValidationError("baggage meterhold-tenant conflicts with authenticated tenantId");
        }

        return new MeterHoldContext
        {
            TenantId = trimmedTenant,
            RootRunId = baggage.RootRunId,
            MaxRootRunMicroUsd = baggage.MaxRootRunMicroUsd,
            CostCategory = defaultCostCategory,
            FallbackModel = fallbackModel,
        };
    }
}
