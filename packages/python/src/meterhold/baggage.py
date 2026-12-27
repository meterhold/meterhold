"""W3C Baggage formatting and fault-tolerant parsing for MeterHold root-run propagation."""

from __future__ import annotations

import re
import urllib.parse
from collections.abc import Mapping
from typing import Any

from .types import snake_to_camel

_BAD_PERCENT_RE = re.compile(r"%(?![0-9a-fA-F]{2})")
_ASCII_DIGITS_RE = re.compile(r"^[0-9]+$")
_MAX_SAFE_INT = 9_007_199_254_740_991
_ENCODE_URI_COMPONENT_SAFE = "-_.!~*'()"


class MeterHoldBaggage(dict[str, Any]):
    """Parsed W3C baggage dictionary supporting snake_case and camelCase access."""

    def __getitem__(self, key: str) -> Any:
        if super().__contains__(key):
            return super().__getitem__(key)
        alt = _alias_key(key)
        if alt is not None and super().__contains__(alt):
            return super().__getitem__(alt)
        raise KeyError(key)

    def get(self, key: str, default: Any = None) -> Any:
        if super().__contains__(key):
            return super().__getitem__(key)
        alt = _alias_key(key)
        if alt is not None and super().__contains__(alt):
            return super().__getitem__(alt)
        return default

    def __getattr__(self, name: str) -> Any:
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)
        if super().__contains__(name):
            return super().__getitem__(name)
        alt = _alias_key(name)
        if alt is not None and super().__contains__(alt):
            return super().__getitem__(alt)
        if name in _KEY_ALIASES:
            return None
        raise AttributeError(name)


_KEY_ALIASES: dict[str, str] = {
    "tenantId": "tenant_id",
    "rootRunId": "root_run_id",
    "maxRootRunMicroUsd": "max_root_run_micro_usd",
    "tenant_id": "tenantId",
    "root_run_id": "rootRunId",
    "max_root_run_micro_usd": "maxRootRunMicroUsd",
}


def _alias_key(key: str) -> str | None:
    return _KEY_ALIASES.get(key) or _KEY_ALIASES.get(snake_to_camel(key))


def _strict_decode_uri_component(raw: str) -> str:
    """Match JavaScript decodeURIComponent strictly, raising ValueError on malformed % escapes."""
    if _BAD_PERCENT_RE.search(raw):
        raise ValueError("Malformed percent-encoding in baggage member")
    return urllib.parse.unquote(raw, encoding="utf-8", errors="strict")


def format_meterhold_baggage(
    payload: Mapping[str, Any] | None = None,
    *,
    tenant_id: str | None = None,
    root_run_id: str | None = None,
    max_root_run_micro_usd: int | None = None,
    tenantId: str | None = None,  # noqa: N803
    rootRunId: str | None = None,  # noqa: N803
    maxRootRunMicroUsd: int | None = None,  # noqa: N803
) -> str:
    """Format MeterHold W3C baggage header value."""
    src = payload or {}
    resolved_tenant = (
        tenant_id
        if tenant_id is not None
        else (tenantId if tenantId is not None else src.get("tenant_id") or src.get("tenantId"))
    )
    resolved_root_run = (
        root_run_id
        if root_run_id is not None
        else (rootRunId if rootRunId is not None else src.get("root_run_id") or src.get("rootRunId"))
    )
    resolved_cap = (
        max_root_run_micro_usd
        if max_root_run_micro_usd is not None
        else (
            maxRootRunMicroUsd
            if maxRootRunMicroUsd is not None
            else (
                src["max_root_run_micro_usd"]
                if "max_root_run_micro_usd" in src
                else src.get("maxRootRunMicroUsd")
            )
        )
    )
    if not isinstance(resolved_tenant, str) or not isinstance(resolved_root_run, str):
        raise ValueError("format_meterhold_baggage requires tenant_id and root_run_id strings")

    encoded_tenant = urllib.parse.quote(resolved_tenant, safe=_ENCODE_URI_COMPONENT_SAFE)
    encoded_root = urllib.parse.quote(resolved_root_run, safe=_ENCODE_URI_COMPONENT_SAFE)
    members = [
        f"meterhold-tenant={encoded_tenant}",
        f"meterhold-root-run={encoded_root}",
    ]
    if resolved_cap is not None:
        members.append(f"meterhold-root-cap={int(resolved_cap)}")
    return ",".join(members)


def parse_meterhold_baggage(header_value: str | None) -> MeterHoldBaggage:
    """Parse MeterHold members from a W3C Baggage header without throwing on malformed input."""
    parsed = MeterHoldBaggage()
    if not header_value:
        return parsed

    for member in header_value.split(","):
        semi = member.find(";")
        pair = (member if semi == -1 else member[:semi]).strip()
        eq = pair.find("=")
        if eq <= 0:
            continue
        raw_key = pair[:eq].strip()
        raw_value = pair[eq + 1 :].strip()
        if not raw_key.startswith("meterhold-"):
            continue
        try:
            value = _strict_decode_uri_component(raw_value)
        except (ValueError, UnicodeDecodeError):
            continue

        if raw_key == "meterhold-tenant" and len(value.strip()) > 0:
            parsed["tenant_id"] = value
        elif raw_key == "meterhold-root-run" and len(value.strip()) > 0:
            parsed["root_run_id"] = value
        elif raw_key == "meterhold-root-cap" and _ASCII_DIGITS_RE.fullmatch(value):
            cap = int(value)
            if 0 <= cap <= _MAX_SAFE_INT:
                parsed["max_root_run_micro_usd"] = cap
    return parsed
