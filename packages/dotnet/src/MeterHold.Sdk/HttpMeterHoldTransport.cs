using System;
using System.Collections.Generic;
using System.Globalization;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization.Metadata;
using System.Threading;
using System.Threading.Tasks;

namespace MeterHold.Sdk;

/// <summary>
/// Production HTTP transport for MeterHold featuring <see cref="SocketsHttpHandler"/> DNS rotation,
/// pure-BCL AWS SigV4 signing, AOT source-generated JSON, and strict idempotency-aware single retries.
/// </summary>
public sealed class HttpMeterHoldTransport : IMeterHoldTransport, IDisposable
{
    private readonly Uri _baseUri;
    private readonly HttpClient _httpClient;
    private readonly bool _ownsHttpClient;
    private readonly TimeSpan _timeout;
    private readonly TimeSpan _maxRetryDelay;
    private readonly TimeProvider _timeProvider;
    private readonly Dictionary<string, string> _defaultHeaders;
    private readonly bool _enableSigV4;
    private readonly string _awsService;
    private readonly string? _awsRegion;
    private readonly IAwsCredentialsProvider? _credentialsProvider;
    private readonly bool _ownsCredentialsProvider;
    private int _disposed;

    /// <summary>
    /// Initializes a new <see cref="HttpMeterHoldTransport"/> from validated <see cref="MeterHoldClientOptions"/>.
    /// </summary>
    public HttpMeterHoldTransport(MeterHoldClientOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        if (string.IsNullOrWhiteSpace(options.Endpoint))
        {
            throw new MeterHoldConfigException("MeterHoldClientOptions.Endpoint is required when using HttpMeterHoldTransport.");
        }

        var normalizedEndpoint = options.Endpoint.Trim().TrimEnd('/');
        if (!Uri.TryCreate(normalizedEndpoint, UriKind.Absolute, out var baseUri) ||
            (!string.Equals(baseUri.Scheme, "http", StringComparison.OrdinalIgnoreCase) &&
             !string.Equals(baseUri.Scheme, "https", StringComparison.OrdinalIgnoreCase)))
        {
            throw new MeterHoldConfigException($"Invalid MeterHold endpoint URL '{options.Endpoint}'.");
        }

        if (options.Timeout <= TimeSpan.Zero)
        {
            throw new MeterHoldConfigException("MeterHoldClientOptions.Timeout must be positive.");
        }

        if (options.MaxRetryDelay < TimeSpan.Zero)
        {
            throw new MeterHoldConfigException("MeterHoldClientOptions.MaxRetryDelay must be non-negative.");
        }

        _baseUri = baseUri;
        _timeout = options.Timeout;
        _maxRetryDelay = options.MaxRetryDelay;
        _timeProvider = options.TimeProvider ?? TimeProvider.System;

        if (options.HttpClient is not null)
        {
            _httpClient = options.HttpClient;
            _ownsHttpClient = false;
        }
        else
        {
            _httpClient = new HttpClient(new SocketsHttpHandler
            {
                PooledConnectionLifetime = TimeSpan.FromMinutes(2),
                AllowAutoRedirect = false,
            })
            {
                Timeout = System.Threading.Timeout.InfiniteTimeSpan,
            };
            _ownsHttpClient = true;
        }

        _defaultHeaders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (options.Headers is not null)
        {
            foreach (var kv in options.Headers)
            {
                _defaultHeaders[kv.Key] = kv.Value;
            }
        }

        if (!string.IsNullOrEmpty(options.ApiKey))
        {
            _defaultHeaders["x-meterhold-key"] = options.ApiKey;
        }

        _enableSigV4 = options.EnableAwsSigV4 || options.AwsCredentialsProvider is not null;
        var (inferredService, inferredRegion) = AwsSigV4Signer.InferEndpointTarget(_baseUri);
        _awsService = !string.IsNullOrWhiteSpace(options.AwsService) ? options.AwsService.Trim() : inferredService;
        _awsRegion = !string.IsNullOrWhiteSpace(options.AwsRegion)
            ? options.AwsRegion.Trim()
            : inferredRegion ?? Environment.GetEnvironmentVariable("AWS_REGION") ?? Environment.GetEnvironmentVariable("AWS_DEFAULT_REGION");

        if (_enableSigV4)
        {
            if (string.IsNullOrWhiteSpace(_awsRegion))
            {
                throw new MeterHoldConfigException(
                    "Unable to infer AWS region from endpoint host. Set MeterHoldClientOptions.AwsRegion or AWS_REGION.");
            }

            _ownsCredentialsProvider = options.AwsCredentialsProvider is null;
            _credentialsProvider = AwsCredentialsChain.Resolve(
                options.AwsCredentialsProvider,
                getEnv: null,
                timeProvider: _timeProvider);
        }
    }

    /// <inheritdoc />
    public Task<TransportResult<ReserveResponse>> ReserveAsync(
        ReserveRequest request,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        var bodyBytes = JsonSerializer.SerializeToUtf8Bytes(request, MeterHoldJsonContext.Default.ReserveRequest);
        // Strictly retry reserve ONLY when caller provided an explicit idempotency key.
        var allowRetry = !string.IsNullOrWhiteSpace(request.IdempotencyKey);
        return SendJsonAsync(
            HttpMethod.Post,
            "/v1/reserve",
            bodyBytes,
            request.Headers,
            allowRetry,
            MeterHoldJsonContext.Default.ReserveResponse,
            cancellationToken);
    }

    /// <inheritdoc />
    public async Task<TransportResult<SettlementReceipt>> SettleAsync(
        SettleRequest request,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        var bodyBytes = JsonSerializer.SerializeToUtf8Bytes(request, MeterHoldJsonContext.Default.SettleRequest);
        // Settle is idempotent by reservationId; allow bounded single retry on transient 502/503/504 or socket error.
        var rawResult = await SendRawAsync(
            HttpMethod.Post,
            "/v1/settle",
            bodyBytes,
            perRequestHeaders: null,
            allowRetry: true,
            cancellationToken).ConfigureAwait(false);

        if (!rawResult.Ok)
        {
            return TransportResult.Failure<SettlementReceipt>(
                rawResult.ErrorCode ?? "UNAVAILABLE",
                rawResult.StatusCode,
                rawResult.ErrorBody);
        }

        try
        {
            var envelope = JsonSerializer.Deserialize(rawResult.Payload, MeterHoldJsonContext.Default.SettleResponseEnvelope);
            if (envelope?.Receipt is not null)
            {
                return TransportResult.Success(envelope.Receipt);
            }

            var flat = JsonSerializer.Deserialize(rawResult.Payload, MeterHoldJsonContext.Default.SettlementReceipt);
            if (flat is not null && !string.IsNullOrEmpty(flat.ReservationId))
            {
                return TransportResult.Success(flat);
            }

            return TransportResult.Failure<SettlementReceipt>("UNAVAILABLE", rawResult.StatusCode);
        }
        catch (JsonException)
        {
            return TransportResult.Failure<SettlementReceipt>("UNAVAILABLE", rawResult.StatusCode);
        }
    }

    /// <inheritdoc />
    public Task<TransportResult<TenantStatus>> GetStatusAsync(
        string tenantId,
        CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(tenantId);
        if (tenantId is "." or ".." ||
            tenantId.Contains('/', StringComparison.Ordinal) ||
            tenantId.Contains('\\', StringComparison.Ordinal))
        {
            throw MeterHoldContext.ValidationError("tenantId contains invalid path characters");
        }

        var escaped = Uri.EscapeDataString(tenantId);
        return SendJsonAsync(
            HttpMethod.Get,
            $"/v1/tenants/{escaped}/status",
            bodyBytes: null,
            perRequestHeaders: null,
            allowRetry: true,
            MeterHoldJsonContext.Default.TenantStatus,
            cancellationToken);
    }

    /// <inheritdoc />
    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
        {
            return;
        }

        if (_ownsHttpClient)
        {
            _httpClient.Dispose();
        }

        if (_ownsCredentialsProvider && _credentialsProvider is IDisposable disposableProvider)
        {
            disposableProvider.Dispose();
        }
    }

    private async Task<TransportResult<T>> SendJsonAsync<T>(
        HttpMethod method,
        string relativePath,
        byte[]? bodyBytes,
        IReadOnlyDictionary<string, string>? perRequestHeaders,
        bool allowRetry,
        JsonTypeInfo<T> typeInfo,
        CancellationToken cancellationToken)
    {
        var raw = await SendRawAsync(method, relativePath, bodyBytes, perRequestHeaders, allowRetry, cancellationToken)
            .ConfigureAwait(false);
        if (!raw.Ok)
        {
            return TransportResult.Failure<T>(raw.ErrorCode ?? "UNAVAILABLE", raw.StatusCode, raw.ErrorBody);
        }

        try
        {
            var decoded = JsonSerializer.Deserialize(raw.Payload, typeInfo);
            return decoded is not null
                ? TransportResult.Success(decoded)
                : TransportResult.Failure<T>("UNAVAILABLE", raw.StatusCode);
        }
        catch (JsonException)
        {
            return TransportResult.Failure<T>("UNAVAILABLE", raw.StatusCode);
        }
    }

    private async Task<RawHttpResult> SendRawAsync(
        HttpMethod method,
        string relativePath,
        byte[]? bodyBytes,
        IReadOnlyDictionary<string, string>? perRequestHeaders,
        bool allowRetry,
        CancellationToken cancellationToken)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);

        var maxAttempts = allowRetry ? 2 : 1;
        for (var attempt = 1; attempt <= maxAttempts; attempt++)
        {
            var targetUri = BuildRequestUri(relativePath);
            using var request = await BuildHttpRequestAsync(method, targetUri, bodyBytes, perRequestHeaders, cancellationToken)
                .ConfigureAwait(false);

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            timeoutCts.CancelAfter(_timeout);

            HttpResponseMessage response;
            try
            {
                response = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseContentRead, timeoutCts.Token)
                    .ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
            {
                if (attempt < maxAttempts)
                {
                    await DelayBeforeRetryAsync(retryAfter: null, cancellationToken).ConfigureAwait(false);
                    continue;
                }

                return RawHttpResult.Failure("TIMEOUT", 0, null);
            }
            catch (OperationCanceledException)
            {
                throw;
            }
            catch (HttpRequestException)
            {
                if (attempt < maxAttempts)
                {
                    await DelayBeforeRetryAsync(retryAfter: null, cancellationToken).ConfigureAwait(false);
                    continue;
                }

                return RawHttpResult.Failure("UNAVAILABLE", 0, null);
            }

            using (response)
            {
                var status = (int)response.StatusCode;
                if (attempt < maxAttempts && IsRetryableStatus(response.StatusCode))
                {
                    var retryAfter = ResolveRetryAfterDelay(response.Headers.RetryAfter);
                    await DelayBeforeRetryAsync(retryAfter, cancellationToken).ConfigureAwait(false);
                    continue;
                }

                byte[] payloadBytes;
                try
                {
                    payloadBytes = await response.Content.ReadAsByteArrayAsync(timeoutCts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
                {
                    return RawHttpResult.Failure("TIMEOUT", 0, null);
                }

                if (response.IsSuccessStatusCode)
                {
                    return RawHttpResult.Success(payloadBytes, status);
                }

                var errorBody = TryParseErrorBody(payloadBytes);
                var errorCode = ExtractErrorCode(errorBody, status);
                return RawHttpResult.Failure(errorCode, status, errorBody);
            }
        }

        return RawHttpResult.Failure("UNAVAILABLE", 0, null);
    }

    private Uri BuildRequestUri(string relativePath)
    {
        var builder = new UriBuilder(_baseUri)
        {
            Query = string.Empty,
            Fragment = string.Empty,
        };
        var basePath = builder.Path.TrimEnd('/');
        builder.Path = basePath + relativePath;
        return builder.Uri;
    }

    private static bool IsReservedTransportHeader(string name) =>
        string.Equals(name, "content-type", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(name, "host", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(name, "authorization", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(name, "x-amz-date", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(name, "x-amz-content-sha256", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(name, "x-amz-security-token", StringComparison.OrdinalIgnoreCase);

    private async Task<HttpRequestMessage> BuildHttpRequestAsync(
        HttpMethod method,
        Uri targetUri,
        byte[]? bodyBytes,
        IReadOnlyDictionary<string, string>? perRequestHeaders,
        CancellationToken cancellationToken)
    {
        var request = new HttpRequestMessage(method, targetUri);
        var headersForSigning = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

        if (bodyBytes is not null)
        {
            var content = new ByteArrayContent(bodyBytes);
            content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
            request.Content = content;
            headersForSigning["content-type"] = "application/json";
        }

        foreach (var kv in _defaultHeaders)
        {
            if (IsReservedTransportHeader(kv.Key))
            {
                continue;
            }

            if (request.Headers.TryAddWithoutValidation(kv.Key, kv.Value))
            {
                headersForSigning[kv.Key] = kv.Value;
            }
        }

        if (perRequestHeaders is not null)
        {
            foreach (var kv in perRequestHeaders)
            {
                if (IsReservedTransportHeader(kv.Key))
                {
                    continue;
                }

                request.Headers.Remove(kv.Key);
                if (request.Headers.TryAddWithoutValidation(kv.Key, kv.Value))
                {
                    headersForSigning[kv.Key] = kv.Value;
                }
            }
        }

        if (_enableSigV4 && _credentialsProvider is not null && _awsRegion is not null)
        {
            var creds = await _credentialsProvider.GetCredentialsAsync(cancellationToken).ConfigureAwait(false);
            var signed = AwsSigV4Signer.SignRequest(
                method,
                targetUri,
                headersForSigning,
                bodyBytes is null ? ReadOnlySpan<byte>.Empty : bodyBytes,
                _awsRegion,
                _awsService,
                creds,
                _timeProvider.GetUtcNow());

            SetOrReplaceHeader(request, "Authorization", signed["Authorization"]);
            SetOrReplaceHeader(request, "x-amz-date", signed["x-amz-date"]);
            SetOrReplaceHeader(request, "x-amz-content-sha256", signed["x-amz-content-sha256"]);
            if (signed.TryGetValue("x-amz-security-token", out var secToken))
            {
                SetOrReplaceHeader(request, "x-amz-security-token", secToken);
            }
        }

        return request;
    }

    private static void SetOrReplaceHeader(HttpRequestMessage request, string name, string value)
    {
        request.Headers.Remove(name);
        request.Headers.TryAddWithoutValidation(name, value);
    }

    private static bool IsRetryableStatus(HttpStatusCode statusCode) =>
        statusCode is HttpStatusCode.BadGateway or HttpStatusCode.ServiceUnavailable or HttpStatusCode.GatewayTimeout;

    private TimeSpan? ResolveRetryAfterDelay(RetryConditionHeaderValue? header)
    {
        if (header is null)
        {
            return null;
        }

        if (header.Delta.HasValue)
        {
            return header.Delta.Value < TimeSpan.Zero ? TimeSpan.Zero : header.Delta.Value;
        }

        if (header.Date.HasValue)
        {
            var delta = header.Date.Value - _timeProvider.GetUtcNow();
            return delta < TimeSpan.Zero ? TimeSpan.Zero : delta;
        }

        return null;
    }

    private async Task DelayBeforeRetryAsync(TimeSpan? retryAfter, CancellationToken cancellationToken)
    {
        var delay = retryAfter ?? TimeSpan.FromMilliseconds(50);
        if (delay > _maxRetryDelay)
        {
            delay = _maxRetryDelay;
        }

        if (delay > TimeSpan.Zero)
        {
            await Task.Delay(delay, _timeProvider, cancellationToken).ConfigureAwait(false);
        }
    }

    private static Dictionary<string, JsonElement>? TryParseErrorBody(byte[] bytes)
    {
        if (bytes.Length == 0)
        {
            return null;
        }

        try
        {
            return JsonSerializer.Deserialize(bytes, MeterHoldJsonContext.Default.DictionaryStringJsonElement);
        }
        catch (JsonException)
        {
            return null;
        }
    }

    private static string ExtractErrorCode(Dictionary<string, JsonElement>? body, int status)
    {
        if (body is not null &&
            body.TryGetValue("error", out var errElem) &&
            errElem.ValueKind == JsonValueKind.String)
        {
            var code = errElem.GetString();
            if (!string.IsNullOrWhiteSpace(code))
            {
                return code;
            }
        }

        return status >= 500 ? "UNAVAILABLE" : "INTERNAL";
    }

    private readonly record struct RawHttpResult(
        bool Ok,
        byte[] Payload,
        int StatusCode,
        string? ErrorCode,
        IReadOnlyDictionary<string, JsonElement>? ErrorBody)
    {
        public static RawHttpResult Success(byte[] payload, int statusCode) =>
            new(true, payload, statusCode, null, null);

        public static RawHttpResult Failure(
            string errorCode,
            int statusCode,
            IReadOnlyDictionary<string, JsonElement>? errorBody) =>
            new(false, Array.Empty<byte>(), statusCode, errorCode, errorBody);
    }
}
