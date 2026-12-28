"""Core data models, wire-compatible dictionaries, and PEP 484 type definitions."""

from __future__ import annotations

import math
import re
from collections.abc import Mapping
from typing import Any, Generic, Literal, TypedDict, TypeVar

CostCategory = Literal["COGS", "R_AND_D", "EVAL"]
TenantStatusLiteral = Literal["ACTIVE", "THROTTLED", "FROZEN", "SHADOW"]
ActiveTenantStatusLiteral = Literal["ACTIVE", "THROTTLED", "SHADOW"]
ShadowDecision = Literal["WOULD_DENY", "WOULD_DOWNGRADE"]
ShadowReason = Literal[
    "BUDGET_EXCEEDED",
    "RUN_BUDGET_EXCEEDED",
    "LOOP_DETECTED",
    "TENANT_FROZEN",
    "THROTTLED_DOWNGRADE",
    "CAP_OVERFLOW_DOWNGRADE",
]
LoopPolicy = Literal["throw", "salvage-final-answer"]

T = TypeVar("T")
L = TypeVar("L")

_CAMEL_BOUNDARY_RE = re.compile(r"([a-z0-9])([A-Z])")

# Opaque user dictionary fields whose nested keys must never be converted to camelCase.
_OPAQUE_NESTED_KEYS: frozenset[str] = frozenset({"args", "rateCardOverride", "rate_card_override"})

# Nested SDK configuration dicts whose keys should be normalized to camelCase.
_NORMALIZED_NESTED_KEYS: frozenset[str] = frozenset({"idempotency"})

_OPTIONAL_WIRE_FIELDS: frozenset[str] = frozenset(
    {
        "tenantStatus",
        "shadowMode",
        "shadowDecision",
        "shadowReason",
        "suggestedModel",
        "decision",
        "chargedMicroUsd",
        "preventedMicroUsd",
        "cachedReceipt",
        "retryAfterMs",
        "costCategory",
        "settledAfterExpiry",
        "schema",
        "fallbackSavingsMicroUsd",
        "estimatedLoopSavingsMicroUsd",
        "fallbackModel",
        "blockedBurstMicroUsd",
        "deniedRequestsCount",
        "wouldBlockMicroUsd",
        "shadowDeniedCount",
        "shadowDowngradedCount",
        "cogsSpentMicroUsd",
        "rndSpentMicroUsd",
        "evalSpentMicroUsd",
        "unclassifiedSpentMicroUsd",
    }
)


def snake_to_camel(key: str) -> str:
    """Convert a snake_case identifier to camelCase, leaving existing camelCase untouched."""
    if "_" not in key:
        return key
    parts = key.split("_")
    head = parts[0]
    tail = "".join(part[:1].upper() + part[1:] for part in parts[1:] if part)
    return f"{head}{tail}"


def camel_to_snake(key: str) -> str:
    """Convert a camelCase identifier to snake_case."""
    return _CAMEL_BOUNDARY_RE.sub(r"\1_\2", key).lower()


def normalize_wire_dict(
    payload: Mapping[str, Any] | None,
    *,
    exclude_keys: frozenset[str] = frozenset(),
) -> dict[str, Any]:
    """Normalize a Python snake_case or camelCase request mapping into wire camelCase JSON."""
    if payload is None:
        return {}
    out: dict[str, Any] = {}
    for raw_key, value in payload.items():
        if value is None:
            continue
        camel_key = snake_to_camel(raw_key)
        if camel_key in exclude_keys or raw_key in exclude_keys:
            continue
        if raw_key in _OPAQUE_NESTED_KEYS or camel_key in _OPAQUE_NESTED_KEYS:
            out[camel_key] = value
        elif (raw_key in _NORMALIZED_NESTED_KEYS or camel_key in _NORMALIZED_NESTED_KEYS) and isinstance(
            value, Mapping
        ):
            out[camel_key] = normalize_wire_dict(value)
        else:
            out[camel_key] = value
    return out


_USAGE_FIELD_ALIASES: dict[str, str] = {
    "inputTokens": "inputTokens",
    "input_tokens": "inputTokens",
    "promptTokens": "inputTokens",
    "prompt_tokens": "inputTokens",
    "outputTokens": "outputTokens",
    "output_tokens": "outputTokens",
    "completionTokens": "outputTokens",
    "completion_tokens": "outputTokens",
    "cacheReadTokens": "cacheReadTokens",
    "cache_read_tokens": "cacheReadTokens",
    "cache_read_input_tokens": "cacheReadTokens",
    "cacheReadInputTokens": "cacheReadTokens",
    "cacheWriteTokens": "cacheWriteTokens",
    "cache_write_tokens": "cacheWriteTokens",
    "cache_creation_input_tokens": "cacheWriteTokens",
    "cacheWriteInputTokens": "cacheWriteTokens",
    "reasoningTokens": "reasoningTokens",
    "reasoning_tokens": "reasoningTokens",
    "actualMicroUsd": "actualMicroUsd",
    "actual_micro_usd": "actualMicroUsd",
}


def normalize_usage_dict(usage: Mapping[str, Any] | None, **kwargs: Any) -> dict[str, int]:
    """Extract finite token/micro-USD usage counts from snake_case or camelCase mappings/kwargs."""
    combined: dict[str, Any] = {}
    if usage is not None:
        combined.update(usage)
    if kwargs:
        combined.update(kwargs)

    normalized: dict[str, int] = {}
    for raw_key, raw_val in combined.items():
        wire_key = _USAGE_FIELD_ALIASES.get(raw_key)
        if wire_key is None or isinstance(raw_val, bool):
            continue
        if isinstance(raw_val, int):
            if raw_val >= 0:
                normalized[wire_key] = raw_val
        elif isinstance(raw_val, float) and math.isfinite(raw_val) and raw_val >= 0:
            normalized[wire_key] = math.ceil(raw_val)
    return normalized


class FallbackModelPolicy(TypedDict, total=False):
    """Unavailable degradation policy downgrading locally to a fallback model."""

    fallback_model: str
    fallbackModel: str


UnavailablePolicy = Literal["fail-closed", "fail-open"] | FallbackModelPolicy


class Usage(TypedDict, total=False):
    """Token and micro-USD settlement usage counts (accepts snake_case or camelCase)."""

    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    cache_write_tokens: int
    reasoning_tokens: int
    actual_micro_usd: int
    inputTokens: int
    outputTokens: int
    cacheReadTokens: int
    cacheWriteTokens: int
    reasoningTokens: int
    actualMicroUsd: int


class _WireDict(dict[str, Any]):
    """Wire-JSON dictionary supporting camelCase & snake_case key and attribute access."""

    def __getitem__(self, key: str) -> Any:
        if super().__contains__(key):
            return super().__getitem__(key)
        camel = snake_to_camel(key)
        if super().__contains__(camel):
            return super().__getitem__(camel)
        raise KeyError(key)

    def __contains__(self, key: object) -> bool:
        if super().__contains__(key):
            return True
        return isinstance(key, str) and super().__contains__(snake_to_camel(key))

    def get(self, key: str, default: Any = None) -> Any:
        if super().__contains__(key):
            return super().__getitem__(key)
        camel = snake_to_camel(key)
        if super().__contains__(camel):
            return super().__getitem__(camel)
        return default

    def __getattr__(self, name: str) -> Any:
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)
        if super().__contains__(name):
            return super().__getitem__(name)
        camel = snake_to_camel(name)
        if super().__contains__(camel):
            return super().__getitem__(camel)
        if camel in _OPTIONAL_WIRE_FIELDS:
            return None
        raise AttributeError(f"{type(self).__name__!r} object has no attribute {name!r}")


class ReserveResponse(_WireDict):
    """Response payload returned by POST /v1/reserve."""

    @property
    def reservation_id(self) -> str:
        return str(self["reservationId"])

    @property
    def tenant_id(self) -> str:
        return str(self["tenantId"])

    @property
    def requested_model(self) -> str:
        return str(self["requestedModel"])

    @property
    def approved_model(self) -> str:
        return str(self["approvedModel"])

    @property
    def est_micro_usd(self) -> int:
        return int(self["estMicroUsd"])

    @property
    def tenant_status(self) -> ActiveTenantStatusLiteral | None:
        val = self.get("tenantStatus")
        return val if val in ("ACTIVE", "THROTTLED", "SHADOW") else None

    @property
    def shadow_mode(self) -> bool | None:
        val = self.get("shadowMode")
        return bool(val) if isinstance(val, bool) else None

    @property
    def shadow_decision(self) -> ShadowDecision | None:
        val = self.get("shadowDecision")
        return val if val in ("WOULD_DENY", "WOULD_DOWNGRADE") else None

    @property
    def shadow_reason(self) -> ShadowReason | None:
        val = self.get("shadowReason")
        return (
            val
            if val
            in (
                "BUDGET_EXCEEDED",
                "RUN_BUDGET_EXCEEDED",
                "LOOP_DETECTED",
                "TENANT_FROZEN",
                "THROTTLED_DOWNGRADE",
                "CAP_OVERFLOW_DOWNGRADE",
            )
            else None
        )

    @property
    def suggested_model(self) -> str | None:
        val = self.get("suggestedModel")
        return str(val) if isinstance(val, str) and len(val) > 0 else None

    @property
    def expires_at(self) -> str:
        return str(self["expiresAt"])


class SettlementReceipt(_WireDict):
    """Immutable settlement receipt returned by POST /v1/settle."""

    @property
    def reservation_id(self) -> str:
        return str(self["reservationId"])

    @property
    def tenant_id(self) -> str:
        return str(self["tenantId"])

    @property
    def requested_model(self) -> str:
        return str(self["requestedModel"])

    @property
    def approved_model(self) -> str:
        return str(self["approvedModel"])

    @property
    def actual_micro_usd(self) -> int:
        return int(self["actualMicroUsd"])

    @property
    def settled_at(self) -> str:
        return str(self["settledAt"])

    @property
    def cost_category(self) -> CostCategory | None:
        val = self.get("costCategory")
        return val if val in ("COGS", "R_AND_D", "EVAL") else None

    @property
    def settled_after_expiry(self) -> bool | None:
        val = self.get("settledAfterExpiry")
        return bool(val) if isinstance(val, bool) else None


class TenantStatusResponse(_WireDict):
    """Response payload returned by GET /v1/tenants/{tenant_id}/status."""

    @property
    def tenant_id(self) -> str:
        return str(self["tenantId"])

    @property
    def hard_cap_micro_usd(self) -> int:
        return int(self["hardCapMicroUsd"])

    @property
    def spent_micro_usd(self) -> int:
        return int(self["spentMicroUsd"])

    @property
    def reserved_micro_usd(self) -> int:
        return int(self["reservedMicroUsd"])

    @property
    def remaining_micro_usd(self) -> int:
        return int(self["remainingMicroUsd"])

    @property
    def status(self) -> TenantStatusLiteral:
        return self["status"]  # type: ignore[no-any-return]


class CapResult(_WireDict, Generic[T]):
    """Result returned by MeterHoldClient.with_cap / AsyncMeterHoldClient.with_cap."""

    def __init__(self, output: T, receipt: SettlementReceipt) -> None:
        super().__init__(output=output, receipt=receipt)

    @property
    def output(self) -> T:
        return super().__getitem__("output")  # type: ignore[no-any-return]

    @property
    def receipt(self) -> SettlementReceipt:
        return super().__getitem__("receipt")  # type: ignore[no-any-return]


class HoldActionResult(_WireDict, Generic[T]):
    """Outcome returned by hold_action / ahold_action (HELD, DEDUPED_REPLAY, IN_FLIGHT_CONFLICT)."""

    @property
    def decision(self) -> Literal["HELD", "DEDUPED_REPLAY", "IN_FLIGHT_CONFLICT"]:
        return super().__getitem__("decision")  # type: ignore[no-any-return]

    @property
    def value(self) -> T:
        return super().__getitem__("value")  # type: ignore[no-any-return]

    @property
    def receipt(self) -> SettlementReceipt | None:
        val = self.get("receipt")
        return val if isinstance(val, SettlementReceipt) else None

    @property
    def charged_micro_usd(self) -> int:
        return int(self.get("chargedMicroUsd", 0))

    @property
    def prevented_micro_usd(self) -> int:
        return int(self.get("preventedMicroUsd", 0))

    @property
    def cached_receipt(self) -> dict[str, Any] | None:
        val = self.get("cachedReceipt")
        return dict(val) if isinstance(val, Mapping) else None

    @property
    def retry_after_ms(self) -> int:
        return int(self.get("retryAfterMs", 0))


class LeaseView(Generic[L]):
    """Governed reservation view yielded by client.cap(...) / client.acap(...) / with_cap."""

    reservation_id: str
    approved_model: str
    downgraded: bool
    est_micro_usd: int
    expires_at: str
    is_salvage_turn: bool
    disable_tools: bool
    lease: L
    tenant_status: ActiveTenantStatusLiteral | None
    receipt: SettlementReceipt | None
    _recorded_usage: dict[str, int] | None

    def __init__(
        self,
        *,
        reservation_id: str,
        approved_model: str,
        downgraded: bool,
        est_micro_usd: int,
        expires_at: str,
        is_salvage_turn: bool,
        disable_tools: bool,
        lease: L,
        tenant_status: ActiveTenantStatusLiteral | None = None,
    ) -> None:
        self.reservation_id = reservation_id
        self.approved_model = approved_model
        self.downgraded = downgraded
        self.est_micro_usd = est_micro_usd
        self.expires_at = expires_at
        self.is_salvage_turn = is_salvage_turn
        self.disable_tools = disable_tools
        self.lease = lease
        self.tenant_status = tenant_status
        self.receipt = None
        self._recorded_usage = None

    @property
    def reservationId(self) -> str:  # noqa: N802
        return self.reservation_id

    @property
    def approvedModel(self) -> str:  # noqa: N802
        return self.approved_model

    @property
    def estMicroUsd(self) -> int:  # noqa: N802
        return self.est_micro_usd

    @property
    def expiresAt(self) -> str:  # noqa: N802
        return self.expires_at

    @property
    def isSalvageTurn(self) -> bool:  # noqa: N802
        return self.is_salvage_turn

    @property
    def disableTools(self) -> bool:  # noqa: N802
        return self.disable_tools

    @property
    def tenantStatus(self) -> ActiveTenantStatusLiteral | None:  # noqa: N802
        return self.tenant_status

    def record_usage(self, usage: Mapping[str, Any] | None = None, **kwargs: Any) -> None:
        """Record usage to be settled automatically when exiting a `with client.cap(...)` block."""
        self._recorded_usage = normalize_usage_dict(usage, **kwargs)

    def settle(self, usage: Mapping[str, Any] | None = None, **kwargs: Any) -> Any:
        """Settle the underlying lease (returns SettlementReceipt or Awaitable[SettlementReceipt])."""
        result = self.lease.settle(usage, **kwargs)  # type: ignore[attr-defined]
        if hasattr(result, "__await__"):
            async def _await_and_store() -> SettlementReceipt:
                receipt: SettlementReceipt = await result
                self.receipt = receipt
                return receipt

            return _await_and_store()
        self.receipt = result
        return result

    def cancel(self) -> Any:
        """Cancel the underlying lease."""
        return self.lease.cancel()  # type: ignore[attr-defined]
