"""Task- and thread-local multi-tenant scoping context backed by contextvars.ContextVar."""

from __future__ import annotations

from collections.abc import Mapping
from contextvars import ContextVar, Token
from types import MappingProxyType, TracebackType
from typing import Any, Literal

from .types import camel_to_snake

_EMPTY_CONTEXT: Mapping[str, Any] = MappingProxyType({})
_METERHOLD_CONTEXT_VAR: ContextVar[Mapping[str, Any]] = ContextVar(
    "meterhold_context",
    default=_EMPTY_CONTEXT,
)


def canonicalize_context_overrides(
    mapping: Mapping[str, Any] | None = None,
    kwargs: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Normalize snake_case and camelCase MeterHold scoping keys into canonical snake_case."""
    out: dict[str, Any] = {}
    if mapping is not None:
        for k, v in mapping.items():
            out[camel_to_snake(str(k))] = v
    if kwargs is not None:
        for k, v in kwargs.items():
            out[camel_to_snake(str(k))] = v
    return out


def get_meterhold_context() -> Mapping[str, Any]:
    """Return an immutable snapshot of the active MeterHold scoping context for the current task/thread."""
    return _METERHOLD_CONTEXT_VAR.get()


class _MeterHoldContextManager:
    """Dual sync (`with`) and async (`async with`) context manager resetting its ContextVar token on exit."""

    def __init__(self, overrides: Mapping[str, Any]) -> None:
        self._overrides = dict(overrides)
        self._token: Token[Mapping[str, Any]] | None = None

    def __enter__(self) -> Mapping[str, Any]:
        current = dict(_METERHOLD_CONTEXT_VAR.get())
        for key, val in self._overrides.items():
            if val is None:
                current.pop(key, None)
            else:
                current[key] = val
        frozen = MappingProxyType(current)
        self._token = _METERHOLD_CONTEXT_VAR.set(frozen)
        return frozen

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> Literal[False]:
        if self._token is not None:
            _METERHOLD_CONTEXT_VAR.reset(self._token)
            self._token = None
        return False

    async def __aenter__(self) -> Mapping[str, Any]:
        return self.__enter__()

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> Literal[False]:
        return self.__exit__(exc_type, exc, tb)


def meterhold_context(
    mapping: Mapping[str, Any] | None = None,
    /,
    **overrides: Any,
) -> _MeterHoldContextManager:
    """Bind multi-tenant MeterHold scoping overrides (`tenant_id`, `run_id`, `cost_category`, etc.) in a ContextVar."""
    normalized = canonicalize_context_overrides(mapping, overrides)
    return _MeterHoldContextManager(normalized)


__all__ = [
    "canonicalize_context_overrides",
    "get_meterhold_context",
    "meterhold_context",
]
