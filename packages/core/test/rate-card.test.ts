import { describe, expect, it } from "vitest";
import { DEFAULT_RATE_CARD, rateCardFromJson } from "../src/domain/rate-card.js";

describe("default rate card", () => {
  it("ships December 2026 flagship and fast pairs with cache and reasoning ratios", () => {
    expect(DEFAULT_RATE_CARD["gpt-5.2"]).toMatchObject({
      inputMicroUsdPer1M: 2_500_000,
      outputMicroUsdPer1M: 10_000_000,
      cacheReadMicroUsdPer1M: 250_000,
      cacheWriteMicroUsdPer1M: 3_125_000,
      reasoningMicroUsdPer1M: 10_000_000,
      fallbackModel: "gpt-5.2-mini",
    });
    expect(DEFAULT_RATE_CARD["claude-haiku-4-5"]?.inputMicroUsdPer1M).toBe(1_000_000);
    expect(DEFAULT_RATE_CARD["gemini-3-flash"]?.fallbackModel).toBeUndefined();
    for (const entry of Object.values(DEFAULT_RATE_CARD)) {
      expect(entry.cacheReadMicroUsdPer1M * 10).toBe(entry.inputMicroUsdPer1M);
      expect(entry.cacheWriteMicroUsdPer1M * 4).toBe(entry.inputMicroUsdPer1M * 5);
      expect(entry.reasoningMicroUsdPer1M).toBe(entry.outputMicroUsdPer1M);
    }
    expect(DEFAULT_RATE_CARD["amazon.nova-pro"]?.fallbackModel).toBe("amazon.nova-lite");
    expect(DEFAULT_RATE_CARD["anthropic.claude-sonnet-4-5"]?.fallbackModel).toBe(
      "anthropic.claude-haiku-4-5",
    );
  });

  it("merges RATE_CARD_JSON over the defaults", () => {
    const card = rateCardFromJson(
      JSON.stringify({
        "gpt-5.2": {
          inputMicroUsdPer1M: 1,
          outputMicroUsdPer1M: 2,
          cacheReadMicroUsdPer1M: 1,
          cacheWriteMicroUsdPer1M: 1,
          reasoningMicroUsdPer1M: 2,
        },
      }),
    );
    expect(card["gpt-5.2"]?.inputMicroUsdPer1M).toBe(1);
    expect(card["gpt-5.2-mini"]?.inputMicroUsdPer1M).toBe(150_000);
    expect(rateCardFromJson(undefined)["claude-sonnet-4-5"]?.outputMicroUsdPer1M).toBe(15_000_000);
  });
});
