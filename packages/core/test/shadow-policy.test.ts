import { describe, expect, it } from "vitest";
import {
  classifyShadowVerdict,
  isShadowActive,
  type ShadowVerdictInput,
} from "../src/index.js";

function baseInput(overrides: Partial<ShadowVerdictInput> = {}): ShadowVerdictInput {
  return {
    requestedModel: "flagship",
    primaryEstMicroUsd: 100_000,
    rescueModel: "cheap",
    rescueEstMicroUsd: 10_000,
    capStatus: "ACTIVE",
    spentMicroUsd: 0,
    reservedMicroUsd: 0,
    hardCapMicroUsd: 1_000_000,
    softWarnPct: 80,
    loopDetected: false,
    runExceeded: false,
    globalShadow: true,
    autoThrottleOnSoftWarn: false,
    ...overrides,
  };
}

describe("shadow-policy", () => {
  it("evaluates isShadowActive across global enforcementMode and per-tenant capStatus", () => {
    expect(isShadowActive()).toBe(false);
    expect(isShadowActive("enforce")).toBe(false);
    expect(isShadowActive("enforce", "ACTIVE")).toBe(false);
    expect(isShadowActive("enforce", "THROTTLED")).toBe(false);
    expect(isShadowActive("enforce", "FROZEN")).toBe(false);

    expect(isShadowActive("enforce", "SHADOW")).toBe(true);
    expect(isShadowActive(undefined, "SHADOW")).toBe(true);
    expect(isShadowActive("shadow")).toBe(true);
    expect(isShadowActive("shadow", "ACTIVE")).toBe(true);
    expect(isShadowActive("shadow", "THROTTLED")).toBe(true);
    expect(isShadowActive("shadow", "FROZEN")).toBe(true);
    expect(isShadowActive("shadow", "SHADOW")).toBe(true);
  });

  it("enforces deterministic priority: LOOP_DETECTED > TENANT_FROZEN > RUN_BUDGET_EXCEEDED > cap overflow > throttle > healthy", () => {
    // 1. LOOP_DETECTED outranks FROZEN, RUN_BUDGET_EXCEEDED, and BUDGET_EXCEEDED
    expect(
      classifyShadowVerdict(
        baseInput({
          loopDetected: true,
          capStatus: "FROZEN",
          runExceeded: true,
          spentMicroUsd: 1_000_000,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "LOOP_DETECTED",
      suggestedModel: "cheap",
      emitBreachAlert: false,
    });

    // Loop on terminal model or paid action omits suggestedModel
    expect(
      classifyShadowVerdict(
        baseInput({
          loopDetected: true,
          requestedModel: "cheap",
          rescueModel: "cheap",
        }),
      ),
    ).toEqual({
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "LOOP_DETECTED",
      emitBreachAlert: false,
    });
    expect(
      classifyShadowVerdict(
        baseInput({
          kind: "action",
          loopDetected: true,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "LOOP_DETECTED",
      emitBreachAlert: false,
    });

    // 2. TENANT_FROZEN outranks RUN_BUDGET_EXCEEDED and BUDGET_EXCEEDED
    expect(
      classifyShadowVerdict(
        baseInput({
          capStatus: "FROZEN",
          runExceeded: true,
          spentMicroUsd: 1_000_000,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "TENANT_FROZEN",
      emitBreachAlert: false,
    });

    // 3. RUN_BUDGET_EXCEEDED outranks CAP_OVERFLOW_DOWNGRADE and BUDGET_EXCEEDED
    expect(
      classifyShadowVerdict(
        baseInput({
          runExceeded: true,
          spentMicroUsd: 950_000,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "RUN_BUDGET_EXCEEDED",
      emitBreachAlert: false,
    });
  });

  it("classifies cap overflow into CAP_OVERFLOW_DOWNGRADE vs BUDGET_EXCEEDED (with emitBreachAlert) and never downgrades actions", () => {
    // Primary overflows (950k + 100k > 1M), cheaper rescue fits (950k + 10k <= 1M)
    expect(
      classifyShadowVerdict(
        baseInput({
          spentMicroUsd: 900_000,
          reservedMicroUsd: 50_000,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      shadowDecision: "WOULD_DOWNGRADE",
      shadowReason: "CAP_OVERFLOW_DOWNGRADE",
      suggestedModel: "cheap",
      emitBreachAlert: false,
    });

    // Paid action never downgrades even if rescueModel would fit
    expect(
      classifyShadowVerdict(
        baseInput({
          kind: "action",
          spentMicroUsd: 900_000,
          reservedMicroUsd: 50_000,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "BUDGET_EXCEEDED",
      emitBreachAlert: true,
    });

    // Both primary and rescue overflow -> WOULD_DENY / BUDGET_EXCEEDED + emitBreachAlert: true
    expect(
      classifyShadowVerdict(
        baseInput({
          spentMicroUsd: 995_000,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "BUDGET_EXCEEDED",
      emitBreachAlert: true,
    });

    // No distinct rescue model -> WOULD_DENY / BUDGET_EXCEEDED + emitBreachAlert: true
    expect(
      classifyShadowVerdict(
        baseInput({
          requestedModel: "cheap",
          rescueModel: undefined,
          rescueEstMicroUsd: undefined,
          primaryEstMicroUsd: 10_000,
          spentMicroUsd: 995_000,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      shadowDecision: "WOULD_DENY",
      shadowReason: "BUDGET_EXCEEDED",
      emitBreachAlert: true,
    });
  });

  it("classifies THROTTLED_DOWNGRADE for explicit THROTTLED status and globalShadow && autoThrottleOnSoftWarn, else admits cleanly", () => {
    // Explicit THROTTLED cap status
    expect(
      classifyShadowVerdict(
        baseInput({
          capStatus: "THROTTLED",
          globalShadow: false,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      shadowDecision: "WOULD_DOWNGRADE",
      shadowReason: "THROTTLED_DOWNGRADE",
      suggestedModel: "cheap",
      emitBreachAlert: false,
    });

    // THROTTLED with kind: "action" or terminal model admits without downgrade
    expect(
      classifyShadowVerdict(
        baseInput({
          kind: "action",
          capStatus: "THROTTLED",
        }),
      ),
    ).toEqual({
      shadowMode: true,
      emitBreachAlert: false,
    });
    expect(
      classifyShadowVerdict(
        baseInput({
          capStatus: "THROTTLED",
          requestedModel: "cheap",
          rescueModel: "cheap",
          primaryEstMicroUsd: 10_000,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      emitBreachAlert: false,
    });

    // Counterfactual auto-throttle under globalShadow && autoThrottleOnSoftWarn once softWarnPct is crossed
    expect(
      classifyShadowVerdict(
        baseInput({
          capStatus: "ACTIVE",
          spentMicroUsd: 500_000,
          reservedMicroUsd: 300_000,
          globalShadow: true,
          autoThrottleOnSoftWarn: true,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      shadowDecision: "WOULD_DOWNGRADE",
      shadowReason: "THROTTLED_DOWNGRADE",
      suggestedModel: "cheap",
      emitBreachAlert: false,
    });

    // Below softWarnPct, or autoThrottleOnSoftWarn: false, or globalShadow: false -> healthy admission
    expect(
      classifyShadowVerdict(
        baseInput({
          capStatus: "ACTIVE",
          spentMicroUsd: 799_999,
          globalShadow: true,
          autoThrottleOnSoftWarn: true,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      emitBreachAlert: false,
    });
    expect(
      classifyShadowVerdict(
        baseInput({
          capStatus: "ACTIVE",
          spentMicroUsd: 850_000,
          globalShadow: true,
          autoThrottleOnSoftWarn: false,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      emitBreachAlert: false,
    });
    expect(
      classifyShadowVerdict(
        baseInput({
          capStatus: "SHADOW",
          spentMicroUsd: 850_000,
          globalShadow: false,
          autoThrottleOnSoftWarn: true,
        }),
      ),
    ).toEqual({
      shadowMode: true,
      emitBreachAlert: false,
    });
  });
});
