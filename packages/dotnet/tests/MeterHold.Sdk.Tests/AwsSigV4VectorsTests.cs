using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using MeterHold.Sdk;
using Xunit;

namespace MeterHold.Sdk.Tests;

public sealed class AwsSigV4VectorsTests
{
    [Fact]
    public void SignRequest_MatchesPythonGoldenExecuteApiPostWithSessionToken()
    {
        var creds = new AwsCredentials("AKIDEXAMPLE", "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", "SESSION123");
        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["content-type"] = "application/json",
        };
        var timestamp = DateTimeOffset.Parse("2026-12-30T12:00:00Z", System.Globalization.CultureInfo.InvariantCulture);

        var signed = AwsSigV4Signer.SignRequest(
            HttpMethod.Post,
            new Uri("https://abc123.execute-api.us-east-1.amazonaws.com/v1/reserve?b=2&a=1"),
            headers,
            Encoding.UTF8.GetBytes("""{"tenantId":"t1"}"""),
            "us-east-1",
            "execute-api",
            creds,
            timestamp);

        Assert.Equal(
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261230/us-east-1/execute-api/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token, Signature=d0c74949accf964f7667134bd5c9d2133cff9ad01e3932e7106b2e10b017fe77",
            signed["Authorization"]);
        Assert.Equal("a31b87656c544bcc4aadeaeaaa01f92365bad5c6689db6f65077807017db4730", signed["x-amz-content-sha256"]);
        Assert.Equal("SESSION123", signed["x-amz-security-token"]);
        Assert.Equal("20261230T120000Z", signed["x-amz-date"]);
    }

    [Fact]
    public void SignRequest_MatchesPythonGoldenLambdaUrlGetWithEncodedPath()
    {
        var creds = new AwsCredentials("AKIDEXAMPLE", "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY");
        var timestamp = DateTimeOffset.Parse("2026-12-30T12:00:00Z", System.Globalization.CultureInfo.InvariantCulture);

        var signed = AwsSigV4Signer.SignRequest(
            HttpMethod.Get,
            new Uri("https://xyz.lambda-url.us-west-2.on.aws/v1/tenants/t%2F1/status"),
            null,
            ReadOnlySpan<byte>.Empty,
            "us-west-2",
            "lambda",
            creds,
            timestamp);

        Assert.Equal(
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20261230/us-west-2/lambda/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=c920faa4e641dab3f25e480b85f0ee9c53519429957c01c97e5bb77154936968",
            signed["Authorization"]);
        Assert.Equal("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", signed["x-amz-content-sha256"]);
    }

    [Theory]
    [InlineData("https://abc.lambda-url.us-east-1.on.aws/v1/reserve", "lambda", "us-east-1")]
    [InlineData("https://id123.execute-api.eu-west-1.amazonaws.com/prod", "execute-api", "eu-west-1")]
    [InlineData("https://id123.execute-api.cn-north-1.amazonaws.com.cn/prod", "execute-api", "cn-north-1")]
    [InlineData("https://meterhold.internal.example.com/v1/reserve", "execute-api", null)]
    public void InferEndpointTarget_ExtractsServiceAndRegion(string url, string expectedService, string? expectedRegion)
    {
        var (service, region) = AwsSigV4Signer.InferEndpointTarget(new Uri(url));
        Assert.Equal(expectedService, service);
        Assert.Equal(expectedRegion, region);
    }

    [Fact]
    public async Task ContainerCredentialsProvider_RejectsDisallowedSsrfHostsAndCrLf()
    {
        Assert.Throws<MeterHoldConfigException>(() =>
            ContainerAwsCredentialsProvider.ValidateContainerCredentialsUri(null, "http://169.254.169.254/latest/meta-data/"));
        Assert.Throws<MeterHoldConfigException>(() =>
            ContainerAwsCredentialsProvider.ValidateContainerCredentialsUri(null, "https://evil.example.com/creds"));
        Assert.Throws<MeterHoldConfigException>(() =>
            ContainerAwsCredentialsProvider.ValidateContainerCredentialsUri("//evil.com/creds", null));
        Assert.Throws<MeterHoldConfigException>(() =>
            ContainerAwsCredentialsProvider.ValidateContainerCredentialsUri(null, "http://user:pass@127.0.0.1/creds"));

        var validRel = ContainerAwsCredentialsProvider.ValidateContainerCredentialsUri("/v2/credentials/abc", null);
        Assert.Equal(new Uri("http://169.254.170.2/v2/credentials/abc"), validRel);

        // Verify caching, auth token header, and refresh before expiry
        var callCount = 0;
        var fakeClock = new FakeTimeProvider(DateTimeOffset.Parse("2026-12-30T12:00:00Z", System.Globalization.CultureInfo.InvariantCulture));
        using var handler = new StubHttpMessageHandler(req =>
        {
            callCount++;
            Assert.Equal("secret-token", req.Headers.TryGetValues("Authorization", out var vals) ? string.Join("", vals) : null);
            var exp = fakeClock.GetUtcNow().AddMinutes(5).ToString("O");
            var payload = $"{{\"AccessKeyId\":\"AKIA{callCount}\",\"SecretAccessKey\":\"SECRET{callCount}\",\"Token\":\"TOK{callCount}\",\"Expiration\":\"{exp}\"}}";
            return new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent(payload, Encoding.UTF8, "application/json"),
            };
        });
        using var http = new HttpClient(handler);
        using var provider = new ContainerAwsCredentialsProvider(
            new Uri("http://127.0.0.1:8080/creds"),
            () => "secret-token",
            http,
            ownsHttpClient: false,
            fakeClock);

        var c1 = await provider.GetCredentialsAsync();
        var c2 = await provider.GetCredentialsAsync();
        Assert.Equal("AKIA1", c1.AccessKeyId);
        Assert.Equal("AKIA1", c2.AccessKeyId);
        Assert.Equal(1, callCount);

        // Advance within 60s refresh window -> refreshes
        fakeClock.Advance(TimeSpan.FromMinutes(4).Add(TimeSpan.FromSeconds(5)));
        var c3 = await provider.GetCredentialsAsync();
        Assert.Equal("AKIA2", c3.AccessKeyId);
        Assert.Equal(2, callCount);
    }

    [Fact]
    public async Task AwsCredentialsChain_ReadsStaticEnvVarsAndRejectsPartialEnv()
    {
        var partialEnv = new Dictionary<string, string?>
        {
            ["AWS_ACCESS_KEY_ID"] = "AKIAONLY",
        };
        Assert.Throws<MeterHoldConfigException>(() =>
            AwsCredentialsChain.Resolve(explicitProvider: null, getEnv: k => partialEnv.GetValueOrDefault(k)));

        var validEnv = new Dictionary<string, string?>
        {
            ["AWS_ACCESS_KEY_ID"] = "AKIA123",
            ["AWS_SECRET_ACCESS_KEY"] = "SECRET456",
            ["AWS_SESSION_TOKEN"] = "TOK789",
        };
        var provider = AwsCredentialsChain.Resolve(explicitProvider: null, getEnv: k => validEnv.GetValueOrDefault(k));
        var creds = await provider.GetCredentialsAsync();
        Assert.Equal("AKIA123", creds.AccessKeyId);
        Assert.Equal("SECRET456", creds.SecretAccessKey);
        Assert.Equal("TOK789", creds.SessionToken);

        // Missing credentials -> MeterHoldConfigException
        Assert.Throws<MeterHoldConfigException>(() => AwsCredentialsChain.Resolve(explicitProvider: null, getEnv: _ => null));

        // Container env resolution succeeds and returns disposable ContainerAwsCredentialsProvider
        var containerEnv = new Dictionary<string, string?>
        {
            ["AWS_CONTAINER_CREDENTIALS_RELATIVE_URI"] = "/v2/creds/123",
            ["AWS_CONTAINER_AUTHORIZATION_TOKEN"] = "tok-abc",
        };
        var containerProv = Assert.IsType<ContainerAwsCredentialsProvider>(
            AwsCredentialsChain.Resolve(explicitProvider: null, getEnv: k => containerEnv.GetValueOrDefault(k)));
        containerProv.Dispose();

        // Non-default port & query blank/plus encoding in SignRequest
        var customSigned = AwsSigV4Signer.SignRequest(
            HttpMethod.Get,
            new Uri("http://localhost:8443/v1/tenants/t1/status?empty&space=a+b&z=1"),
            new Dictionary<string, string> { ["X-Test"] = "  a   b  " },
            ReadOnlySpan<byte>.Empty,
            "us-east-1",
            "execute-api",
            creds,
            DateTimeOffset.Parse("2026-12-30T12:00:00Z", System.Globalization.CultureInfo.InvariantCulture));
        Assert.Equal("localhost:8443", customSigned["host"]);
        Assert.Equal("a b", customSigned["x-test"]);

        // Container credentials HTTP error, bad JSON, missing fields, and CR/LF token guard
        using var errHandler = new StubHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.InternalServerError));
        using var errHttp = new HttpClient(errHandler);
        using var errProv = new ContainerAwsCredentialsProvider(new Uri("http://127.0.0.1/c"), null, errHttp, ownsHttpClient: false);
        await Assert.ThrowsAsync<MeterHoldUnavailableException>(() => errProv.GetCredentialsAsync().AsTask());

        using var badJsonHandler = new StubHttpMessageHandler(_ => new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("bad") });
        using var badJsonHttp = new HttpClient(badJsonHandler);
        using var badJsonProv = new ContainerAwsCredentialsProvider(new Uri("http://127.0.0.1/c"), null, badJsonHttp, ownsHttpClient: false);
        await Assert.ThrowsAsync<MeterHoldUnavailableException>(() => badJsonProv.GetCredentialsAsync().AsTask());

        using var crlfProv = new ContainerAwsCredentialsProvider(new Uri("http://127.0.0.1/c"), () => "bad\r\ntoken", errHttp, ownsHttpClient: false);
        await Assert.ThrowsAsync<MeterHoldConfigException>(() => crlfProv.GetCredentialsAsync().AsTask());

        // P1-4 regression: caller CancellationToken propagates OperationCanceledException (not MeterHoldUnavailableException)
        using var cancelCts = new CancellationTokenSource();
        cancelCts.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => errProv.GetCredentialsAsync(cancelCts.Token).AsTask());

        // P1-8 regression: CR/LF in signed headers rejected, and caller Host / x-amz-content-sha256 overrides ignored
        Assert.Throws<MeterHoldConfigException>(() =>
            AwsSigV4Signer.SignRequest(
                HttpMethod.Get,
                new Uri("https://abc.execute-api.us-east-1.amazonaws.com/v1/status"),
                new Dictionary<string, string> { ["X-Evil"] = "a\r\nb" },
                ReadOnlySpan<byte>.Empty,
                "us-east-1",
                "execute-api",
                creds));

        var sanitized = AwsSigV4Signer.SignRequest(
            HttpMethod.Get,
            new Uri("https://abc.execute-api.us-east-1.amazonaws.com/v1/status"),
            new Dictionary<string, string>
            {
                ["host"] = "spoofed.evil.com",
                ["x-amz-content-sha256"] = "000000",
            },
            ReadOnlySpan<byte>.Empty,
            "us-east-1",
            "execute-api",
            creds);
        Assert.Equal("abc.execute-api.us-east-1.amazonaws.com", sanitized["host"]);
        Assert.Equal("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", sanitized["x-amz-content-sha256"]);
    }

    private sealed class FakeTimeProvider(DateTimeOffset start) : TimeProvider
    {
        private DateTimeOffset _now = start;
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan delta) => _now += delta;
    }

    private sealed class StubHttpMessageHandler(Func<HttpRequestMessage, HttpResponseMessage> responder) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(responder(request));
    }
}
