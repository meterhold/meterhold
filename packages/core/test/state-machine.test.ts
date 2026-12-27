import { describe, expect, it } from "vitest";
import { DEFAULT_RATE_CARD } from "../src/domain/rate-card.js";
import { ReserveRequestSchema, type ReserveRequest } from "../src/domain/schemas.js";
import {
  InMemoryBudgetRepository,
  applyReserve,
  applySettle,
  capMapKey,
  claimSoftWarn,
  costBucketAttr,
  createMemoryDb,
  ledgerPk,
  readStatus,
  reclaimExpired,
  reclaimReservation,
  runMapKey,
  shouldRetryAfterReclaim,
  sumLedger,
  type EngineConfig,
} from "../src/index.js";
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

  it("returns 400 UNKNOWN_MODEL for model: constructor and seeds default cap for tenantId: constructor", () => {
    const db = createMemoryDb();
    const now = new Date("2026-12-17T00:00:00.000Z");
    const cfg = engine(now, {
      defaultHardCapMicroUsd: 750,
      tenantCaps: { acme: { hardCapMicroUsd: 1_000, fallbackModel: "cheap" } },
    });

    const badModel = applyReserve(db, request({ model: "constructor" }), cfg);
    expect(badModel.ok).toBe(false);
    if (!badModel.ok) {
      expect(badModel.httpStatus).toBe(400);
      expect(badModel.error).toBe("UNKNOWN_MODEL");
    }

    const protoTenant = applyReserve(db, request({ tenantId: "constructor" }), cfg);
    expect(protoTenant.ok).toBe(true);
    expect(db.caps.get(capMapKey("constructor", "2026-12"))).toMatchObject({
      tenantId: "constructor",
      hardCapMicroUsd: 750,
      reservedMicroUsd: 100,
      headroomMicroUsd: 650,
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

  it("scales reserve, settle, and fallback savings identically when input + cacheRead exceeds 200k tokens", () => {
    const db = createMemoryDb();
    const now = new Date("2026-12-21T00:00:00.000Z");
    const cfg = engine(now, { defaultHardCapMicroUsd: 5_000_000, rateCard: DEFAULT_RATE_CARD });
    const reserved = applyReserve(
      db,
      ReserveRequestSchema.parse({
        tenantId: "acme",
        model: "claude-sonnet-4-5",
        estimatedInputTokens: 30_000,
        cacheReadTokens: 180_000,
        maxOutputTokens: 1_000,
      }),
      cfg,
    );
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    expect(reserved.downgraded).toBe(false);
    expect(reserved.tenantStatus).toBe("ACTIVE");
    expect(reserved.estMicroUsd).toBe(310_500);

    const settled = applySettle(
      db,
      {
        reservationId: reserved.reservationId,
        inputTokens: 30_000,
        cacheReadTokens: 180_000,
        cacheWriteTokens: 0,
        outputTokens: 1_000,
        reasoningTokens: 0,
        outcome: "COMPLETED",
      },
      cfg,
    );
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.receipt.actualMicroUsd).toBe(reserved.estMicroUsd);

    const tightDb = createMemoryDb();
    const tightCfg = engine(now, { defaultHardCapMicroUsd: 100_000, rateCard: DEFAULT_RATE_CARD });
    const downgraded = applyReserve(
      tightDb,
      ReserveRequestSchema.parse({
        tenantId: "acme",
        model: "claude-sonnet-4-5",
        estimatedInputTokens: 30_000,
        cacheReadTokens: 180_000,
        maxOutputTokens: 1_000,
      }),
      tightCfg,
    );
    expect(downgraded.ok).toBe(true);
    if (!downgraded.ok) return;
    expect(downgraded.downgraded).toBe(true);
    expect(downgraded.approvedModel).toBe("claude-haiku-4-5");
    expect(downgraded.estMicroUsd).toBe(53_000);

    const downgradedSettled = applySettle(
      tightDb,
      {
        reservationId: downgraded.reservationId,
        inputTokens: 30_000,
        cacheReadTokens: 180_000,
        cacheWriteTokens: 0,
        outputTokens: 1_000,
        reasoningTokens: 0,
        outcome: "COMPLETED",
      },
      tightCfg,
    );
    expect(downgradedSettled.ok).toBe(true);
    if (!downgradedSettled.ok) return;
    expect(downgradedSettled.receipt.fallbackSavingsMicroUsd).toBe(257_500);
  });

  it("downgrades flagship models on THROTTLED caps while admitting terminal fast models and action holds", () => {
    const db = createMemoryDb();
    const now = new Date("2026-12-21T00:00:00.000Z");
    const period = "2026-12";
    const cfg = engine(now, { defaultHardCapMicroUsd: 1_000_000, rateCard: DEFAULT_RATE_CARD });

    db.caps.set(capMapKey("acme", period), {
      tenantId: "acme",
      period,
      hardCapMicroUsd: 1_000_000,
      spentMicroUsd: 0,
      reservedMicroUsd: 0,
      headroomMicroUsd: 1_000_000,
      status: "THROTTLED",
      softWarnPct: 80,
      updatedAt: now.toISOString(),
    });

    const sonnet = applyReserve(
      db,
      ReserveRequestSchema.parse({
        tenantId: "acme",
        model: "claude-sonnet-4-5",
        estimatedInputTokens: 1_000,
        maxOutputTokens: 500,
      }),
      cfg,
    );
    expect(sonnet.ok).toBe(true);
    if (!sonnet.ok) return;
    expect(sonnet.downgraded).toBe(true);
    expect(sonnet.approvedModel).toBe("claude-haiku-4-5");
    expect(sonnet.tenantStatus).toBe("THROTTLED");

    const haiku = applyReserve(
      db,
      ReserveRequestSchema.parse({
        tenantId: "acme",
        model: "claude-haiku-4-5",
        estimatedInputTokens: 1_000,
        maxOutputTokens: 500,
        idempotencyKey: "haiku-hold",
      }),
      cfg,
    );
    expect(haiku.ok).toBe(true);
    if (!haiku.ok) return;
    expect(haiku.downgraded).toBe(false);
    expect(haiku.approvedModel).toBe("claude-haiku-4-5");
    expect(haiku.tenantStatus).toBe("THROTTLED");

    const cap = db.caps.get(capMapKey("acme", period))!;
    cap.fallbackModel = "claude-haiku-4-5";

    const action = applyReserve(
      db,
      ReserveRequestSchema.parse({
        tenantId: "acme",
        kind: "action",
        actionName: "exa.search",
        estMicroUsd: 15_000,
      }),
      cfg,
    );
    expect(action.ok).toBe(true);
    if (!action.ok) return;
    expect(action.downgraded).toBe(false);
    expect(action.approvedModel).toBe("action:exa.search");
    expect(action.estMicroUsd).toBe(15_000);
    expect(action.tenantStatus).toBe("THROTTLED");

    const overBudgetThrottled = applyReserve(
      db,
      ReserveRequestSchema.parse({
        tenantId: "acme",
        kind: "action",
        actionName: "exa.search",
        estMicroUsd: 2_000_000,
      }),
      cfg,
    );
    expect(overBudgetThrottled.ok).toBe(false);
    if (overBudgetThrottled.ok) return;
    expect(overBudgetThrottled.error).toBe("BUDGET_EXCEEDED");

    const idempotentWhileThrottled = applyReserve(
      db,
      ReserveRequestSchema.parse({
        tenantId: "acme",
        model: "claude-haiku-4-5",
        estimatedInputTokens: 1_000,
        maxOutputTokens: 500,
        idempotencyKey: "haiku-hold",
      }),
      cfg,
    );
    expect(idempotentWhileThrottled.ok).toBe(true);
    if (!idempotentWhileThrottled.ok) return;
    expect(idempotentWhileThrottled.idempotent).toBe(true);
    expect(idempotentWhileThrottled.tenantStatus).toBe("THROTTLED");

    const currentCap = db.caps.get(capMapKey("acme", period))!;
    currentCap.status = "FROZEN";
    const idempotentWhileFrozen = applyReserve(
      db,
      ReserveRequestSchema.parse({
        tenantId: "acme",
        model: "claude-haiku-4-5",
        estimatedInputTokens: 1_000,
        maxOutputTokens: 500,
        idempotencyKey: "haiku-hold",
      }),
      cfg,
    );
    expect(idempotentWhileFrozen.ok).toBe(true);
    if (!idempotentWhileFrozen.ok) return;
    expect(idempotentWhileFrozen.idempotent).toBe(true);
    expect(idempotentWhileFrozen.tenantStatus).toBeUndefined();

    const frozenHaiku = applyReserve(
      db,
      ReserveRequestSchema.parse({
        tenantId: "acme",
        model: "claude-haiku-4-5",
        estimatedInputTokens: 1_000,
        maxOutputTokens: 500,
      }),
      cfg,
    );
    expect(frozenHaiku.ok).toBe(false);
    if (frozenHaiku.ok) return;
    expect(frozenHaiku.error).toBe("TENANT_FROZEN");

    const frozenAction = applyReserve(
      db,
      ReserveRequestSchema.parse({
        tenantId: "acme",
        kind: "action",
        actionName: "exa.search",
        estMicroUsd: 15_000,
      }),
      cfg,
    );
    expect(frozenAction.ok).toBe(false);
    if (frozenAction.ok) return;
    expect(frozenAction.error).toBe("TENANT_FROZEN");
  });

  it("reconciles GAAP costCategory spend buckets 100% with spentMicroUsd and skips 0-spend or cancelled buckets", () => {
    expect(costBucketAttr("COGS")).toBe("cogsSpentMicroUsd");
    expect(costBucketAttr("R_AND_D")).toBe("rndSpentMicroUsd");
    expect(costBucketAttr("EVAL")).toBe("evalSpentMicroUsd");
    expect(costBucketAttr(undefined)).toBe("unclassifiedSpentMicroUsd");

    const db = createMemoryDb();
    const now = new Date("2026-12-21T00:00:00.000Z");
    const cfg = engine(now);

    const cogsRes = applyReserve(db, ReserveRequestSchema.parse({
      tenantId: "acme",
      model: "flagship",
      estimatedInputTokens: 200,
      maxOutputTokens: 0,
      costCategory: "COGS",
    }), cfg);
    const rndRes = applyReserve(db, ReserveRequestSchema.parse({
      tenantId: "acme",
      model: "flagship",
      estimatedInputTokens: 200,
      maxOutputTokens: 0,
      costCategory: "R_AND_D",
    }), cfg);
    const unclassifiedRes = applyReserve(db, ReserveRequestSchema.parse({
      tenantId: "acme",
      model: "flagship",
      estimatedInputTokens: 200,
      maxOutputTokens: 0,
    }), cfg);
    const evalZeroRes = applyReserve(db, ReserveRequestSchema.parse({
      tenantId: "acme",
      model: "flagship",
      estimatedInputTokens: 200,
      maxOutputTokens: 0,
      costCategory: "EVAL",
    }), cfg);
    const evalCancelRes = applyReserve(db, ReserveRequestSchema.parse({
      tenantId: "acme",
      model: "flagship",
      estimatedInputTokens: 200,
      maxOutputTokens: 0,
      costCategory: "EVAL",
    }), cfg);
    if (!cogsRes.ok || !rndRes.ok || !unclassifiedRes.ok || !evalZeroRes.ok || !evalCancelRes.ok) {
      throw new Error("expected reserves to pass");
    }

    const zeroTokens = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    };
    const s1 = applySettle(db, { ...zeroTokens, reservationId: cogsRes.reservationId, actualMicroUsd: 120, outcome: "COMPLETED" }, cfg);
    const s2 = applySettle(db, { ...zeroTokens, reservationId: rndRes.reservationId, actualMicroUsd: 80, outcome: "COMPLETED" }, cfg);
    const s3 = applySettle(db, { ...zeroTokens, reservationId: unclassifiedRes.reservationId, actualMicroUsd: 50, outcome: "COMPLETED" }, cfg);
    const s4 = applySettle(db, { ...zeroTokens, reservationId: evalZeroRes.reservationId, actualMicroUsd: 0, outcome: "COMPLETED" }, cfg);
    const s5 = applySettle(db, { ...zeroTokens, reservationId: evalCancelRes.reservationId, actualMicroUsd: 99, outcome: "CANCELLED" }, cfg);
    expect(s1.ok && s2.ok && s3.ok && s4.ok && s5.ok).toBe(true);
    if (s1.ok) expect(s1.receipt.costCategory).toBe("COGS");
    if (s2.ok) expect(s2.receipt.costCategory).toBe("R_AND_D");
    if (s3.ok) expect(s3.receipt.costCategory).toBeUndefined();

    const status = readStatus(db, "acme", "2026-12");
    expect(status.ok).toBe(true);
    if (!status.ok) return;
    expect(status.body.cogsSpentMicroUsd).toBe(120);
    expect(status.body.rndSpentMicroUsd).toBe(80);
    expect(status.body.evalSpentMicroUsd).toBeUndefined();
    expect(status.body.unclassifiedSpentMicroUsd).toBe(50);
    expect(
      (status.body.cogsSpentMicroUsd ?? 0) +
        (status.body.rndSpentMicroUsd ?? 0) +
        (status.body.unclassifiedSpentMicroUsd ?? 0),
    ).toBe(status.body.spentMicroUsd);
    expect(status.body.spentMicroUsd).toBe(250);
  });

  it("honors custom 60s reservation leaseTtlSeconds, tags late EXPIRED settlements with settledAfterExpiry, bounds receiptSummary on ledger, and replays idempotently", () => {
    const db = createMemoryDb();
    const t0 = new Date("2026-12-21T00:00:00.000Z");
    const cfg = engine(t0);

    const reserved = applyReserve(
      db,
      ReserveRequestSchema.parse({
        tenantId: "acme",
        model: "flagship",
        estimatedInputTokens: 100,
        maxOutputTokens: 0,
        costCategory: "COGS",
        leaseTtlSeconds: 60,
      }),
      cfg,
    );
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    expect(reserved.expiresAt).toBe("2026-12-21T00:01:00.000Z");

    const t1 = new Date("2026-12-21T00:01:01.000Z");
    const reclaimed = reclaimExpired(
      db,
      "acme",
      "2026-12",
      Math.floor(t1.getTime() / 1000),
      t1.toISOString(),
    );
    expect(reclaimed.reclaimedCount).toBe(1);
    expect(db.reservations.get(reserved.reservationId)?.status).toBe("EXPIRED");

    cfg.now = t1;
    const hugeSummary = "x".repeat(5_000);
    const settled = applySettle(
      db,
      {
        reservationId: reserved.reservationId,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        actualMicroUsd: 85,
        outcome: "COMPLETED",
        receiptSummary: hugeSummary,
      },
      cfg,
    );
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.idempotent).toBe(false);
    expect(settled.receipt.settledAfterExpiry).toBe(true);
    expect(settled.receipt.costCategory).toBe("COGS");
    expect(settled.receipt.actualMicroUsd).toBe(85);

    const ledgerRow = db.ledger[0];
    expect(ledgerRow).toBeDefined();
    expect(ledgerRow?.settledAfterExpiry).toBe(true);
    expect(ledgerRow?.costCategory).toBe("COGS");
    expect(ledgerRow?.receiptSummary?.startsWith("sha256:")).toBe(true);
    expect(new TextEncoder().encode(ledgerRow?.receiptSummary ?? "").byteLength).toBeLessThanOrEqual(
      4_096,
    );
    expect(db.reservations.get(reserved.reservationId)?.receiptSummary).toBe(
      ledgerRow?.receiptSummary,
    );
    expect(db.reservations.get(reserved.reservationId)?.settledAfterExpiry).toBe(true);

    const status = readStatus(db, "acme", "2026-12");
    expect(status.ok && status.body.spentMicroUsd).toBe(85);
    expect(status.ok && status.body.cogsSpentMicroUsd).toBe(85);

    const retry = applySettle(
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
      cfg,
    );
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.idempotent).toBe(true);
    expect(retry.receipt).toEqual(settled.receipt);
    expect(db.ledger).toHaveLength(1);
  });

  it("settles OPEN overage (actualMicroUsd > estMicroUsd) without settledAfterExpiry and reconciles spend", () => {
    const db = createMemoryDb();
    const now = new Date("2026-12-21T00:00:00.000Z");
    const cfg = engine(now, { defaultHardCapMicroUsd: 150 });

    const reserved = applyReserve(
      db,
      ReserveRequestSchema.parse({
        tenantId: "acme",
        model: "flagship",
        estimatedInputTokens: 100,
        maxOutputTokens: 0,
        estMicroUsd: 100,
        costCategory: "EVAL",
      }),
      cfg,
    );
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;

    const settled = applySettle(
      db,
      {
        reservationId: reserved.reservationId,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        actualMicroUsd: 180,
        outcome: "COMPLETED",
        receiptSummary: "overage-audit",
      },
      cfg,
    );
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.receipt.actualMicroUsd).toBe(180);
    expect(settled.receipt.costCategory).toBe("EVAL");
    expect(settled.receipt.settledAfterExpiry).toBeUndefined();
    expect(db.ledger[0]?.settledAfterExpiry).toBeUndefined();
    expect(db.ledger[0]?.receiptSummary).toBe("overage-audit");
    expect(db.reservations.get(reserved.reservationId)?.receiptSummary).toBe("overage-audit");

    const status = readStatus(db, "acme", "2026-12");
    expect(status.ok).toBe(true);
    if (!status.ok) return;
    expect(status.body.spentMicroUsd).toBe(180);
    expect(status.body.reservedMicroUsd).toBe(0);
    expect(status.body.remainingMicroUsd).toBe(-30);
    expect(status.body.evalSpentMicroUsd).toBe(180);
  });

  it("reclaims expired rootRunId hold before denying RUN_BUDGET_EXCEEDED", () => {
    const db = createMemoryDb();
    const t0 = new Date("2026-12-21T00:00:00.000Z");
    const cfg = engine(t0, { defaultHardCapMicroUsd: 5_000_000 });

    const first = applyReserve(
      db,
      request({
        estMicroUsd: 1_000_000,
        runId: "child-1",
        runHardCapMicroUsd: 1_000_000,
        rootRunId: "root-1",
        maxRootRunMicroUsd: 1_000_000,
        reservationLeaseTtlSeconds: 30,
      }),
      cfg,
    );
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    cfg.now = new Date(t0.getTime() + 31_000);
    const second = applyReserve(
      db,
      request({
        estMicroUsd: 1_000_000,
        runId: "child-2",
        runHardCapMicroUsd: 1_000_000,
        rootRunId: "root-1",
        maxRootRunMicroUsd: 1_000_000,
      }),
      cfg,
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.httpStatus).toBe(200);
    expect(db.reservations.get(first.reservationId)?.status).toBe("EXPIRED");
    expect(db.runs.get(runMapKey("acme", "child-1"))?.reservedMicroUsd).toBe(0);
    expect(db.runs.get(runMapKey("acme", "child-2"))?.reservedMicroUsd).toBe(1_000_000);
    expect(db.runs.get(runMapKey("acme", "root-1"))?.reservedMicroUsd).toBe(1_000_000);

    // Also verify single runId expiry reclaim before RUN_BUDGET_EXCEEDED
    const runDb = createMemoryDb();
    const runCfg = engine(t0, { defaultHardCapMicroUsd: 5_000_000 });
    const runHold1 = applyReserve(
      runDb,
      request({
        estMicroUsd: 1_000_000,
        runId: "solo-1",
        runHardCapMicroUsd: 1_000_000,
        reservationLeaseTtlSeconds: 30,
      }),
      runCfg,
    );
    expect(runHold1.ok).toBe(true);
    runCfg.now = new Date(t0.getTime() + 31_000);
    const runHold2 = applyReserve(
      runDb,
      request({
        estMicroUsd: 1_000_000,
        runId: "solo-1",
        runHardCapMicroUsd: 1_000_000,
      }),
      runCfg,
    );
    expect(runHold2.ok).toBe(true);
    expect(runDb.runs.get(runMapKey("acme", "solo-1"))?.reservedMicroUsd).toBe(1_000_000);
  });

  it("autoThrottleOnSoftWarn transitions ACTIVE -> THROTTLED on soft-warn crossing and never un-freezes FROZEN", async () => {
    const now = new Date("2026-12-21T00:00:00.000Z");

    // 1. With autoThrottleOnSoftWarn: true, crossing 80% transitions ACTIVE -> THROTTLED immediately
    const throttledRepo = new InMemoryBudgetRepository({
      clock: { now: () => now },
      defaultHardCapMicroUsd: 1_000_000,
      rateCard: card,
      softWarnPct: 80,
      autoThrottleOnSoftWarn: true,
    });

    const crossed = await throttledRepo.reserve({
      tenantId: "acme",
      model: "flagship",
      estimatedInputTokens: 800_000,
      maxOutputTokens: 0,
    });
    expect(crossed.ok).toBe(true);
    if (!crossed.ok) return;
    expect(crossed.tenantStatus).toBe("THROTTLED");
    expect(crossed.events.map((e) => e.detailType)).toEqual(["BudgetThresholdReached"]);

    const statusAfterCross = await throttledRepo.getStatus("acme", "2026-12");
    expect(statusAfterCross.ok && statusAfterCross.body.status).toBe("THROTTLED");

    // Next reserve on flagship is downgraded to fallbackModel ("cheap")
    const nextReserve = await throttledRepo.reserve({
      tenantId: "acme",
      model: "flagship",
      estimatedInputTokens: 10_000,
      maxOutputTokens: 0,
    });
    expect(nextReserve.ok).toBe(true);
    if (!nextReserve.ok) return;
    expect(nextReserve.downgraded).toBe(true);
    expect(nextReserve.approvedModel).toBe("cheap");
    expect(nextReserve.tenantStatus).toBe("THROTTLED");

    // 2. With default autoThrottleOnSoftWarn: false, status stays ACTIVE
    const defaultRepo = new InMemoryBudgetRepository({
      clock: { now: () => now },
      defaultHardCapMicroUsd: 1_000_000,
      rateCard: card,
      softWarnPct: 80,
    });
    const defaultCrossed = await defaultRepo.reserve({
      tenantId: "acme",
      model: "flagship",
      estimatedInputTokens: 800_000,
      maxOutputTokens: 0,
    });
    expect(defaultCrossed.ok).toBe(true);
    if (!defaultCrossed.ok) return;
    expect(defaultCrossed.tenantStatus).toBe("ACTIVE");
    expect(defaultCrossed.events.map((e) => e.detailType)).toEqual(["BudgetThresholdReached"]);

    const defaultNext = await defaultRepo.reserve({
      tenantId: "acme",
      model: "flagship",
      estimatedInputTokens: 10_000,
      maxOutputTokens: 0,
    });
    expect(defaultNext.ok).toBe(true);
    if (!defaultNext.ok) return;
    expect(defaultNext.downgraded).toBe(false);
    expect(defaultNext.approvedModel).toBe("flagship");
    expect(defaultNext.tenantStatus).toBe("ACTIVE");

    // 3. Manually setting a cap to FROZEN prevents claimSoftWarn / reserve from ever flipping it to THROTTLED
    const frozenDb = createMemoryDb();
    frozenDb.caps.set(capMapKey("acme", "2026-12"), {
      tenantId: "acme",
      period: "2026-12",
      hardCapMicroUsd: 1_000_000,
      spentMicroUsd: 850_000,
      reservedMicroUsd: 0,
      headroomMicroUsd: 150_000,
      status: "FROZEN",
      softWarnPct: 80,
      updatedAt: now.toISOString(),
    });
    const frozenCap = frozenDb.caps.get(capMapKey("acme", "2026-12"))!;
    expect(claimSoftWarn(frozenCap, Math.floor(now.getTime() / 1000))).toBe(true);
    expect(frozenCap.status).toBe("FROZEN");

    delete frozenCap.lastWarnAlertEpoch;
    const deniedFrozen = applyReserve(
      frozenDb,
      request({ model: "cheap", estimatedInputTokens: 1_000 }),
      engine(now, { autoThrottleOnSoftWarn: true }),
    );
    expect(deniedFrozen.ok).toBe(false);
    if (!deniedFrozen.ok) {
      expect(deniedFrozen.error).toBe("TENANT_FROZEN");
    }
    expect(frozenDb.caps.get(capMapKey("acme", "2026-12"))?.status).toBe("FROZEN");
  });
});
