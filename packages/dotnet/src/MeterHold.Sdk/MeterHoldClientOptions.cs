using System;
using System.Collections.Generic;
using System.Net.Http;

namespace MeterHold.Sdk;

/// <summary>
/// Configuration options for <see cref="MeterHoldClient"/>.
/// </summary>
public sealed class MeterHoldClientOptions
{
    /// <summary>
    /// Base URL of the MeterHold API (API Gateway, Lambda Function URL, or local <c>meterhold dev</c>).
    /// Required unless <see cref="Transport"/> is provided.
    /// </summary>
    public string? Endpoint { get; set; }

    /// <summary>
    /// Optional custom transport (for example <c>RunTranche.AsTransport()</c> or a unit-test double).
    /// </summary>
    public IMeterHoldTransport? Transport { get; set; }

    /// <summary>
    /// Optional API key sent in the <c>x-meterhold-key</c> request header.
    /// </summary>
    public string? ApiKey { get; set; }

    /// <summary>
    /// Per-request control-plane timeout. Defaults to 3 seconds.
    /// </summary>
    public TimeSpan Timeout { get; set; } = TimeSpan.FromSeconds(3);

    /// <summary>
    /// Maximum delay honored for a bounded single retry on idempotent endpoints (<c>settle</c>, <c>status</c>, keyed <c>reserve</c>).
    /// Defaults to 500 milliseconds.
    /// </summary>
    public TimeSpan MaxRetryDelay { get; set; } = TimeSpan.FromMilliseconds(500);

    /// <summary>
    /// Optional default HTTP headers added to every outbound request.
    /// </summary>
    public IDictionary<string, string>? Headers { get; set; }

    /// <summary>
    /// Degradation policy applied by <c>WithCapAsync</c> and AI middleware when MeterHold is unavailable.
    /// Defaults to <see cref="UnavailablePolicy.FailClosed"/>.
    /// </summary>
    public UnavailablePolicy OnUnavailable { get; set; } = UnavailablePolicy.FailClosed;

    /// <summary>
    /// Optional callback invoked whenever <see cref="OnUnavailable"/> degrades a request locally.
    /// </summary>
    public Action<Exception>? OnDegraded { get; set; }

    /// <summary>
    /// Optional custom model rate-card overrides merged on top of <see cref="DefaultRateCard.Models"/>.
    /// </summary>
    public IReadOnlyDictionary<string, RateCardEntry>? RateCard { get; set; }

    /// <summary>
    /// Enables pure-BCL AWS SigV4 (<c>AWS4-HMAC-SHA256</c>) request signing.
    /// Automatically enabled when <see cref="AwsCredentialsProvider"/> is supplied.
    /// </summary>
    public bool EnableAwsSigV4 { get; set; }

    /// <summary>
    /// Optional explicit AWS region for SigV4 signing (inferred automatically from API Gateway / Lambda Function URL hosts when omitted).
    /// </summary>
    public string? AwsRegion { get; set; }

    /// <summary>
    /// Optional explicit AWS SigV4 service name (<c>"execute-api"</c> or <c>"lambda"</c>; inferred automatically from host when omitted).
    /// </summary>
    public string? AwsService { get; set; }

    /// <summary>
    /// Optional pluggable AWS credentials provider. When omitted and <see cref="EnableAwsSigV4"/> is <see langword="true"/>,
    /// resolves via <see cref="AwsCredentialsChain"/> (env vars or ECS/EKS container metadata).
    /// </summary>
    public IAwsCredentialsProvider? AwsCredentialsProvider { get; set; }

    /// <summary>
    /// Optional caller-managed <see cref="HttpClient"/>. The SDK will NEVER dispose a caller-supplied instance.
    /// </summary>
    public HttpClient? HttpClient { get; set; }

    /// <summary>
    /// Optional deterministic <see cref="TimeProvider"/> used for SigV4 timestamps, retry waits, and tranche age tracking.
    /// </summary>
    public TimeProvider? TimeProvider { get; set; }

    /// <summary>
    /// When <see langword="true"/> and a custom <see cref="Transport"/> implements <see cref="IDisposable"/>,
    /// disposes it when <see cref="MeterHoldClient"/> is disposed. Defaults to <see langword="false"/>.
    /// </summary>
    public bool DisposeTransport { get; set; }
}
