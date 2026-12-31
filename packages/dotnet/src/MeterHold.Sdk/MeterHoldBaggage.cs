using System;
using System.Collections.Generic;
using System.Globalization;

namespace MeterHold.Sdk;

/// <summary>
/// Parsed MeterHold fields extracted from a W3C <c>baggage</c> HTTP header.
/// </summary>
/// <param name="TenantId">Optional <c>meterhold-tenant</c> value.</param>
/// <param name="RootRunId">Optional <c>meterhold-root-run</c> value.</param>
/// <param name="MaxRootRunMicroUsd">Optional <c>meterhold-root-cap</c> non-negative integer value.</param>
public sealed record MeterHoldBaggageData(
    string? TenantId = null,
    string? RootRunId = null,
    long? MaxRootRunMicroUsd = null)
{
    /// <summary>Indicates whether duplicate conflicting <c>meterhold-tenant</c> members were seen during parsing.</summary>
    internal bool HasConflictingTenants { get; init; }
}

/// <summary>
/// Formats and parses W3C <c>baggage</c> header values for cross-service MeterHold root-run cap propagation.
/// </summary>
public static class MeterHoldBaggage
{
    /// <summary>W3C baggage key carrying the tenant identifier.</summary>
    public const string TenantKey = "meterhold-tenant";

    /// <summary>W3C baggage key carrying the root workflow run identifier.</summary>
    public const string RootRunKey = "meterhold-root-run";

    /// <summary>W3C baggage key carrying the root workflow hard cap in micro-USD.</summary>
    public const string RootCapKey = "meterhold-root-cap";

    /// <summary>
    /// Formats MeterHold propagation fields into a W3C <c>baggage</c> header value.
    /// </summary>
    /// <param name="tenantId">Tenant identifier.</param>
    /// <param name="rootRunId">Root workflow run identifier.</param>
    /// <param name="maxRootRunMicroUsd">Optional non-negative root-run hard cap in micro-USD.</param>
    /// <returns>Comma-separated W3C baggage member list.</returns>
    public static string Format(string tenantId, string rootRunId, long? maxRootRunMicroUsd = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(tenantId);
        ArgumentException.ThrowIfNullOrWhiteSpace(rootRunId);
        if (maxRootRunMicroUsd.HasValue)
        {
            ArgumentOutOfRangeException.ThrowIfNegative(maxRootRunMicroUsd.Value);
        }

        var members = new List<string>(3)
        {
            $"{TenantKey}={Uri.EscapeDataString(tenantId)}",
            $"{RootRunKey}={Uri.EscapeDataString(rootRunId)}",
        };

        if (maxRootRunMicroUsd.HasValue)
        {
            members.Add(string.Create(CultureInfo.InvariantCulture, $"{RootCapKey}={maxRootRunMicroUsd.Value}"));
        }

        return string.Join(',', members);
    }

    /// <summary>
    /// Parses MeterHold keys from an incoming W3C <c>baggage</c> header, safely ignoring foreign or malformed members.
    /// </summary>
    /// <param name="headerValue">Raw <c>baggage</c> header string.</param>
    /// <returns>Extracted <see cref="MeterHoldBaggageData"/>.</returns>
    public static MeterHoldBaggageData Parse(string? headerValue)
    {
        if (string.IsNullOrWhiteSpace(headerValue))
        {
            return new MeterHoldBaggageData();
        }

        string? tenantId = null;
        var hasConflictingTenants = false;
        string? rootRunId = null;
        long? maxRootRunMicroUsd = null;

        foreach (var rawMember in headerValue.Split(','))
        {
            var member = rawMember.AsSpan();
            var semiIdx = member.IndexOf(';');
            var pair = (semiIdx < 0 ? member : member[..semiIdx]).Trim();
            var eqIdx = pair.IndexOf('=');
            if (eqIdx <= 0)
            {
                continue;
            }

            var rawKey = pair[..eqIdx].Trim();
            if (!rawKey.StartsWith("meterhold-", StringComparison.Ordinal))
            {
                continue;
            }

            var rawVal = pair[(eqIdx + 1)..].Trim().ToString();
            if (!TryUnescapeStrict(rawVal, out var decoded))
            {
                continue;
            }

            if (rawKey.Equals(TenantKey, StringComparison.Ordinal) && !string.IsNullOrWhiteSpace(decoded))
            {
                if (tenantId is not null && !string.Equals(tenantId, decoded, StringComparison.Ordinal))
                {
                    hasConflictingTenants = true;
                }

                tenantId = decoded;
            }
            else if (rawKey.Equals(RootRunKey, StringComparison.Ordinal) && !string.IsNullOrWhiteSpace(decoded))
            {
                rootRunId = decoded;
            }
            else if (rawKey.Equals(RootCapKey, StringComparison.Ordinal) && IsAsciiDigits(decoded))
            {
                if (long.TryParse(decoded, NumberStyles.None, CultureInfo.InvariantCulture, out var parsedCap) && parsedCap >= 0)
                {
                    maxRootRunMicroUsd = parsedCap;
                }
            }
        }

        return new MeterHoldBaggageData(tenantId, rootRunId, maxRootRunMicroUsd)
        {
            HasConflictingTenants = hasConflictingTenants,
        };
    }

    private static bool TryUnescapeStrict(string value, out string decoded)
    {
        for (var i = 0; i < value.Length; i++)
        {
            if (value[i] == '%')
            {
                if (i + 2 >= value.Length || !Uri.IsHexDigit(value[i + 1]) || !Uri.IsHexDigit(value[i + 2]))
                {
                    decoded = string.Empty;
                    return false;
                }
            }
        }

        try
        {
            decoded = Uri.UnescapeDataString(value);
            return true;
        }
        catch (UriFormatException)
        {
            decoded = string.Empty;
            return false;
        }
    }

    private static bool IsAsciiDigits(string value)
    {
        if (value.Length == 0)
        {
            return false;
        }

        foreach (var ch in value)
        {
            if (ch < '0' || ch > '9')
            {
                return false;
            }
        }

        return true;
    }
}
