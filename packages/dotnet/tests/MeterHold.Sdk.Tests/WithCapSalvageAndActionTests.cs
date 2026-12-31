using System;
using System.Collections.Generic;
using System.Text.Json;
using System.Threading.Tasks;
using MeterHold.Sdk;
using Xunit;

namespace MeterHold.Sdk.Tests;

public sealed class WithCapSalvageAndActionTests
{
    [Fact]
    public async Task WithCapAsync_TriggersSingleTurnSalvageOnLoopDetected()
    {
        var reserveRequests = new List<ReserveRequest>();
        var settleRequests = new List<SettleRequest>();
        var transport = new ClientAndLeaseTests.FakeTransport
        {
            OnReserve = (req, _) =>
            {
                reserveRequests.Add(req);
                if (reserveRequests.Count == 1)
                {
                    var body = new Dictionary<string, JsonElement>
                    {
                        ["error"] = JsonSerializer.SerializeToElement("LOOP_DETECTED"),
                        ["suggestedRescueModel"] = JsonSerializer.SerializeToElement("gpt-5.2-mini"),
                        ["requestedMicroUsd"] = JsonSerializer.SerializeToElement(25_000L),
                    };
                    return Task.FromResult(TransportResult.Failure<ReserveResponse>("LOOP_DETECTED", 429, body));
                }

                return Task.FromResult(TransportResult.Success(new ReserveResponse
                {
                    ReservationId = "res_salvage",
                    TenantId = req.TenantId ?? "t1",
                    Period = "2026-12",
                    RequestedModel = req.Model ?? "",
                    ApprovedModel = req.Model ?? "",
                    EstMicroUsd = 2_000,
                    Downgraded = false,
                    ExpiresAt = "2026-12-30T13:00:00Z",
                }));
            },
            OnSettle = (req, _) =>
            {
                settleRequests.Add(req);
                return Task.FromResult(TransportResult.Success(new SettlementReceipt
                {
                    ReservationId = req.ReservationId,
                    TenantId = "t1",
                    Period = "2026-12",
                    RequestedModel = "gpt-5.2-mini",
                    ApprovedModel = "gpt-5.2-mini",
                    ActualMicroUsd = 1_200,
                    SettledAt = "2026-12-30T12:01:00Z",
                }));
            },
        };

        using var client = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
        var result = await client.WithCapAsync(
            new CapRequest
            {
                TenantId = "t1",
                Model = "gpt-5.2",
                MaxOutputTokens = 2_048,
                EstimatedInputTokens = 1_000,
                RunId = "run-loop",
                IdempotencyKey = "step-1",
                OnLoopOrRunCap = LoopPolicy.SalvageFinalAnswer,
            },
            (view, _) =>
            {
                Assert.True(view.IsSalvageTurn);
                Assert.True(view.DisableTools);
                Assert.True(view.Downgraded);
                Assert.Equal("gpt-5.2-mini", view.ApprovedModel);
                return Task.FromResult(new CapResult<string>("graceful rescue answer", new Usage { InputTokens = 900, OutputTokens = 120 }));
            });

        Assert.Equal("graceful rescue answer", result.Output);
        Assert.Equal(2, reserveRequests.Count);
        Assert.Equal("gpt-5.2-mini", reserveRequests[1].Model);
        Assert.Equal(512L, reserveRequests[1].MaxOutputTokens);
        Assert.Equal("step-1:salvage", reserveRequests[1].IdempotencyKey);
        Assert.Null(reserveRequests[1].RunId);

        var settle = Assert.Single(settleRequests);
        Assert.True(settle.IsSalvageTurn);
        Assert.Equal(25_000L, settle.PreSalvageStepEstMicroUsd);
    }

    [Fact]
    public async Task WithCapAsync_HonorsUnavailablePolicy_FailClosed_FailOpen_And_Fallback()
    {
        var downTransport = new ClientAndLeaseTests.FakeTransport
        {
            OnReserve = (_, _) => Task.FromResult(TransportResult.Failure<ReserveResponse>("UNAVAILABLE", 503)),
        };

        // FailClosed throws
        using (var closedClient = new MeterHoldClient(new MeterHoldClientOptions
        {
            Transport = downTransport,
            OnUnavailable = UnavailablePolicy.FailClosed,
        }))
        {
            await Assert.ThrowsAsync<MeterHoldUnavailableException>(() =>
                closedClient.WithCapAsync(
                    new CapRequest { TenantId = "t1", Model = "gpt-5.2", MaxOutputTokens = 128 },
                    (_, _) => Task.FromResult(new CapResult<string>("x"))));
        }

        // FailOpen admits requested model & triggers OnDegraded
        Exception? degradedEx = null;
        using (var openClient = new MeterHoldClient(new MeterHoldClientOptions
        {
            Transport = downTransport,
            OnUnavailable = UnavailablePolicy.FailOpen,
            OnDegraded = ex => degradedEx = ex,
        }))
        {
            var res = await openClient.WithCapAsync(
                new CapRequest { TenantId = "t1", Model = "gpt-5.2", MaxOutputTokens = 128 },
                (view, _) =>
                {
                    Assert.Equal("gpt-5.2", view.ApprovedModel);
                    Assert.False(view.Downgraded);
                    return Task.FromResult(new CapResult<string>("open-ok"));
                });
            Assert.Equal("open-ok", res.Output);
            Assert.IsType<MeterHoldUnavailableException>(degradedEx);
        }

        // Fallback downgrades locally to configured fallback model
        using (var fbClient = new MeterHoldClient(new MeterHoldClientOptions
        {
            Transport = downTransport,
            OnUnavailable = UnavailablePolicy.Fallback("gpt-5.2-mini"),
        }))
        {
            var res = await fbClient.WithCapAsync(
                new CapRequest { TenantId = "t1", Model = "gpt-5.2", MaxOutputTokens = 128 },
                (view, _) =>
                {
                    Assert.Equal("gpt-5.2-mini", view.ApprovedModel);
                    Assert.True(view.Downgraded);
                    return Task.FromResult(new CapResult<string>("fb-ok"));
                });
            Assert.Equal("fb-ok", res.Output);
        }
    }

    [Fact]
    public async Task HoldActionAsync_HandlesHeld_DedupedReplay_InFlightConflict_And_RetryableOnThrow()
    {
        var settleOutcomes = new List<SettlementOutcome>();
        var call = 0;
        var transport = new ClientAndLeaseTests.FakeTransport
        {
            OnReserve = (req, _) =>
            {
                call++;
                if (call == 1)
                {
                    return Task.FromResult(TransportResult.Success(new ReserveResponse
                    {
                        ReservationId = "act_1",
                        TenantId = req.TenantId ?? "t1",
                        Period = "2026-12",
                        RequestedModel = "action:exa.search",
                        ApprovedModel = "action:exa.search",
                        EstMicroUsd = req.EstMicroUsd ?? 0,
                        ExpiresAt = "2026-12-30T13:00:00Z",
                    }));
                }

                if (call == 2)
                {
                    return Task.FromResult(TransportResult.Success(new ReserveResponse
                    {
                        ReservationId = "act_1",
                        TenantId = req.TenantId ?? "t1",
                        Period = "2026-12",
                        RequestedModel = "action:exa.search",
                        ApprovedModel = "action:exa.search",
                        EstMicroUsd = 0,
                        Decision = "DEDUPED_REPLAY",
                        PreventedMicroUsd = 10_000,
                        ExpiresAt = "2026-12-30T13:00:00Z",
                    }));
                }

                if (call == 3)
                {
                    var body = new Dictionary<string, JsonElement>
                    {
                        ["error"] = JsonSerializer.SerializeToElement("IN_FLIGHT_CONFLICT"),
                        ["retryAfterMs"] = JsonSerializer.SerializeToElement(250L),
                    };
                    return Task.FromResult(TransportResult.Failure<ReserveResponse>("IN_FLIGHT_CONFLICT", 409, body));
                }

                return Task.FromResult(TransportResult.Success(new ReserveResponse
                {
                    ReservationId = "act_4",
                    TenantId = req.TenantId ?? "t1",
                    Period = "2026-12",
                    RequestedModel = "action:exa.search",
                    ApprovedModel = "action:exa.search",
                    EstMicroUsd = req.EstMicroUsd ?? 0,
                    ExpiresAt = "2026-12-30T13:00:00Z",
                }));
            },
            OnSettle = (req, _) =>
            {
                settleOutcomes.Add(req.Outcome);
                return Task.FromResult(TransportResult.Success(new SettlementReceipt
                {
                    ReservationId = req.ReservationId,
                    TenantId = "t1",
                    Period = "2026-12",
                    RequestedModel = "action:exa.search",
                    ApprovedModel = "action:exa.search",
                    ActualMicroUsd = req.ActualMicroUsd ?? 0,
                    SettledAt = "2026-12-30T12:01:00Z",
                }));
            },
        };

        using var client = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });

        // 1. HELD
        var held = await client.HoldActionAsync(
            new HoldActionRequest { TenantId = "t1", RunId = "r1", Action = "exa.search", EstMicroUsd = 10_000, ActualMicroUsd = 8_000 },
            _ => Task.FromResult("hits"));
        Assert.Equal(HoldActionDecision.Held, held.Decision);
        Assert.Equal("hits", held.Value);
        Assert.Equal(8_000L, held.ChargedMicroUsd);

        // 2. DEDUPED_REPLAY (action lambda is NOT executed!)
        var executed = false;
        var replay = await client.HoldActionAsync(
            new HoldActionRequest { TenantId = "t1", RunId = "r1", Action = "exa.search", EstMicroUsd = 10_000 },
            _ => { executed = true; return Task.FromResult("nope"); });
        Assert.Equal(HoldActionDecision.DedupedReplay, replay.Decision);
        Assert.False(executed);
        Assert.Equal(10_000L, replay.PreventedMicroUsd);

        // 3. IN_FLIGHT_CONFLICT
        var conflict = await client.HoldActionAsync(
            new HoldActionRequest { TenantId = "t1", RunId = "r1", Action = "exa.search", EstMicroUsd = 10_000 },
            _ => Task.FromResult("nope"));
        Assert.Equal(HoldActionDecision.InFlightConflict, conflict.Decision);
        Assert.Equal(250L, conflict.RetryAfterMs);

        // 4. RetryableOnThrow settles FAILED_RETRYABLE
        await Assert.ThrowsAsync<TimeoutException>(() =>
            client.HoldActionAsync<string>(
                new HoldActionRequest { TenantId = "t1", RunId = "r1", Action = "exa.search", EstMicroUsd = 10_000, RetryableOnThrow = true },
                _ => throw new TimeoutException("transient")));

        Assert.Equal(new[] { SettlementOutcome.Completed, SettlementOutcome.FailedRetryable }, settleOutcomes);
    }
}
