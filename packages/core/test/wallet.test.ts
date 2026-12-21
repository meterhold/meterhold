import { describe, expect, it } from "vitest";
import { ReserveRequestSchema } from "../src/domain/schemas.js";
import { applyReserve, applySettle, createMemoryDb, readStatus, type EngineConfig } from "../src/domain/state-machine.js";
import { RATE_CARD_AS_OF, lookupRate, scaleLongContext } from "../src/domain/rate-card.js";
import { estimateMicroUsd } from "../src/domain/estimator.js";
import type { RateCard } from "../src/domain/types.js";

const card: RateCard = {
  flagship: {
    inputMicroUsdPer1M: 1_000_000,
    outputMicroUsdPer1M: 2_000_000,
    cacheReadMicroUsdPer1M: 100_000,
    cacheWriteMicroUsdPer1M: 1_250_000,
    reasoningMicroUsdPer1M: 2_000_000,
    fallbackModel: "cheap",
    longContextThresholdTokens: 200_000,
    longContextInputMultiplierBps: 20_000,
  },
  cheap: {
    inputMicroUsdPer1M: 100_000,
    outputMicroUsdPer1M: 200_000,
    cacheReadMicroUsdPer1M: 10_000,
    cacheWriteMicroUsdPer1M: 125_000,
    reasoningMicroUsdPer1M: 200_000,
  },
};

function config(): EngineConfig {
  return {
    now: new Date("2026-12-18T00:00:00.000Z"),
    defaultHardCapMicroUsd: 1_000_000,
    rateCard: card,
    breachAlertCooldownSeconds: 300,
    softWarnPct: 80,
    newReservationId: () => "res_wallet",
  };
}

describe("v0.3 wallet primitives", () => {
  it("dates the default rate card and strips a Bedrock regional prefix", () => {
    expect(RATE_CARD_AS_OF).toBe("2026-12-21");
    expect(lookupRate(card, "us.flagship")?.inputMicroUsdPer1M).toBe(1_000_000);
  });

  it("doubles the input rate after the long-context threshold", () => {
    const scaled = scaleLongContext(card.flagship!, 200_001);
    const plain = estimateMicroUsd(
      { input: 200_001, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      card.flagship!,
    );
    const stepped = estimateMicroUsd(
      { input: 200_001, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      scaled,
    );
    expect(stepped).toBeGreaterThan(plain);
  });

  it("reserves an action hold and a root-run envelope", () => {
    const db = createMemoryDb();
    const action = ReserveRequestSchema.parse({
      tenantId: "acme",
      kind: "action",
      actionName: "exa.search",
      estMicroUsd: 15_000,
      runId: "child",
      runHardCapMicroUsd: 100_000,
      rootRunId: "root",
      maxRootRunMicroUsd: 20_000,
    });
    const first = applyReserve(db, action, config());
    expect(first.ok).toBe(true);
    const second = applyReserve(
      db,
      { ...action, idempotencyKey: "again" },
      { ...config(), newReservationId: () => "res_wallet_2" },
    );
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error).toBe("RUN_BUDGET_EXCEEDED");
    expect(second.body.scope).toBe("root_run");
  });

  it("records preventedMicroUsd when a downgrade settles", () => {
    const db = createMemoryDb();
    const reserved = applyReserve(
      db,
      ReserveRequestSchema.parse({
        tenantId: "acme",
        model: "flagship",
        maxOutputTokens: 0,
        estimatedInputTokens: 1_000_000,
        estMicroUsd: 2_000_000,
      }),
      { ...config(), defaultHardCapMicroUsd: 500_000 },
    );
    expect(reserved.ok).toBe(true);
    if (!reserved.ok) return;
    expect(reserved.downgraded).toBe(true);
    const settled = applySettle(
      db,
      {
        reservationId: reserved.reservationId,
        inputTokens: 1_000_000,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        outcome: "COMPLETED",
      },
      config(),
    );
    expect(settled.ok).toBe(true);
    if (!settled.ok) return;
    expect(settled.receipt.preventedMicroUsd).toBeGreaterThan(0);
    const status = readStatus(db, "acme", "2026-12");
    expect(status.ok).toBe(true);
    if (!status.ok) return;
    expect(status.body.preventedMicroUsd).toBe(settled.receipt.preventedMicroUsd);
  });
});
