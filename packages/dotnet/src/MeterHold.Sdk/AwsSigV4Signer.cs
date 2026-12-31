using System;
using System.Collections.Frozen;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace MeterHold.Sdk;

/// <summary>
/// Immutable AWS IAM / STS signing credentials.
/// </summary>
/// <param name="AccessKeyId">AWS access key ID.</param>
/// <param name="SecretAccessKey">AWS secret access key.</param>
/// <param name="SessionToken">Optional STS temporary session token.</param>
public sealed record AwsCredentials(
    string AccessKeyId,
    string SecretAccessKey,
    string? SessionToken = null);

/// <summary>
/// Pluggable AWS credential source for SigV4 request signing (compatible with static env, ECS/EKS container creds, or custom AWSSDK bridges).
/// </summary>
public interface IAwsCredentialsProvider
{
    /// <summary>
    /// Resolves valid <see cref="AwsCredentials"/> for signing an outbound MeterHold request.
    /// </summary>
    ValueTask<AwsCredentials> GetCredentialsAsync(CancellationToken cancellationToken = default);
}

/// <summary>
/// Returns a fixed <see cref="AwsCredentials"/> instance.
/// </summary>
public sealed class StaticAwsCredentialsProvider : IAwsCredentialsProvider
{
    private readonly AwsCredentials _credentials;

    /// <summary>Initializes a new <see cref="StaticAwsCredentialsProvider"/>.</summary>
    public StaticAwsCredentialsProvider(AwsCredentials credentials)
    {
        ArgumentNullException.ThrowIfNull(credentials);
        if (string.IsNullOrWhiteSpace(credentials.AccessKeyId) || string.IsNullOrWhiteSpace(credentials.SecretAccessKey))
        {
            throw new MeterHoldConfigException("AwsCredentials requires non-empty AccessKeyId and SecretAccessKey.");
        }

        _credentials = credentials;
    }

    /// <inheritdoc />
    public ValueTask<AwsCredentials> GetCredentialsAsync(CancellationToken cancellationToken = default) =>
        ValueTask.FromResult(_credentials);
}

/// <summary>
/// Resolves AWS credentials from ECS Fargate / EKS Pod Identity container metadata endpoints with strict SSRF host allowlisting and refresh caching.
/// </summary>
public sealed class ContainerAwsCredentialsProvider : IAwsCredentialsProvider, IDisposable
{
    private static readonly FrozenSet<string> AllowedHosts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "169.254.170.2",
        "169.254.170.23",
        "127.0.0.1",
        "::1",
        "[::1]",
        "localhost",
    }.ToFrozenSet(StringComparer.OrdinalIgnoreCase);

    private readonly Uri _credentialsUri;
    private readonly Func<string?> _authTokenProvider;
    private readonly HttpClient _httpClient;
    private readonly bool _ownsHttpClient;
    private readonly TimeProvider _timeProvider;
    private readonly SemaphoreSlim _refreshLock = new(1, 1);

    private CachedCredentials? _cache;
    private int _disposed;

    private sealed record CachedCredentials(AwsCredentials Credentials, DateTimeOffset RefreshAt);

    /// <summary>
    /// Initializes a new <see cref="ContainerAwsCredentialsProvider"/>.
    /// </summary>
    public ContainerAwsCredentialsProvider(
        Uri credentialsUri,
        Func<string?>? authTokenProvider = null,
        HttpClient? httpClient = null,
        bool ownsHttpClient = true,
        TimeProvider? timeProvider = null)
    {
        ArgumentNullException.ThrowIfNull(credentialsUri);
        _credentialsUri = ValidateContainerCredentialsUri(null, credentialsUri.AbsoluteUri);
        _authTokenProvider = authTokenProvider ?? (() => null);
        if (httpClient is not null)
        {
            _httpClient = httpClient;
            _ownsHttpClient = ownsHttpClient;
        }
        else
        {
            _httpClient = new HttpClient(new SocketsHttpHandler
            {
                PooledConnectionLifetime = TimeSpan.FromMinutes(2),
                AllowAutoRedirect = false,
            })
            {
                Timeout = TimeSpan.FromSeconds(2),
            };
            _ownsHttpClient = true;
        }

        _timeProvider = timeProvider ?? TimeProvider.System;
    }

    /// <summary>
    /// Validates ECS/EKS container credential environment URIs against strict SSRF host, scheme, userinfo, and control-character checks.
    /// </summary>
    public static Uri ValidateContainerCredentialsUri(string? relativeUri, string? fullUri)
    {
        string candidate;
        if (!string.IsNullOrWhiteSpace(relativeUri))
        {
            var rel = relativeUri.Trim();
            if (rel.StartsWith("//", StringComparison.Ordinal) || rel.Contains("://", StringComparison.Ordinal))
            {
                throw new MeterHoldConfigException(
                    $"Invalid AWS_CONTAINER_CREDENTIALS_RELATIVE_URI '{rel}': must be a relative path.");
            }

            candidate = rel.StartsWith('/') ? $"http://169.254.170.2{rel}" : $"http://169.254.170.2/{rel}";
        }
        else if (!string.IsNullOrWhiteSpace(fullUri))
        {
            candidate = fullUri.Trim();
        }
        else
        {
            throw new MeterHoldConfigException("Container credentials URI is missing.");
        }

        foreach (var ch in candidate)
        {
            if (ch <= 0x20 || ch == 0x7F)
            {
                throw new MeterHoldConfigException("Control characters or whitespace are not permitted in container credentials URI.");
            }
        }

        if (!Uri.TryCreate(candidate, UriKind.Absolute, out var uri))
        {
            throw new MeterHoldConfigException($"Malformed container credentials URI '{candidate}'.");
        }

        if (!string.Equals(uri.Scheme, "http", StringComparison.OrdinalIgnoreCase) &&
            !string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase))
        {
            throw new MeterHoldConfigException($"Disallowed scheme '{uri.Scheme}' in container credentials URI; only http/https allowed.");
        }

        if (!string.IsNullOrEmpty(uri.UserInfo))
        {
            throw new MeterHoldConfigException("Userinfo is not permitted in container credentials URI.");
        }

        if (!AllowedHosts.Contains(uri.Host))
        {
            throw new MeterHoldConfigException(
                $"Disallowed AWS_CONTAINER_CREDENTIALS_FULL_URI host '{uri.Host}'; allowed hosts are 169.254.170.2, 169.254.170.23, 127.0.0.1, ::1, or localhost.");
        }

        return uri;
    }

    /// <inheritdoc />
    public async ValueTask<AwsCredentials> GetCredentialsAsync(CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);

        var now = _timeProvider.GetUtcNow();
        var snapshot = Volatile.Read(ref _cache);
        if (snapshot is not null && now < snapshot.RefreshAt)
        {
            return snapshot.Credentials;
        }

        await _refreshLock.WaitAsync(cancellationToken).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0, this);
            now = _timeProvider.GetUtcNow();
            snapshot = Volatile.Read(ref _cache);
            if (snapshot is not null && now < snapshot.RefreshAt)
            {
                return snapshot.Credentials;
            }

            using var request = new HttpRequestMessage(HttpMethod.Get, _credentialsUri);
            request.Headers.TryAddWithoutValidation("Accept", "application/json");
            var token = _authTokenProvider();
            if (!string.IsNullOrEmpty(token))
            {
                if (token.Contains('\r', StringComparison.Ordinal) || token.Contains('\n', StringComparison.Ordinal))
                {
                    throw new MeterHoldConfigException("Invalid CR/LF characters in container authorization token.");
                }

                request.Headers.TryAddWithoutValidation("Authorization", token);
            }

            HttpResponseMessage response;
            try
            {
                response = await _httpClient.SendAsync(request, cancellationToken).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is HttpRequestException || (ex is OperationCanceledException && !cancellationToken.IsCancellationRequested))
            {
                throw new MeterHoldUnavailableException(
                    "CONTAINER_CREDENTIALS_ERROR",
                    0,
                    null,
                    "Failed to contact AWS container credentials endpoint.",
                    ex);
            }

            using (response)
            {
                var status = (int)response.StatusCode;
                if (status != 200)
                {
                    throw new MeterHoldUnavailableException(
                        "CONTAINER_CREDENTIALS_ERROR",
                        status,
                        null,
                        string.Create(CultureInfo.InvariantCulture, $"Container credentials endpoint returned HTTP {status}."));
                }

                ContainerCredentialsResponse? payload;
                try
                {
                    var bytes = await response.Content.ReadAsByteArrayAsync(cancellationToken).ConfigureAwait(false);
                    payload = JsonSerializer.Deserialize(bytes, MeterHoldJsonContext.Default.ContainerCredentialsResponse);
                }
                catch (JsonException ex)
                {
                    throw new MeterHoldUnavailableException(
                        "CONTAINER_CREDENTIALS_ERROR",
                        status,
                        null,
                        "Container credentials endpoint returned invalid JSON.",
                        ex);
                }

                if (payload is null ||
                    string.IsNullOrWhiteSpace(payload.AccessKeyId) ||
                    string.IsNullOrWhiteSpace(payload.SecretAccessKey))
                {
                    throw new MeterHoldUnavailableException(
                        "CONTAINER_CREDENTIALS_ERROR",
                        status,
                        null,
                        "Container credentials response missing AccessKeyId or SecretAccessKey.");
                }

                var sessionToken = !string.IsNullOrWhiteSpace(payload.Token)
                    ? payload.Token
                    : (!string.IsNullOrWhiteSpace(payload.SessionToken) ? payload.SessionToken : null);

                DateTimeOffset nextRefresh;
                if (!string.IsNullOrWhiteSpace(payload.Expiration) &&
                    DateTimeOffset.TryParse(
                        payload.Expiration,
                        CultureInfo.InvariantCulture,
                        DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                        out var expiresAt))
                {
                    nextRefresh = expiresAt.AddSeconds(-60);
                }
                else
                {
                    nextRefresh = now.AddMinutes(5);
                }

                var resolved = new AwsCredentials(payload.AccessKeyId, payload.SecretAccessKey, sessionToken);
                Volatile.Write(ref _cache, new CachedCredentials(resolved, nextRefresh));
                return resolved;
            }
        }
        finally
        {
            _refreshLock.Release();
        }
    }

    /// <inheritdoc />
#pragma warning disable CA2213 // _refreshLock never allocates AvailableWaitHandle; leaving undisposed prevents ObjectDisposedException races with in-flight callers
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
    }
#pragma warning restore CA2213
}

/// <summary>
/// Resolves AWS SigV4 credentials in deterministic order: explicit provider, static environment variables, or ECS/EKS container metadata.
/// </summary>
public static class AwsCredentialsChain
{
    /// <summary>
    /// Resolves an <see cref="IAwsCredentialsProvider"/> from explicit configuration or environment variables.
    /// </summary>
    public static IAwsCredentialsProvider Resolve(
        IAwsCredentialsProvider? explicitProvider = null,
        Func<string, string?>? getEnv = null,
        TimeProvider? timeProvider = null)
    {
        if (explicitProvider is not null)
        {
            return explicitProvider;
        }

        var env = getEnv ?? Environment.GetEnvironmentVariable;

        var accessKey = env("AWS_ACCESS_KEY_ID")?.Trim();
        var secretKey = env("AWS_SECRET_ACCESS_KEY")?.Trim();
        if (!string.IsNullOrEmpty(accessKey) || !string.IsNullOrEmpty(secretKey))
        {
            if (string.IsNullOrEmpty(accessKey) || string.IsNullOrEmpty(secretKey))
            {
                throw new MeterHoldConfigException(
                    "Both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY must be set for static AWS credentials.");
            }

            var sessionToken = env("AWS_SESSION_TOKEN")?.Trim();
            return new StaticAwsCredentialsProvider(new AwsCredentials(
                accessKey,
                secretKey,
                string.IsNullOrEmpty(sessionToken) ? null : sessionToken));
        }

        var relUri = env("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI")?.Trim();
        var fullUri = env("AWS_CONTAINER_CREDENTIALS_FULL_URI")?.Trim();
        if (!string.IsNullOrEmpty(relUri) || !string.IsNullOrEmpty(fullUri))
        {
            var uri = ContainerAwsCredentialsProvider.ValidateContainerCredentialsUri(relUri, fullUri);
            return new ContainerAwsCredentialsProvider(
                uri,
                () => ReadContainerAuthToken(env),
                httpClient: null,
                ownsHttpClient: true,
                timeProvider: timeProvider);
        }

        throw new MeterHoldConfigException(
            "No AWS credentials found for SigV4 signing. Configure AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY, " +
            "ECS/EKS container credentials, or provide an IAwsCredentialsProvider on MeterHoldClientOptions.");
    }

    private static string? ReadContainerAuthToken(Func<string, string?> env)
    {
        var inline = env("AWS_CONTAINER_AUTHORIZATION_TOKEN")?.Trim();
        if (!string.IsNullOrEmpty(inline))
        {
            if (inline.Contains('\r', StringComparison.Ordinal) || inline.Contains('\n', StringComparison.Ordinal))
            {
                throw new MeterHoldConfigException("Invalid CR/LF in AWS_CONTAINER_AUTHORIZATION_TOKEN.");
            }

            return inline;
        }

        var tokenFile = env("AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE")?.Trim();
        if (!string.IsNullOrEmpty(tokenFile))
        {
            string content;
            try
            {
                content = File.ReadAllText(tokenFile, Encoding.UTF8).Trim();
            }
            catch (IOException ex)
            {
                throw new MeterHoldConfigException(
                    $"Unable to read AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE '{tokenFile}'.",
                    ex);
            }

            if (content.Contains('\r', StringComparison.Ordinal) || content.Contains('\n', StringComparison.Ordinal))
            {
                throw new MeterHoldConfigException("Invalid CR/LF in AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE contents.");
            }

            return string.IsNullOrEmpty(content) ? null : content;
        }

        return null;
    }
}

/// <summary>
/// Pure-BCL AWS Signature Version 4 (<c>AWS4-HMAC-SHA256</c>) request signer for API Gateway and Lambda Function URLs.
/// </summary>
public static partial class AwsSigV4Signer
{
    private const string Algorithm = "AWS4-HMAC-SHA256";

    [GeneratedRegex(@"\.lambda-url\.([a-z0-9-]+)\.on\.aws$", RegexOptions.CultureInvariant)]
    private static partial Regex LambdaUrlHostRegex();

    [GeneratedRegex(@"\.execute-api\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$", RegexOptions.CultureInvariant)]
    private static partial Regex ExecuteApiHostRegex();

    [GeneratedRegex(@"[ \t]+", RegexOptions.CultureInvariant)]
    private static partial Regex MultiSpaceRegex();

    /// <summary>
    /// Infers the AWS SigV4 target <c>(Service, Region)</c> from a Lambda Function URL or API Gateway URI.
    /// </summary>
    public static (string Service, string? Region) InferEndpointTarget(Uri endpoint)
    {
        ArgumentNullException.ThrowIfNull(endpoint);
        var host = endpoint.Host.ToLowerInvariant();

        var lambdaMatch = LambdaUrlHostRegex().Match(host);
        if (lambdaMatch.Success)
        {
            return ("lambda", lambdaMatch.Groups[1].Value);
        }

        var apiMatch = ExecuteApiHostRegex().Match(host);
        if (apiMatch.Success)
        {
            return ("execute-api", apiMatch.Groups[1].Value);
        }

        return ("execute-api", null);
    }

    /// <summary>
    /// Signs an HTTP request using AWS SigV4 and returns the canonicalized signed header dictionary including <c>Authorization</c>.
    /// </summary>
    public static IReadOnlyDictionary<string, string> SignRequest(
        HttpMethod method,
        Uri requestUri,
        IReadOnlyDictionary<string, string>? headers,
        ReadOnlySpan<byte> body,
        string region,
        string service,
        AwsCredentials credentials,
        DateTimeOffset? timestamp = null)
    {
        ArgumentNullException.ThrowIfNull(method);
        ArgumentNullException.ThrowIfNull(requestUri);
        ArgumentException.ThrowIfNullOrWhiteSpace(region);
        ArgumentException.ThrowIfNullOrWhiteSpace(service);
        ArgumentNullException.ThrowIfNull(credentials);

        var utcNow = (timestamp ?? DateTimeOffset.UtcNow).ToUniversalTime();
        var amzDate = utcNow.ToString("yyyyMMdd'T'HHmmss'Z'", CultureInfo.InvariantCulture);
        var dateStamp = amzDate[..8];

        Span<byte> bodyDigest = stackalloc byte[32];
        SHA256.HashData(body, bodyDigest);
        var bodyHashHex = StepHasher.ToLowerHex(bodyDigest);

        var normalized = new SortedDictionary<string, string>(StringComparer.Ordinal);
        if (headers is not null)
        {
            foreach (var kv in headers)
            {
                if (kv.Key.Contains('\r', StringComparison.Ordinal) || kv.Key.Contains('\n', StringComparison.Ordinal) ||
                    kv.Value.Contains('\r', StringComparison.Ordinal) || kv.Value.Contains('\n', StringComparison.Ordinal))
                {
                    throw new MeterHoldConfigException("CR/LF characters are not permitted in signed HTTP headers.");
                }

                var lowerName = kv.Key.ToLowerInvariant();
                if (lowerName is "authorization" or "host" or "x-amz-date" or "x-amz-content-sha256" or "x-amz-security-token")
                {
                    continue;
                }

                var collapsed = MultiSpaceRegex().Replace(kv.Value.Trim(), " ");
                normalized[lowerName] = collapsed;
            }
        }

        normalized["host"] = FormatHostHeader(requestUri);
        normalized["x-amz-date"] = amzDate;
        normalized["x-amz-content-sha256"] = bodyHashHex;
        if (!string.IsNullOrEmpty(credentials.SessionToken))
        {
            normalized["x-amz-security-token"] = credentials.SessionToken;
        }

        var canonicalHeadersBuilder = new StringBuilder(256);
        var signedHeadersBuilder = new StringBuilder(128);
        var first = true;
        foreach (var kv in normalized)
        {
            canonicalHeadersBuilder.Append(kv.Key).Append(':').Append(kv.Value).Append('\n');
            if (!first)
            {
                signedHeadersBuilder.Append(';');
            }

            signedHeadersBuilder.Append(kv.Key);
            first = false;
        }

        var signedHeaders = signedHeadersBuilder.ToString();
        var canonicalUri = CanonicalizePath(requestUri);
        var canonicalQuery = CanonicalizeQuery(requestUri);

        var canonicalRequest = string.Join(
            '\n',
            method.Method.ToUpperInvariant(),
            canonicalUri,
            canonicalQuery,
            canonicalHeadersBuilder.ToString(),
            signedHeaders,
            normalized["x-amz-content-sha256"]);

        Span<byte> canonicalHash = stackalloc byte[32];
        SHA256.HashData(Encoding.UTF8.GetBytes(canonicalRequest), canonicalHash);
        var canonicalHashHex = StepHasher.ToLowerHex(canonicalHash);

        var scope = $"{dateStamp}/{region}/{service}/aws4_request";
        var stringToSign = string.Join('\n', Algorithm, amzDate, scope, canonicalHashHex);

        var signingKey = DeriveSigningKey(credentials.SecretAccessKey, dateStamp, region, service);
        Span<byte> signatureBytes = stackalloc byte[32];
        HMACSHA256.HashData(signingKey, Encoding.UTF8.GetBytes(stringToSign), signatureBytes);
        var signatureHex = StepHasher.ToLowerHex(signatureBytes);

        var result = new Dictionary<string, string>(normalized.Count + 1, StringComparer.OrdinalIgnoreCase);
        foreach (var kv in normalized)
        {
            result[kv.Key] = kv.Value;
        }

        result["Authorization"] =
            $"{Algorithm} Credential={credentials.AccessKeyId}/{scope}, SignedHeaders={signedHeaders}, Signature={signatureHex}";
        return result;
    }

    private static string FormatHostHeader(Uri uri)
    {
        var host = uri.IdnHost;
        var hostPart = host.Contains(':', StringComparison.Ordinal) && !host.StartsWith('[') ? $"[{host}]" : host;
        var isDefaultPort = (string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase) && uri.Port == 443) ||
                            (string.Equals(uri.Scheme, "http", StringComparison.OrdinalIgnoreCase) && uri.Port == 80);
        return isDefaultPort || uri.Port <= 0
            ? hostPart
            : string.Create(CultureInfo.InvariantCulture, $"{hostPart}:{uri.Port}");
    }

    private static string CanonicalizePath(Uri uri)
    {
        // Preserve raw percent-encoded path segments (e.g. %2F) before single-level decode + RFC3986 re-encode
        var rawPath = uri.GetComponents(UriComponents.Path, UriFormat.UriEscaped);
        if (string.IsNullOrEmpty(rawPath))
        {
            return "/";
        }

        var pathWithLeadingSlash = rawPath.StartsWith('/') ? rawPath : "/" + rawPath;
        var segments = pathWithLeadingSlash.Split('/');
        for (var i = 0; i < segments.Length; i++)
        {
            var decoded = SafeDecodeSegment(segments[i]);
            segments[i] = EncodeRfc3986(decoded);
        }

        var joined = string.Join('/', segments);
        return string.IsNullOrEmpty(joined) ? "/" : joined;
    }

    private static string CanonicalizeQuery(Uri uri)
    {
        var rawQuery = uri.GetComponents(UriComponents.Query, UriFormat.UriEscaped);
        if (string.IsNullOrEmpty(rawQuery))
        {
            return string.Empty;
        }

        var parts = rawQuery.Split('&', StringSplitOptions.RemoveEmptyEntries);
        var pairs = new List<(string Key, string Value)>(parts.Length);
        foreach (var part in parts)
        {
            var eqIdx = part.IndexOf('=', StringComparison.Ordinal);
            string rawKey;
            string rawVal;
            if (eqIdx < 0)
            {
                rawKey = part;
                rawVal = string.Empty;
            }
            else
            {
                rawKey = part[..eqIdx];
                rawVal = part[(eqIdx + 1)..];
            }

            var decodedKey = SafeDecodeSegment(rawKey.Replace('+', ' '));
            var decodedVal = SafeDecodeSegment(rawVal.Replace('+', ' '));
            pairs.Add((EncodeRfc3986(decodedKey), EncodeRfc3986(decodedVal)));
        }

        pairs.Sort(static (a, b) =>
        {
            var cmp = string.CompareOrdinal(a.Key, b.Key);
            return cmp != 0 ? cmp : string.CompareOrdinal(a.Value, b.Value);
        });

        var sb = new StringBuilder(rawQuery.Length + 16);
        for (var i = 0; i < pairs.Count; i++)
        {
            if (i > 0)
            {
                sb.Append('&');
            }

            sb.Append(pairs[i].Key).Append('=').Append(pairs[i].Value);
        }

        return sb.ToString();
    }

    private static string SafeDecodeSegment(string segment)
    {
        for (var i = 0; i < segment.Length; i++)
        {
            if (segment[i] == '%')
            {
                if (i + 2 >= segment.Length || !Uri.IsHexDigit(segment[i + 1]) || !Uri.IsHexDigit(segment[i + 2]))
                {
                    return segment;
                }
            }
        }

        try
        {
            return Uri.UnescapeDataString(segment);
        }
        catch (UriFormatException)
        {
            return segment;
        }
    }

    private static string EncodeRfc3986(string value)
    {
        if (string.IsNullOrEmpty(value))
        {
            return string.Empty;
        }

        var utf8 = Encoding.UTF8.GetBytes(value);
        var sb = new StringBuilder(utf8.Length * 2);
        const string hex = "0123456789ABCDEF";
        foreach (var b in utf8)
        {
            if ((b >= 'A' && b <= 'Z') ||
                (b >= 'a' && b <= 'z') ||
                (b >= '0' && b <= '9') ||
                b is (byte)'-' or (byte)'.' or (byte)'_' or (byte)'~')
            {
                sb.Append((char)b);
            }
            else
            {
                sb.Append('%').Append(hex[b >> 4]).Append(hex[b & 0x0F]);
            }
        }

        return sb.ToString();
    }

    private static byte[] DeriveSigningKey(string secretAccessKey, string dateStamp, string region, string service)
    {
        var kSecret = Encoding.UTF8.GetBytes("AWS4" + secretAccessKey);
        var kDate = HMACSHA256.HashData(kSecret, Encoding.UTF8.GetBytes(dateStamp));
        var kRegion = HMACSHA256.HashData(kDate, Encoding.UTF8.GetBytes(region));
        var kService = HMACSHA256.HashData(kRegion, Encoding.UTF8.GetBytes(service));
        return HMACSHA256.HashData(kService, "aws4_request"u8);
    }
}
