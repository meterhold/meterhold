"""Internal proxy, 3-tier context resolution, salvage rewrite, and partial-stream settlement helpers."""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass
import inspect
import math
from types import TracebackType
from typing import Any, Literal

from ..context import canonicalize_context_overrides, get_meterhold_context
from ..errors import MeterHoldConfigError
from ..lease import AsyncReservationLease, ReservationLease
from ..tokens import estimate_tokens
from ..types import CostCategory, LeaseView, LoopPolicy

_MISSING = object()


@dataclass(frozen=True)
class _WrapperDefaults:
    tenant_id: str | None = None
    default_max_output_tokens: int = 4096
    cost_category: CostCategory | None = None
    on_loop_or_run_cap: LoopPolicy = "throw"
    fallback_model: str | None = None
    settle_partial_on_abort: bool = True
    inject_stream_usage: bool = True
    run_id: str | None = None
    run_hard_cap_micro_usd: int | None = None
    root_run_id: str | None = None
    max_root_run_micro_usd: int | None = None
    lease_ttl_seconds: int | None = None
    max_identical_step_repeats: int | None = None


@dataclass(frozen=True)
class _ResolvedGovernance:
    reserve_request: dict[str, Any]
    estimated_input_tokens: int
    settle_partial_on_abort: bool
    inject_stream_usage: bool


def _validate_defaults(defaults: _WrapperDefaults) -> None:
    if (
        not isinstance(defaults.default_max_output_tokens, int)
        or isinstance(defaults.default_max_output_tokens, bool)
        or defaults.default_max_output_tokens <= 0
    ):
        raise MeterHoldConfigError("default_max_output_tokens must be a positive integer")
    if defaults.on_loop_or_run_cap not in ("throw", "salvage-final-answer"):
        raise MeterHoldConfigError('on_loop_or_run_cap must be "throw" or "salvage-final-answer"')


def _validate_sync_gate(gate: Any) -> None:
    open_fn = getattr(gate, "open_governed_lease", None)
    if not callable(open_fn):
        raise MeterHoldConfigError(
            "gate_or_tranche must be a MeterHoldClient or RunTranche implementing open_governed_lease"
        )
    if inspect.iscoroutinefunction(open_fn):
        raise MeterHoldConfigError(
            "Synchronous wrapper requires sync MeterHoldClient or RunTranche (got async gate/tranche)"
        )


def _validate_async_gate(gate: Any) -> None:
    open_fn = getattr(gate, "open_governed_lease", None)
    if not callable(open_fn):
        raise MeterHoldConfigError(
            "gate_or_tranche must be an AsyncMeterHoldClient or AsyncRunTranche implementing open_governed_lease"
        )
    if not inspect.iscoroutinefunction(open_fn):
        raise MeterHoldConfigError(
            "Asynchronous wrapper requires AsyncMeterHoldClient or AsyncRunTranche (got sync gate/tranche)"
        )


def _pop_meterhold_kwarg(provider_kwargs: dict[str, Any]) -> dict[str, Any]:
    raw_override = provider_kwargs.pop("meterhold", _MISSING)
    if raw_override is _MISSING or raw_override is None:
        return {}
    if not isinstance(raw_override, Mapping):
        raise MeterHoldConfigError("meterhold keyword argument must be a mapping or None")
    return canonicalize_context_overrides(raw_override)


def _resolve_call_governance(
    *,
    gate: Any,
    defaults: _WrapperDefaults,
    ctx_snapshot: Mapping[str, Any],
    call_override: Mapping[str, Any],
    requested_model: object,
    input_payloads: Sequence[Any],
    explicit_max_tokens: int | None,
) -> _ResolvedGovernance:
    merged: dict[str, Any] = {}

    # Seed tranche tenant_id (and run_id) if wrapping a RunTranche / AsyncRunTranche directly
    tranche_tenant = getattr(gate, "tenant_id", None)
    if isinstance(tranche_tenant, str) and len(tranche_tenant) > 0:
        merged["tenant_id"] = tranche_tenant

    tranche_run = getattr(gate, "run_id", None)
    has_bound_tranche_run = isinstance(tranche_run, str) and len(tranche_run) > 0
    if has_bound_tranche_run:
        merged["run_id"] = tranche_run

    # Tier 1: Bound wrapper defaults
    default_pairs: tuple[tuple[str, Any], ...] = (
        ("tenant_id", defaults.tenant_id),
        ("default_max_output_tokens", defaults.default_max_output_tokens),
        ("cost_category", defaults.cost_category),
        ("on_loop_or_run_cap", defaults.on_loop_or_run_cap),
        ("fallback_model", defaults.fallback_model),
        ("settle_partial_on_abort", defaults.settle_partial_on_abort),
        ("inject_stream_usage", defaults.inject_stream_usage),
        ("run_id", defaults.run_id),
        ("run_hard_cap_micro_usd", defaults.run_hard_cap_micro_usd),
        ("root_run_id", defaults.root_run_id),
        ("max_root_run_micro_usd", defaults.max_root_run_micro_usd),
        ("lease_ttl_seconds", defaults.lease_ttl_seconds),
        ("max_identical_step_repeats", defaults.max_identical_step_repeats),
    )
    for key, val in default_pairs:
        if val is not None:
            merged[key] = val

    # Tier 2: Active contextvars snapshot (never override a bound RunTranche's run_id with ambient run_id)
    for key, val in ctx_snapshot.items():
        if val is not None:
            if has_bound_tranche_run and key in ("run_id", "run_hard_cap_micro_usd"):
                continue
            merged[key] = val

    # Tier 3: Per-call meterhold={...} override (highest precedence)
    for key, val in call_override.items():
        if val is None:
            merged.pop(key, None)
        else:
            merged[key] = val

    tenant_id = merged.get("tenant_id")
    if not isinstance(tenant_id, str) or len(tenant_id.strip()) == 0:
        raise MeterHoldConfigError(
            "tenant_id is required (configure on wrapper, meterhold_context(...), or meterhold={...})"
        )

    if not isinstance(requested_model, str) or len(requested_model.strip()) == 0:
        raise MeterHoldConfigError("model / modelId must be a non-empty string")

    raw_est_in = merged.get("estimated_input_tokens")
    estimated_input_tokens = (
        int(raw_est_in)
        if isinstance(raw_est_in, (int, float)) and not isinstance(raw_est_in, bool)
        else estimate_tokens(list(input_payloads))
    )

    raw_max_out = merged.get("max_output_tokens")
    if isinstance(raw_max_out, (int, float)) and not isinstance(raw_max_out, bool):
        max_output_tokens = int(raw_max_out)
    elif explicit_max_tokens is not None:
        max_output_tokens = int(explicit_max_tokens)
    else:
        max_output_tokens = int(merged.get("default_max_output_tokens", defaults.default_max_output_tokens))

    reserve_req: dict[str, Any] = {
        "tenant_id": tenant_id,
        "model": requested_model,
        "estimated_input_tokens": estimated_input_tokens,
        "max_output_tokens": max_output_tokens,
        "on_loop_or_run_cap": merged.get("on_loop_or_run_cap", "throw"),
    }
    optional_keys = (
        "fallback_model",
        "cost_category",
        "run_id",
        "run_hard_cap_micro_usd",
        "root_run_id",
        "max_root_run_micro_usd",
        "step_fingerprint",
        "max_identical_step_repeats",
        "idempotency_key",
        "idempotency",
        "lease_ttl_seconds",
        "est_micro_usd",
        "cache_read_tokens",
        "cache_write_tokens",
        "reasoning_tokens",
    )
    for key in optional_keys:
        if key in merged and merged[key] is not None:
            reserve_req[key] = merged[key]

    return _ResolvedGovernance(
        reserve_request=reserve_req,
        estimated_input_tokens=estimated_input_tokens,
        settle_partial_on_abort=bool(merged.get("settle_partial_on_abort", True)),
        inject_stream_usage=bool(merged.get("inject_stream_usage", True)),
    )


def _accepts_kwarg(target: Callable[..., Any], kwarg_name: str) -> bool:
    try:
        sig = inspect.signature(target)
    except (TypeError, ValueError):
        return True
    for param in sig.parameters.values():
        if param.kind == inspect.Parameter.VAR_KEYWORD:
            return True
        if param.name == kwarg_name and param.kind in (
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.KEYWORD_ONLY,
        ):
            return True
    return False


def _get_field(obj: Any, key: str) -> Any:
    if obj is None:
        return None
    if isinstance(obj, Mapping):
        return obj.get(key)
    return getattr(obj, key, None)


def _as_non_neg_int(val: Any) -> int | None:
    if isinstance(val, bool) or val is None:
        return None
    if isinstance(val, int) and val >= 0:
        return val
    if isinstance(val, float) and math.isfinite(val) and val >= 0:
        return int(val)
    return None


class _AttributeProxy:
    """Lightweight non-mutating proxy delegating untouched attributes via __getattr__."""

    def __init__(self, target: Any) -> None:
        object.__setattr__(self, "_target", target)

    def __getattr__(self, name: str) -> Any:
        return getattr(object.__getattribute__(self, "_target"), name)


StreamEventInspector = Callable[[Any], tuple[dict[str, int], bool, int]]


class _ProviderStreamTracker:
    """Tracks content chunks, accumulated output chars, and incremental provider usage patches."""

    def __init__(
        self,
        *,
        estimated_input_tokens: int,
        settle_partial_on_abort: bool,
        inspector: StreamEventInspector,
    ) -> None:
        self.estimated_input_tokens = estimated_input_tokens
        self.settle_partial_on_abort = settle_partial_on_abort
        self.inspector = inspector
        self.has_content = False
        self.chars = 0
        self.observed_usage: dict[str, int] = {}
        self.finalized = False

    def record_event(self, event: Any) -> None:
        usage_patch, is_content, added_chars = self.inspector(event)
        if usage_patch:
            self.observed_usage.update(usage_patch)
        if is_content:
            self.has_content = True
        if added_chars > 0:
            self.has_content = True
            self.chars += added_chars

    def record_text_delta(self, text: str) -> None:
        self.has_content = True
        self.chars += len(text)

    def merge_usage(self, patch: Mapping[str, int]) -> None:
        if patch:
            self.observed_usage.update(patch)

    def build_completed_action(self) -> dict[str, Any]:
        usage = dict(self.observed_usage)
        if "outputTokens" not in usage and self.has_content:
            usage["outputTokens"] = max(1, math.ceil(self.chars / 4)) if self.chars > 0 else 0
        if "inputTokens" not in usage:
            usage["inputTokens"] = self.estimated_input_tokens
        if usage:
            return {"outcome": "COMPLETED", "usage": usage}
        return {"outcome": "COMPLETED"}

    def build_abort_or_error_action(self) -> dict[str, Any]:
        if not self.settle_partial_on_abort or (not self.has_content and not self.observed_usage):
            return {"outcome": "CANCELLED"}
        usage = dict(self.observed_usage)
        if "inputTokens" not in usage:
            usage["inputTokens"] = self.estimated_input_tokens
        if "outputTokens" not in usage:
            usage["outputTokens"] = max(1, math.ceil(self.chars / 4)) if self.has_content else 0
        return {"outcome": "COMPLETED", "usage": usage}


class _ManagedSyncStream:
    """Sync stream wrapper enforcing partial-stream disconnect and mid-stream error settlement."""

    def __init__(
        self,
        raw_stream: Any,
        lease: ReservationLease,
        tracker: _ProviderStreamTracker,
    ) -> None:
        object.__setattr__(self, "_raw_stream", raw_stream)
        object.__setattr__(self, "_lease", lease)
        object.__setattr__(self, "_tracker", tracker)
        object.__setattr__(self, "_direct_iter", None)
        object.__setattr__(self, "_raw_closed", False)

    def _finalize_once(self, action: Mapping[str, Any]) -> None:
        tracker: _ProviderStreamTracker = object.__getattribute__(self, "_tracker")
        if tracker.finalized:
            return
        tracker.finalized = True
        lease: ReservationLease = object.__getattribute__(self, "_lease")
        lease.finalize(action)

    def _close_raw_once(self) -> None:
        if object.__getattribute__(self, "_raw_closed"):
            return
        object.__setattr__(self, "_raw_closed", True)
        raw_stream = object.__getattribute__(self, "_raw_stream")
        close_fn = getattr(raw_stream, "close", None)
        if callable(close_fn):
            try:
                close_fn()
            except Exception:
                pass

    def close(self) -> None:
        tracker: _ProviderStreamTracker = object.__getattribute__(self, "_tracker")
        self._finalize_once(tracker.build_abort_or_error_action())
        self._close_raw_once()

    def __enter__(self) -> _ManagedSyncStream:
        raw_stream = object.__getattribute__(self, "_raw_stream")
        enter_fn = getattr(raw_stream, "__enter__", None)
        if callable(enter_fn):
            enter_fn()
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> Literal[False]:
        try:
            self.close()
        finally:
            raw_stream = object.__getattribute__(self, "_raw_stream")
            exit_fn = getattr(raw_stream, "__exit__", None)
            if callable(exit_fn):
                try:
                    exit_fn(exc_type, exc, tb)
                except Exception:
                    pass
        return False

    def __iter__(self) -> Iterator[Any]:
        raw_stream = object.__getattribute__(self, "_raw_stream")
        tracker: _ProviderStreamTracker = object.__getattribute__(self, "_tracker")
        iterator = iter(raw_stream)
        try:
            for item in iterator:
                tracker.record_event(item)
                yield item
            self._finalize_once(tracker.build_completed_action())
        except BaseException:
            self._finalize_once(tracker.build_abort_or_error_action())
            raise
        finally:
            self._finalize_once(tracker.build_abort_or_error_action())
            iter_close = getattr(iterator, "close", None)
            if callable(iter_close):
                try:
                    iter_close()
                except Exception:
                    pass
            self._close_raw_once()

    def __next__(self) -> Any:
        direct_iter = object.__getattribute__(self, "_direct_iter")
        if direct_iter is None:
            direct_iter = self.__iter__()
            object.__setattr__(self, "_direct_iter", direct_iter)
        return next(direct_iter)

    def __getattr__(self, name: str) -> Any:
        return getattr(object.__getattribute__(self, "_raw_stream"), name)


class _ManagedAsyncStream:
    """Async stream wrapper enforcing partial-stream disconnect and mid-stream error settlement."""

    def __init__(
        self,
        raw_stream: Any,
        lease: AsyncReservationLease,
        tracker: _ProviderStreamTracker,
    ) -> None:
        object.__setattr__(self, "_raw_stream", raw_stream)
        object.__setattr__(self, "_lease", lease)
        object.__setattr__(self, "_tracker", tracker)
        object.__setattr__(self, "_direct_aiter", None)
        object.__setattr__(self, "_raw_closed", False)

    async def _finalize_once(self, action: Mapping[str, Any]) -> None:
        tracker: _ProviderStreamTracker = object.__getattribute__(self, "_tracker")
        if tracker.finalized:
            return
        tracker.finalized = True
        lease: AsyncReservationLease = object.__getattribute__(self, "_lease")
        await lease.finalize(action)

    async def _close_raw_once(self) -> None:
        if object.__getattribute__(self, "_raw_closed"):
            return
        object.__setattr__(self, "_raw_closed", True)
        raw_stream = object.__getattribute__(self, "_raw_stream")
        aclose_fn = getattr(raw_stream, "aclose", None)
        if callable(aclose_fn):
            try:
                res = aclose_fn()
                if hasattr(res, "__await__"):
                    await res
            except Exception:
                pass
        else:
            close_fn = getattr(raw_stream, "close", None)
            if callable(close_fn):
                try:
                    res = close_fn()
                    if hasattr(res, "__await__"):
                        await res
                except Exception:
                    pass

    async def aclose(self) -> None:
        tracker: _ProviderStreamTracker = object.__getattribute__(self, "_tracker")
        await self._finalize_once(tracker.build_abort_or_error_action())
        await self._close_raw_once()

    close = aclose

    async def __aenter__(self) -> _ManagedAsyncStream:
        raw_stream = object.__getattribute__(self, "_raw_stream")
        aenter_fn = getattr(raw_stream, "__aenter__", None)
        if callable(aenter_fn):
            await aenter_fn()
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> Literal[False]:
        try:
            await self.aclose()
        finally:
            raw_stream = object.__getattribute__(self, "_raw_stream")
            aexit_fn = getattr(raw_stream, "__aexit__", None)
            if callable(aexit_fn):
                try:
                    await aexit_fn(exc_type, exc, tb)
                except Exception:
                    pass
        return False

    async def __aiter__(self) -> AsyncIterator[Any]:
        raw_stream = object.__getattribute__(self, "_raw_stream")
        tracker: _ProviderStreamTracker = object.__getattribute__(self, "_tracker")
        aiterator = aiter(raw_stream)
        try:
            async for item in aiterator:
                tracker.record_event(item)
                yield item
            await self._finalize_once(tracker.build_completed_action())
        except BaseException:
            await self._finalize_once(tracker.build_abort_or_error_action())
            raise
        finally:
            await self._finalize_once(tracker.build_abort_or_error_action())
            iter_aclose = getattr(aiterator, "aclose", None)
            if callable(iter_aclose):
                try:
                    await iter_aclose()
                except Exception:
                    pass
            await self._close_raw_once()

    async def __anext__(self) -> Any:
        direct_aiter = object.__getattribute__(self, "_direct_aiter")
        if direct_aiter is None:
            direct_aiter = self.__aiter__()
            object.__setattr__(self, "_direct_aiter", direct_aiter)
        return await anext(direct_aiter)

    def __getattr__(self, name: str) -> Any:
        return getattr(object.__getattribute__(self, "_raw_stream"), name)


def _apply_salvage_strip_tools(provider_kwargs: dict[str, Any]) -> None:
    provider_kwargs.pop("tools", None)
    provider_kwargs.pop("tool_choice", None)
    provider_kwargs.pop("toolConfig", None)


def _sync_acquire_view(gate: Any, reserve_request: Mapping[str, Any]) -> LeaseView[ReservationLease]:
    view: LeaseView[ReservationLease] = gate.open_governed_lease(reserve_request)
    return view


async def _async_acquire_view(
    gate: Any,
    reserve_request: Mapping[str, Any],
) -> LeaseView[AsyncReservationLease]:
    view: LeaseView[AsyncReservationLease] = await gate.open_governed_lease(reserve_request)
    return view
