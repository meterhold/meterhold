import { InMemoryBudgetRepository } from "@meterhold/core";
import { describe, expect, it } from "vitest";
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
});
