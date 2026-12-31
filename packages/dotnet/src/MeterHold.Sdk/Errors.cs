using System;
using System.Collections.Generic;
using System.Collections.ObjectModel;
using System.Text.Json;

namespace MeterHold.Sdk;

/// <summary>
/// Base exception for all MeterHold SDK errors.
/// </summary>
public class MeterHoldException : Exception
{
    private static readonly IReadOnlyDictionary<string, JsonElement> EmptyBody =
        new ReadOnlyDictionary<string, JsonElement>(new Dictionary<string, JsonElement>(StringComparer.Ordinal));

    /// <summary>
    /// Machine-readable MeterHold error code (for example <c>BUDGET_EXCEEDED</c>, <c>LOOP_DETECTED</c>, or <c>TIMEOUT</c>).
    /// </summary>
    public string Code { get; }

    /// <summary>
    /// HTTP status code returned by the MeterHold API, or <c>0</c> for client-side / transport failures.
    /// </summary>
    public int StatusCode { get; }

    /// <summary>
    /// Structured JSON payload returned alongside the error, if any.
    /// </summary>
    public IReadOnlyDictionary<string, JsonElement> Body { get; }

    /// <summary>
    /// Initializes a new <see cref="MeterHoldException"/>.
    /// </summary>
    public MeterHoldException()
        : this("INTERNAL", 0, null, null, null)
    {
    }

    /// <summary>
    /// Initializes a new <see cref="MeterHoldException"/> with a message.
    /// </summary>
    /// <param name="message">Human-readable error message.</param>
    public MeterHoldException(string message)
        : this("INTERNAL", 0, null, message, null)
    {
    }

    /// <summary>
    /// Initializes a new <see cref="MeterHoldException"/> with a message and inner exception.
    /// </summary>
    /// <param name="message">Human-readable error message.</param>
    /// <param name="innerException">Optional inner cause.</param>
    public MeterHoldException(string message, Exception? innerException)
        : this("INTERNAL", 0, null, message, innerException)
    {
    }

    /// <summary>
    /// Initializes a new <see cref="MeterHoldException"/> with full structured error context.
    /// </summary>
    /// <param name="code">Machine-readable MeterHold error code.</param>
    /// <param name="statusCode">HTTP status code, or <c>0</c>.</param>
    /// <param name="body">Optional structured response fields.</param>
    /// <param name="message">Optional human-readable message; defaults to <paramref name="code"/>.</param>
    /// <param name="innerException">Optional underlying exception.</param>
    public MeterHoldException(
        string code,
        int statusCode = 0,
        IReadOnlyDictionary<string, JsonElement>? body = null,
        string? message = null,
        Exception? innerException = null)
        : base(string.IsNullOrEmpty(message) ? code : message, innerException)
    {
        Code = string.IsNullOrEmpty(code) ? "INTERNAL" : code;
        StatusCode = statusCode;
        Body = body ?? EmptyBody;
    }

    /// <summary>
    /// Attempts to read a non-empty string property from <see cref="Body"/>.
    /// </summary>
    /// <param name="key">JSON property name in <see cref="Body"/>.</param>
    /// <returns>The non-empty string value if present; otherwise <see langword="null"/>.</returns>
    public string? TryGetBodyString(string key)
    {
        if (Body.TryGetValue(key, out var element) && element.ValueKind == JsonValueKind.String)
        {
            var text = element.GetString();
            return string.IsNullOrEmpty(text) ? null : text;
        }

        return null;
    }

    /// <summary>
    /// Attempts to read an integer property from <see cref="Body"/>.
    /// </summary>
    /// <param name="key">JSON property name in <see cref="Body"/>.</param>
    /// <returns>The integer value if present; otherwise <see langword="null"/>.</returns>
    public long? TryGetBodyInt64(string key)
    {
        if (Body.TryGetValue(key, out var element) && element.ValueKind == JsonValueKind.Number)
        {
            if (element.TryGetInt64(out var intVal))
            {
                return intVal;
            }

            if (element.TryGetDouble(out var dblVal) && double.IsFinite(dblVal))
            {
                return (long)Math.Truncate(dblVal);
            }
        }

        return null;
    }
}

/// <summary>
/// Raised when client configuration or AWS credential resolution is invalid.
/// </summary>
public sealed class MeterHoldConfigException : MeterHoldException
{
    /// <summary>Initializes a new <see cref="MeterHoldConfigException"/>.</summary>
    public MeterHoldConfigException()
        : base("CONFIG_ERROR", 0)
    {
    }

    /// <summary>Initializes a new <see cref="MeterHoldConfigException"/> with a message.</summary>
    public MeterHoldConfigException(string message)
        : base("CONFIG_ERROR", 0, null, message)
    {
    }

    /// <summary>Initializes a new <see cref="MeterHoldConfigException"/> with a message and inner cause.</summary>
    public MeterHoldConfigException(string message, Exception? innerException)
        : base("CONFIG_ERROR", 0, null, message, innerException)
    {
    }
}

/// <summary>
/// Raised when MeterHold deterministically denies a reservation, settlement, or validation check (HTTP 4xx).
/// </summary>
public sealed class MeterHoldDeniedException : MeterHoldException
{
    /// <summary>Initializes a new <see cref="MeterHoldDeniedException"/>.</summary>
    public MeterHoldDeniedException()
        : base("DENIED", 429)
    {
    }

    /// <summary>Initializes a new <see cref="MeterHoldDeniedException"/> with a message.</summary>
    public MeterHoldDeniedException(string message)
        : base("DENIED", 429, null, message)
    {
    }

    /// <summary>Initializes a new <see cref="MeterHoldDeniedException"/> with a message and inner cause.</summary>
    public MeterHoldDeniedException(string message, Exception? innerException)
        : base("DENIED", 429, null, message, innerException)
    {
    }

    /// <summary>Initializes a new <see cref="MeterHoldDeniedException"/> with full denial details.</summary>
    public MeterHoldDeniedException(
        string code,
        int statusCode = 429,
        IReadOnlyDictionary<string, JsonElement>? body = null,
        string? message = null,
        Exception? innerException = null)
        : base(code, statusCode, body, message, innerException)
    {
    }

    /// <summary>
    /// Returns <see langword="true"/> when denial was triggered by loop detection or per-run/root-run budget exhaustion.
    /// </summary>
    public bool IsLoopOrRunCap =>
        string.Equals(Code, "LOOP_DETECTED", StringComparison.Ordinal) ||
        string.Equals(Code, "RUN_BUDGET_EXCEEDED", StringComparison.Ordinal);

    /// <summary>
    /// Optional cheaper model recommended by the server or tranche for a single-turn salvage response.
    /// </summary>
    public string? SuggestedRescueModel => TryGetBodyString("suggestedRescueModel");

    /// <summary>
    /// Optional idempotency key minted for a single-turn salvage reservation.
    /// </summary>
    public string? SalvageIdempotencyKey => TryGetBodyString("salvageIdempotencyKey");

    /// <summary>
    /// Optional requested micro-USD amount recorded on the denied step.
    /// </summary>
    public long? RequestedMicroUsd => TryGetBodyInt64("requestedMicroUsd");

    /// <summary>
    /// Optional retry delay in milliseconds returned on <c>IN_FLIGHT_CONFLICT</c>.
    /// </summary>
    public long? RetryAfterMs => TryGetBodyInt64("retryAfterMs");
}

/// <summary>
/// Raised when the MeterHold control plane is unreachable, timed out, or returned a 5xx server error.
/// </summary>
public sealed class MeterHoldUnavailableException : MeterHoldException
{
    /// <summary>Initializes a new <see cref="MeterHoldUnavailableException"/>.</summary>
    public MeterHoldUnavailableException()
        : base("UNAVAILABLE", 0)
    {
    }

    /// <summary>Initializes a new <see cref="MeterHoldUnavailableException"/> with a message.</summary>
    public MeterHoldUnavailableException(string message)
        : base("UNAVAILABLE", 0, null, message)
    {
    }

    /// <summary>Initializes a new <see cref="MeterHoldUnavailableException"/> with a message and inner cause.</summary>
    public MeterHoldUnavailableException(string message, Exception? innerException)
        : base("UNAVAILABLE", 0, null, message, innerException)
    {
    }

    /// <summary>Initializes a new <see cref="MeterHoldUnavailableException"/> with structured failure metadata.</summary>
    public MeterHoldUnavailableException(
        string code,
        int statusCode = 0,
        IReadOnlyDictionary<string, JsonElement>? body = null,
        string? message = null,
        Exception? innerException = null)
        : base(code, statusCode, body, message, innerException)
    {
    }
}
