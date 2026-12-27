import { describe, expect, it } from "vitest";
import {
  DEFAULT_RATE_CARD,
  lookupRate,
  rateCardFromJson,
  scaleLongContext,
  totalContextInputTokens,
} from "../src/index.js";
import { RateCardEntrySchema } from "../src/domain/schemas.js";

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

describe("lookupRate", () => {
  it("prices a Bedrock id by stripping one leading regional prefix", () => {
    expect(lookupRate(DEFAULT_RATE_CARD, "us.anthropic.claude-sonnet-4-5")).toBe(
      DEFAULT_RATE_CARD["anthropic.claude-sonnet-4-5"],
    );
    expect(lookupRate(DEFAULT_RATE_CARD, "eu.amazon.nova-pro")).toBe(DEFAULT_RATE_CARD["amazon.nova-pro"]);
    expect(lookupRate(DEFAULT_RATE_CARD, "apac.amazon.nova-lite")).toBe(DEFAULT_RATE_CARD["amazon.nova-lite"]);
    expect(lookupRate(DEFAULT_RATE_CARD, "global.anthropic.claude-haiku-4-5")).toBe(
      DEFAULT_RATE_CARD["anthropic.claude-haiku-4-5"],
    );
  });

  it("leaves an unknown prefix unmatched", () => {
    expect(lookupRate(DEFAULT_RATE_CARD, "jp.amazon.nova-pro")).toBeUndefined();
    expect(lookupRate(DEFAULT_RATE_CARD, "on-demand.amazon.nova-pro")).toBeUndefined();
  });

  it("does not strip a prefix when the full id is already a card key", () => {
    const base = DEFAULT_RATE_CARD["amazon.nova-pro"];
    if (!base) throw new Error("missing nova-pro");
    const card = {
      ...DEFAULT_RATE_CARD,
      "us.amazon.nova-pro": { ...base, inputMicroUsdPer1M: 1 },
    };
    expect(lookupRate(card, "us.amazon.nova-pro")?.inputMicroUsdPer1M).toBe(1);
    expect(lookupRate(card, "amazon.nova-pro")?.inputMicroUsdPer1M).toBe(800_000);
  });

  it("ignores Object.prototype keys instead of returning inherited prototype functions", () => {
    for (const protoKey of ["constructor", "toString", "valueOf", "__proto__", "us.constructor", "eu.toString"]) {
      expect(lookupRate(DEFAULT_RATE_CARD, protoKey)).toBeUndefined();
    }
  });

  it("resolves mainstream default models and strips Bedrock region, version, and date snapshot suffixes", () => {
    const expectedModels = [
      "gpt-4o",
      "gpt-4o-mini",
      "gpt-4.1",
      "gpt-4.1-mini",
      "o3-mini",
      "o4-mini",
      "claude-3-7-sonnet",
      "anthropic.claude-3-7-sonnet",
      "gemini-2.5-pro",
      "gemini-2.5-flash",
      "gpt-4o-2024-11-20",
      "gpt-4.1-2025-04-14",
      "claude-sonnet-4-5-20250929",
      "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
      "eu.anthropic.claude-3-7-sonnet-20250219-v1:0",
      "us.amazon.nova-pro-v1:0",
    ];
    for (const model of expectedModels) {
      expect(lookupRate(DEFAULT_RATE_CARD, model), `expected rate entry for ${model}`).toBeDefined();
    }

    expect(lookupRate(DEFAULT_RATE_CARD, "gpt-4o-2024-11-20")).toBe(DEFAULT_RATE_CARD["gpt-4o"]);
    expect(lookupRate(DEFAULT_RATE_CARD, "gpt-4.1-2025-04-14")).toBe(DEFAULT_RATE_CARD["gpt-4.1"]);
    expect(lookupRate(DEFAULT_RATE_CARD, "claude-sonnet-4-5-20250929")).toBe(
      DEFAULT_RATE_CARD["claude-sonnet-4-5"],
    );
    expect(lookupRate(DEFAULT_RATE_CARD, "us.anthropic.claude-sonnet-4-5-20250929-v1:0")).toBe(
      DEFAULT_RATE_CARD["anthropic.claude-sonnet-4-5"],
    );
    expect(lookupRate(DEFAULT_RATE_CARD, "eu.anthropic.claude-3-7-sonnet-20250219-v1:0")).toBe(
      DEFAULT_RATE_CARD["anthropic.claude-3-7-sonnet"],
    );
    expect(lookupRate(DEFAULT_RATE_CARD, "us.amazon.nova-pro-v1:0")).toBe(
      DEFAULT_RATE_CARD["amazon.nova-pro"],
    );
  });

  it("prefers custom dated/versioned rate-card overrides and fails closed on unknown suffixed models", () => {
    const baseSonnet = DEFAULT_RATE_CARD["claude-sonnet-4-5"];
    if (!baseSonnet) throw new Error("missing claude-sonnet-4-5");
    const customDatedEntry = { ...baseSonnet, inputMicroUsdPer1M: 9_999_999 };
    const customVersionedEntry = { ...baseSonnet, inputMicroUsdPer1M: 7_777_777 };
    const customCard = {
      ...DEFAULT_RATE_CARD,
      "claude-sonnet-4-5-20250929": customDatedEntry,
      "anthropic.claude-sonnet-4-5-20250929-v1:0": customVersionedEntry,
    };

    expect(lookupRate(customCard, "claude-sonnet-4-5-20250929")).toBe(customDatedEntry);
    expect(lookupRate(customCard, "us.anthropic.claude-sonnet-4-5-20250929-v1:0")).toBe(
      customVersionedEntry,
    );
    expect(lookupRate(customCard, "eu.anthropic.claude-sonnet-4-5-20250929-v2:0")).toBe(
      DEFAULT_RATE_CARD["anthropic.claude-sonnet-4-5"],
    );
    expect(lookupRate(customCard, "us.unknown.model-20260101-v1:0")).toBeUndefined();
    expect(lookupRate(customCard, "constructor")).toBeUndefined();
    expect(lookupRate(customCard, "__proto__")).toBeUndefined();
    expect(lookupRate(customCard, "prototype")).toBeUndefined();
    expect(lookupRate(customCard, "us.constructor-20260101-v1:0")).toBeUndefined();
  });
});

describe("totalContextInputTokens & scaleLongContext", () => {
  it("sums input, cacheRead, and cacheWrite and ceiling-scales input and output rates above 200k total context", () => {
    const total = totalContextInputTokens({ input: 30_000, cacheRead: 180_000, cacheWrite: 0 });
    expect(total).toBe(210_000);
    expect(totalContextInputTokens({ input: 30_000, cacheRead: 180_000, cacheWrite: 5_000 })).toBe(
      215_000,
    );

    const sonnet = DEFAULT_RATE_CARD["claude-sonnet-4-5"];
    if (!sonnet) throw new Error("missing claude-sonnet-4-5");
    expect(scaleLongContext(sonnet, 200_000)).toBe(sonnet);

    const scaled = scaleLongContext(sonnet, total);
    expect(scaled).toMatchObject({
      inputMicroUsdPer1M: 6_000_000,
      cacheReadMicroUsdPer1M: 600_000,
      cacheWriteMicroUsdPer1M: 7_500_000,
      outputMicroUsdPer1M: 22_500_000,
      reasoningMicroUsdPer1M: 22_500_000,
    });
  });

  it("configures 200k 2.0x input / 1.5x output scaling on the four long-context flagship models", () => {
    const scaledModels = [
      "claude-opus-4-5",
      "claude-sonnet-4-5",
      "anthropic.claude-sonnet-4-5",
      "gemini-3-pro",
    ];
    for (const model of scaledModels) {
      expect(DEFAULT_RATE_CARD[model]).toMatchObject({
        longContextThresholdTokens: 200_000,
        longContextInputMultiplierBps: 20_000,
        longContextOutputMultiplierBps: 15_000,
      });
    }
    expect(DEFAULT_RATE_CARD["claude-haiku-4-5"]?.longContextThresholdTokens).toBeUndefined();
    expect(DEFAULT_RATE_CARD["gpt-5.2"]?.longContextThresholdTokens).toBeUndefined();
  });

  it("validates longContextOutputMultiplierBps and ceiling-rounds non-divisible bps multipliers", () => {
    const parsed = RateCardEntrySchema.safeParse({
      inputMicroUsdPer1M: 3,
      outputMicroUsdPer1M: 3,
      cacheReadMicroUsdPer1M: 1,
      cacheWriteMicroUsdPer1M: 1,
      reasoningMicroUsdPer1M: 3,
      longContextThresholdTokens: 100,
      longContextInputMultiplierBps: 15_000,
      longContextOutputMultiplierBps: 13_333,
    });
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    const scaled = scaleLongContext(parsed.data, 101);
    expect(scaled.inputMicroUsdPer1M).toBe(5);
    expect(scaled.outputMicroUsdPer1M).toBe(4);
    expect(scaled.reasoningMicroUsdPer1M).toBe(4);

    expect(
      RateCardEntrySchema.safeParse({
        ...parsed.data,
        longContextOutputMultiplierBps: 0,
      }).success,
    ).toBe(false);
  });
});
