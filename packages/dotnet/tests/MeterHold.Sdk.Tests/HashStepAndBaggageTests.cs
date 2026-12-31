using System;
using System.Text.Json;
using MeterHold.Sdk;
using Xunit;

namespace MeterHold.Sdk.Tests;

public sealed class HashStepAndBaggageTests
{
    [Fact]
    public void HashStep_MatchesTypeScriptGoldenVectorsBitForBit()
    {
        // Golden SHA-256 digests computed directly from packages/sdk/dist/hash-step.js
        using var args1 = JsonDocument.Parse("""{"id":1}""");
        var v1 = StepHasher.HashStep(new StepIdentity("crm.upsert", args1.RootElement, "E"));
        Assert.Equal("01ffbac5f563d3c6c7b1067e59bafffc2ce069f250b28ae30eebdcba666d37f6", v1);

        using var args2a = JsonDocument.Parse("""{"b":1,"a":{"d":true,"c":[2,{"z":1,"y":0}]}}""");
        using var args2b = JsonDocument.Parse("""{"a":{"c":[2,{"y":0,"z":1}],"d":true},"b":1}""");
        var v2a = StepHasher.HashStep(new StepIdentity("crm.upsert", args2a.RootElement, "E"));
        var v2b = StepHasher.HashStep(new StepIdentity("crm.upsert", args2b.RootElement, "E"));
        Assert.Equal("7e186c24772ca484296bd6e4c78df67987d558d6aa0166aa8962dc83baa320d2", v2a);
        Assert.Equal(v2a, v2b);

        var v3 = StepHasher.HashStep(new StepIdentity("search.web"));
        Assert.Equal("40024f338fc0e6de930b3bd49d59512def4af66470af8082b1f72e1fe3d9d993", v3);
    }

    [Fact]
    public void HashStep_RejectsNullOrEmptyToolName()
    {
        Assert.Throws<ArgumentException>(() => StepHasher.HashStep(new StepIdentity("")));
    }

    [Fact]
    public void Baggage_FormatAndParse_RoundTripsAndIgnoresForeignOrMalformedMembers()
    {
        var formatted = MeterHoldBaggage.Format("tenant/a b", "root-wf-1", 250_000);
        Assert.Equal("meterhold-tenant=tenant%2Fa%20b,meterhold-root-run=root-wf-1,meterhold-root-cap=250000", formatted);

        var combinedHeader = $"trace-foo=bar;meta=1, {formatted};k=v, meterhold-root-cap=notanumber, broken=%ZZ";
        var parsed = MeterHoldBaggage.Parse(combinedHeader);
        Assert.Equal("tenant/a b", parsed.TenantId);
        Assert.Equal("root-wf-1", parsed.RootRunId);
        Assert.Equal(250_000L, parsed.MaxRootRunMicroUsd);

        var empty = MeterHoldBaggage.Parse(null);
        Assert.Null(empty.TenantId);
        Assert.Null(empty.RootRunId);
        Assert.Null(empty.MaxRootRunMicroUsd);
    }

    [Fact]
    public void Baggage_FormatWithoutCap_OmitsRootCapMember()
    {
        var header = MeterHoldBaggage.Format("t-1", "r-1");
        Assert.Equal("meterhold-tenant=t-1,meterhold-root-run=r-1", header);
    }
}
