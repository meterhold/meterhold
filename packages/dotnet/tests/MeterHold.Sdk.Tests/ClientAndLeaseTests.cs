using System;
using System.Collections.Generic;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using MeterHold.Sdk;
using Xunit;

namespace MeterHold.Sdk.Tests;

public sealed class ClientAndLeaseTests
{
    [Fact]
    public async Task HttpTransport_ReserveSettleStatus_SendsHeadersAndSigV4AndDoesNotDisposeCallerHttpClient()
    {
        var requests = new List<(HttpMethod Method, string Path, string? ApiKey, string? Auth, string? Baggage)>();
        using var handler = new DelegateHttpHandler((req, _) =>
        {
            var apiKey = req.Headers.TryGetValues("x-meterhold-key", out var k) ? string.Join("", k) : null;
            var auth = req.Headers.TryGetValues("Authorization", out var a) ? string.Join("", a) : null;
            var baggage = req.Headers.TryGetValues("baggage", out var b) ? string.Join("", b) : null;
            requests.Add((req.Method, req.RequestUri!.AbsolutePath, apiKey, auth, baggage));

            if (req.RequestUri.AbsolutePath == "/v1/reserve")
            {
                return Task.FromResult(JsonResponse(HttpStatusCode.OK, """
                    {"reservationId":"res_1","tenantId":"t1","period":"2026-12","requestedModel":"gpt-5.2","approvedModel":"gpt-5.2-mini","estMicroUsd":12000,"downgraded":true,"tenantStatus":"THROTTLED","expiresAt":"2026-12-30T13:00:00Z","idempotent":false}
                    """));
            }

            if (req.RequestUri.AbsolutePath == "/v1/settle")
            {
                return Task.FromResult(JsonResponse(HttpStatusCode.OK, """
                    {"receipt":{"reservationId":"res_1","tenantId":"t1","period":"2026-12","requestedModel":"gpt-5.2","approvedModel":"gpt-5.2-mini","actualMicroUsd":4200,"settledAt":"2026-12-30T12:01:00Z","costCategory":"COGS"}}
                    """));
            }

            if (req.RequestUri.AbsolutePath == "/v1/tenants/t1/status")
            {
                return Task.FromResult(JsonResponse(HttpStatusCode.OK, """
                    {"tenantId":"t1","period":"2026-12","hardCapMicroUsd":5000000,"spentMicroUsd":4200,"reservedMicroUsd":0,"remainingMicroUsd":4995800,"status":"ACTIVE","cogsSpentMicroUsd":4200}
                    """));
            }

            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.NotFound));
        });

        using var callerHttp = new HttpClient(handler);
        using (var client = new MeterHoldClient(new MeterHoldClientOptions
        {
            Endpoint = "https://abc123.execute-api.us-east-1.amazonaws.com",
            ApiKey = "mh_secret",
            HttpClient = callerHttp,
            EnableAwsSigV4 = true,
            AwsCredentialsProvider = new StaticAwsCredentialsProvider(new AwsCredentials("AKID", "SECRET")),
        }))
        {
            var res = await client.ReserveAsync(new ReserveRequest
            {
                TenantId = "t1",
                Model = "gpt-5.2",
                MaxOutputTokens = 256,
                CostCategory = CostCategory.Cogs,
                Headers = new Dictionary<string, string> { ["baggage"] = "meterhold-tenant=t1,meterhold-root-run=wf-1" },
            });
            Assert.Equal("res_1", res.ReservationId);
            Assert.Equal("gpt-5.2-mini", res.ApprovedModel);
            Assert.True(res.Downgraded);
            Assert.Equal(TenantBudgetStatus.Throttled, res.TenantStatus);

            var receipt = await client.SettleAsync(new SettleRequest
            {
                ReservationId = res.ReservationId,
                InputTokens = 100,
                OutputTokens = 50,
            });
            Assert.Equal(4_200L, receipt.ActualMicroUsd);
            Assert.Equal(CostCategory.Cogs, receipt.CostCategory);

            var status = await client.GetStatusAsync("t1");
            Assert.Equal(5_000_000L, status.HardCapMicroUsd);
            Assert.Equal(4_200L, status.CogsSpentMicroUsd);
        }

        // Verify callerHttp was NOT disposed by client.Dispose()
        _ = callerHttp.Timeout;
        Assert.Equal(3, requests.Count);
        Assert.All(requests, r =>
        {
            Assert.Equal("mh_secret", r.ApiKey);
            Assert.StartsWith("AWS4-HMAC-SHA256 ", r.Auth, StringComparison.Ordinal);
        });
        Assert.Equal("meterhold-tenant=t1,meterhold-root-run=wf-1", requests[0].Baggage);
    }

    [Fact]
    public async Task HttpTransport_RetriesOnlyIdempotentEndpointsAndNeverRetriesUnkeyedReserve()
    {
        var unkeyedAttempts = 0;
        var keyedAttempts = 0;
        var settleAttempts = 0;

        using var handler = new DelegateHttpHandler(async (req, ct) =>
        {
            if (req.RequestUri!.AbsolutePath == "/v1/reserve")
            {
                var body = await req.Content!.ReadAsStringAsync(ct);
                if (body.Contains("\"idempotencyKey\"", StringComparison.Ordinal))
                {
                    keyedAttempts++;
                    if (keyedAttempts == 1)
                    {
                        var r = new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
                        r.Headers.TryAddWithoutValidation("Retry-After", "0");
                        return r;
                    }

                    return JsonResponse(HttpStatusCode.OK, """
                        {"reservationId":"res_keyed","tenantId":"t1","period":"2026-12","requestedModel":"gpt-5.2","approvedModel":"gpt-5.2","estMicroUsd":1000,"downgraded":false,"expiresAt":"2026-12-30T13:00:00Z","idempotent":true}
                        """);
                }

                unkeyedAttempts++;
                return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable);
            }

            if (req.RequestUri.AbsolutePath == "/v1/settle")
            {
                settleAttempts++;
                if (settleAttempts == 1)
                {
                    return new HttpResponseMessage(HttpStatusCode.BadGateway);
                }

                return JsonResponse(HttpStatusCode.OK, """
                    {"reservationId":"res_keyed","tenantId":"t1","period":"2026-12","requestedModel":"gpt-5.2","approvedModel":"gpt-5.2","actualMicroUsd":500,"settledAt":"2026-12-30T12:01:00Z"}
                    """);
            }

            return new HttpResponseMessage(HttpStatusCode.NotFound);
        });

        using var http = new HttpClient(handler);
        using var client = new MeterHoldClient(new MeterHoldClientOptions
        {
            Endpoint = "http://127.0.0.1:9999",
            HttpClient = http,
            MaxRetryDelay = TimeSpan.Zero,
        });

        // Unkeyed reserve MUST NOT retry on 503
        await Assert.ThrowsAsync<MeterHoldUnavailableException>(() =>
            client.ReserveAsync(new ReserveRequest { TenantId = "t1", Model = "gpt-5.2", MaxOutputTokens = 64 }));
        Assert.Equal(1, unkeyedAttempts);

        // Keyed reserve DOES retry once on 503
        var ok = await client.ReserveAsync(new ReserveRequest
        {
            TenantId = "t1",
            Model = "gpt-5.2",
            MaxOutputTokens = 64,
            IdempotencyKey = "idem-1",
        });
        Assert.Equal("res_keyed", ok.ReservationId);
        Assert.Equal(2, keyedAttempts);

        // Settle DOES retry once on 502 (flat receipt format supported too)
        var settled = await client.SettleAsync(new SettleRequest { ReservationId = "res_keyed", ActualMicroUsd = 500 });
        Assert.Equal(500L, settled.ActualMicroUsd);
        Assert.Equal(2, settleAttempts);
    }

    [Fact]
    public async Task ReservationLease_AutoCancelsOnDisposeEvenWithCanceledCallerTokenAndIsIdempotent()
    {
        var settleCalls = new List<(SettleRequest Request, bool TokenCanceled)>();
        var transport = new FakeTransport
        {
            OnSettle = (req, ct) =>
            {
                settleCalls.Add((req, ct.IsCancellationRequested));
                return Task.FromResult(TransportResult.Success(new SettlementReceipt
                {
                    ReservationId = req.ReservationId,
                    TenantId = "t1",
                    Period = "2026-12",
                    RequestedModel = "gpt-5.2",
                    ApprovedModel = "gpt-5.2",
                    ActualMicroUsd = 0,
                    SettledAt = "2026-12-30T12:00:00Z",
                }));
            },
        };

        using var client = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
        var lease = client.OpenLease(new ReserveResponse
        {
            ReservationId = "res_auto_cancel",
            TenantId = "t1",
            Period = "2026-12",
            RequestedModel = "gpt-5.2",
            ApprovedModel = "gpt-5.2",
            EstMicroUsd = 5_000,
            ExpiresAt = "2026-12-30T13:00:00Z",
        });

        await using (lease)
        {
            // Simulate caller exiting scope without settling (e.g., exception or canceled work)
        }

        // Second dispose is a safe no-op
        await lease.DisposeAsync();

        var call = Assert.Single(settleCalls);
        Assert.Equal(SettlementOutcome.Cancelled, call.Request.Outcome);
        Assert.False(call.TokenCanceled);
    }

    [Fact]
    public async Task ReservationLease_DisposeSwallowsCleanupFailureToPreserveCallerException()
    {
        var transport = new FakeTransport
        {
            OnSettle = (_, _) => Task.FromResult(TransportResult.Failure<SettlementReceipt>("UNAVAILABLE", 503)),
        };

        using var client = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
        var lease = client.OpenLease(new ReserveResponse
        {
            ReservationId = "res_fail_dispose",
            TenantId = "t1",
            Period = "2026-12",
            RequestedModel = "gpt-5.2",
            ApprovedModel = "gpt-5.2",
            EstMicroUsd = 5_000,
            ExpiresAt = "2026-12-30T13:00:00Z",
        });

        var ex = await Assert.ThrowsAsync<InvalidOperationException>(async () =>
        {
            await using (lease)
            {
                throw new InvalidOperationException("upstream LLM failed");
            }
        });
        Assert.Equal("upstream LLM failed", ex.Message);
    }

    [Fact]
    public async Task MeterHoldBaggageHandler_StampsOutboundW3CBaggageAndPreservesForeignMembers()
    {
        string? capturedBaggage = null;
        using var inner = new DelegateHttpHandler((req, _) =>
        {
            capturedBaggage = req.Headers.TryGetValues("baggage", out var v) ? string.Join(",", v) : null;
            return Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK));
        });
        using var baggageHandler = new MeterHoldBaggageHandler { InnerHandler = inner };
        using var http = new HttpClient(baggageHandler);

        using (MeterHoldContext.Push(new MeterHoldContext
        {
            TenantId = "tenant-x",
            RootRunId = "wf-77",
            MaxRootRunMicroUsd = 150_000,
        }))
        {
            using var msg = new HttpRequestMessage(HttpMethod.Get, "http://downstream.local/work");
            msg.Headers.TryAddWithoutValidation("baggage", "trace-id=abc, meterhold-tenant=stale");
            using var resp = await http.SendAsync(msg);
            Assert.Equal(HttpStatusCode.OK, resp.StatusCode);
        }

        Assert.Equal("trace-id=abc,meterhold-tenant=tenant-x,meterhold-root-run=wf-77,meterhold-root-cap=150000", capturedBaggage);
    }

    [Fact]
    public async Task HttpTransport_Maps4xxDenied_5xxInvalidJson_Timeout_NetworkError_AndConfigErrors()
    {
        Assert.Throws<MeterHoldConfigException>(() => new HttpMeterHoldTransport(new MeterHoldClientOptions { Endpoint = "" }));
        Assert.Throws<MeterHoldConfigException>(() => new HttpMeterHoldTransport(new MeterHoldClientOptions { Endpoint = "ftp://bad" }));
        Assert.Throws<MeterHoldConfigException>(() => new HttpMeterHoldTransport(new MeterHoldClientOptions { Endpoint = "https://ok.local", Timeout = TimeSpan.Zero }));
        Assert.Throws<MeterHoldConfigException>(() => new HttpMeterHoldTransport(new MeterHoldClientOptions { Endpoint = "https://ok.local", MaxRetryDelay = TimeSpan.FromMilliseconds(-1) }));
        Assert.Throws<MeterHoldConfigException>(() => new MeterHoldClient(new MeterHoldClientOptions()));

        // Self-owned HttpClient lifecycle (construct + dispose cleanly)
        using (var owned = new HttpMeterHoldTransport(new MeterHoldClientOptions
        {
            Endpoint = "https://meterhold.example.com",
            Headers = new Dictionary<string, string> { ["X-Custom"] = "1" },
        }))
        {
            Assert.NotNull(owned);
        }

        // 429 JSON error -> MeterHoldDeniedException
        using var deniedHandler = new DelegateHttpHandler((_, _) =>
            Task.FromResult(JsonResponse((HttpStatusCode)429, """{"error":"BUDGET_EXCEEDED","remainingMicroUsd":100}""")));
        using var deniedHttp = new HttpClient(deniedHandler);
        using var deniedClient = new MeterHoldClient(new MeterHoldClientOptions { Endpoint = "http://127.0.0.1:9999", HttpClient = deniedHttp });
        var denied = await Assert.ThrowsAsync<MeterHoldDeniedException>(() =>
            deniedClient.ReserveAsync(new ReserveRequest { TenantId = "t1", Model = "gpt-5.2", MaxOutputTokens = 64 }));
        Assert.Equal("BUDGET_EXCEEDED", denied.Code);
        Assert.Equal(429, denied.StatusCode);

        // 200 invalid JSON -> UNAVAILABLE
        using var badJsonHandler = new DelegateHttpHandler((_, _) =>
            Task.FromResult(new HttpResponseMessage(HttpStatusCode.OK) { Content = new StringContent("not-json", Encoding.UTF8, "application/json") }));
        using var badJsonHttp = new HttpClient(badJsonHandler);
        using var badJsonClient = new MeterHoldClient(new MeterHoldClientOptions { Endpoint = "http://127.0.0.1:9999", HttpClient = badJsonHttp });
        await Assert.ThrowsAsync<MeterHoldUnavailableException>(() =>
            badJsonClient.ReserveAsync(new ReserveRequest { TenantId = "t1", Model = "gpt-5.2", MaxOutputTokens = 64 }));

        // Network failure -> UNAVAILABLE
        using var netFailHandler = new DelegateHttpHandler((_, _) => throw new HttpRequestException("connection refused"));
        using var netFailHttp = new HttpClient(netFailHandler);
        using var netFailClient = new MeterHoldClient(new MeterHoldClientOptions
        {
            Endpoint = "http://127.0.0.1:9999",
            HttpClient = netFailHttp,
            MaxRetryDelay = TimeSpan.Zero,
        });
        var netEx = await Assert.ThrowsAsync<MeterHoldUnavailableException>(() =>
            netFailClient.GetStatusAsync("t1"));
        Assert.Equal("UNAVAILABLE", netEx.Code);

        // Timeout -> TIMEOUT
        using var slowHandler = new DelegateHttpHandler(async (_, ct) =>
        {
            await Task.Delay(TimeSpan.FromSeconds(10), ct);
            return new HttpResponseMessage(HttpStatusCode.OK);
        });
        using var slowHttp = new HttpClient(slowHandler);
        using var slowClient = new MeterHoldClient(new MeterHoldClientOptions
        {
            Endpoint = "http://127.0.0.1:9999",
            HttpClient = slowHttp,
            Timeout = TimeSpan.FromMilliseconds(30),
            MaxRetryDelay = TimeSpan.Zero,
        });
        var timeoutEx = await Assert.ThrowsAsync<MeterHoldUnavailableException>(() =>
            slowClient.ReserveAsync(new ReserveRequest { TenantId = "t1", Model = "gpt-5.2", MaxOutputTokens = 64 }));
        Assert.Equal("TIMEOUT", timeoutEx.Code);

        // Path traversal in GetStatusAsync is rejected with 400 VALIDATION_ERROR
        var traversalEx = await Assert.ThrowsAsync<MeterHoldDeniedException>(() => slowClient.GetStatusAsync(".."));
        Assert.Equal("VALIDATION_ERROR", traversalEx.Code);
        Assert.Equal(400, traversalEx.StatusCode);
    }

    internal static HttpResponseMessage JsonResponse(HttpStatusCode status, string json) =>
        new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    internal sealed class DelegateHttpHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> handler) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            handler(request, cancellationToken);
    }

    internal sealed class FakeTransport : IMeterHoldTransport
    {
        public Func<ReserveRequest, CancellationToken, Task<TransportResult<ReserveResponse>>>? OnReserve { get; set; }
        public Func<SettleRequest, CancellationToken, Task<TransportResult<SettlementReceipt>>>? OnSettle { get; set; }
        public Func<string, CancellationToken, Task<TransportResult<TenantStatus>>>? OnGetStatus { get; set; }

        public Task<TransportResult<ReserveResponse>> ReserveAsync(ReserveRequest request, CancellationToken cancellationToken = default) =>
            OnReserve is not null
                ? OnReserve(request, cancellationToken)
                : Task.FromResult(TransportResult.Failure<ReserveResponse>("NOT_CONFIGURED", 500));

        public Task<TransportResult<SettlementReceipt>> SettleAsync(SettleRequest request, CancellationToken cancellationToken = default) =>
            OnSettle is not null
                ? OnSettle(request, cancellationToken)
                : Task.FromResult(TransportResult.Failure<SettlementReceipt>("NOT_CONFIGURED", 500));

        public Task<TransportResult<TenantStatus>> GetStatusAsync(string tenantId, CancellationToken cancellationToken = default) =>
            OnGetStatus is not null
                ? OnGetStatus(tenantId, cancellationToken)
                : Task.FromResult(TransportResult.Failure<TenantStatus>("NOT_CONFIGURED", 500));
    }
}
