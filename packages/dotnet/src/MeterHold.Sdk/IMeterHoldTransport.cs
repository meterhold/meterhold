using System.Collections.Generic;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace MeterHold.Sdk;

/// <summary>
/// Discriminated transport response returned by <see cref="IMeterHoldTransport"/> implementations.
/// </summary>
/// <typeparam name="T">Decoded response payload type.</typeparam>
public sealed record TransportResult<T>
{
    /// <summary>Indicates whether the operation succeeded.</summary>
    public bool Ok { get; init; }

    /// <summary>Decoded value when <see cref="Ok"/> is <see langword="true"/>.</summary>
    public T? Value { get; init; }

    /// <summary>Machine-readable error code when <see cref="Ok"/> is <see langword="false"/>.</summary>
    public string? ErrorCode { get; init; }

    /// <summary>HTTP status code (or <c>0</c> for transport/network failures).</summary>
    public int StatusCode { get; init; }

    /// <summary>Optional structured JSON error fields.</summary>
    public IReadOnlyDictionary<string, JsonElement>? ErrorBody { get; init; }
}

/// <summary>
/// Factory methods for creating <see cref="TransportResult{T}"/> instances with type inference.
/// </summary>
public static class TransportResult
{
    /// <summary>Creates a successful <see cref="TransportResult{T}"/>.</summary>
    public static TransportResult<T> Success<T>(T value) => new() { Ok = true, Value = value, StatusCode = 200 };

    /// <summary>Creates a failed <see cref="TransportResult{T}"/>.</summary>
    public static TransportResult<T> Failure<T>(
        string errorCode,
        int statusCode,
        IReadOnlyDictionary<string, JsonElement>? errorBody = null) =>
        new()
        {
            Ok = false,
            ErrorCode = errorCode,
            StatusCode = statusCode,
            ErrorBody = errorBody,
        };
}

/// <summary>
/// Narrow transport port abstracting MeterHold HTTP calls, local <c>RunTranche</c> sub-leasing, or in-process mocks.
/// </summary>
public interface IMeterHoldTransport
{
    /// <summary>Sends a reservation request (<c>POST /v1/reserve</c>).</summary>
    Task<TransportResult<ReserveResponse>> ReserveAsync(
        ReserveRequest request,
        CancellationToken cancellationToken = default);

    /// <summary>Sends a settlement or cancellation request (<c>POST /v1/settle</c>).</summary>
    Task<TransportResult<SettlementReceipt>> SettleAsync(
        SettleRequest request,
        CancellationToken cancellationToken = default);

    /// <summary>Queries a tenant's live GAAP budget snapshot (<c>GET /v1/tenants/{tenantId}/status</c>).</summary>
    Task<TransportResult<TenantStatus>> GetStatusAsync(
        string tenantId,
        CancellationToken cancellationToken = default);
}
