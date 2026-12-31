using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using MeterHold.Sdk;
using Xunit;

namespace MeterHold.Sdk.Tests;

public sealed class RunTrancheTests
{
    [Fact]
    public void TranchePricing_Int128CeilingMath_PreventsInt64OverflowAndAppliesLongContextBps()
    {
        // Large token volume * $75/1M (75_000_000 microUsd/1M) would overflow signed Int64 without Int128!
        // 500_000_000_000 * 75_000_000 = 3.75e19 > Int64.MaxValue (9.22e18), divided by 1e6 = 37_500_000_000_000 (fits Int64!)
        var huge = TranchePricing.CeilMicroUsd(500_000_000_000L, 75_000_000L);
        Assert.Equal(37_500_000_000_000L, huge);

        // Exact ceiling division: 1 token * 150_000 / 1_000_000 = 0.15 -> ceil = 1
        Assert.Equal(1L, TranchePricing.CeilMicroUsd(1, 150_000));
        Assert.Equal(0L, TranchePricing.CeilMicroUsd(0, 150_000));

        // Bedrock regional + version + date snapshot lookup
        var card = TranchePricing.MergeRateCards();
        var sonnet = TranchePricing.LookupRate(card, "us.anthropic.claude-sonnet-4-5-20250929-v1:0");
        Assert.NotNull(sonnet);
        Assert.Equal(3_000_000L, sonnet!.InputMicroUsdPer1M);

        // Long context > 200,000 tokens doubles input/cache (20_000 bps) and 1.5x output/reasoning (15_000 bps)
        var normalQuote = TranchePricing.QuoteModelTokens(new TokenCounts(200_000, 1_000, 0, 0, 0), sonnet);
        Assert.Equal(600_000L + 15_000L, normalQuote);

        var longQuote = TranchePricing.QuoteModelTokens(new TokenCounts(200_001, 1_000, 0, 0, 0), sonnet);
        Assert.Equal(1_200_006L + 22_500L, longQuote);
    }

    [Fact]
    public async Task RunTranche_AmortizesStepsIntoSingleServerBlockAndEmitsTrancheSummaryV1()
    {
        var serverReserves = new List<ReserveRequest>();
        var serverSettles = new List<SettleRequest>();
        var blockSeq = 0;

        var transport = new ClientAndLeaseTests.FakeTransport
        {
            OnReserve = (req, _) =>
            {
                serverReserves.Add(req);
                blockSeq++;
                return Task.FromResult(TransportResult.Success(new ReserveResponse
                {
                    ReservationId = $"blk_{blockSeq}",
                    TenantId = req.TenantId ?? "t1",
                    Period = "2026-12",
                    RequestedModel = "action:meterhold.tranche",
                    ApprovedModel = "action:meterhold.tranche",
                    EstMicroUsd = req.EstMicroUsd ?? 0,
                    TenantStatus = TenantBudgetStatus.Active,
                    ExpiresAt = "2026-12-30T13:00:00Z",
                }));
            },
            OnSettle = (req, _) =>
            {
                serverSettles.Add(req);
                return Task.FromResult(TransportResult.Success(new SettlementReceipt
                {
                    ReservationId = req.ReservationId,
                    TenantId = "t1",
                    Period = "2026-12",
                    RequestedModel = "action:meterhold.tranche",
                    ApprovedModel = "action:meterhold.tranche",
                    ActualMicroUsd = req.ActualMicroUsd ?? 0,
                    SettledAt = "2026-12-30T12:05:00Z",
                    CostCategory = CostCategory.Cogs,
                }));
            },
        };

        using var client = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
        await using var tranche = client.OpenTranche(new TrancheOptions
        {
            TenantId = "t1",
            RunId = "run-amortize",
            RunHardCapMicroUsd = 400_000,
            TrancheMicroUsd = 200_000,
            CostCategory = CostCategory.Cogs,
        });

        var s1 = await tranche.WithStepAsync(
            new TrancheStepRequest { Model = "gpt-5.2", EstimatedInputTokens = 2_000, MaxOutputTokens = 1_000 },
            (view, _) =>
            {
                Assert.Equal("gpt-5.2", view.ApprovedModel);
                Assert.False(view.Downgraded);
                return Task.FromResult(new CapResult<string>("step-1", new Usage { InputTokens = 1_500, OutputTokens = 500 }));
            });
        Assert.Equal("step-1", s1.Output);

        var act = await tranche.HoldActionAsync(
            new TrancheHoldActionRequest { Action = "exa.search", EstMicroUsd = 15_000, ActualMicroUsd = 12_000 },
            _ => Task.FromResult("hits-3"));
        Assert.Equal("hits-3", act.Value);

        var receipts = await tranche.CloseAsync();
        Assert.Single(receipts);
        Assert.Single(serverReserves);
        Assert.Single(serverSettles);

        var summaryJson = serverSettles[0].ReceiptSummary;
        Assert.NotNull(summaryJson);
        var summary = JsonSerializer.Deserialize(summaryJson!, MeterHoldJsonContext.Default.TrancheSummaryV1);
        Assert.NotNull(summary);
        Assert.Equal("meterhold.tranche.v1", summary!.Kind);
        Assert.Equal(2, summary.StepsCompleted);
        Assert.Equal(0, summary.DowngradedSteps);
        Assert.False(summary.Salvaged);
        Assert.Equal(1, summary.Models["gpt-5.2"].Calls);
        Assert.Equal(1, summary.Models["action:exa.search"].Calls);
    }

    [Fact]
    public async Task RunTranche_DetectsIdenticalAndPingPongLoopsAndSupportsSalvageAndThrottledDowngrade()
    {
        var transport = CreateSimpleTrancheTransport(TenantBudgetStatus.Throttled);
        using var client = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
        await using var tranche = client.OpenTranche(new TrancheOptions
        {
            TenantId = "t1",
            RunId = "run-loop-throttle",
            RunHardCapMicroUsd = 300_000,
            TrancheMicroUsd = 150_000,
        });

        // Under THROTTLED tenant status, gpt-5.2 downgrades to gpt-5.2-mini
        var fp = StepHasher.HashStep("search.web", """{"q":"loop"}""");
        for (var i = 0; i < 2; i++)
        {
            var r = await tranche.WithStepAsync(
                new TrancheStepRequest { Model = "gpt-5.2", EstimatedInputTokens = 1_000, MaxOutputTokens = 500, StepFingerprint = fp },
                (view, _) =>
                {
                    Assert.Equal("gpt-5.2-mini", view.ApprovedModel);
                    Assert.True(view.Downgraded);
                    return Task.FromResult(new CapResult<int>(i, new Usage { InputTokens = 500, OutputTokens = 100 }));
                });
            Assert.Equal(i, r.Output);
        }

        // 3rd identical fingerprint triggers LOOP_DETECTED -> inline salvage turn!
        var salvaged = await tranche.WithStepAsync(
            new TrancheStepRequest
            {
                Model = "gpt-5.2",
                EstimatedInputTokens = 1_000,
                MaxOutputTokens = 500,
                StepFingerprint = fp,
                OnLoopOrRunCap = LoopPolicy.SalvageFinalAnswer,
            },
            (view, _) =>
            {
                Assert.True(view.IsSalvageTurn);
                Assert.True(view.DisableTools);
                Assert.Equal("gpt-5.2-mini", view.ApprovedModel);
                return Task.FromResult(new CapResult<string>("salvaged!", new Usage { InputTokens = 400, OutputTokens = 80 }));
            });
        Assert.Equal("salvaged!", salvaged.Output);

        // 4th identical repeat throws LOOP_DETECTED because salvage was already used
        var denied = await Assert.ThrowsAsync<MeterHoldDeniedException>(() =>
            tranche.WithStepAsync(
                new TrancheStepRequest
                {
                    Model = "gpt-5.2",
                    EstimatedInputTokens = 1_000,
                    MaxOutputTokens = 500,
                    StepFingerprint = fp,
                    OnLoopOrRunCap = LoopPolicy.SalvageFinalAnswer,
                },
                (_, _) => Task.FromResult(new CapResult<string>("never"))));
        Assert.Equal("LOOP_DETECTED", denied.Code);
    }

    [Fact]
    public async Task RunTranche_ShadowMode_AllowsOverCapAndLoopsAndCountsCounterfactuals()
    {
        var capturedSettles = new List<SettleRequest>();
        var transport = CreateSimpleTrancheTransport(TenantBudgetStatus.Active, shadowMode: true, onSettle: req => capturedSettles.Add(req));
        using var client = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
        await using var tranche = client.OpenTranche(new TrancheOptions
        {
            TenantId = "t-shadow",
            RunId = "run-shadow",
            RunHardCapMicroUsd = 20_000,
            TrancheMicroUsd = 100_000,
        });

        var fp = new string('b', 16);
        for (var i = 0; i < 4; i++)
        {
            var res = await tranche.WithStepAsync(
                new TrancheStepRequest { Model = "gpt-5.2", EstimatedInputTokens = 2_000, MaxOutputTokens = 1_000, StepFingerprint = fp },
                (view, _) =>
                {
                    Assert.Equal("gpt-5.2", view.ApprovedModel);
                    Assert.False(view.Downgraded);
                    return Task.FromResult(new CapResult<int>(i, new Usage { InputTokens = 1_200, OutputTokens = 500 }));
                });
            Assert.Equal(i, res.Output);
        }

        await tranche.CloseAsync();
        var summaryJson = Assert.Single(capturedSettles, s => s.ReceiptSummary is not null).ReceiptSummary!;
        var summary = JsonSerializer.Deserialize(summaryJson, MeterHoldJsonContext.Default.TrancheSummaryV1)!;
        Assert.Equal(4, summary.StepsCompleted);
        Assert.Equal(0, summary.DowngradedSteps);
        Assert.True(summary.ShadowMode);
        Assert.True((summary.ShadowWouldDenySteps ?? 0) >= 2);
    }

    [Fact]
    public async Task RunTranche_AsTransport_BridgesMeterHoldClientTransparentlyAndSupportsAgeFlush()
    {
        var fakeClock = new StepTimeProvider(DateTimeOffset.Parse("2026-12-30T12:00:00Z", System.Globalization.CultureInfo.InvariantCulture));
        var serverReserves = 0;
        var serverSettles = 0;
        var transport = CreateSimpleTrancheTransport(
            TenantBudgetStatus.Active,
            onReserve: () => serverReserves++,
            onSettle: _ => serverSettles++);

        using var outerClient = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport, TimeProvider = fakeClock });
        await using var tranche = outerClient.OpenTranche(new TrancheOptions
        {
            TenantId = "t1",
            RunId = "run-as-transport",
            RunHardCapMicroUsd = 500_000,
            TrancheMicroUsd = 200_000,
            LeaseTtlSeconds = 100,
            TimeProvider = fakeClock,
        });

        using var trancheClient = new MeterHoldClient(new MeterHoldClientOptions { Transport = tranche.AsTransport() });
        var step1 = await trancheClient.WithCapAsync(
            new CapRequest { TenantId = "t1", Model = "gpt-5.2-mini", EstimatedInputTokens = 1_000, MaxOutputTokens = 500 },
            (_, _) => Task.FromResult(new CapResult<string>("ok-1", new Usage { InputTokens = 800, OutputTokens = 200 })));
        Assert.Equal("ok-1", step1.Output);
        Assert.Equal(1, serverReserves);
        Assert.Equal(0, serverSettles);

        // Advance >= 60% of 100s TTL (60s) -> next step triggers age flush and opens fresh block using age credit
        fakeClock.Advance(TimeSpan.FromSeconds(65));
        var step2 = await trancheClient.WithCapAsync(
            new CapRequest { TenantId = "t1", Model = "gpt-5.2-mini", EstimatedInputTokens = 1_000, MaxOutputTokens = 500 },
            (_, _) => Task.FromResult(new CapResult<string>("ok-2", new Usage { InputTokens = 800, OutputTokens = 200 })));
        Assert.Equal("ok-2", step2.Output);
        Assert.Equal(2, serverReserves);
        Assert.Equal(1, serverSettles);

        await tranche.CloseAsync();
        Assert.Equal(2, serverSettles);
    }

    [Fact]
    public void SerializeTrancheSummary_FoldsLongTailModelsWithin4096Utf8Bytes()
    {
        var models = new Dictionary<string, TrancheModelStats>(StringComparer.Ordinal);
        for (var i = 0; i < 120; i++)
        {
            models[$"custom-long-model-identifier-variant-{i:D3}"] = new TrancheModelStats
            {
                Calls = 1,
                InputTokens = 100,
                OutputTokens = 50,
                MicroUsd = 1_000 + i,
            };
        }

        var summary = new TrancheSummaryV1
        {
            StepsCompleted = 120,
            Models = models,
        };

        var serialized = RunTranche.SerializeSummary(summary);
        Assert.True(Encoding.UTF8.GetByteCount(serialized) <= TranchePricing.TrancheSummaryMaxBytes);
        var parsed = JsonSerializer.Deserialize(serialized, MeterHoldJsonContext.Default.TrancheSummaryV1)!;
        Assert.True(parsed.Models.ContainsKey("other"));
        Assert.Equal(120, parsed.Models.Values.Sum(v => v.Calls));
    }

    [Fact]
    public async Task RunTranche_64ParallelTasksStressTest_ZeroDeadlocksAndExactMicroUsdAccounting()
    {
        long totalSettledServerMicroUsd = 0;
        var transport = CreateSimpleTrancheTransport(
            TenantBudgetStatus.Active,
            onSettle: req => Interlocked.Add(ref totalSettledServerMicroUsd, req.ActualMicroUsd ?? 0));

        using var client = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
        await using var tranche = client.OpenTranche(new TrancheOptions
        {
            TenantId = "t-stress",
            RunId = "run-stress-64",
            RunHardCapMicroUsd = 5_000_000,
            TrancheMicroUsd = 1_000_000,
            MaxUnflushedMicroUsd = 500_000,
            CostCategory = CostCategory.Cogs,
        });

        var tasks = Enumerable.Range(0, 64).Select(async idx =>
        {
            if (idx % 2 == 0)
            {
                var res = await tranche.WithStepAsync(
                    new TrancheStepRequest { Model = "gpt-5.2-mini", EstimatedInputTokens = 1_000, MaxOutputTokens = 500 },
                    async (_, _) =>
                    {
                        await Task.Yield();
                        return new CapResult<int>(idx, new Usage { ActualMicroUsd = 1_000 });
                    });
                Assert.Equal(1_000L, res.Receipt.ActualMicroUsd);
            }
            else
            {
                var act = await tranche.HoldActionAsync(
                    new TrancheHoldActionRequest { Action = "tool.ping", EstMicroUsd = 1_500, ActualMicroUsd = 1_500 },
                    async _ =>
                    {
                        await Task.Yield();
                        return idx;
                    });
                Assert.Equal(1_500L, act.ChargedMicroUsd);
            }
        });

        await Task.WhenAll(tasks);
        await tranche.CloseAsync();

        // 32 * 1_000 + 32 * 1_500 = 80_000 exact micro-USD with zero drift
        Assert.Equal(80_000L, Interlocked.Read(ref totalSettledServerMicroUsd));
    }

    [Fact]
    public async Task RunTranche_DetectsPingPongLoop_ShrinksOn429_AndRejectsUnknownModelOrClosedTranche()
    {
        var reserveAttempts = new List<long>();
        var transport = new ClientAndLeaseTests.FakeTransport
        {
            OnReserve = (req, _) =>
            {
                reserveAttempts.Add(req.EstMicroUsd ?? 0);
                if (reserveAttempts.Count == 1)
                {
                    var body = new Dictionary<string, JsonElement>
                    {
                        ["error"] = JsonSerializer.SerializeToElement("BUDGET_EXCEEDED"),
                        ["remainingMicroUsd"] = JsonSerializer.SerializeToElement(50_000L),
                    };
                    return Task.FromResult(TransportResult.Failure<ReserveResponse>("BUDGET_EXCEEDED", 429, body));
                }

                return Task.FromResult(TransportResult.Success(new ReserveResponse
                {
                    ReservationId = "blk_shrunk",
                    TenantId = req.TenantId ?? "t1",
                    Period = "2026-12",
                    RequestedModel = "action:meterhold.tranche",
                    ApprovedModel = "action:meterhold.tranche",
                    EstMicroUsd = req.EstMicroUsd ?? 0,
                    TenantStatus = TenantBudgetStatus.Active,
                    ExpiresAt = "2026-12-30T13:00:00Z",
                }));
            },
            OnSettle = (req, _) => Task.FromResult(TransportResult.Success(new SettlementReceipt
            {
                ReservationId = req.ReservationId,
                TenantId = "t1",
                Period = "2026-12",
                RequestedModel = "action:meterhold.tranche",
                ApprovedModel = "action:meterhold.tranche",
                ActualMicroUsd = req.ActualMicroUsd ?? 0,
                SettledAt = "2026-12-30T12:05:00Z",
            })),
        };

        using var client = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
        await using var tranche = client.OpenTranche(new TrancheOptions
        {
            TenantId = "t1",
            RunId = "run-pingpong-shrink",
            RunHardCapMicroUsd = 200_000,
            TrancheMicroUsd = 150_000,
        });

        // Unknown model fails closed with 400 UNKNOWN_MODEL
        var unknownEx = await Assert.ThrowsAsync<MeterHoldDeniedException>(() =>
            tranche.WithStepAsync(
                new TrancheStepRequest { Model = "does-not-exist-9000", EstimatedInputTokens = 100, MaxOutputTokens = 100 },
                (_, _) => Task.FromResult(new CapResult<string>("x"))));
        Assert.Equal("UNKNOWN_MODEL", unknownEx.Code);
        Assert.Equal(400, unknownEx.StatusCode);

        // First real step tries 150_000 -> gets 429 BUDGET_EXCEEDED with remainingMicroUsd=50_000 -> shrinks to 50_000!
        var fpA = StepHasher.HashStep("tool.a");
        var fpB = StepHasher.HashStep("tool.b");
        foreach (var fp in new[] { fpA, fpB, fpA, fpB })
        {
            await tranche.WithStepAsync(
                new TrancheStepRequest { Model = "gpt-5.2-mini", EstimatedInputTokens = 100, MaxOutputTokens = 100, StepFingerprint = fp },
                (_, _) => Task.FromResult(new CapResult<string>("ok", new Usage { InputTokens = 100, OutputTokens = 50 })));
        }

        Assert.Equal(new[] { 150_000L, 50_000L }, reserveAttempts);

        // 5th step repeating fpA creates A-B-A-B-A PING_PONG loop!
        var pingPong = await Assert.ThrowsAsync<MeterHoldDeniedException>(() =>
            tranche.WithStepAsync(
                new TrancheStepRequest { Model = "gpt-5.2-mini", EstimatedInputTokens = 100, MaxOutputTokens = 100, StepFingerprint = fpA },
                (_, _) => Task.FromResult(new CapResult<string>("never"))));
        Assert.Equal("LOOP_DETECTED", pingPong.Code);
        Assert.Equal("PING_PONG", pingPong.TryGetBodyString("pattern"));

        await tranche.CloseAsync();

        // After close -> TRANCHE_CLOSED
        var closedEx = await Assert.ThrowsAsync<MeterHoldDeniedException>(() =>
            tranche.WithStepAsync(
                new TrancheStepRequest { Model = "gpt-5.2-mini", EstimatedInputTokens = 100, MaxOutputTokens = 100 },
                (_, _) => Task.FromResult(new CapResult<string>("never"))));
        Assert.Equal("TRANCHE_CLOSED", closedEx.Code);
    }

    private static ClientAndLeaseTests.FakeTransport CreateSimpleTrancheTransport(
        TenantBudgetStatus status,
        bool shadowMode = false,
        Action? onReserve = null,
        Action<SettleRequest>? onSettle = null)
    {
        var seq = 0;
        return new ClientAndLeaseTests.FakeTransport
        {
            OnReserve = (req, _) =>
            {
                onReserve?.Invoke();
                var id = Interlocked.Increment(ref seq);
                return Task.FromResult(TransportResult.Success(new ReserveResponse
                {
                    ReservationId = $"blk_{id}",
                    TenantId = req.TenantId ?? "t1",
                    Period = "2026-12",
                    RequestedModel = "action:meterhold.tranche",
                    ApprovedModel = "action:meterhold.tranche",
                    EstMicroUsd = req.EstMicroUsd ?? 0,
                    TenantStatus = status,
                    ShadowMode = shadowMode ? true : null,
                    ExpiresAt = "2026-12-30T13:00:00Z",
                }));
            },
            OnSettle = (req, _) =>
            {
                onSettle?.Invoke(req);
                return Task.FromResult(TransportResult.Success(new SettlementReceipt
                {
                    ReservationId = req.ReservationId,
                    TenantId = "t1",
                    Period = "2026-12",
                    RequestedModel = "action:meterhold.tranche",
                    ApprovedModel = "action:meterhold.tranche",
                    ActualMicroUsd = req.ActualMicroUsd ?? 0,
                    SettledAt = "2026-12-30T12:05:00Z",
                }));
            },
        };
    }

    private sealed class StepTimeProvider(DateTimeOffset start) : TimeProvider
    {
        private DateTimeOffset _now = start;
        public override DateTimeOffset GetUtcNow() => _now;
        public void Advance(TimeSpan delta) => _now += delta;
    }
}
