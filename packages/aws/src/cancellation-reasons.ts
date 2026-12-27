export interface CancellationReason {
  Code?: string;
}

export type CancellationKind =
  | "idempotency"
  | "cap"
  | "run"
  | "dedupe"
  | "retry"
  | "validation"
  | "unknown";

export interface ReserveSlotLayout {
  runIndex?: number;
  rootIndex?: number;
  dedupeIndex?: number;
}

/**
 * Reserve TransactWriteItems order starts with [0] CAP, [1] RES, followed by optional RUN, ROOT RUN, and DEDUPE.
 * A duplicate reservation outranks a cap failure so a downgraded retry stays 200.
 * A cap failure outranks run and dedupe failures.
 */
export function classifyCancellation(
  reasons: readonly CancellationReason[] | undefined,
  layout?: ReserveSlotLayout,
): CancellationKind {
  const codeAt = (index: number | undefined): string | undefined =>
    index === undefined ? undefined : reasons?.[index]?.Code;
  if (codeAt(1) === "ConditionalCheckFailed") return "idempotency";
  if (codeAt(0) === "ConditionalCheckFailed") return "cap";
  if (layout !== undefined) {
    if (
      codeAt(layout.runIndex) === "ConditionalCheckFailed" ||
      codeAt(layout.rootIndex) === "ConditionalCheckFailed"
    ) {
      return "run";
    }
    if (codeAt(layout.dedupeIndex) === "ConditionalCheckFailed") return "dedupe";
  } else if (codeAt(2) === "ConditionalCheckFailed" || codeAt(3) === "ConditionalCheckFailed") {
    return "run";
  }
  const codes = new Set(
    (reasons ?? []).map((reason) => reason.Code).filter((code): code is string => code !== undefined),
  );
  if (codes.has("TransactionConflict") || codes.has("ThrottlingError") || codes.has("ProvisionedThroughputExceeded")) {
    return "retry";
  }
  if (codes.has("ValidationError")) return "validation";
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
