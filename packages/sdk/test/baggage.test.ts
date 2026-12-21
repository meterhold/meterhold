import { describe, expect, it } from "vitest";
import {
  MeterHoldClient,
  formatMeterHoldBaggage,
  parseMeterHoldBaggage,
  type CostCategory,
} from "../src/index.js";
import { jsonResponse, receipt, reserveOk } from "./support.js";

describe("wallet sdk helpers", () => {
  it("round-trips W3C baggage", () => {
    const header = formatMeterHoldBaggage({ tenantId: "acme", rootRunId: "root", maxRootRunMicroUsd: 50_000 });
    expect(parseMeterHoldBaggage(header)).toEqual({
      tenantId: "acme",
      rootRunId: "root",
      maxRootRunMicroUsd: 50_000,
    });
  });

  it("strips W3C ;property metadata, splits on first =, and ignores malformed % sequences safely", () => {
    const header =
      "otel-trace=1;sampled=true, meterhold-tenant=acme;prop=1, meterhold-root-run=r1=sub;ttl=60, meterhold-root-cap=25000;u=micro, bad-key=%ZZ";
    expect(parseMeterHoldBaggage(header)).toEqual({
      tenantId: "acme",
      rootRunId: "r1=sub",
      maxRootRunMicroUsd: 25_000,
    });
    expect(() => parseMeterHoldBaggage("meterhold-tenant=%ZZ, meterhold-root-cap=-5")).not.toThrow();
    expect(parseMeterHoldBaggage("meterhold-tenant=%ZZ, meterhold-root-cap=-5")).toEqual({});
  });

  it("propagates costCategory, leaseTtlSeconds, tenantStatus, and settledAfterExpiry across SDK types and lease helpers", async () => {
    const bodies: Record<string, unknown>[] = [];
    const client = new MeterHoldClient({
      endpoint: "https://gate.example",
      fetchImpl: async (_input, init) => {
        const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
        bodies.push(parsed);
        if (!("outcome" in parsed)) {
          return jsonResponse(200, {
            ...reserveOk,
            tenantStatus: "THROTTLED",
          });
        }
        return jsonResponse(200, {
          receipt: {
            ...receipt,
            costCategory: "COGS",
            settledAfterExpiry: true,
          },
        });
      },
    });

    const category: CostCategory = "COGS";
    const reserved = await client.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 128,
      costCategory: category,
      leaseTtlSeconds: 120,
    });
    expect(reserved.tenantStatus).toBe("THROTTLED");
    const lease = client.openLease(reserved);
    expect(lease.tenantStatus).toBe("THROTTLED");
    const settled = await lease.settle({ inputTokens: 10, outputTokens: 20 });
    expect(settled.costCategory).toBe("COGS");
    expect(settled.settledAfterExpiry).toBe(true);
    expect(bodies[0]).toMatchObject({
      costCategory: "COGS",
      leaseTtlSeconds: 120,
    });
  });

  it("settles an action hold and releases it when the action throws", async () => {
    const bodies: unknown[] = [];
    const client = new MeterHoldClient({
      endpoint: "https://gate.example",
      fetchImpl: async (_input, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        const body = bodies.at(-1) as { actionName?: string; outcome?: string };
        if (body.actionName) return jsonResponse(200, { ...reserveOk, requestedModel: "action:exa.search" });
        return jsonResponse(200, { receipt });
      },
    });
    const held = await client.holdAction(
      { tenantId: "acme", runId: "run", action: "exa.search", estMicroUsd: 15_000, maxRunMicroUsd: 100_000 },
      async () => "ok",
    );
    expect(held.decision).toBe("HELD");
    if (held.decision === "HELD") expect(held.value).toBe("ok");
    await expect(
      client.holdAction(
        { tenantId: "acme", runId: "run", action: "exa.search", estMicroUsd: 15_000, maxRunMicroUsd: 100_000 },
        async () => {
          throw new Error("dispatch failed");
        },
      ),
    ).rejects.toThrow("dispatch failed");
    const settle = bodies.filter((body) => typeof body === "object" && body !== null && "outcome" in body) as Array<{
      outcome: string;
    }>;
    expect(settle.map((body) => body.outcome)).toEqual(["COMPLETED", "CANCELLED"]);
  });
});
