import { describe, expect, it } from "vitest";
import { ceilMicroUsd, estimateMicroUsd } from "../src/domain/estimator.js";
import type { RateCardEntry } from "../src/domain/types.js";

const entry: RateCardEntry = {
  inputMicroUsdPer1M: 3_000_000,
  outputMicroUsdPer1M: 15_000_000,
  cacheReadMicroUsdPer1M: 300_000,
  cacheWriteMicroUsdPer1M: 3_750_000,
  reasoningMicroUsdPer1M: 15_000_000,
};

describe("ceilMicroUsd", () => {
  it("ceils each token independently and sums five dimensions", () => {
    expect(ceilMicroUsd(0, 5)).toBe(0);
    expect(ceilMicroUsd(1, 1)).toBe(1);
    expect(ceilMicroUsd(1_000_000, 3_000_000)).toBe(3_000_000);
    expect(ceilMicroUsd(1, 1_500_000)).toBe(2);
    expect(
      estimateMicroUsd(
        { input: 1, output: 1, cacheRead: 1, cacheWrite: 1, reasoning: 1 },
        entry,
      ),
    ).toBe(
      ceilMicroUsd(1, entry.inputMicroUsdPer1M) +
        ceilMicroUsd(1, entry.outputMicroUsdPer1M) +
        ceilMicroUsd(1, entry.cacheReadMicroUsdPer1M) +
        ceilMicroUsd(1, entry.cacheWriteMicroUsdPer1M) +
        ceilMicroUsd(1, entry.reasoningMicroUsdPer1M),
    );
  });

  it("matches BigInt reference when Number multiplication drifts", () => {
    const tokens = 100_000_000;
    const rate = 23_000_000_001;
    const product = BigInt(tokens) * BigInt(rate);
    const reference = Number((product + 999_999n) / 1_000_000n);
    const naive = Math.floor((tokens * rate + 999_999) / 1_000_000);
    expect(naive).not.toBe(reference);
    expect(ceilMicroUsd(tokens, rate)).toBe(reference);
    expect(Number.isSafeInteger(reference)).toBe(true);
  });
});
