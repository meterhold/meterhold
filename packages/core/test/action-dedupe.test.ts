import { describe, expect, it } from "vitest";
import { InMemoryBudgetRepository } from "../src/memory/in-memory-budget-repo.js";
import { boundReceiptSummary } from "../src/domain/action-dedupe.js";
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
});
