using System;
using System.Collections.Generic;
using System.Text.Json;
using MeterHold.Sdk;
using Xunit;

namespace MeterHold.Sdk.Tests;

public sealed class MicroUsdAndErrorsTests
{
    [Fact]
    public void MicroUsd_ValidatesNonNegativeAndArithmetic()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => new MicroUsd(-1));
        Assert.Equal(0L, MicroUsd.Zero.Value);

        var a = MicroUsd.FromMicroUsd(250_000);
        var b = MicroUsd.FromUsd(1.25m);
        Assert.Equal(1_250_000L, b.Value);
        Assert.Equal(1_500_000L, (a + b).Value);
        Assert.Equal(1_000_000L, (b - a).Value);
        Assert.Equal(1.25m, b.ToUsd());
        Assert.True(a < b);
        Assert.True(b > a);
        Assert.Throws<OverflowException>(() => a - b);
        Assert.Throws<OverflowException>(() => MicroUsd.FromMicroUsd(long.MaxValue) + MicroUsd.FromMicroUsd(1));
    }

    [Fact]
    public void MicroUsd_FromUsd_RejectsNegativeAndCeilsSubMicroFractions()
    {
        Assert.Throws<ArgumentOutOfRangeException>(() => MicroUsd.FromUsd(-0.01m));
        Assert.Equal(1L, MicroUsd.FromUsd(0.0000001m).Value);
        Assert.Equal(500_000L, MicroUsd.FromUsd(0.5m).Value);
    }

    [Fact]
    public void DefaultRateCard_IsPopulatedAndFrozen()
    {
        Assert.Matches(@"^\d{4}-\d{2}-\d{2}$", DefaultRateCard.AsOf);
        Assert.True(DefaultRateCard.Models.TryGetValue("gpt-5.2", out var gpt));
        Assert.NotNull(gpt);
        Assert.Equal(2_500_000L, gpt!.InputMicroUsdPer1M);
        Assert.Equal("gpt-5.2-mini", gpt.FallbackModel);
        Assert.True(DefaultRateCard.Models.TryGetValue("claude-sonnet-4-5", out var sonnet));
        Assert.Equal(200_000L, sonnet!.LongContextThresholdTokens);
        Assert.Equal(20_000L, sonnet.LongContextInputMultiplierBps);
    }

    [Fact]
    public void WireEnums_SerializeAndDeserializeAotCleanly()
    {
        var req = new ReserveRequest
        {
            TenantId = "t-1",
            Model = "gpt-5.2",
            CostCategory = CostCategory.RAndD,
            MaxOutputTokens = 512,
        };
        var json = JsonSerializer.Serialize(req, MeterHoldJsonContext.Default.ReserveRequest);
        Assert.Contains("\"costCategory\":\"R_AND_D\"", json, StringComparison.Ordinal);
        Assert.DoesNotContain("\"runId\"", json, StringComparison.Ordinal);

        var roundTrip = JsonSerializer.Deserialize(json, MeterHoldJsonContext.Default.ReserveRequest);
        Assert.NotNull(roundTrip);
        Assert.Equal(CostCategory.RAndD, roundTrip!.CostCategory);
        Assert.Equal("t-1", roundTrip.TenantId);
    }

    [Fact]
    public void MeterHoldDeniedException_ExposesStructuredFieldsAndLoopFlag()
    {
        using var doc = JsonDocument.Parse(
            """{"error":"LOOP_DETECTED","suggestedRescueModel":"gpt-5.2-mini","salvageIdempotencyKey":"k:salvage","requestedMicroUsd":42000,"retryAfterMs":1500}""");
        var body = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        foreach (var prop in doc.RootElement.EnumerateObject())
        {
            body[prop.Name] = prop.Value.Clone();
        }

        var denied = new MeterHoldDeniedException("LOOP_DETECTED", 429, body);
        Assert.True(denied.IsLoopOrRunCap);
        Assert.Equal("gpt-5.2-mini", denied.SuggestedRescueModel);
        Assert.Equal("k:salvage", denied.SalvageIdempotencyKey);
        Assert.Equal(42_000L, denied.RequestedMicroUsd);
        Assert.Equal(1_500L, denied.RetryAfterMs);

        var budgetDenied = new MeterHoldDeniedException("BUDGET_EXCEEDED", 429);
        Assert.False(budgetDenied.IsLoopOrRunCap);

        var runCapDenied = new MeterHoldDeniedException("RUN_BUDGET_EXCEEDED", 429);
        Assert.True(runCapDenied.IsLoopOrRunCap);
    }

    [Fact]
    public void UnavailablePolicy_DiscriminatedUnionValidatesFallbackModel()
    {
        Assert.IsType<UnavailablePolicy.FailClosedPolicy>(UnavailablePolicy.FailClosed);
        Assert.IsType<UnavailablePolicy.FailOpenPolicy>(UnavailablePolicy.FailOpen);
        var fb = Assert.IsType<UnavailablePolicy.FallbackModelPolicy>(UnavailablePolicy.Fallback("gpt-5.2-mini"));
        Assert.Equal("gpt-5.2-mini", fb.Model);
        Assert.Throws<ArgumentException>(() => UnavailablePolicy.Fallback("   "));
    }

    [Fact]
    public void TokenEstimator_MatchesUtf8CeilingDivBy3Point5()
    {
        Assert.Equal(0, TokenEstimator.EstimateFromText(null));
        Assert.Equal(0, TokenEstimator.EstimateFromText(string.Empty));
        Assert.Equal(1, TokenEstimator.EstimateFromText("a"));
        Assert.Equal(2, TokenEstimator.EstimateFromText("abcd"));
        // "héllo" is 6 UTF-8 bytes -> ceil(6 / 3.5) = 2
        Assert.Equal(2, TokenEstimator.EstimateFromText("h\u00e9llo"));
    }
}
