import {
  DEFAULT_RATE_CARD,
  type SdkRateCard,
  type SdkRateCardEntry,
} from "./default-rate-card.generated.js";
import { MeterHoldDeniedError } from "./errors.js";

export const DEFAULT_TRANCHE_MAX_MICRO_USD = 250_000;
export const DEFAULT_MAX_REFILLS = 8;
export const DEFAULT_TRANCHE_LEASE_TTL_SECONDS = 300;
export const MIN_TRANCHE_LEASE_TTL_SECONDS = 60;
export const MAX_TRANCHE_LEASE_TTL_SECONDS = 900;
export const DEFAULT_TRANCHE_MAX_OUTPUT_TOKENS = 4_096;
export const TRANCHE_SUMMARY_MAX_BYTES = 4_096;

const BEDROCK_REGION_PREFIX = /^(?:us|eu|apac|global)\./;
const BEDROCK_VERSION_SUFFIX = /(?:-v\d+(?::\d+)?|:\d+)$/;
const DATE_SNAPSHOT_SUFFIX = /-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface SdkTokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

export interface ResolvedCandidateFallback {
  model: string;
  entry: SdkRateCardEntry;
}

/** Merge default, client, and tranche rate cards into a prototype-free lookup map. */
export function mergeSdkRateCards(...cards: Array<SdkRateCard | undefined>): SdkRateCard {
  const merged = Object.create(null) as SdkRateCard;
  const sources: Array<SdkRateCard | undefined> = [DEFAULT_RATE_CARD, ...cards];
  for (const card of sources) {
    if (!card) continue;
    for (const key of Object.keys(card)) {
      if (FORBIDDEN_KEYS.has(key) || !Object.hasOwn(card, key)) continue;
      const entry = card[key];
      if (entry !== undefined) {
        merged[key] = entry;
      }
    }
  }
  return merged;
}

/** Object.hasOwn-safe rate lookup with Bedrock regional/version and ISO date-snapshot suffix stripping. */
export function lookupSdkRate(card: SdkRateCard, model: string): SdkRateCardEntry | undefined {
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

export function totalSdkContextInputTokens(
  tokens: Pick<SdkTokenCounts, "input" | "cacheRead" | "cacheWrite">,
): number {
  return tokens.input + tokens.cacheRead + tokens.cacheWrite;
}

function scaleRateBps(rate: number, bps: number): number {
  return Number((BigInt(rate) * BigInt(bps) + 9_999n) / 10_000n);
}

/** Ceiling-scale input/cache and output/reasoning rates once total context tokens cross threshold. */
export function scaleSdkLongContext(
  entry: SdkRateCardEntry,
  totalInputTokens: number,
): SdkRateCardEntry {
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
          inputMicroUsdPer1M: scaleRateBps(entry.inputMicroUsdPer1M, inBps),
          cacheReadMicroUsdPer1M: scaleRateBps(entry.cacheReadMicroUsdPer1M, inBps),
          cacheWriteMicroUsdPer1M: scaleRateBps(entry.cacheWriteMicroUsdPer1M, inBps),
        }
      : {}),
    ...(scaleOut
      ? {
          outputMicroUsdPer1M: scaleRateBps(entry.outputMicroUsdPer1M, outBps),
          reasoningMicroUsdPer1M: scaleRateBps(entry.reasoningMicroUsdPer1M, outBps),
        }
      : {}),
  };
}

/** Exact BigInt ceiling division for token-to-microUsd conversion. */
export function ceilSdkMicroUsd(tokens: number, rateMicroUsdPer1M: number): number {
  if (tokens <= 0 || rateMicroUsdPer1M <= 0) return 0;
  const product = BigInt(Math.ceil(tokens)) * BigInt(rateMicroUsdPer1M);
  return Number((product + 999_999n) / 1_000_000n);
}

export function estimateSdkMicroUsd(tokens: SdkTokenCounts, entry: SdkRateCardEntry): number {
  return (
    ceilSdkMicroUsd(tokens.input, entry.inputMicroUsdPer1M) +
    ceilSdkMicroUsd(tokens.output, entry.outputMicroUsdPer1M) +
    ceilSdkMicroUsd(tokens.cacheRead, entry.cacheReadMicroUsdPer1M) +
    ceilSdkMicroUsd(tokens.cacheWrite, entry.cacheWriteMicroUsdPer1M) +
    ceilSdkMicroUsd(tokens.reasoning, entry.reasoningMicroUsdPer1M)
  );
}

export function quoteSdkModelTokens(tokens: SdkTokenCounts, entry: SdkRateCardEntry): number {
  return estimateSdkMicroUsd(tokens, scaleSdkLongContext(entry, totalSdkContextInputTokens(tokens)));
}

/** Price an LLM step or fail closed with 400 UNKNOWN_MODEL when estMicroUsd is omitted and model is unknown. */
export function quotePrimaryLlmMicroUsd(
  card: SdkRateCard,
  model: string,
  tokens: SdkTokenCounts,
  explicitEstMicroUsd: number | undefined,
): { estMicroUsd: number; primaryEntry: SdkRateCardEntry | undefined } {
  const primaryEntry = lookupSdkRate(card, model);
  if (explicitEstMicroUsd !== undefined) {
    if (!Number.isFinite(explicitEstMicroUsd) || explicitEstMicroUsd < 0) {
      throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
        error: "VALIDATION_ERROR",
        message: "estMicroUsd must be a non-negative finite number",
      });
    }
    return { estMicroUsd: Math.ceil(explicitEstMicroUsd), primaryEntry };
  }
  if (primaryEntry === undefined) {
    throw new MeterHoldDeniedError("UNKNOWN_MODEL", 400, {
      error: "UNKNOWN_MODEL",
      model,
    });
  }
  return {
    estMicroUsd: quoteSdkModelTokens(tokens, primaryEntry),
    primaryEntry,
  };
}

export function resolveCandidateFallback(
  card: SdkRateCard,
  requestedModel: string,
  stepFallbackModel: string | undefined,
  trancheFallbackModel: string | undefined,
  primaryEntry: SdkRateCardEntry | undefined,
): ResolvedCandidateFallback | undefined {
  const candidate = stepFallbackModel ?? trancheFallbackModel ?? primaryEntry?.fallbackModel;
  if (candidate === undefined || candidate.length === 0 || candidate === requestedModel) {
    return undefined;
  }
  const entry = lookupSdkRate(card, candidate);
  if (entry === undefined) return undefined;
  return { model: candidate, entry };
}
