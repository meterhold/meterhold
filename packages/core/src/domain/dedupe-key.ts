import { argsSha256 } from "./canonicalize.js";
import { sha256Hex } from "./sha256.js";

export const DEFAULT_LEASE_TTL_SECONDS = 90;
export const DEFAULT_RECEIPT_TTL_SECONDS = 86_400;
export const RECEIPT_SUMMARY_MAX_BYTES = 4_096;

export type DedupeMode = "off" | "step" | "run";
export type DedupeStatus = "IN_FLIGHT" | "COMMITTED" | "RELEASED";

export interface DedupeRecord {
  dedupeKey: string;
  tenantId: string;
  status: DedupeStatus;
  leaseExpiresAtEpoch: number;
  ttl: number;
  reservationId?: string;
  holdMicroUsd: number;
  receiptTtlSeconds: number;
  receiptSummary?: string;
  cachedReceipt?: Record<string, unknown>;
}

export type DedupeVerdict =
  | { kind: "absent" }
  | { kind: "reuse" }
  | { kind: "conflict"; retryAfterMs: number }
  | { kind: "replay"; record: DedupeRecord }
  | { kind: "release"; record: DedupeRecord };

export function resolveDedupeMode(input: { mode?: DedupeMode; actionId?: string; toolVendor?: string }): DedupeMode {
  if (input.mode !== undefined) return input.mode;
  if (input.actionId !== undefined || input.toolVendor !== undefined) return "run";
  return "off";
}

export function dedupeKeyFor(input: {
  tenantId: string;
  rootRunId: string;
  toolVendor?: string;
  toolName: string;
  argsSha256: string;
  mode: "step" | "run";
  stepKey?: string;
}): string {
  const scope = input.mode === "step" ? (input.stepKey ?? "") : "run";
  const material = JSON.stringify([
    input.tenantId,
    input.rootRunId,
    input.toolVendor ?? "custom",
    input.toolName,
    input.argsSha256,
    scope,
  ]);
  return sha256Hex(material);
}

export function planDedupe(input: {
  tenantId: string;
  rootRunId?: string;
  toolVendor?: string;
  toolName?: string;
  actionId?: string;
  args?: unknown;
  mode?: DedupeMode;
  stepKey?: string;
  leaseTtlSeconds?: number;
  receiptTtlSeconds?: number;
}): { dedupeKey: string; leaseTtlSeconds: number; receiptTtlSeconds: number } | undefined {
  const mode = resolveDedupeMode(input);
  if (mode === "off" || input.toolName === undefined) return undefined;
  return {
    dedupeKey: dedupeKeyFor({
      tenantId: input.tenantId,
      rootRunId: input.rootRunId ?? "",
      toolVendor: input.toolVendor,
      toolName: input.toolName,
      argsSha256: argsSha256(input.args === undefined ? null : input.args),
      mode,
      stepKey: input.stepKey,
    }),
    leaseTtlSeconds: input.leaseTtlSeconds ?? DEFAULT_LEASE_TTL_SECONDS,
    receiptTtlSeconds: input.receiptTtlSeconds ?? DEFAULT_RECEIPT_TTL_SECONDS,
  };
}

export function boundReceiptSummary(summary: string): string {
  if (new TextEncoder().encode(summary).byteLength <= RECEIPT_SUMMARY_MAX_BYTES) return summary;
  return `sha256:${sha256Hex(summary)}`;
}

export function judgeDedupe(record: DedupeRecord | undefined, nowEpoch: number): DedupeVerdict {
  if (!record) return { kind: "absent" };
  if (record.status === "RELEASED") return { kind: "reuse" };
  if (record.status === "IN_FLIGHT" && record.leaseExpiresAtEpoch <= nowEpoch) return { kind: "release", record };
  if (record.status === "IN_FLIGHT") {
    return { kind: "conflict", retryAfterMs: Math.max(0, (record.leaseExpiresAtEpoch - nowEpoch) * 1000) };
  }
  if (record.ttl <= nowEpoch) return { kind: "reuse" };
  return { kind: "replay", record };
}
