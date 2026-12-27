"""Text and multimodal-safe pre-flight token estimation helpers."""

from __future__ import annotations

import math
import re
from collections.abc import Mapping, Sequence
from typing import Any

MEDIA_BLOCK_ESTIMATED_TOKENS: int = 1600

_MEDIA_BLOCK_TYPES: frozenset[str] = frozenset(
    {
        "image",
        "image_url",
        "input_image",
        "document",
        "file",
        "audio",
        "input_audio",
        "video",
        "input_video",
    }
)

_MEDIA_DICT_KEYS: frozenset[str] = frozenset(
    {
        "image",
        "image_url",
        "input_image",
        "document",
        "input_audio",
        "inline_data",
        "inlineData",
        "file_data",
        "fileData",
    }
)

_METADATA_SKIP_KEYS: frozenset[str] = frozenset({"role", "type"})
_BASE64_CHARS: frozenset[str] = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=_-"
)
_INLINE_DATA_URI_RE = re.compile(r"data:[^,\s]{0,200};base64,", re.IGNORECASE)


def estimate_tokens_from_text(text: str) -> int:
    """Estimate token count from UTF-8 byte length (`ceil(utf8_bytes / 3.5)`)."""
    if not text:
        return 0
    return math.ceil(len(text.encode("utf-8")) / 3.5)


def _estimate_string_tokens(value: str) -> int:
    if not value:
        return 0
    # Fast O(1) check on prefix so multi-megabyte data URIs never get scanned or UTF-8 encoded.
    head = value[:256].lstrip().lower()
    if head.startswith("data:") and ";base64," in head:
        return MEDIA_BLOCK_ESTIMATED_TOKENS

    # Check for embedded inline `data:<mime>;base64,<payload>` spans inside larger prompt text.
    first_match = _INLINE_DATA_URI_RE.search(value)
    if first_match is None:
        return estimate_tokens_from_text(value)

    total_tokens = 0
    cursor = 0
    n = len(value)
    match: re.Match[str] | None = first_match
    while match is not None:
        start = match.start()
        if start > cursor:
            total_tokens += estimate_tokens_from_text(value[cursor:start])
        total_tokens += MEDIA_BLOCK_ESTIMATED_TOKENS
        end = match.end()
        while end < n and value[end] in _BASE64_CHARS:
            end += 1
        cursor = end
        match = _INLINE_DATA_URI_RE.search(value, cursor)
    if cursor < n:
        total_tokens += estimate_tokens_from_text(value[cursor:])
    return total_tokens


def estimate_tokens(payload: Any) -> int:
    """Estimate pre-flight tokens while replacing base64/bytes/media blocks with 1,600 tokens."""
    return _walk(payload, set())


def _walk(value: Any, seen: set[int]) -> int:
    if value is None or isinstance(value, bool):
        return 0
    if isinstance(value, str):
        return _estimate_string_tokens(value)
    if isinstance(value, (bytes, bytearray, memoryview)):
        return MEDIA_BLOCK_ESTIMATED_TOKENS
    if isinstance(value, (int, float)):
        return estimate_tokens_from_text(str(value))

    obj_id = id(value)
    if obj_id in seen:
        return 0

    if isinstance(value, Mapping):
        seen.add(obj_id)
        try:
            block_type = value.get("type")
            if isinstance(block_type, str) and block_type.lower() in _MEDIA_BLOCK_TYPES:
                return MEDIA_BLOCK_ESTIMATED_TOKENS

            total = 0
            for raw_key, item in value.items():
                key = str(raw_key)
                if key in _METADATA_SKIP_KEYS:
                    continue
                if key in _MEDIA_DICT_KEYS and isinstance(
                    item, (Mapping, bytes, bytearray, memoryview, str)
                ):
                    total += MEDIA_BLOCK_ESTIMATED_TOKENS
                else:
                    total += _walk(item, seen)
            return total
        finally:
            seen.discard(obj_id)

    if isinstance(value, (Sequence, set, frozenset)):
        seen.add(obj_id)
        try:
            return sum(_walk(entry, seen) for entry in value)
        finally:
            seen.discard(obj_id)

    # Support provider SDK model instances (e.g. Pydantic BaseModel or dataclass messages).
    model_dump = getattr(value, "model_dump", None)
    if callable(model_dump):
        seen.add(obj_id)
        try:
            return _walk(model_dump(), seen)
        finally:
            seen.discard(obj_id)

    obj_dict = getattr(value, "__dict__", None)
    if isinstance(obj_dict, Mapping):
        seen.add(obj_id)
        try:
            return _walk(obj_dict, seen)
        finally:
            seen.discard(obj_id)

    return 0
