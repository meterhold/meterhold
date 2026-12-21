import { capMapKey, InMemoryBudgetRepository } from "@meterhold/core";
import { describe, expect, it } from "vitest";
import { MeterHoldClient } from "../../sdk/src/index.js";
import { inProcessTransport } from "../src/in-process-transport.js";
import { pair } from "./support.js";

describe("inProcessTransport", () => {
  it("reserves and settles through the repository without HTTP", async () => {
    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 1_000_000,
      rateCard: pair,
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: { newReservationId: () => "res_local" },
    });
    const transport = inProcessTransport(repo);
    const reserved = await transport.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estMicroUsd: 10,
    });
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    expect(reserved.value.reservationId).toBe("res_local");
    expect(reserved.value.downgraded).toBe(false);
    const settled = await transport.settle({
      reservationId: reserved.value.reservationId,
      actualMicroUsd: 4,
      outcome: "COMPLETED",
    });
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.value.actualMicroUsd).toBe(4);
  });

  it("returns the repository deny without throwing", async () => {
    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 1,
      rateCard: pair,
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: { newReservationId: () => "res_local" },
    });
    const denied = await inProcessTransport(repo).reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 1_000_000,
    });
    expect(denied.ok).toBe(false);
    if (denied.ok) return;
    expect(denied.status).toBe(429);
    expect(denied.code).toBe("BUDGET_EXCEEDED");
  });

  it("forwards THROTTLED tenantStatus and v0.4.0 SettlementReceipt fields through MeterHoldClient", async () => {
    let seq = 0;
    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 1_000_000,
      rateCard: pair,
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: {
        newReservationId: () => {
          seq += 1;
          return `res_local_${seq}`;
        },
      },
    });
    const client = new MeterHoldClient({ transport: inProcessTransport(repo) });

    // Seed the monthly cap record, then mark it THROTTLED
    const initial = await client.reserve({
      tenantId: "acme",
      model: "cheap",
      maxOutputTokens: 0,
      estimatedInputTokens: 100_000,
      costCategory: "COGS",
    });
    expect(initial.tenantStatus).toBe("ACTIVE");
    await client.openLease(initial).settle({ inputTokens: 100_000, outputTokens: 0 });

    const cap = repo.debugState().caps.get(capMapKey("acme", "2026-12"));
    expect(cap).toBeDefined();
    if (cap) cap.status = "THROTTLED";

    const throttled = await client.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 100_000,
      costCategory: "COGS",
    });
    expect(throttled.downgraded).toBe(true);
    expect(throttled.approvedModel).toBe("cheap");
    expect(throttled.tenantStatus).toBe("THROTTLED");

    const lease = client.openLease(throttled);
    expect(lease.tenantStatus).toBe("THROTTLED");
    const receipt = await lease.settle({ inputTokens: 100_000, outputTokens: 0 });
    expect(receipt.costCategory).toBe("COGS");
    expect(receipt.fallbackSavingsMicroUsd).toBe(90_000);
    expect(receipt.preventedMicroUsd).toBe(90_000);
    expect(receipt.schema).toBe("compositelogic.meterhold.receipt.v1");
  });

  it("forwards DEDUPED_REPLAY fields end-to-end through MeterHoldClient.holdAction", async () => {
    let seq = 0;
    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 1_000_000,
      rateCard: pair,
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: {
        newReservationId: () => {
          seq += 1;
          return `res_act_${seq}`;
        },
      },
    });
    const client = new MeterHoldClient({ transport: inProcessTransport(repo) });
    let executions = 0;
    const actionInput = {
      tenantId: "acme",
      runId: "run-1",
      rootRunId: "root-1",
      maxRootRunMicroUsd: 100_000,
      maxRunMicroUsd: 100_000,
      action: "firecrawl.scrape",
      toolVendor: "firecrawl",
      actionId: "scrape-1",
      args: { url: "https://example.com" },
      estMicroUsd: 5_000,
      idempotency: { mode: "run" as const },
      receiptSummary: "scraped-ok",
    };

    const first = await client.holdAction(actionInput, async () => {
      executions += 1;
      return "html-body";
    });
    expect(first.decision).toBe("HELD");
    expect(executions).toBe(1);

    const replay = await client.holdAction(actionInput, async () => {
      executions += 1;
      return "should-not-run";
    });
    expect(executions).toBe(1);
    expect(replay).toEqual({
      decision: "DEDUPED_REPLAY",
      chargedMicroUsd: 0,
      preventedMicroUsd: 5_000,
      cachedReceipt: expect.objectContaining({ receiptSummary: "scraped-ok" }),
    });
  });
});
