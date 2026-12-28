"""Structural OpenTelemetry span-attribute helpers with zero opentelemetry-api dependency."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from .types import CostCategory


def _get_str(record: Mapping[str, Any], camel_key: str, snake_key: str) -> str | None:
    val = record.get(camel_key) if camel_key in record else record.get(snake_key)
    return val if isinstance(val, str) and len(val) > 0 else None


def _get_int(record: Mapping[str, Any], camel_key: str, snake_key: str) -> int | None:
    val = record.get(camel_key) if camel_key in record else record.get(snake_key)
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, (int, float)):
        return int(val)
    return None


def _get_bool(record: Mapping[str, Any], camel_key: str, snake_key: str) -> bool | None:
    val = record.get(camel_key) if camel_key in record else record.get(snake_key)
    return val if isinstance(val, bool) else None


def _apply_span_attributes(span: Any | None, attributes: dict[str, str | int | bool]) -> None:
    if span is None:
        return
    set_attrs = getattr(span, "set_attributes", None) or getattr(span, "setAttributes", None)
    if callable(set_attrs):
        set_attrs(attributes)
        return
    set_attr = getattr(span, "set_attribute", None) or getattr(span, "setAttribute", None)
    if callable(set_attr):
        for key, value in attributes.items():
            set_attr(key, value)


def record_reserve_attributes(
    span: Any | None,
    response: Mapping[str, Any],
    *,
    cost_category: CostCategory | str | None = None,
) -> None:
    """Attach canonical meterhold.* attributes from a ReserveResponse onto an OpenTelemetry-like span."""
    if span is None:
        return

    attrs: dict[str, str | int | bool] = {
        "meterhold.reservation_id": _get_str(response, "reservationId", "reservation_id") or "",
        "meterhold.requested_model": _get_str(response, "requestedModel", "requested_model") or "",
        "meterhold.approved_model": _get_str(response, "approvedModel", "approved_model") or "",
        "meterhold.downgraded": bool(response.get("downgraded", False)),
        "meterhold.est_micro_usd": _get_int(response, "estMicroUsd", "est_micro_usd") or 0,
    }
    tenant_id = _get_str(response, "tenantId", "tenant_id")
    if tenant_id is not None:
        attrs["meterhold.tenant_id"] = tenant_id

    resolved_category = _get_str(response, "costCategory", "cost_category") or (
        cost_category if isinstance(cost_category, str) and len(cost_category) > 0 else None
    )
    if resolved_category is not None:
        attrs["meterhold.cost_category"] = resolved_category

    if _get_bool(response, "shadowMode", "shadow_mode") is True:
        attrs["meterhold.shadow_mode"] = True

    shadow_decision = _get_str(response, "shadowDecision", "shadow_decision")
    if shadow_decision is not None:
        attrs["meterhold.shadow_decision"] = shadow_decision

    shadow_reason = _get_str(response, "shadowReason", "shadow_reason")
    if shadow_reason is not None:
        attrs["meterhold.shadow_reason"] = shadow_reason

    suggested_model = _get_str(response, "suggestedModel", "suggested_model")
    if suggested_model is not None:
        attrs["meterhold.suggested_model"] = suggested_model

    _apply_span_attributes(span, attrs)


def record_settlement_attributes(
    span: Any | None,
    receipt: Mapping[str, Any],
) -> None:
    """Attach canonical meterhold.* attributes from a SettlementReceipt onto an OpenTelemetry-like span."""
    if span is None:
        return

    attrs: dict[str, str | int | bool] = {
        "meterhold.reservation_id": _get_str(receipt, "reservationId", "reservation_id") or "",
        "meterhold.requested_model": _get_str(receipt, "requestedModel", "requested_model") or "",
        "meterhold.approved_model": _get_str(receipt, "approvedModel", "approved_model") or "",
        "meterhold.actual_micro_usd": _get_int(receipt, "actualMicroUsd", "actual_micro_usd") or 0,
    }
    tenant_id = _get_str(receipt, "tenantId", "tenant_id")
    if tenant_id is not None:
        attrs["meterhold.tenant_id"] = tenant_id

    prevented = _get_int(receipt, "preventedMicroUsd", "prevented_micro_usd")
    if prevented is not None:
        attrs["meterhold.prevented_micro_usd"] = prevented

    cost_category = _get_str(receipt, "costCategory", "cost_category")
    if cost_category is not None:
        attrs["meterhold.cost_category"] = cost_category

    settled_after_expiry = _get_bool(receipt, "settledAfterExpiry", "settled_after_expiry")
    if settled_after_expiry is not None:
        attrs["meterhold.settled_after_expiry"] = settled_after_expiry

    _apply_span_attributes(span, attrs)


__all__ = [
    "record_reserve_attributes",
    "record_settlement_attributes",
]
