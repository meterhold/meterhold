import type { ReserveResponse } from "./client.js";
import type { CostCategory, SettlementReceipt } from "./lease.js";

export type OtelAttributeValue = string | number | boolean;

export interface OtelSpanLike {
  setAttributes?: (attributes: Record<string, OtelAttributeValue>) => unknown;
  setAttribute?: (key: string, value: OtelAttributeValue) => unknown;
}

export interface ReserveAttributeOptions {
  costCategory?: CostCategory;
}

function applySpanAttributes(
  span: OtelSpanLike | null | undefined,
  attributes: Record<string, OtelAttributeValue>,
): void {
  if (span === null || span === undefined) return;
  if (typeof span.setAttributes === "function") {
    span.setAttributes(attributes);
    return;
  }
  if (typeof span.setAttribute === "function") {
    for (const [key, value] of Object.entries(attributes)) {
      span.setAttribute(key, value);
    }
  }
}

export function recordReserveAttributes(
  span: OtelSpanLike | null | undefined,
  response: ReserveResponse & { costCategory?: CostCategory },
  options?: ReserveAttributeOptions,
): void {
  if (span === null || span === undefined) return;
  const attrs: Record<string, OtelAttributeValue> = {
    "meterhold.reservation_id": response.reservationId,
    "meterhold.requested_model": response.requestedModel,
    "meterhold.approved_model": response.approvedModel,
    "meterhold.downgraded": response.downgraded,
    "meterhold.est_micro_usd": response.estMicroUsd,
  };
  if (typeof response.tenantId === "string" && response.tenantId.length > 0) {
    attrs["meterhold.tenant_id"] = response.tenantId;
  }
  const costCategory = response.costCategory ?? options?.costCategory;
  if (typeof costCategory === "string" && costCategory.length > 0) {
    attrs["meterhold.cost_category"] = costCategory;
  }
  if (response.shadowMode === true) {
    attrs["meterhold.shadow_mode"] = true;
  }
  if (typeof response.shadowDecision === "string" && response.shadowDecision.length > 0) {
    attrs["meterhold.shadow_decision"] = response.shadowDecision;
  }
  if (typeof response.shadowReason === "string" && response.shadowReason.length > 0) {
    attrs["meterhold.shadow_reason"] = response.shadowReason;
  }
  if (typeof response.suggestedModel === "string" && response.suggestedModel.length > 0) {
    attrs["meterhold.suggested_model"] = response.suggestedModel;
  }
  applySpanAttributes(span, attrs);
}

export function recordSettlementAttributes(
  span: OtelSpanLike | null | undefined,
  receipt: SettlementReceipt,
): void {
  if (span === null || span === undefined) return;
  const attrs: Record<string, OtelAttributeValue> = {
    "meterhold.reservation_id": receipt.reservationId,
    "meterhold.requested_model": receipt.requestedModel,
    "meterhold.approved_model": receipt.approvedModel,
    "meterhold.actual_micro_usd": receipt.actualMicroUsd,
  };
  if (typeof receipt.tenantId === "string" && receipt.tenantId.length > 0) {
    attrs["meterhold.tenant_id"] = receipt.tenantId;
  }
  if (typeof receipt.preventedMicroUsd === "number") {
    attrs["meterhold.prevented_micro_usd"] = receipt.preventedMicroUsd;
  }
  if (typeof receipt.costCategory === "string" && receipt.costCategory.length > 0) {
    attrs["meterhold.cost_category"] = receipt.costCategory;
  }
  if (typeof receipt.settledAfterExpiry === "boolean") {
    attrs["meterhold.settled_after_expiry"] = receipt.settledAfterExpiry;
  }
  applySpanAttributes(span, attrs);
}
