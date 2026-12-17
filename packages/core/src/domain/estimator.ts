import type { RateCardEntry, TokenCounts } from "./types.js";

/** Ceiling division that stays exact past Number.MAX_SAFE_INTEGER products. */
export function ceilMicroUsd(tokens: number, rateMicroUsdPer1M: number): number {
  if (tokens <= 0 || rateMicroUsdPer1M <= 0) return 0;
  const product = BigInt(tokens) * BigInt(rateMicroUsdPer1M);
  return Number((product + 999_999n) / 1_000_000n);
}

export function estimateMicroUsd(tokens: TokenCounts, entry: RateCardEntry): number {
  return (
    ceilMicroUsd(tokens.input, entry.inputMicroUsdPer1M) +
    ceilMicroUsd(tokens.output, entry.outputMicroUsdPer1M) +
    ceilMicroUsd(tokens.cacheRead, entry.cacheReadMicroUsdPer1M) +
    ceilMicroUsd(tokens.cacheWrite, entry.cacheWriteMicroUsdPer1M) +
    ceilMicroUsd(tokens.reasoning, entry.reasoningMicroUsdPer1M)
  );
}

export function fitsBudget(spent: number, reserved: number, est: number, hard: number): boolean {
  return BigInt(spent) + BigInt(reserved) + BigInt(est) <= BigInt(hard);
}

export function crossesSoftWarn(spent: number, reserved: number, hard: number, pct: number): boolean {
  if (hard <= 0 || pct <= 0) return false;
  return (BigInt(spent) + BigInt(reserved)) * 100n >= BigInt(hard) * BigInt(pct);
}

/** Headroom at or below this value means utilization has crossed softWarnPct. Negative disables the alert. */
export function softWarnHeadroom(hardCapMicroUsd: number, softWarnPct: number): number {
  if (hardCapMicroUsd <= 0 || softWarnPct <= 0) return -1;
  return Number((BigInt(hardCapMicroUsd) * BigInt(100 - softWarnPct)) / 100n);
}
