import { describe, expect, it } from "vitest";
import {
  CostCategorySchema,
  DEFAULT_RESERVATION_LEASE_TTL_SECONDS,
  MAX_RESERVATION_LEASE_TTL_SECONDS,
  MIN_RESERVATION_LEASE_TTL_SECONDS,
  ReserveRequestSchema,
  SettleRequestSchema,
  requestFingerprint,
} from "../src/index.js";

const base = {
  tenantId: "acme-corp",
  model: "claude-sonnet-4-5",
  maxOutputTokens: 128,
};

describe("ReserveRequestSchema", () => {
  it("accepts identifiers and rejects delimiter injection", () => {
    expect(ReserveRequestSchema.safeParse(base).success).toBe(true);
    expect(ReserveRequestSchema.safeParse({ ...base, tenantId: "us.tenant:v1" }).success).toBe(true);
    expect(ReserveRequestSchema.safeParse({ ...base, tenantId: "a".repeat(128) }).success).toBe(true);
    expect(ReserveRequestSchema.safeParse({ ...base, tenantId: "a".repeat(129) }).success).toBe(false);
    expect(ReserveRequestSchema.safeParse({ ...base, tenantId: "bad id" }).success).toBe(false);
    expect(ReserveRequestSchema.safeParse({ ...base, tenantId: "bad#id" }).success).toBe(false);
    expect(ReserveRequestSchema.safeParse({ ...base, tenantId: "" }).success).toBe(false);
  });

  it("rejects token counts above 100_000_000 and non-integers", () => {
    expect(ReserveRequestSchema.safeParse({ ...base, maxOutputTokens: 100_000_000 }).success).toBe(true);
    expect(ReserveRequestSchema.safeParse({ ...base, maxOutputTokens: 100_000_001 }).success).toBe(false);
    expect(ReserveRequestSchema.safeParse({ ...base, estimatedInputTokens: -1 }).success).toBe(false);
    expect(ReserveRequestSchema.safeParse({ ...base, cacheReadTokens: 1.5 }).success).toBe(false);
  });

  it("requires runId and runHardCapMicroUsd together", () => {
    expect(ReserveRequestSchema.safeParse({ ...base, runId: "run-1" }).success).toBe(false);
    expect(ReserveRequestSchema.safeParse({ ...base, runHardCapMicroUsd: 10 }).success).toBe(false);
    expect(
      ReserveRequestSchema.safeParse({ ...base, runId: "run-1", runHardCapMicroUsd: 10 }).success,
    ).toBe(true);
    expect(ReserveRequestSchema.safeParse(base).success).toBe(true);
  });

  it("bounds maxIdenticalStepRepeats and defaults it to 3", () => {
    expect(ReserveRequestSchema.safeParse({ ...base, maxIdenticalStepRepeats: 1 }).success).toBe(false);
    expect(ReserveRequestSchema.safeParse({ ...base, maxIdenticalStepRepeats: 11 }).success).toBe(false);
    expect(ReserveRequestSchema.safeParse({ ...base, maxIdenticalStepRepeats: 2 }).success).toBe(true);
    expect(ReserveRequestSchema.safeParse({ ...base, maxIdenticalStepRepeats: 10 }).success).toBe(true);
    const parsed = ReserveRequestSchema.parse(base);
    expect(parsed.maxIdenticalStepRepeats).toBe(3);
    expect(parsed.cacheReadTokens).toBe(0);
    expect(parsed.cacheWriteTokens).toBe(0);
    expect(parsed.reasoningTokens).toBe(0);
    expect(parsed.estimatedInputTokens).toBe(0);
  });

  it("accepts maxTokens as an alias for maxOutputTokens", () => {
    const { maxOutputTokens: _omit, ...rest } = base;
    const parsed = ReserveRequestSchema.parse({ ...rest, maxTokens: 64 });
    expect(parsed.maxOutputTokens).toBe(64);
    expect(
      ReserveRequestSchema.safeParse({ ...base, maxTokens: 64 }).success,
    ).toBe(false);
  });

  it("validates step fingerprints", () => {
    const run = { runId: "run-1", runHardCapMicroUsd: 100 };
    expect(
      ReserveRequestSchema.safeParse({ ...base, ...run, stepFingerprint: "a".repeat(15) }).success,
    ).toBe(false);
    expect(
      ReserveRequestSchema.safeParse({ ...base, ...run, stepFingerprint: "a".repeat(16) }).success,
    ).toBe(true);
    expect(
      ReserveRequestSchema.safeParse({ ...base, ...run, stepFingerprint: "g".repeat(16) }).success,
    ).toBe(false);
    expect(
      ReserveRequestSchema.safeParse({ ...base, ...run, stepFingerprint: "ab".repeat(32) }).success,
    ).toBe(true);
    expect(
      ReserveRequestSchema.safeParse({ ...base, ...run, stepFingerprint: "a".repeat(65) }).success,
    ).toBe(false);
    expect(
      ReserveRequestSchema.safeParse({ ...base, stepFingerprint: "a".repeat(16) }).success,
    ).toBe(false);
  });

  it("isolates reservationLeaseTtlSeconds (60..900s) from action-dedupe leaseTtlSeconds (1..3600s)", () => {
    expect(MIN_RESERVATION_LEASE_TTL_SECONDS).toBe(60);
    expect(MAX_RESERVATION_LEASE_TTL_SECONDS).toBe(900);
    expect(DEFAULT_RESERVATION_LEASE_TTL_SECONDS).toBe(900);

    const parsed = ReserveRequestSchema.parse({
      tenantId: "acme",
      kind: "action",
      actionName: "exa.search",
      estMicroUsd: 100,
      rootRunId: "r1",
      maxRootRunMicroUsd: 1000,
      args: { q: "a" },
      leaseTtlSeconds: 120,
      idempotency: { mode: "step", stepKey: "s1", leaseTtlSeconds: 15 },
    });
    expect(parsed.reservationLeaseTtlSeconds).toBe(120);
    expect(parsed.leaseTtlSeconds).toBe(15);

    const llmParsed = ReserveRequestSchema.parse({
      ...base,
      leaseTtlSeconds: 60,
    });
    expect(llmParsed.reservationLeaseTtlSeconds).toBe(60);
    expect("leaseTtlSeconds" in llmParsed).toBe(false);

    expect(ReserveRequestSchema.safeParse({ ...base, leaseTtlSeconds: 45 }).success).toBe(false);
    expect(ReserveRequestSchema.safeParse({ ...base, leaseTtlSeconds: 901 }).success).toBe(false);
    expect(ReserveRequestSchema.safeParse({ ...base, leaseTtlSeconds: 60.5 }).success).toBe(false);
    expect(ReserveRequestSchema.safeParse({ ...base, leaseTtlSeconds: 900 }).success).toBe(true);
  });

  it("validates costCategory and preserves byte-for-byte v0.3.1 requestFingerprint when new optional fields are omitted", () => {
    expect(CostCategorySchema.options).toEqual(["COGS", "R_AND_D", "EVAL"]);
    expect(ReserveRequestSchema.parse({ ...base, costCategory: "COGS" }).costCategory).toBe("COGS");
    expect(ReserveRequestSchema.parse({ ...base, costCategory: "R_AND_D" }).costCategory).toBe("R_AND_D");
    expect(ReserveRequestSchema.parse({ ...base, costCategory: "EVAL" }).costCategory).toBe("EVAL");
    expect("costCategory" in ReserveRequestSchema.parse(base)).toBe(false);
    expect(ReserveRequestSchema.safeParse({ ...base, costCategory: "MARKETING" }).success).toBe(false);

    const v031Input = {
      tenantId: "acme",
      model: "claude-sonnet-4-5",
      maxOutputTokens: 128,
      estimatedInputTokens: 10,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      maxIdenticalStepRepeats: 3,
    };
    const v031Digest = "7f36021fe0ed6ae40f91abb61d0bd85521c726d752ead19e3a54c50aa252fcfc";
    expect(requestFingerprint(v031Input)).toBe(v031Digest);
    expect(
      requestFingerprint({ ...v031Input, costCategory: undefined, leaseTtlSeconds: undefined }),
    ).toBe(v031Digest);
    expect(requestFingerprint({ ...v031Input, costCategory: "COGS" })).not.toBe(v031Digest);
    expect(requestFingerprint({ ...v031Input, leaseTtlSeconds: 120 })).not.toBe(v031Digest);
  });
});

describe("SettleRequestSchema", () => {
  it("defaults outcome to COMPLETED and token counts to 0", () => {
    const parsed = SettleRequestSchema.parse({ reservationId: "res_abc" });
    expect(parsed.outcome).toBe("COMPLETED");
    expect(parsed.inputTokens).toBe(0);
    expect(parsed.outputTokens).toBe(0);
  });
});
