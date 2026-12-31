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

        // Exercise all wire enum converters round-trip + invalid JSON rejection
        var shadowResp = new ReserveResponse
        {
            ReservationId = "r-shadow",
            TenantId = "t-1",
            Period = "2026-12",
            RequestedModel = "gpt-5.2",
            ApprovedModel = "gpt-5.2",
            TenantStatus = TenantBudgetStatus.Shadow,
            ShadowMode = true,
            ShadowDecision = ShadowDecision.WouldDeny,
            ShadowReason = ShadowReason.RunBudgetExceeded,
            ExpiresAt = "2026-12-30T13:00:00Z",
        };
        var shadowJson = JsonSerializer.Serialize(shadowResp, MeterHoldJsonContext.Default.ReserveResponse);
        Assert.Contains("\"tenantStatus\":\"SHADOW\"", shadowJson, StringComparison.Ordinal);
        Assert.Contains("\"shadowDecision\":\"WOULD_DENY\"", shadowJson, StringComparison.Ordinal);
        Assert.Contains("\"shadowReason\":\"RUN_BUDGET_EXCEEDED\"", shadowJson, StringComparison.Ordinal);
        var shadowParsed = JsonSerializer.Deserialize(shadowJson, MeterHoldJsonContext.Default.ReserveResponse)!;
        Assert.Equal(TenantBudgetStatus.Shadow, shadowParsed.TenantStatus);
        Assert.Equal(ShadowDecision.WouldDeny, shadowParsed.ShadowDecision);
        Assert.Equal(ShadowReason.RunBudgetExceeded, shadowParsed.ShadowReason);

        var settleReq = new SettleRequest
        {
            ReservationId = "r-1",
            Outcome = SettlementOutcome.FailedRetryable,
        };
        var settleJson = JsonSerializer.Serialize(settleReq, MeterHoldJsonContext.Default.SettleRequest);
        Assert.Contains("\"outcome\":\"FAILED_RETRYABLE\"", settleJson, StringComparison.Ordinal);
        Assert.Equal(
            SettlementOutcome.FailedRetryable,
            JsonSerializer.Deserialize(settleJson, MeterHoldJsonContext.Default.SettleRequest)!.Outcome);

        // Invalid enum wire tokens fail cleanly with JsonException
        Assert.Throws<JsonException>(() =>
            JsonSerializer.Deserialize("""{"tenantId":"t","costCategory":"BOGUS"}""", MeterHoldJsonContext.Default.ReserveRequest));
        Assert.Throws<JsonException>(() =>
            JsonSerializer.Deserialize("""{"reservationId":"r","outcome":"BOGUS"}""", MeterHoldJsonContext.Default.SettleRequest));
        Assert.Throws<JsonException>(() =>
            JsonSerializer.Deserialize("""{"reservationId":"r","tenantStatus":"BOGUS"}""", MeterHoldJsonContext.Default.ReserveResponse));
        Assert.Throws<JsonException>(() =>
            JsonSerializer.Deserialize("""{"reservationId":"r","shadowDecision":"BOGUS"}""", MeterHoldJsonContext.Default.ReserveResponse));
        Assert.Throws<JsonException>(() =>
            JsonSerializer.Deserialize("""{"reservationId":"r","shadowReason":"BOGUS"}""", MeterHoldJsonContext.Default.ReserveResponse));

        // Exception constructors & ToString coverage
        Assert.Equal("INTERNAL", new MeterHoldException().Code);
        Assert.Equal("msg", new MeterHoldException("msg").Message);
        Assert.Equal("msg2", new MeterHoldException("msg2", new InvalidOperationException()).Message);
        Assert.Equal("CONFIG_ERROR", new MeterHoldConfigException().Code);
        Assert.Equal("cfg", new MeterHoldConfigException("cfg", new InvalidOperationException()).Message);
        Assert.Equal("UNAVAILABLE", new MeterHoldUnavailableException().Code);
        Assert.Equal("unavail", new MeterHoldUnavailableException("unavail").Message);
        Assert.Equal("unavail2", new MeterHoldUnavailableException("unavail2", new InvalidOperationException()).Message);
        Assert.Equal("DENIED", new MeterHoldDeniedException().Code);
        Assert.Equal("den", new MeterHoldDeniedException("den").Message);
        Assert.Equal("den2", new MeterHoldDeniedException("den2", new InvalidOperationException()).Message);
        Assert.Contains("micro-USD", MicroUsd.FromMicroUsd(1_000).ToString(), StringComparison.Ordinal);

        // Cover every enum wire mapping
        foreach (var cat in Enum.GetValues<CostCategory>())
        {
            Assert.True(WireEnumMappings.TryParseCostCategory(cat.ToWire(), out var parsed));
            Assert.Equal(cat, parsed);
        }

        foreach (var status in Enum.GetValues<TenantBudgetStatus>())
        {
            Assert.True(WireEnumMappings.TryParseTenantBudgetStatus(status.ToWire(), out var parsed));
            Assert.Equal(status, parsed);
        }

        foreach (var dec in Enum.GetValues<ShadowDecision>())
        {
            Assert.True(WireEnumMappings.TryParseShadowDecision(dec.ToWire(), out var parsed));
            Assert.Equal(dec, parsed);
        }

        foreach (var reason in Enum.GetValues<ShadowReason>())
        {
            Assert.True(WireEnumMappings.TryParseShadowReason(reason.ToWire(), out var parsed));
            Assert.Equal(reason, parsed);
        }

        foreach (var outcome in Enum.GetValues<SettlementOutcome>())
        {
            Assert.True(WireEnumMappings.TryParseSettlementOutcome(outcome.ToWire(), out var parsed));
            Assert.Equal(outcome, parsed);
        }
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
