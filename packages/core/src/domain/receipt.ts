export const RECEIPT_SCHEMA_VERSION = "compositelogic.meterhold.receipt.v1" as const;

export function fallbackSavingsMicroUsd(requestedMicroUsd: number, approvedMicroUsd: number): number {
  const delta = BigInt(requestedMicroUsd) - BigInt(approvedMicroUsd);
  return delta > 0n ? Number(delta) : 0;
}

export function estimatedLoopSavingsMicroUsd(input: {
  maxExpectedLoopSteps: number;
  salvageTriggerStep: number;
  preSalvageStepEstMicroUsd: number;
  actualMicroUsd: number;
}): number {
  const remaining = BigInt(Math.max(0, input.maxExpectedLoopSteps - input.salvageTriggerStep));
  const counterfactual = remaining * BigInt(input.preSalvageStepEstMicroUsd);
  const delta = counterfactual - BigInt(input.actualMicroUsd);
  return delta > 0n ? Number(delta) : 0;
}
