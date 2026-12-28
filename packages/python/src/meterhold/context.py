"""Task- and thread-local multi-tenant scoping context backed by contextvars.ContextVar."""

from __future__ import annotations

from collections.abc import Mapping
from contextvars import ContextVar, Token
from dataclasses import dataclass
from types import MappingProxyType, TracebackType
from typing import Any, Literal

from .types import CostCategory, camel_to_snake

_EMPTY_CONTEXT: Mapping[str, Any] = MappingProxyType({})
_METERHOLD_CONTEXT_VAR: ContextVar[Mapping[str, Any]] = ContextVar(
    "meterhold_context",
    default=_EMPTY_CONTEXT,
)


@dataclass(frozen=True, slots=True)
class MeterHoldContext:
    """Frozen immutable value-object snapshot of the active MeterHold scoping context."""

    tenant_id: str | None = None
    run_id: str | None = None
    root_run_id: str | None = None
    max_root_run_micro_usd: int | None = None
    cost_category: CostCategory | None = None
    fallback_model: str | None = None

    @classmethod
    def from_mapping(cls, mapping: Mapping[str, Any] | None = None) -> MeterHoldContext:
        """Build an immutable MeterHoldContext snapshot from a snake_case or camelCase mapping."""
        if not mapping:
            return _EMPTY_TYPED_CONTEXT
        norm = canonicalize_context_overrides(mapping)
        raw_tenant = norm.get("tenant_id")
        raw_run = norm.get("run_id")
        raw_root = norm.get("root_run_id")
        raw_max_root = norm.get("max_root_run_micro_usd")
        raw_cat = norm.get("cost_category")
        raw_fb = norm.get("fallback_model")

        max_root: int | None = (
            int(raw_max_root)
            if isinstance(raw_max_root, (int, float)) and not isinstance(raw_max_root, bool)
            else None
        )
        cost_cat: CostCategory | None = (
            raw_cat if raw_cat in ("COGS", "R_AND_D", "EVAL") else None
        )
        return cls(
            tenant_id=raw_tenant if isinstance(raw_tenant, str) and len(raw_tenant) > 0 else None,
            run_id=raw_run if isinstance(raw_run, str) and len(raw_run) > 0 else None,
            root_run_id=raw_root if isinstance(raw_root, str) and len(raw_root) > 0 else None,
            max_root_run_micro_usd=max_root,
            cost_category=cost_cat,
            fallback_model=raw_fb if isinstance(raw_fb, str) and len(raw_fb) > 0 else None,
        )

    @property
    def tenantId(self) -> str | None:  # noqa: N802
        return self.tenant_id

    @property
    def runId(self) -> str | None:  # noqa: N802
        return self.run_id

    @property
    def rootRunId(self) -> str | None:  # noqa: N802
        return self.root_run_id

    @property
    def maxRootRunMicroUsd(self) -> int | None:  # noqa: N802
        return self.max_root_run_micro_usd

    @property
    def costCategory(self) -> CostCategory | None:  # noqa: N802
        return self.cost_category

    @property
    def fallbackModel(self) -> str | None:  # noqa: N802
        return self.fallback_model


_EMPTY_TYPED_CONTEXT = MeterHoldContext()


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


def get_typed_meterhold_context() -> MeterHoldContext:
    """Return a frozen, slotted MeterHoldContext value object for the current task/thread."""
    current = _METERHOLD_CONTEXT_VAR.get()
    if not current:
        return _EMPTY_TYPED_CONTEXT
    return MeterHoldContext.from_mapping(current)


class _MeterHoldContextManager:
    """Dual sync (`with`) and async (`async with`) context manager resetting its ContextVar token on exit."""

    __slots__ = ("_overrides", "_token")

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
    "MeterHoldContext",
    "canonicalize_context_overrides",
    "get_meterhold_context",
    "get_typed_meterhold_context",
    "meterhold_context",
]
