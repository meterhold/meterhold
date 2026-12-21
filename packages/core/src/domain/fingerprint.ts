import { sha256Hex } from "./sha256.js";
import type { CostCategory } from "./types.js";

export { sha256Hex };

export interface FingerprintInput {
  tenantId: string;
  model: string;
  maxOutputTokens: number;
  estimatedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  estMicroUsd?: number;
  runId?: string;
  runHardCapMicroUsd?: number;
  stepFingerprint?: string;
  maxIdenticalStepRepeats?: number;
  rootRunId?: string;
  maxRootRunMicroUsd?: number;
  actionName?: string;
  costCategory?: CostCategory;
  leaseTtlSeconds?: number;
}

/** Period is intentionally absent so a UTC-midnight retry keeps the same reservation. */
export function idempotencyMaterial(tenantId: string, idempotencyKey: string): string {
  return `${tenantId}:${idempotencyKey}`;
}

export function reservationIdFor(tenantId: string, idempotencyKey: string): string {
  return `res_${sha256Hex(idempotencyMaterial(tenantId, idempotencyKey))}`;
}

export function canonicalFingerprintPayload(input: FingerprintInput): Record<string, string | number> {
  const payload: Record<string, string | number> = {
    cacheReadTokens: input.cacheReadTokens,
    cacheWriteTokens: input.cacheWriteTokens,
    estimatedInputTokens: input.estimatedInputTokens,
    maxOutputTokens: input.maxOutputTokens,
    model: input.model,
    reasoningTokens: input.reasoningTokens,
    tenantId: input.tenantId,
  };
  if (input.estMicroUsd !== undefined) payload.estMicroUsd = input.estMicroUsd;
  if (input.maxIdenticalStepRepeats !== undefined) {
    payload.maxIdenticalStepRepeats = input.maxIdenticalStepRepeats;
  }
  if (input.runHardCapMicroUsd !== undefined) payload.runHardCapMicroUsd = input.runHardCapMicroUsd;
  if (input.runId !== undefined) payload.runId = input.runId;
  if (input.stepFingerprint !== undefined) payload.stepFingerprint = input.stepFingerprint;
  if (input.rootRunId !== undefined) payload.rootRunId = input.rootRunId;
  if (input.maxRootRunMicroUsd !== undefined) payload.maxRootRunMicroUsd = input.maxRootRunMicroUsd;
  if (input.actionName !== undefined) payload.actionName = input.actionName;
  if (input.costCategory !== undefined) payload.costCategory = input.costCategory;
  if (input.leaseTtlSeconds !== undefined) payload.leaseTtlSeconds = input.leaseTtlSeconds;
  return payload;
}

function stableStringify(payload: Record<string, string | number>): string {
  const keys = Object.keys(payload).sort((left, right) => left.localeCompare(right, "en"));
  const ordered: Record<string, string | number> = {};
  for (const key of keys) {
    const value = payload[key];
    if (value !== undefined) ordered[key] = value;
  }
  return JSON.stringify(ordered);
}

/** Hash of raw reserve inputs, taken before fallback downgrade. */
export function requestFingerprint(input: FingerprintInput): string {
  return sha256Hex(stableStringify(canonicalFingerprintPayload(input)));
}
