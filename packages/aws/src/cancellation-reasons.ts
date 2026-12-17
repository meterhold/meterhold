export interface CancellationReason {
  Code?: string;
}

export type CancellationKind = "idempotency" | "cap" | "run" | "retry" | "validation" | "unknown";

const RETRYABLE = new Set(["TransactionConflict", "ThrottlingError", "ProvisionedThroughputExceeded"]);

/**
 * Reserve TransactWriteItems order is fixed: [0] CAP, [1] RES, [2] RUN?.
 * A duplicate reservation outranks a cap failure so a downgraded retry stays 200.
 * A cap failure outranks a run failure.
 */
export function classifyCancellation(reasons: readonly CancellationReason[] | undefined): CancellationKind {
  const codeAt = (index: number): string | undefined => reasons?.[index]?.Code;
  if (codeAt(1) === "ConditionalCheckFailed") return "idempotency";
  if (codeAt(0) === "ConditionalCheckFailed") return "cap";
  if (codeAt(2) === "ConditionalCheckFailed") return "run";
  const codes = (reasons ?? []).map((reason) => reason.Code);
  if (codes.some((code) => code !== undefined && RETRYABLE.has(code))) return "retry";
  if (codes.some((code) => code === "ValidationError")) return "validation";
  return "unknown";
}

export function onlyIndexFailed(
  reasons: readonly CancellationReason[] | undefined,
  index: number,
): boolean {
  if (!reasons || reasons.length <= index) return false;
  if (reasons[index]?.Code !== "ConditionalCheckFailed") return false;
  return reasons.every(
    (reason, position) =>
      position === index || reason.Code === "None" || reason.Code === undefined,
  );
}
