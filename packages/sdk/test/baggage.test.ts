import { describe, expect, it } from "vitest";
import { MeterHoldClient } from "../src/client.js";
import { formatMeterHoldBaggage, parseMeterHoldBaggage } from "../src/baggage.js";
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
