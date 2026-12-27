import { describe, expect, it } from "vitest";
import { InMemoryBudgetRepository } from "../src/memory/in-memory-budget-repo.js";
import { dedupeMapKey } from "../src/index.js";
import {
  armInFlight,
  boundReceiptSummary,
  gateActionDedupe,
  syncSettledDedupe,
} from "../src/domain/action-dedupe.js";
import { dedupeKeyFor } from "../src/domain/dedupe-key.js";
import { DEFAULT_RATE_CARD } from "../src/domain/rate-card.js";
import { ReserveRequestSchema, SettleRequestSchema, type ReserveRequest } from "../src/domain/schemas.js";
import {
  applyReserve,
  applySettle,
  createMemoryDb,
  readStatus,
  type EngineConfig,
} from "../src/domain/state-machine.js";
import type { ClockPort } from "../src/ports/clock.js";

const hold = 5_000;

function clockAt(start: Date): { clock: ClockPort; advance: (ms: number) => void } {
  let now = start;
  return {
    clock: { now: () => now },
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
  };
}

function actionBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenantId: "acme",
    kind: "action",
    actionName: "firecrawl.scrape",
    estMicroUsd: hold,
    runId: "run-1",
    runHardCapMicroUsd: 100_000,
    rootRunId: "root-1",
    maxRootRunMicroUsd: 100_000,
    toolVendor: "firecrawl",
    actionId: "scrape-1",
    args: { url: "https://example.com", z: 1, a: { n: 2, m: 1 } },
    idempotency: { mode: "run", leaseTtlSeconds: 90, receiptTtlSeconds: 86_400 },
    ...extra,
  };
}

function repo(clock?: ClockPort): InMemoryBudgetRepository {
  return new InMemoryBudgetRepository({
    defaultHardCapMicroUsd: 100_000,
    ...(clock === undefined ? {} : { clock }),
  });
}

describe("holdAction dedupe", () => {
  it("returns IN_FLIGHT_CONFLICT without a second debit", async () => {
    const budget = repo(clockAt(new Date("2026-12-18T00:00:00.000Z")).clock);
    const first = await budget.reserve(actionBody());
    expect(first.ok).toBe(true);
    const second = await budget.reserve(actionBody());
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.error).toBe("IN_FLIGHT_CONFLICT");
    expect(second.body.decision).toBe("IN_FLIGHT_CONFLICT");
    expect(second.body.retryAfterMs).toBeGreaterThan(0);
    const status = await budget.getStatus("acme", "2026-12");
    expect(status.ok && status.body.reservedMicroUsd).toBe(hold);
  });

  it("replays a committed tool call with zero extra spend", async () => {
    const timed = clockAt(new Date("2026-12-18T00:00:00.000Z"));
    const budget = repo(timed.clock);
    const first = await budget.reserve(actionBody());
    if (!first.ok) throw new Error("expected hold");
    const settled = await budget.settle({
      reservationId: first.reservationId,
      actualMicroUsd: hold,
      outcome: "COMPLETED",
      receiptSummary: "vendor-ok",
    });
    expect(settled.ok).toBe(true);
    const replay = await budget.reserve(actionBody());
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.decision).toBe("DEDUPED_REPLAY");
    expect(replay.chargedMicroUsd).toBe(0);
    expect(replay.preventedMicroUsd).toBe(hold);
    expect(replay.cachedReceipt).toMatchObject({ receiptSummary: "vendor-ok" });
    const status = await budget.getStatus("acme", "2026-12");
    expect(status.ok && status.body.spentMicroUsd).toBe(hold);
    expect(status.ok && status.body.reservedMicroUsd).toBe(0);
    expect(status.ok && status.body.preventedMicroUsd).toBe(hold);
  });

  it("stores a sha256 digest when the receipt exceeds 4096 bytes", () => {
    const summary = "x".repeat(4097);
    const bounded = boundReceiptSummary(summary);
    expect(new TextEncoder().encode(bounded).byteLength).toBeLessThanOrEqual(4096);
    expect(bounded.startsWith("sha256:")).toBe(true);
    expect(bounded).not.toContain("xxx");
  });

  it("releases an expired in-flight lease and allows one fresh hold", async () => {
    const timed = clockAt(new Date("2026-12-18T00:00:00.000Z"));
    const budget = repo(timed.clock);
    const first = await budget.reserve(actionBody());
    expect(first.ok).toBe(true);
    timed.advance(91_000);
    const retry = await budget.reserve(actionBody());
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.decision).not.toBe("DEDUPED_REPLAY");
    const status = await budget.getStatus("acme", "2026-12");
    expect(status.ok && status.body.reservedMicroUsd).toBe(hold);
    expect(status.ok && status.body.spentMicroUsd).toBe(0);
  });

  it("defaults to run dedupe when a tool vendor is set and mode is omitted", async () => {
    const budget = repo(clockAt(new Date("2026-12-18T00:00:00.000Z")).clock);
    const body = actionBody();
    delete body.idempotency;
    const first = await budget.reserve(body);
    const second = await budget.reserve(body);
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(false);
    if (second.ok) return;
    expect(second.body.decision).toBe("IN_FLIGHT_CONFLICT");
  });

  it("leaves v0.3.0 action holds unchanged when no dedupe identity is set", async () => {
    const budget = repo(clockAt(new Date("2026-12-18T00:00:00.000Z")).clock);
    const body = {
      tenantId: "acme",
      kind: "action",
      actionName: "exa.search",
      estMicroUsd: hold,
      runId: "run-1",
      runHardCapMicroUsd: 100_000,
    };
    const first = await budget.reserve(body);
    const second = await budget.reserve(body);
    expect(first.ok && second.ok).toBe(true);
    const status = await budget.getStatus("acme", "2026-12");
    expect(status.ok && status.body.reservedMicroUsd).toBe(hold * 2);
  });

  it("prevents colon-delimiter collisions in dedupeKeyFor", () => {
    expect(
      dedupeKeyFor({
        tenantId: "a:b",
        rootRunId: "c",
        toolName: "t",
        argsSha256: "h",
        mode: "run",
      }),
    ).not.toBe(
      dedupeKeyFor({
        tenantId: "a",
        rootRunId: "b:c",
        toolName: "t",
        argsSha256: "h",
        mode: "run",
      }),
    );
    expect(
      dedupeKeyFor({
        tenantId: "a",
        rootRunId: "b",
        toolVendor: "v:1",
        toolName: "t",
        argsSha256: "h",
        mode: "run",
      }),
    ).not.toBe(
      dedupeKeyFor({
        tenantId: "a",
        rootRunId: "b",
        toolVendor: "v",
        toolName: "1:t",
        argsSha256: "h",
        mode: "run",
      }),
    );
  });

  it("isolates raw dedupeKey by tenantId and prevents late settle of hold #1 from clobbering hold #2", async () => {
    expect(dedupeMapKey("t1", "explicit-shared-dedupe-key")).toBe("t1#explicit-shared-dedupe-key");
    // 1. Direct domain test with identical explicit raw dedupeKey across tenant "t1" and "t2"
    const db = createMemoryDb();
    let seq = 0;
    let now = new Date("2026-12-18T00:00:00.000Z");
    const makeCfg = (): EngineConfig => ({
      defaultHardCapMicroUsd: 100_000,
      rateCard: DEFAULT_RATE_CARD,
      breachAlertCooldownSeconds: 300,
      softWarnPct: 80,
      now,
      newReservationId: () => {
        seq += 1;
        return `res_dedupe_${seq}`;
      },
    });

    const basePrepared = ReserveRequestSchema.parse(actionBody({ tenantId: "t1" }));
    const sharedExplicitKey = "explicit-shared-dedupe-key";
    const t1Prepared: ReserveRequest = {
      ...basePrepared,
      tenantId: "t1",
      dedupeKey: sharedExplicitKey,
      leaseTtlSeconds: 60,
      reservationLeaseTtlSeconds: 60,
    };
    const t2Prepared: ReserveRequest = {
      ...basePrepared,
      tenantId: "t2",
      dedupeKey: sharedExplicitKey,
      leaseTtlSeconds: 60,
      reservationLeaseTtlSeconds: 60,
    };

    const cfg0 = makeCfg();
    expect(gateActionDedupe(db, t1Prepared, cfg0)).toBeUndefined();
    const t1Hold1 = applyReserve(db, t1Prepared, cfg0);
    expect(t1Hold1.ok).toBe(true);
    if (!t1Hold1.ok) return;
    armInFlight(db, t1Prepared, t1Hold1.reservationId, cfg0.now);

    // Tenant "t2" with identical explicit dedupeKey must NOT conflict with "t1"
    expect(gateActionDedupe(db, t2Prepared, cfg0)).toBeUndefined();
    const t2Hold1 = applyReserve(db, t2Prepared, cfg0);
    expect(t2Hold1.ok).toBe(true);
    if (!t2Hold1.ok) return;
    armInFlight(db, t2Prepared, t2Hold1.reservationId, cfg0.now);

    // Settling "t2" must not turn "t1" into a DEDUPED_REPLAY of "t2"'s receipt
    const t2SettleReq = SettleRequestSchema.parse({
      reservationId: t2Hold1.reservationId,
      actualMicroUsd: hold,
      outcome: "COMPLETED",
      receiptSummary: "t2-receipt",
    });
    const t2Settled = applySettle(db, t2SettleReq, cfg0);
    expect(t2Settled.ok).toBe(true);
    if (!t2Settled.ok) return;
    syncSettledDedupe(db, t2SettleReq, t2Settled.receipt, cfg0.now);

    const t1StillInFlight = gateActionDedupe(db, t1Prepared, cfg0);
    expect(t1StillInFlight?.ok).toBe(false);
    if (t1StillInFlight && !t1StillInFlight.ok) {
      expect(t1StillInFlight.error).toBe("IN_FLIGHT_CONFLICT");
    }

    // Advance clock past TTL (61s): "t1" hold #1 expires and "t1" hold #2 acquires the same dedupeKey
    now = new Date(now.getTime() + 61_000);
    const cfg1 = makeCfg();
    expect(gateActionDedupe(db, t1Prepared, cfg1)).toBeUndefined();
    const t1Hold2 = applyReserve(db, t1Prepared, cfg1);
    expect(t1Hold2.ok).toBe(true);
    if (!t1Hold2.ok) return;
    expect(t1Hold2.reservationId).not.toBe(t1Hold1.reservationId);
    armInFlight(db, t1Prepared, t1Hold2.reservationId, cfg1.now);

    // Late settle of hold #1 COMPLETED returns 200 OK (settledAfterExpiry: true), records hold #1 spend,
    // and leaves hold #2's IN_FLIGHT dedupe record intact
    const t1LateSettleReq = SettleRequestSchema.parse({
      reservationId: t1Hold1.reservationId,
      actualMicroUsd: hold,
      outcome: "COMPLETED",
      receiptSummary: "t1-hold1-late",
    });
    const t1LateSettled = applySettle(db, t1LateSettleReq, cfg1);
    expect(t1LateSettled.ok).toBe(true);
    if (!t1LateSettled.ok) return;
    expect(t1LateSettled.httpStatus).toBe(200);
    expect(t1LateSettled.idempotent).toBe(false);
    expect(t1LateSettled.receipt.settledAfterExpiry).toBe(true);
    expect(t1LateSettled.receipt.actualMicroUsd).toBe(hold);
    syncSettledDedupe(db, t1LateSettleReq, t1LateSettled.receipt, cfg1.now);

    const t1Status = readStatus(db, "t1", "2026-12");
    expect(t1Status.ok && t1Status.body.spentMicroUsd).toBe(hold);
    expect(t1Status.ok && t1Status.body.reservedMicroUsd).toBe(hold);

    const thirdCaller = gateActionDedupe(db, t1Prepared, cfg1);
    expect(thirdCaller).toBeDefined();
    expect(thirdCaller?.ok).toBe(false);
    if (thirdCaller && !thirdCaller.ok) {
      expect(thirdCaller.httpStatus).toBe(409);
      expect(thirdCaller.error).toBe("IN_FLIGHT_CONFLICT");
    }

    // 2. End-to-end verification through InMemoryBudgetRepository
    const timed = clockAt(new Date("2026-12-18T00:00:00.000Z"));
    const budget = repo(timed.clock);
    const repoHold1 = await budget.reserve(
      actionBody({
        tenantId: "t1",
        leaseTtlSeconds: 60,
        idempotency: { mode: "run", leaseTtlSeconds: 60, receiptTtlSeconds: 86_400 },
      }),
    );
    expect(repoHold1.ok).toBe(true);
    if (!repoHold1.ok) return;

    timed.advance(61_000);
    const repoHold2 = await budget.reserve(
      actionBody({
        tenantId: "t1",
        leaseTtlSeconds: 60,
        idempotency: { mode: "run", leaseTtlSeconds: 60, receiptTtlSeconds: 86_400 },
      }),
    );
    expect(repoHold2.ok).toBe(true);
    if (!repoHold2.ok) return;

    const repoLateSettled = await budget.settle({
      reservationId: repoHold1.reservationId,
      actualMicroUsd: hold,
      outcome: "COMPLETED",
      receiptSummary: "repo-hold1-late",
    });
    expect(repoLateSettled.ok).toBe(true);
    if (!repoLateSettled.ok) return;
    expect(repoLateSettled.httpStatus).toBe(200);
    expect(repoLateSettled.receipt.settledAfterExpiry).toBe(true);
    expect(repoLateSettled.receipt.actualMicroUsd).toBe(hold);

    const repoStatus = await budget.getStatus("t1", "2026-12");
    expect(repoStatus.ok && repoStatus.body.spentMicroUsd).toBe(hold);
    expect(repoStatus.ok && repoStatus.body.reservedMicroUsd).toBe(hold);

    const repoThirdCaller = await budget.reserve(
      actionBody({
        tenantId: "t1",
        leaseTtlSeconds: 60,
        idempotency: { mode: "run", leaseTtlSeconds: 60, receiptTtlSeconds: 86_400 },
      }),
    );
    expect(repoThirdCaller.ok).toBe(false);
    if (!repoThirdCaller.ok) {
      expect(repoThirdCaller.httpStatus).toBe(409);
      expect(repoThirdCaller.error).toBe("IN_FLIGHT_CONFLICT");
    }
  });
});
