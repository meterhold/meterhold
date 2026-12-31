using System;

namespace MeterHold.Sdk;

/// <summary>
/// Closed discriminated union defining how guarded calls behave when the MeterHold control plane is unavailable.
/// </summary>
public abstract record UnavailablePolicy
{
    private protected UnavailablePolicy()
    {
    }

    /// <summary>
    /// Fail closed by propagating <see cref="MeterHoldUnavailableException"/> (recommended default).
    /// </summary>
    public static UnavailablePolicy FailClosed { get; } = new FailClosedPolicy();

    /// <summary>
    /// Fail open by admitting the requested model locally with a no-op lease and invoking <c>OnDegraded</c>.
    /// </summary>
    public static UnavailablePolicy FailOpen { get; } = new FailOpenPolicy();

    /// <summary>
    /// Degrade locally by routing the request to <paramref name="model"/> with a no-op lease and invoking <c>OnDegraded</c>.
    /// </summary>
    /// <param name="model">Non-empty fallback model identifier.</param>
    /// <returns>A <see cref="FallbackModelPolicy"/> instance.</returns>
    /// <exception cref="ArgumentException">Thrown when <paramref name="model"/> is null or whitespace.</exception>
    public static UnavailablePolicy Fallback(string model)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(model);
        return new FallbackModelPolicy(model);
    }

    /// <summary>Fail-closed degradation policy.</summary>
    public sealed record FailClosedPolicy : UnavailablePolicy;

    /// <summary>Fail-open degradation policy.</summary>
    public sealed record FailOpenPolicy : UnavailablePolicy;

    /// <summary>Fallback-model degradation policy.</summary>
    /// <param name="Model">Fallback model identifier selected while the control plane is unreachable.</param>
    public sealed record FallbackModelPolicy(string Model) : UnavailablePolicy;
}
