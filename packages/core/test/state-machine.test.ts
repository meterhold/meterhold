import { describe, expect, it } from "vitest";
import type { ReserveRequest } from "../src/domain/schemas.js";
import {
  applyReserve,
  applySettle,
  capMapKey,
  createMemoryDb,
  ledgerPk,
  reclaimReservation,
  shouldRetryAfterReclaim,
  sumLedger,
  type EngineConfig,
} from "../src/domain/state-machine.js";
import type { RateCard } from "../src/domain/types.js";

const card: RateCard = {
  flagship: {
    inputMicroUsdPer1M: 1_000_000,
    outputMicroUsdPer1M: 0,
    cacheReadMicroUsdPer1M: 0,
    cacheWriteMicroUsdPer1M: 0,
    reasoningMicroUsdPer1M: 0,
    fallbackModel: "cheap",
  },
  cheap: {
    inputMicroUsdPer1M: 100_000,
    outputMicroUsdPer1M: 0,
    cacheReadMicroUsdPer1M: 0,
    cacheWriteMicroUsdPer1M: 0,
    reasoningMicroUsdPer1M: 0,
  },
};

function request(overrides: Partial<ReserveRequest> = {}): ReserveRequest {
  return {
    tenantId: "acme",
    model: "flagship",
    maxOutputTokens: 0,
    estimatedInputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    maxIdenticalStepRepeats: 3,
    ...overrides,
  };
}

function engine(now: Date, overrides: Partial<EngineConfig> = {}): EngineConfig {
  let sequence = 0;
  return {
    defaultHardCapMicroUsd: 1_000_000,
    rateCard: card,
    breachAlertCooldownSeconds: 300,
    softWarnPct: 80,
    now,
    newReservationId: () => {
      sequence += 1;
      return `res_test_${sequence}`;
    },
    ...overrides,
  };
}

describe("state machine", () => {
  it("reserves, downgrades, and denies against the monthly cap", () => {
    const db = createMemoryDb();
    const now = new Date("2026-12-17T00:00:00.000Z");
    const pass = applyReserve(db, request(), engine(now));
    expect(pass.ok).toBe(true);
    if (!pass.ok) return;
    expect(pass.downgraded).toBe(false);
    expect(pass.estMicroUsd).toBe(100);

    const tight = createMemoryDb();
    const downgraded = applyReserve(
      tight,
      request(),
      engine(now, { defaultHardCapMicroUsd: 50 }),
    );
    expect(downgraded.ok).toBe(true);
    if (!downgraded.ok) return;
    expect(downgraded.downgraded).toBe(true);
    expect(downgraded.approvedModel).toBe("cheap");
    expect(downgraded.estMicroUsd).toBe(10);

    const blocked = createMemoryDb();
    const denied = applyReserve(blocked, request(), engine(now, { defaultHardCapMicroUsd: 5 }));
    expect(denied.ok).toBe(false);
    if (denied.ok) return;
    expect(denied.error).toBe("BUDGET_EXCEEDED");
    expect(denied.events.map((event) => event.detailType)).toEqual(["BudgetBreached"]);
    expect(blocked.caps.get(capMapKey("acme", "2026-12"))).toMatchObject({
      hardCapMicroUsd: 5,
      spentMicroUsd: 0,
      reservedMicroUsd: 0,
      status: "ACTIVE",
    });
  });

  it("settles an OPEN hold, forces cancel to zero, and is idempotent", () => {
    const db = createMemoryDb();
    const config = engine(new Date("2026-12-17T00:00:00.000Z"));
    const reserved = applyReserve(db, request({ estMicroUsd: 500 }), config);
    if (!reserved.ok) throw new Error("reserve failed");
    const settled = applySettle(
      db,
      {
        reservationId: reserved.reservationId,
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        actualMicroUsd: 40,
        outcome: "COMPLETED",
      },
      config,
    );
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.idempotent).toBe(false);
    expect(settled.receipt.actualMicroUsd).toBe(40);
    expect(settled.receipt.settledAt).toBe(config.now.toISOString());
    const cap = db.caps.get(capMapKey("acme", "2026-12"));
    expect(cap?.spentMicroUsd).toBe(40);
    expect(cap?.reservedMicroUsd).toBe(0);
    expect(sumLedger(db, "acme", "2026-12")).toBe(40);

    const again = applySettle(
      db,
      {
        reservationId: reserved.reservationId,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        actualMicroUsd: 999,
        outcome: "COMPLETED",
      },
      config,
    );
    expect(again.ok && again.idempotent).toBe(true);
    expect(db.ledger).toHaveLength(1);

    const cancelDb = createMemoryDb();
    const hold = applyReserve(cancelDb, request({ estMicroUsd: 500 }), config);
    if (!hold.ok) throw new Error("reserve failed");
    const cancelled = applySettle(
      cancelDb,
      {
        reservationId: hold.reservationId,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        actualMicroUsd: 999,
        outcome: "CANCELLED",
      },
      config,
    );
    expect(cancelled.ok).toBe(true);
    if (!cancelled.ok) return;
    expect(cancelled.receipt.actualMicroUsd).toBe(0);
    expect(cancelDb.caps.get(capMapKey("acme", "2026-12"))?.spentMicroUsd).toBe(0);
    expect(cancelDb.caps.get(capMapKey("acme", "2026-12"))?.reservedMicroUsd).toBe(0);
  });

  it("does not subtract the estimate again on an EXPIRED late settle", () => {
    const db = createMemoryDb();
    const config = engine(new Date("2026-12-17T00:00:00.000Z"));
    const reserved = applyReserve(db, request({ estMicroUsd: 100, runId: "run-1", runHardCapMicroUsd: 1_000 }), config);
    if (!reserved.ok) throw new Error("reserve failed");
    const reservation = db.reservations.get(reserved.reservationId);
    const cap = db.caps.get(capMapKey("acme", "2026-12"));
    const run = db.runs.get("acme#run-1");
    if (!reservation || !cap || !run) throw new Error("missing rows");
    reservation.status = "EXPIRED";
    cap.reservedMicroUsd = 0;
    run.reservedMicroUsd = 7;
    const late = applySettle(
      db,
      {
        reservationId: reserved.reservationId,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        actualMicroUsd: 25,
        outcome: "COMPLETED",
      },
      config,
    );
    expect(late.ok).toBe(true);
    expect(cap.spentMicroUsd).toBe(25);
    expect(cap.reservedMicroUsd).toBe(0);
    expect(run.spentMicroUsd).toBe(25);
    expect(run.reservedMicroUsd).toBe(7);
  });

  it("keys the ledger by the reservation period across a UTC month boundary", () => {
    const db = createMemoryDb();
    const config = engine(new Date("2026-12-31T23:00:00.000Z"));
    const reserved = applyReserve(db, request({ estMicroUsd: 20 }), config);
    if (!reserved.ok) throw new Error("reserve failed");
    config.now = new Date("2027-01-01T01:00:00.000Z");
    applySettle(
      db,
      {
        reservationId: reserved.reservationId,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        actualMicroUsd: 9,
        outcome: "COMPLETED",
      },
      config,
    );
    expect(db.ledger[0]?.pk).toBe(ledgerPk("acme", "2026-12"));
    expect(sumLedger(db, "acme", "2026-12")).toBe(9);
    expect(db.caps.get(capMapKey("acme", "2026-12"))?.spentMicroUsd).toBe(9);
    expect(db.caps.has(capMapKey("acme", "2027-01"))).toBe(false);
  });

  it("lets a monthly cap failure dominate a run failure and keeps run denies silent", () => {
    const db = createMemoryDb();
    const now = new Date("2026-12-17T00:00:00.000Z");
    const noFallback: RateCard = {
      flagship: {
        inputMicroUsdPer1M: 1_000_000,
        outputMicroUsdPer1M: 0,
        cacheReadMicroUsdPer1M: 0,
        cacheWriteMicroUsdPer1M: 0,
        reasoningMicroUsdPer1M: 0,
      },
    };
    const both = applyReserve(
      db,
      request({ estMicroUsd: 100, runId: "run-1", runHardCapMicroUsd: 10 }),
      engine(now, { defaultHardCapMicroUsd: 10, rateCard: noFallback }),
    );
    expect(both.ok).toBe(false);
    if (both.ok) return;
    expect(both.error).toBe("BUDGET_EXCEEDED");

    const runOnly = applyReserve(
      createMemoryDb(),
      request({ estMicroUsd: 100, runId: "run-1", runHardCapMicroUsd: 10 }),
      engine(now),
    );
    expect(runOnly.ok).toBe(false);
    if (runOnly.ok) return;
    expect(runOnly.error).toBe("RUN_BUDGET_EXCEEDED");
    expect(runOnly.events).toEqual([]);
  });

  it("retries when a reclaim race released budget and ignores a missing reservation", () => {
    expect(shouldRetryAfterReclaim(0, 1)).toBe(true);
    expect(shouldRetryAfterReclaim(1, 0)).toBe(true);
    expect(shouldRetryAfterReclaim(0, 0)).toBe(false);
    const db = createMemoryDb();
    expect(reclaimReservation(db, "res_missing", 0, new Date(0).toISOString())).toBe("raced");
  });

  it("emits one soft-warn and cooldown-gates BudgetBreached", () => {
    const db = createMemoryDb();
    const config = engine(new Date("2026-12-17T00:00:00.000Z"), { defaultHardCapMicroUsd: 100 });
    const first = applyReserve(db, request({ estMicroUsd: 80 }), config);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.events.map((event) => event.detailType)).toEqual(["BudgetThresholdReached"]);
    const second = applyReserve(db, request({ estMicroUsd: 10 }), config);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.events).toEqual([]);

    const denyDb = createMemoryDb();
    applyReserve(denyDb, request({ estMicroUsd: 100 }), config);
    const breach = applyReserve(denyDb, request({ estMicroUsd: 1 }), config);
    expect(breach.ok).toBe(false);
    if (breach.ok) return;
    expect(breach.events.map((event) => event.detailType)).toEqual(["BudgetBreached"]);
    const quiet = applyReserve(denyDb, request({ estMicroUsd: 1 }), config);
    expect(quiet.ok).toBe(false);
    if (quiet.ok) return;
    expect(quiet.events).toEqual([]);
    config.now = new Date(config.now.getTime() + 301_000);
    const again = applyReserve(denyDb, request({ estMicroUsd: 1 }), config);
    expect(again.ok).toBe(false);
    if (again.ok) return;
    expect(again.events.map((event) => event.detailType)).toEqual(["BudgetBreached"]);
  });

  it("returns 409 for a terminal idempotent reuse", () => {
    const db = createMemoryDb();
    const config = engine(new Date("2026-12-17T00:00:00.000Z"));
    const reserved = applyReserve(db, request({ estMicroUsd: 10, idempotencyKey: "same" }), config);
    if (!reserved.ok) throw new Error("reserve failed");
    applySettle(
      db,
      {
        reservationId: reserved.reservationId,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        outcome: "COMPLETED",
        actualMicroUsd: 1,
      },
      config,
    );
    const retry = applyReserve(db, request({ estMicroUsd: 10, idempotencyKey: "same" }), config);
    expect(retry.ok).toBe(false);
    if (retry.ok) return;
    expect(retry.error).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("prices a regional Bedrock id from the unprefixed card key and keeps the requested model", () => {
    const db = createMemoryDb();
    const now = new Date("2026-12-17T00:00:00.000Z");
    const reserved = applyReserve(db, request({ model: "us.flagship" }), engine(now));
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    expect(reserved.approvedModel).toBe("us.flagship");
    expect(reserved.estMicroUsd).toBe(100);

    const settled = applySettle(
      db,
      {
        reservationId: reserved.reservationId,
        inputTokens: 100,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        outcome: "COMPLETED",
      },
      engine(now),
    );
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.receipt.actualMicroUsd).toBe(100);

    const unknown = applyReserve(db, request({ model: "jp.flagship" }), engine(now));
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.error).toBe("UNKNOWN_MODEL");
  });
});
