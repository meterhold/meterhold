"""Deterministic RFC 8785 JCS SHA-256 step fingerprinting matching @meterhold/sdk."""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Mapping, Sequence
from typing import Any

_MAX_SAFE_INT = 9_007_199_254_740_991


def _utf16_sort_key(key: str) -> bytes:
    """Order object keys by UTF-16 code units per RFC 8785 §3.2.3 and JavaScript < / >."""
    return key.encode("utf-16-be")


def _canonicalize(value: Any) -> Any:
    if value is None or isinstance(value, (bool, str, int)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("Non-finite float cannot be serialized to RFC 8785 canonical JSON")
        if value == 0.0:
            return 0
        if value.is_integer() and -_MAX_SAFE_INT <= int(value) <= _MAX_SAFE_INT:
            return int(value)
        return value
    if isinstance(value, Mapping):
        ordered: dict[str, Any] = {}
        str_items = [(str(k), v) for k, v in value.items()]
        for key, item in sorted(str_items, key=lambda pair: _utf16_sort_key(pair[0])):
            ordered[key] = _canonicalize(item)
        return ordered
    if isinstance(value, Sequence) and not isinstance(value, (bytes, bytearray)):
        return [_canonicalize(entry) for entry in value]
    raise TypeError(f"Unsupported type for RFC 8785 step hashing: {type(value).__name__}")


def hash_step(
    tool_name: str | Mapping[str, Any],
    canonical_args: Any = None,
    error_code: str | None = None,
) -> str:
    """Hash only the step identity (toolName, canonicalArgs, errorCode), ignoring prompts."""
    if isinstance(tool_name, Mapping):
        raw_map = tool_name
        resolved_tool = raw_map.get("tool_name") if "tool_name" in raw_map else raw_map.get("toolName")
        if not isinstance(resolved_tool, str):
            raise ValueError("hash_step mapping requires a string 'tool_name' or 'toolName'")
        resolved_args = (
            raw_map["canonical_args"]
            if "canonical_args" in raw_map
            else raw_map.get("canonicalArgs")
        )
        resolved_error = (
            raw_map["error_code"]
            if "error_code" in raw_map
            else raw_map.get("errorCode")
        )
    else:
        resolved_tool = tool_name
        resolved_args = canonical_args
        resolved_error = error_code

    envelope = _canonicalize(
        {
            "canonicalArgs": resolved_args if resolved_args is not None else None,
            "errorCode": resolved_error if resolved_error is not None else None,
            "toolName": resolved_tool,
        }
    )
    serialized = json.dumps(
        envelope,
        sort_keys=False,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()
