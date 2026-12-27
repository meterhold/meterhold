import { DEFAULT_RATE_CARD, RATE_CARD_AS_OF } from "./default-rate-card.generated.js";
import { RateCardSchema } from "./schemas.js";
import type { RateCard, RateCardEntry, TokenCounts } from "./types.js";

export { DEFAULT_RATE_CARD, RATE_CARD_AS_OF };

export function rateCardFromJson(raw: string | undefined): RateCard {
  if (raw === undefined || raw.trim() === "") return DEFAULT_RATE_CARD;
  const parsed = RateCardSchema.parse(JSON.parse(raw));
  return { ...DEFAULT_RATE_CARD, ...parsed };
}

const BEDROCK_REGION_PREFIX = /^(?:us|eu|apac|global)\./;
const BEDROCK_VERSION_SUFFIX = /(?:-v\d+(?::\d+)?|:\d+)$/;
const DATE_SNAPSHOT_SUFFIX = /-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function lookupRate(card: RateCard, model: string): RateCardEntry | undefined {
  const noRegion = model.replace(BEDROCK_REGION_PREFIX, "");
  const noVersion = noRegion.replace(BEDROCK_VERSION_SUFFIX, "");
  const noDate = noVersion.replace(DATE_SNAPSHOT_SUFFIX, "");
  for (const candidate of [model, noRegion, noVersion, noDate]) {
    if (!FORBIDDEN_KEYS.has(candidate) && Object.hasOwn(card, candidate)) {
      const entry = card[candidate];
      if (entry !== undefined) return entry;
    }
  }
  return undefined;
}

export function totalContextInputTokens(
  tokens: Pick<TokenCounts, "input" | "cacheRead" | "cacheWrite">,
): number {
  return tokens.input + tokens.cacheRead + tokens.cacheWrite;
}

function scaleRate(rate: number, bps: number): number {
  return Number((BigInt(rate) * BigInt(bps) + 9_999n) / 10_000n);
}

/** Ceiling-scale input and output rates once total context tokens cross the long-context threshold. */
export function scaleLongContext(entry: RateCardEntry, totalInputTokens: number): RateCardEntry {
  const threshold = entry.longContextThresholdTokens;
  if (threshold === undefined || totalInputTokens <= threshold) return entry;
  const inBps = entry.longContextInputMultiplierBps;
  const outBps = entry.longContextOutputMultiplierBps;
  const scaleIn = inBps !== undefined && inBps !== 10_000;
  const scaleOut = outBps !== undefined && outBps !== 10_000;
  if (!scaleIn && !scaleOut) return entry;
  return {
    ...entry,
    ...(scaleIn
      ? {
          inputMicroUsdPer1M: scaleRate(entry.inputMicroUsdPer1M, inBps),
          cacheReadMicroUsdPer1M: scaleRate(entry.cacheReadMicroUsdPer1M, inBps),
          cacheWriteMicroUsdPer1M: scaleRate(entry.cacheWriteMicroUsdPer1M, inBps),
        }
      : {}),
    ...(scaleOut
      ? {
          outputMicroUsdPer1M: scaleRate(entry.outputMicroUsdPer1M, outBps),
          reasoningMicroUsdPer1M: scaleRate(entry.reasoningMicroUsdPer1M, outBps),
        }
      : {}),
  };
}
