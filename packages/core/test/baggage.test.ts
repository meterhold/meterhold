import { describe, expect, it } from "vitest";
import { parseMeterHoldBaggageStrict, resolveReserveBaggage } from "../src/index.js";

describe("strict W3C baggage parsing and resolution", () => {
  it("strips ;property metadata, splits on first =, and ignores third-party OTel keys", () => {
    const header =
      "trace-state=congo=t61rcWkgMzE; sampled=1, meterhold-tenant=acme%2Dcorp;prop=1;foo=bar, meterhold-root-run=run=alpha;ttl=60, meterhold-root-cap=50000;unit=microusd, sentry-environment=production";
    const parsed = parseMeterHoldBaggageStrict(header);
    expect(parsed).toEqual({
      ok: true,
      baggage: {
        tenantId: "acme-corp",
        rootRunId: "run=alpha",
        maxRootRunMicroUsd: 50_000,
      },
    });
    expect(parseMeterHoldBaggageStrict(undefined)).toEqual({ ok: true, baggage: {} });
    expect(parseMeterHoldBaggageStrict("   ")).toEqual({ ok: true, baggage: {} });
  });

  it("rejects malformed % encoding, empty identifiers, non-integer or negative caps, and duplicate conflicts", () => {
    expect(parseMeterHoldBaggageStrict("meterhold-tenant=%ZZ").ok).toBe(false);
    expect(parseMeterHoldBaggageStrict("meterhold-root-run=bad%2").ok).toBe(false);
    expect(parseMeterHoldBaggageStrict("meterhold-tenant=").ok).toBe(false);
    expect(parseMeterHoldBaggageStrict("meterhold-root-run=;prop=1").ok).toBe(false);
    expect(parseMeterHoldBaggageStrict("meterhold-root-cap=").ok).toBe(false);
    expect(parseMeterHoldBaggageStrict("meterhold-root-cap=-1").ok).toBe(false);
    expect(parseMeterHoldBaggageStrict("meterhold-root-cap=12.5").ok).toBe(false);
    expect(parseMeterHoldBaggageStrict("meterhold-root-cap=abc").ok).toBe(false);
    expect(parseMeterHoldBaggageStrict("meterhold-root-cap=0")).toEqual({
      ok: true,
      baggage: { maxRootRunMicroUsd: 0 },
    });
    expect(
      parseMeterHoldBaggageStrict("meterhold-tenant=evil, meterhold-tenant=acme").ok,
    ).toBe(false);
    // Malformed % in non-meterhold third-party keys is ignored
    expect(parseMeterHoldBaggageStrict("vendor-raw=%ZZ, meterhold-tenant=acme")).toEqual({
      ok: true,
      baggage: { tenantId: "acme" },
    });
  });

  it("rejects conflicts with explicit body fields even when trustBaggageHeaders is false", () => {
    const body = {
      tenantId: "acme",
      model: "claude-sonnet-4-5",
      maxOutputTokens: 128,
      rootRunId: "root-1",
      maxRootRunMicroUsd: 10_000,
    };

    expect(
      resolveReserveBaggage(body, "meterhold-tenant=other;prop=1", {
        trustBaggageHeaders: false,
      }).ok,
    ).toBe(false);

    expect(
      resolveReserveBaggage(body, "meterhold-root-run=root-2", {
        trustBaggageHeaders: false,
      }).ok,
    ).toBe(false);

    expect(
      resolveReserveBaggage(body, "meterhold-root-cap=99999", {
        trustBaggageHeaders: false,
      }).ok,
    ).toBe(false);

    expect(
      resolveReserveBaggage(body, "meterhold-tenant=%ZZ", {
        trustBaggageHeaders: false,
      }).ok,
    ).toBe(false);

    const matching = resolveReserveBaggage(
      body,
      "meterhold-tenant=acme;prop=1, meterhold-root-run=root-1, meterhold-root-cap=10000",
      { trustBaggageHeaders: false },
    );
    expect(matching).toEqual({ ok: true, body });
  });

  it("never hydrates tenantId and never hydrates omitted root fields when trustBaggageHeaders is false", () => {
    const missingTenant = { model: "claude-sonnet-4-5", maxOutputTokens: 128 };
    const untrustedMissing = resolveReserveBaggage(
      missingTenant,
      "meterhold-tenant=acme, meterhold-root-run=r1, meterhold-root-cap=5000",
      { trustBaggageHeaders: false },
    );
    expect(untrustedMissing).toEqual({ ok: true, body: missingTenant });

    const trustedMissingTenant = resolveReserveBaggage(
      missingTenant,
      "meterhold-tenant=acme, meterhold-root-run=r1, meterhold-root-cap=5000",
      { trustBaggageHeaders: true },
    );
    expect(trustedMissingTenant).toEqual({
      ok: true,
      body: {
        model: "claude-sonnet-4-5",
        maxOutputTokens: 128,
        rootRunId: "r1",
        maxRootRunMicroUsd: 5000,
      },
    });
    expect("tenantId" in (trustedMissingTenant.ok ? (trustedMissingTenant.body as object) : {})).toBe(
      false,
    );

    const validBody = { tenantId: "acme", model: "claude-sonnet-4-5", maxOutputTokens: 128 };
    const untrusted = resolveReserveBaggage(
      validBody,
      "meterhold-tenant=acme, meterhold-root-run=r1, meterhold-root-cap=5000",
      { trustBaggageHeaders: false },
    );
    expect(untrusted).toEqual({ ok: true, body: validBody });
  });

  it("hydrates omitted rootRunId and maxRootRunMicroUsd only as a complete pair when trustBaggageHeaders is true", () => {
    const baseBody = { tenantId: "acme", model: "claude-sonnet-4-5", maxOutputTokens: 128 };

    const hydrated = resolveReserveBaggage(
      baseBody,
      "otel-bag=1;prop=a, meterhold-tenant=acme;prop=1, meterhold-root-run=r1;prop=2, meterhold-root-cap=25000",
      { trustBaggageHeaders: true },
    );
    expect(hydrated).toEqual({
      ok: true,
      body: {
        tenantId: "acme",
        model: "claude-sonnet-4-5",
        maxOutputTokens: 128,
        rootRunId: "r1",
        maxRootRunMicroUsd: 25_000,
      },
    });
    // Ensure input object was not mutated
    expect("rootRunId" in baseBody).toBe(false);

    const onlyRun = resolveReserveBaggage(baseBody, "meterhold-root-run=r1", {
      trustBaggageHeaders: true,
    });
    expect(onlyRun).toEqual({
      ok: false,
      issue: "baggage root run requires both meterhold-root-run and meterhold-root-cap",
    });

    const onlyCap = resolveReserveBaggage(baseBody, "meterhold-root-cap=25000", {
      trustBaggageHeaders: true,
    });
    expect(onlyCap).toEqual({
      ok: false,
      issue: "baggage root run requires both meterhold-root-run and meterhold-root-cap",
    });

    // Does not partially hydrate when body explicitly sets only one root field
    const partialBody = { ...baseBody, rootRunId: "r1" };
    const noPartialHydrate = resolveReserveBaggage(
      partialBody,
      "meterhold-root-run=r1, meterhold-root-cap=25000",
      { trustBaggageHeaders: true },
    );
    expect(noPartialHydrate).toEqual({ ok: true, body: partialBody });

    // Still rejects conflict on the explicitly set field
    const conflictingPartialBody = resolveReserveBaggage(
      partialBody,
      "meterhold-root-run=r2, meterhold-root-cap=25000",
      { trustBaggageHeaders: true },
    );
    expect(conflictingPartialBody.ok).toBe(false);
  });
});
