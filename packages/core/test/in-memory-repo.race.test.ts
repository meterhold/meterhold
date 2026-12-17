import { describe, expect, it } from "vitest";
import { requestFingerprint } from "../src/domain/fingerprint.js";
import { InMemoryBudgetRepository } from "../src/memory/in-memory-budget-repo.js";
import { capMapKey, runMapKey, sumLedger } from "../src/domain/state-machine.js";
import type { RateCard } from "../src/domain/types.js";

const pair: RateCard = {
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

function repo(options: ConstructorParameters<typeof InMemoryBudgetRepository>[0] = {}) {
  const clock = { current: new Date("2026-12-17T00:00:00.000Z") };
  let sequence = 0;
  const repository = new InMemoryBudgetRepository({
    defaultHardCapMicroUsd: 50_000_000,
    rateCard: pair,
    clock: { now: () => clock.current },
    ids: {
      newReservationId: () => {
        sequence += 1;
        return `res_mem_${sequence}`;
      },
    },
    ...options,
  });
  return { repository, clock };
}

describe("InMemoryBudgetRepository", () => {
  it("never over-commits a cap under concurrent reserves", async () => {
    const flat: RateCard = {
      flagship: {
        inputMicroUsdPer1M: 1,
        outputMicroUsdPer1M: 1,
        cacheReadMicroUsdPer1M: 1,
        cacheWriteMicroUsdPer1M: 1,
        reasoningMicroUsdPer1M: 1,
      },
    };
    const { repository } = repo({ defaultHardCapMicroUsd: 1_000, rateCard: flat });
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        repository.reserve({
          tenantId: "acme",
          model: "flagship",
          maxOutputTokens: 0,
          estMicroUsd: 100,
        }),
      ),
    );
    const wins = results.filter((result) => result.ok);
    expect(wins).toHaveLength(10);
    const cap = repository.debugState().caps.get(capMapKey("acme", "2026-12"));
    expect(cap?.reservedMicroUsd).toBe(1_000);
    expect(cap?.spentMicroUsd).toBe(0);
  });

  it("does not double-decrement when a late settle follows reclaim", async () => {
    const { repository, clock } = repo({ defaultHardCapMicroUsd: 1_000 });
    const first = await repository.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estMicroUsd: 1_000,
    });
    if (!first.ok) throw new Error("first reserve failed");
    clock.current = new Date(clock.current.getTime() + 901_000);
    const second = await repository.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estMicroUsd: 1_000,
    });
    expect(second.ok).toBe(true);
    const late = await repository.settle({
      reservationId: first.reservationId,
      actualMicroUsd: 400,
      outcome: "COMPLETED",
    });
    expect(late.ok).toBe(true);
    const cap = repository.debugState().caps.get(capMapKey("acme", "2026-12"));
    expect(cap?.spentMicroUsd).toBe(400);
    expect(cap?.reservedMicroUsd).toBe(1_000);
    expect(sumLedger(repository.debugState(), "acme", "2026-12")).toBe(400);
    expect(repository.debugState().reservations.get(first.reservationId)?.status).toBe("SETTLED");
  });

  it("does not false-trip a $1.50 run when settles release the hold", async () => {
    const { repository } = repo();
    const run = { runId: "agent-1", runHardCapMicroUsd: 1_500_000 };
    for (let turn = 0; turn < 3; turn += 1) {
      const reserved = await repository.reserve({
        tenantId: "acme",
        model: "flagship",
        maxOutputTokens: 0,
        estMicroUsd: 500_000,
        ...run,
      });
      expect(reserved.ok).toBe(true);
      if (!reserved.ok) return;
      const settled = await repository.settle({
        reservationId: reserved.reservationId,
        actualMicroUsd: 100_000,
      });
      expect(settled.ok).toBe(true);
    }
    const fourth = await repository.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estMicroUsd: 500_000,
      ...run,
    });
    expect(fourth.ok).toBe(true);
    const state = repository.debugState().runs.get(runMapKey("acme", "agent-1"));
    expect(state?.hardCapMicroUsd).toBe(1_500_000);
    expect(state?.spentMicroUsd).toBe(300_000);
    expect(state?.reservedMicroUsd).toBe(500_000);
  });

  it("locks the run cap on first write", async () => {
    const { repository } = repo();
    const first = await repository.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estMicroUsd: 10,
      runId: "run-1",
      runHardCapMicroUsd: 1_000_000,
    });
    expect(first.ok).toBe(true);
    const second = await repository.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estMicroUsd: 10,
      runId: "run-1",
      runHardCapMicroUsd: 9_000_000,
    });
    expect(second.ok).toBe(true);
    const stored = repository.debugState().runs.get(runMapKey("acme", "run-1"));
    expect(stored?.hardCapMicroUsd).toBe(1_000_000);
    const tooBig = await repository.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estMicroUsd: 1_000_000,
      runId: "run-1",
      runHardCapMicroUsd: 9_000_000,
    });
    expect(tooBig.ok).toBe(false);
    if (tooBig.ok) return;
    expect(tooBig.error).toBe("RUN_BUDGET_EXCEEDED");
    expect(tooBig.events).toEqual([]);
  });

  it("updates a bounded loop window and denies the third identical step", async () => {
    const { repository } = repo();
    const fingerprint = "ab".repeat(8);
    const first = await repository.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estMicroUsd: 1,
      runId: "run-1",
      runHardCapMicroUsd: 100,
      stepFingerprint: fingerprint,
    });
    expect(first.ok).toBe(true);
    expect(repository.debugState().runs.get(runMapKey("acme", "run-1"))?.recentFingerprints).toEqual([
      fingerprint,
    ]);
    const second = await repository.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estMicroUsd: 1,
      runId: "run-1",
      runHardCapMicroUsd: 100,
      stepFingerprint: fingerprint,
    });
    expect(second.ok).toBe(true);
    const third = await repository.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estMicroUsd: 1,
      runId: "run-1",
      runHardCapMicroUsd: 100,
      stepFingerprint: fingerprint,
    });
    expect(third.ok).toBe(false);
    if (third.ok) return;
    expect(third.error).toBe("LOOP_DETECTED");
    expect(third.body.pattern).toBe("IDENTICAL_RETRY");
    expect(third.events).toEqual([]);
    expect(repository.debugState().runs.get(runMapKey("acme", "run-1"))?.recentFingerprints).toHaveLength(2);
  });

  it("returns 200 for an idempotent retry of a downgraded reservation", async () => {
    const { repository } = repo({ defaultHardCapMicroUsd: 50 });
    const body = {
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 100,
      idempotencyKey: "order-9",
    };
    const first = await repository.reserve(body);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.downgraded).toBe(true);
    expect(first.approvedModel).toBe("cheap");
    expect(first.estMicroUsd).toBe(10);
    const stored = repository.debugState().reservations.get(first.reservationId);
    expect(stored?.requestFingerprint).toBe(
      requestFingerprint({
        tenantId: "acme",
        model: "flagship",
        maxOutputTokens: 0,
        estimatedInputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        maxIdenticalStepRepeats: 3,
      }),
    );
    const retry = await repository.reserve(body);
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.idempotent).toBe(true);
    expect(retry.reservationId).toBe(first.reservationId);
    expect(retry.estMicroUsd).toBe(10);
    const conflict = await repository.reserve({ ...body, maxOutputTokens: 50 });
    expect(conflict.ok).toBe(false);
    if (conflict.ok) return;
    expect(conflict.error).toBe("IDEMPOTENCY_CONFLICT");
  });
});
