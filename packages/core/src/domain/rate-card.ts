import { RateCardSchema } from "./schemas.js";
import type { RateCard, RateCardEntry } from "./types.js";

function priced(input: number, output: number, fallbackModel?: string): RateCardEntry {
  if (input % 10 !== 0 || input % 4 !== 0) {
    throw new Error("default rate inputs must divide evenly into 10% cache read and 125% cache write");
  }
  return {
    inputMicroUsdPer1M: input,
    outputMicroUsdPer1M: output,
    cacheReadMicroUsdPer1M: input / 10,
    cacheWriteMicroUsdPer1M: (input * 5) / 4,
    reasoningMicroUsdPer1M: output,
    ...(fallbackModel === undefined ? {} : { fallbackModel }),
  };
}

/** List-price date for the defaults below. */
export const RATE_CARD_AS_OF = "2026-12-18" as const;

/** List-price-shaped December 2026 defaults. microUsd per 1M tokens. Override with RATE_CARD_JSON. */
export const DEFAULT_RATE_CARD: RateCard = {
  "gpt-5.2": priced(2_500_000, 10_000_000, "gpt-5.2-mini"),
  "gpt-5.2-mini": priced(150_000, 600_000),
  "claude-opus-4-5": priced(15_000_000, 75_000_000, "claude-sonnet-4-5"),
  "claude-sonnet-4-5": priced(3_000_000, 15_000_000, "claude-haiku-4-5"),
  "claude-haiku-4-5": priced(1_000_000, 5_000_000),
  "amazon.nova-pro": priced(800_000, 3_200_000, "amazon.nova-lite"),
  "amazon.nova-lite": priced(60_000, 240_000),
  "anthropic.claude-sonnet-4-5": priced(3_000_000, 15_000_000, "anthropic.claude-haiku-4-5"),
  "anthropic.claude-haiku-4-5": priced(1_000_000, 5_000_000),
  "gemini-3-pro": priced(1_250_000, 10_000_000, "gemini-3-flash"),
  "gemini-3-flash": priced(150_000, 600_000),
};

export function rateCardFromJson(raw: string | undefined): RateCard {
  if (raw === undefined || raw.trim() === "") return DEFAULT_RATE_CARD;
  const parsed = RateCardSchema.parse(JSON.parse(raw));
  return { ...DEFAULT_RATE_CARD, ...parsed };
}

const BEDROCK_REGION_PREFIX = /^(?:us|eu|apac|global)\./;

export function lookupRate(card: RateCard, model: string): RateCardEntry | undefined {
  const direct = card[model];
  if (direct !== undefined) return direct;
  const stripped = model.replace(BEDROCK_REGION_PREFIX, "");
  if (stripped === model) return undefined;
  return card[stripped];
}

/** Ceiling-scale input rates once a prompt crosses the long-context threshold. */
export function scaleLongContext(entry: RateCardEntry, inputTokens: number): RateCardEntry {
  const threshold = entry.longContextThresholdTokens;
  const bps = entry.longContextInputMultiplierBps;
  if (threshold === undefined || bps === undefined || inputTokens <= threshold || bps === 10_000) return entry;
  const scale = (rate: number) => Number((BigInt(rate) * BigInt(bps) + 9_999n) / 10_000n);
  return {
    ...entry,
    inputMicroUsdPer1M: scale(entry.inputMicroUsdPer1M),
    cacheReadMicroUsdPer1M: scale(entry.cacheReadMicroUsdPer1M),
    cacheWriteMicroUsdPer1M: scale(entry.cacheWriteMicroUsdPer1M),
  };
}
