import { describe, expect, it } from "vitest";
import {
  recordReserveAttributes,
  recordSettlementAttributes,
  type OtelAttributeValue,
  type ReserveResponse,
  type SettlementReceipt,
} from "../src/index.js";

describe("OpenTelemetry span attribute helpers", () => {
  it("records canonical meterhold.* reserve and settlement attributes including shadow fields and supports fallback/no-op spans", () => {
    const batchAttrs: Record<string, OtelAttributeValue> = {};
    const batchSpan = {
      setAttributes(attrs: Record<string, OtelAttributeValue>) {
        Object.assign(batchAttrs, attrs);
      },
    };

    const shadowReserve: ReserveResponse = {
      reservationId: "res_sh_1",
      tenantId: "pilot",
      period: "2026-12",
      requestedModel: "gpt-5.2",
      approvedModel: "gpt-5.2",
      estMicroUsd: 42_000,
      downgraded: false,
      tenantStatus: "SHADOW",
      shadowMode: true,
      shadowDecision: "WOULD_DOWNGRADE",
      shadowReason: "CAP_OVERFLOW_DOWNGRADE",
      suggestedModel: "gpt-5.2-mini",
      expiresAt: "2026-12-27T01:00:00.000Z",
      idempotent: false,
    };

    recordReserveAttributes(batchSpan, shadowReserve, { costCategory: "COGS" });
    expect(batchAttrs).toEqual({
      "meterhold.reservation_id": "res_sh_1",
      "meterhold.tenant_id": "pilot",
      "meterhold.requested_model": "gpt-5.2",
      "meterhold.approved_model": "gpt-5.2",
      "meterhold.downgraded": false,
      "meterhold.est_micro_usd": 42_000,
      "meterhold.cost_category": "COGS",
      "meterhold.shadow_mode": true,
      "meterhold.shadow_decision": "WOULD_DOWNGRADE",
      "meterhold.shadow_reason": "CAP_OVERFLOW_DOWNGRADE",
      "meterhold.suggested_model": "gpt-5.2-mini",
    });

    // Fallback per-key setAttribute span + settlement attributes + non-shadow reserve omits shadow_mode
    const singleAttrs: Record<string, OtelAttributeValue> = {};
    const singleSpan = {
      setAttribute(key: string, value: OtelAttributeValue) {
        singleAttrs[key] = value;
      },
    };

    recordReserveAttributes(singleSpan, {
      reservationId: "res_enforced_1",
      tenantId: "acme",
      period: "2026-12",
      requestedModel: "gpt-5.2",
      approvedModel: "gpt-5.2-mini",
      estMicroUsd: 1_500,
      downgraded: true,
      tenantStatus: "THROTTLED",
      expiresAt: "2026-12-27T01:00:00.000Z",
      idempotent: false,
    });
    expect(singleAttrs).toEqual({
      "meterhold.reservation_id": "res_enforced_1",
      "meterhold.tenant_id": "acme",
      "meterhold.requested_model": "gpt-5.2",
      "meterhold.approved_model": "gpt-5.2-mini",
      "meterhold.downgraded": true,
      "meterhold.est_micro_usd": 1_500,
    });
    expect("meterhold.shadow_mode" in singleAttrs).toBe(false);

    const settleAttrs: Record<string, OtelAttributeValue> = {};
    const settleReceipt: SettlementReceipt = {
      reservationId: "res_enforced_1",
      tenantId: "acme",
      period: "2026-12",
      requestedModel: "gpt-5.2",
      approvedModel: "gpt-5.2-mini",
      actualMicroUsd: 1_200,
      preventedMicroUsd: 18_800,
      costCategory: "COGS",
      settledAfterExpiry: false,
      settledAt: "2026-12-27T00:05:00.000Z",
    };
    recordSettlementAttributes(
      {
        setAttribute(key: string, value: OtelAttributeValue) {
          settleAttrs[key] = value;
        },
      },
      settleReceipt,
    );
    expect(settleAttrs).toEqual({
      "meterhold.reservation_id": "res_enforced_1",
      "meterhold.tenant_id": "acme",
      "meterhold.requested_model": "gpt-5.2",
      "meterhold.approved_model": "gpt-5.2-mini",
      "meterhold.actual_micro_usd": 1_200,
      "meterhold.prevented_micro_usd": 18_800,
      "meterhold.cost_category": "COGS",
      "meterhold.settled_after_expiry": false,
    });

    // Safe no-ops on null / undefined
    expect(() => recordReserveAttributes(null, shadowReserve)).not.toThrow();
    expect(() => recordReserveAttributes(undefined, shadowReserve)).not.toThrow();
    expect(() => recordSettlementAttributes(null, settleReceipt)).not.toThrow();
    expect(() => recordSettlementAttributes(undefined, settleReceipt)).not.toThrow();
  });
});
