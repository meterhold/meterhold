using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Diagnostics.Metrics;
using System.Linq;
using System.Threading.Tasks;
using MeterHold.Sdk;
using Xunit;

namespace MeterHold.Sdk.Tests;

public sealed class TelemetryAndContextTests
{
    [Fact]
    public async Task MeterHoldContext_IsolatesConcurrentAsyncFlowsAndRestoresOnDispose()
    {
        Assert.Null(MeterHoldContext.Current);

        var t1 = Task.Run(async () =>
        {
            using (MeterHoldContext.Push(new MeterHoldContext { TenantId = "tenant-a", CostCategory = CostCategory.Cogs }))
            {
                await Task.Delay(15);
                Assert.Equal("tenant-a", MeterHoldContext.Current?.TenantId);
                using (MeterHoldContext.Push(new MeterHoldContext { RunId = "run-a" }))
                {
                    Assert.Equal("tenant-a", MeterHoldContext.Current?.TenantId);
                    Assert.Equal("run-a", MeterHoldContext.Current?.RunId);
                }
                Assert.Null(MeterHoldContext.Current?.RunId);
                Assert.Equal("tenant-a", MeterHoldContext.Current?.TenantId);
            }
            Assert.Null(MeterHoldContext.Current);
        });

        var t2 = Task.Run(async () =>
        {
            using (MeterHoldContext.Push(new MeterHoldContext { TenantId = "tenant-b", CostCategory = CostCategory.Eval }))
            {
                await Task.Delay(10);
                Assert.Equal("tenant-b", MeterHoldContext.Current?.TenantId);
                Assert.Equal(CostCategory.Eval, MeterHoldContext.Current?.CostCategory);
            }
            Assert.Null(MeterHoldContext.Current);
        });

        await Task.WhenAll(t1, t2);
        Assert.Null(MeterHoldContext.Current);
    }

    [Fact]
    public void MeterHoldContextResolver_EnforcesAntiSpoofingAndUnauthenticatedPassthrough()
    {
        // Unauthenticated route never trusts baggage alone
        var anon = MeterHoldContextResolver.FromInboundRequest(null, "meterhold-tenant=evil-tenant,meterhold-root-run=wf-1");
        Assert.Null(anon);

        // Matching tenant + baggage hydrates root run and cap
        var ok = MeterHoldContextResolver.FromInboundRequest(
            "tenant-1",
            "meterhold-tenant=tenant-1, meterhold-root-run=wf-99, meterhold-root-cap=250000",
            defaultCostCategory: CostCategory.Cogs);
        Assert.NotNull(ok);
        Assert.Equal("tenant-1", ok!.TenantId);
        Assert.Equal("wf-99", ok.RootRunId);
        Assert.Equal(250_000L, ok.MaxRootRunMicroUsd);
        Assert.Equal(CostCategory.Cogs, ok.CostCategory);

        // Conflicting baggage tenant throws 400 VALIDATION_ERROR
        var ex = Assert.Throws<MeterHoldDeniedException>(() =>
            MeterHoldContextResolver.FromInboundRequest("tenant-1", "meterhold-tenant=spoofed-tenant"));
        Assert.Equal(400, ex.StatusCode);
        Assert.Equal("VALIDATION_ERROR", ex.Code);

        // Duplicate conflicting meterhold-tenant smuggling throws 400 VALIDATION_ERROR
        var smuggleEx = Assert.Throws<MeterHoldDeniedException>(() =>
            MeterHoldContextResolver.FromInboundRequest("tenant-1", "meterhold-tenant=evil-tenant, meterhold-tenant=tenant-1"));
        Assert.Equal(400, smuggleEx.StatusCode);
        Assert.Equal("VALIDATION_ERROR", smuggleEx.Code);

        // Explicit tenant mismatch with active context also throws 400 VALIDATION_ERROR
        var active = new MeterHoldContext { TenantId = "tenant-1" };
        var conflict = Assert.Throws<MeterHoldDeniedException>(() =>
            MeterHoldContext.ResolveTenantId("tenant-2", active));
        Assert.Equal(400, conflict.StatusCode);
        Assert.Equal("VALIDATION_ERROR", conflict.Code);
    }

    [Fact]
    public void MeterHoldTelemetry_RecordsCanonicalOtelSpanAttributesAndMetrics()
    {
        var recordedActivities = new ConcurrentQueue<Activity>();
        using var activityListener = new ActivityListener
        {
            ShouldListenTo = src => src.Name == MeterHoldTelemetry.ActivitySourceName,
            Sample = (ref ActivityCreationOptions<ActivityContext> _) => ActivitySamplingResult.AllDataAndRecorded,
            ActivityStopped = a => recordedActivities.Enqueue(a),
        };
        ActivitySource.AddActivityListener(activityListener);

        var longMeasurements = new ConcurrentQueue<(string Name, long Value)>();
        var doubleMeasurements = new ConcurrentQueue<(string Name, double Value)>();
        using var meterListener = new MeterListener();
        meterListener.InstrumentPublished = (instrument, listener) =>
        {
            if (instrument.Meter.Name == MeterHoldTelemetry.MeterName)
            {
                listener.EnableMeasurementEvents(instrument);
            }
        };
        meterListener.SetMeasurementEventCallback<long>((inst, val, _, _) => longMeasurements.Enqueue((inst.Name, val)));
        meterListener.SetMeasurementEventCallback<double>((inst, val, _, _) => doubleMeasurements.Enqueue((inst.Name, val)));
        meterListener.Start();

        const string testResId = "res_otel_unique_test_1";
        var reserveResp = new ReserveResponse
        {
            ReservationId = testResId,
            TenantId = "t-otel-unique",
            Period = "2026-12",
            RequestedModel = "gpt-5.2",
            ApprovedModel = "gpt-5.2-mini",
            EstMicroUsd = 12_000,
            Downgraded = true,
            ShadowMode = true,
            ShadowDecision = ShadowDecision.WouldDowngrade,
            ShadowReason = ShadowReason.ThrottledDowngrade,
            SuggestedModel = "gpt-5.2-mini",
            ExpiresAt = "2026-12-30T13:00:00Z",
        };

        using (var act = MeterHoldTelemetry.StartReserveActivity())
        {
            MeterHoldTelemetry.RecordReserveAttributes(act, reserveResp, CostCategory.Cogs);
            MeterHoldTelemetry.RecordReserveMetrics(reserveResp, durationMs: 4.5, decision: "admitted");
        }

        var receipt = new SettlementReceipt
        {
            ReservationId = testResId,
            TenantId = "t-otel-unique",
            Period = "2026-12",
            RequestedModel = "gpt-5.2",
            ApprovedModel = "gpt-5.2-mini",
            ActualMicroUsd = 8_500,
            SettledAt = "2026-12-30T12:01:00Z",
            CostCategory = CostCategory.Cogs,
            PreventedMicroUsd = 3_500,
            SettledAfterExpiry = false,
        };

        using (var act = MeterHoldTelemetry.StartSettleActivity())
        {
            MeterHoldTelemetry.RecordSettlementAttributes(act, receipt);
            MeterHoldTelemetry.RecordSettlementMetrics(receipt);
        }

        var acts = recordedActivities
            .Where(a => a.TagObjects.Any(kv => kv.Key == "meterhold.reservation_id" && Equals(kv.Value, testResId)))
            .ToArray();
        Assert.Equal(2, acts.Length);
        var reserveTags = acts.Single(a => a.OperationName == "meterhold.reserve").TagObjects.ToDictionary(kv => kv.Key, kv => kv.Value);
        Assert.Equal(testResId, reserveTags["meterhold.reservation_id"]);
        Assert.Equal("gpt-5.2", reserveTags["meterhold.requested_model"]);
        Assert.Equal("gpt-5.2-mini", reserveTags["meterhold.approved_model"]);
        Assert.Equal(true, reserveTags["meterhold.downgraded"]);
        Assert.Equal(12_000L, reserveTags["meterhold.est_micro_usd"]);
        Assert.Equal("t-otel-unique", reserveTags["meterhold.tenant_id"]);
        Assert.Equal("COGS", reserveTags["meterhold.cost_category"]);
        Assert.Equal(true, reserveTags["meterhold.shadow_mode"]);
        Assert.Equal("WOULD_DOWNGRADE", reserveTags["meterhold.shadow_decision"]);
        Assert.Equal("THROTTLED_DOWNGRADE", reserveTags["meterhold.shadow_reason"]);
        Assert.Equal("gpt-5.2-mini", reserveTags["meterhold.suggested_model"]);

        var settleTags = acts.Single(a => a.OperationName == "meterhold.settle").TagObjects.ToDictionary(kv => kv.Key, kv => kv.Value);
        Assert.Equal(8_500L, settleTags["meterhold.actual_micro_usd"]);
        Assert.Equal(3_500L, settleTags["meterhold.prevented_micro_usd"]);
        Assert.Equal(false, settleTags["meterhold.settled_after_expiry"]);

        Assert.Contains(longMeasurements, m => m.Name == "meterhold.reservations" && m.Value == 1);
        Assert.Contains(longMeasurements, m => m.Name == "meterhold.spend.micro_usd" && m.Value == 8_500);
        Assert.Contains(longMeasurements, m => m.Name == "meterhold.prevented.micro_usd" && m.Value == 3_500);
        Assert.Contains(doubleMeasurements, m => m.Name == "meterhold.reserve.duration" && Math.Abs(m.Value - 4.5) < 0.001);
    }
}
