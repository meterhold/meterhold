import { describe, expect, it } from "vitest";
import { ReserveRequestSchema, SettleRequestSchema } from "../src/domain/schemas.js";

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
});

describe("SettleRequestSchema", () => {
  it("defaults outcome to COMPLETED and token counts to 0", () => {
    const parsed = SettleRequestSchema.parse({ reservationId: "res_abc" });
    expect(parsed.outcome).toBe("COMPLETED");
    expect(parsed.inputTokens).toBe(0);
    expect(parsed.outputTokens).toBe(0);
  });
});
