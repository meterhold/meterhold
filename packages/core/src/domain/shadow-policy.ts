import { crossesSoftWarn, fitsBudget } from "./estimator.js";
import type { EnforcementMode, ShadowDecision, ShadowReason, TenantStatus } from "./types.js";

export interface ShadowVerdictInput {
  readonly kind?: "llm" | "action";
  readonly requestedModel: string;
  readonly primaryEstMicroUsd: number;
  readonly rescueModel?: string;
  readonly rescueEstMicroUsd?: number;
  readonly capStatus?: TenantStatus;
  readonly spentMicroUsd: number;
  readonly reservedMicroUsd: number;
  readonly hardCapMicroUsd: number;
  readonly softWarnPct?: number;
  readonly loopDetected: boolean;
  readonly runExceeded: boolean;
  readonly globalShadow?: boolean;
  readonly autoThrottleOnSoftWarn?: boolean;
}

export interface ShadowVerdict {
  readonly shadowMode: true;
  readonly shadowDecision?: ShadowDecision;
  readonly shadowReason?: ShadowReason;
  readonly suggestedModel?: string;
  readonly emitBreachAlert: boolean;
}

export function isShadowActive(
  enforcementMode?: EnforcementMode,
  capStatus?: TenantStatus,
): boolean {
  return enforcementMode === "shadow" || capStatus === "SHADOW";
}

export function classifyShadowVerdict(input: ShadowVerdictInput): ShadowVerdict {
  const distinctRescue =
    input.kind !== "action" &&
    input.rescueModel !== undefined &&
    input.rescueModel !== input.requestedModel
      ? input.rescueModel
      : undefined;

  if (input.loopDetected) {
    return {
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "LOOP_DETECTED",
      ...(distinctRescue === undefined ? {} : { suggestedModel: distinctRescue }),
      emitBreachAlert: false,
    };
  }

  if (input.capStatus === "FROZEN") {
    return {
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "TENANT_FROZEN",
      emitBreachAlert: false,
    };
  }

  if (input.runExceeded) {
    return {
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "RUN_BUDGET_EXCEEDED",
      emitBreachAlert: false,
    };
  }

  const primaryFits = fitsBudget(
    input.spentMicroUsd,
    input.reservedMicroUsd,
    input.primaryEstMicroUsd,
    input.hardCapMicroUsd,
  );
  const rescueFits =
    distinctRescue !== undefined &&
    input.rescueEstMicroUsd !== undefined &&
    fitsBudget(
      input.spentMicroUsd,
      input.reservedMicroUsd,
      input.rescueEstMicroUsd,
      input.hardCapMicroUsd,
    );

  if (!primaryFits) {
    if (
      distinctRescue !== undefined &&
      input.rescueEstMicroUsd !== undefined &&
      input.rescueEstMicroUsd < input.primaryEstMicroUsd &&
      rescueFits
    ) {
      return {
        shadowMode: true,
        shadowDecision: "WOULD_DOWNGRADE",
        shadowReason: "CAP_OVERFLOW_DOWNGRADE",
        suggestedModel: distinctRescue,
        emitBreachAlert: false,
      };
    }
    return {
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "BUDGET_EXCEEDED",
      emitBreachAlert: true,
    };
  }

  const throttled =
    input.capStatus === "THROTTLED" ||
    (input.globalShadow === true &&
      input.autoThrottleOnSoftWarn === true &&
      crossesSoftWarn(
        input.spentMicroUsd,
        input.reservedMicroUsd,
        input.hardCapMicroUsd,
        input.softWarnPct ?? 0,
      ));

  if (throttled && distinctRescue !== undefined && rescueFits) {
    return {
      shadowMode: true,
      shadowDecision: "WOULD_DOWNGRADE",
      shadowReason: "THROTTLED_DOWNGRADE",
      suggestedModel: distinctRescue,
      emitBreachAlert: false,
    };
  }

  return {
    shadowMode: true,
    emitBreachAlert: false,
  };
}
