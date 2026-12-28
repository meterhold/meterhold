"""Adapter-backed, signature-preserving agent step decorator for LangGraph and OpenAI Agents SDK."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping
from contextvars import ContextVar
import functools
import inspect
import math
from typing import Any, Literal, TypeVar, overload

from ..context import get_typed_meterhold_context
from ..errors import MeterHoldConfigError, MeterHoldDeniedError
from ..hash_step import hash_step
from ..lease import AsyncReservationLease, ReservationLease
from ..types import CostCategory, LeaseView, LoopPolicy, normalize_usage_dict

F = TypeVar("F", bound=Callable[..., Any])

_ACTIVE_LEASE_VIEW_VAR: ContextVar[LeaseView[Any] | None] = ContextVar(
    "meterhold_active_step_lease_view",
    default=None,
)


def get_current_lease_view() -> LeaseView[Any] | None:
    """Return the active LeaseView inside a @guard_agent_step decorated function, or None outside."""
    return _ACTIVE_LEASE_VIEW_VAR.get()


class _SyncStepGateAdapter:
    """Uniform synchronous step-execution adapter wrapping RunTranche or MeterHoldClient."""

    __slots__ = (
        "_bound_cost_category",
        "_bound_fallback_model",
        "_bound_run_hard_cap_micro_usd",
        "_bound_run_id",
        "_bound_tenant_id",
        "_open_governed_lease",
    )

    def __init__(self, target: Any) -> None:
        open_fn = getattr(target, "open_governed_lease", None)
        if not callable(open_fn):
            raise MeterHoldConfigError(
                "gate_or_tranche must be a MeterHoldClient or RunTranche implementing open_governed_lease"
            )
        if inspect.iscoroutinefunction(open_fn):
            raise MeterHoldConfigError(
                "Synchronous step function requires sync MeterHoldClient or RunTranche (got async gate/tranche)"
            )
        self._open_governed_lease: Callable[[Mapping[str, Any]], LeaseView[ReservationLease]] = open_fn
        raw_tenant = getattr(target, "tenant_id", None)
        raw_run = getattr(target, "run_id", None)
        raw_cap = getattr(target, "run_hard_cap_micro_usd", None)
        raw_cat = getattr(target, "cost_category", None)
        raw_fb = getattr(target, "fallback_model", None)
        self._bound_tenant_id: str | None = (
            raw_tenant if isinstance(raw_tenant, str) and len(raw_tenant) > 0 else None
        )
        self._bound_run_id: str | None = (
            raw_run if isinstance(raw_run, str) and len(raw_run) > 0 else None
        )
        self._bound_run_hard_cap_micro_usd: int | None = (
            int(raw_cap) if isinstance(raw_cap, int) and not isinstance(raw_cap, bool) else None
        )
        self._bound_cost_category: CostCategory | None = (
            raw_cat if raw_cat in ("COGS", "R_AND_D", "EVAL") else None
        )
        self._bound_fallback_model: str | None = (
            raw_fb if isinstance(raw_fb, str) and len(raw_fb) > 0 else None
        )

    @property
    def bound_tenant_id(self) -> str | None:
        return self._bound_tenant_id

    @property
    def bound_run_id(self) -> str | None:
        return self._bound_run_id

    @property
    def bound_run_hard_cap_micro_usd(self) -> int | None:
        return self._bound_run_hard_cap_micro_usd

    @property
    def bound_cost_category(self) -> CostCategory | None:
        return self._bound_cost_category

    @property
    def bound_fallback_model(self) -> str | None:
        return self._bound_fallback_model

    def acquire_view(self, request: Mapping[str, Any]) -> LeaseView[ReservationLease]:
        return self._open_governed_lease(request)


class _AsyncStepGateAdapter:
    """Uniform asynchronous step-execution adapter wrapping AsyncRunTranche or AsyncMeterHoldClient."""

    __slots__ = (
        "_bound_cost_category",
        "_bound_fallback_model",
        "_bound_run_hard_cap_micro_usd",
        "_bound_run_id",
        "_bound_tenant_id",
        "_open_governed_lease",
    )

    def __init__(self, target: Any) -> None:
        open_fn = getattr(target, "open_governed_lease", None)
        if not callable(open_fn):
            raise MeterHoldConfigError(
                "gate_or_tranche must be an AsyncMeterHoldClient or AsyncRunTranche implementing open_governed_lease"
            )
        if not inspect.iscoroutinefunction(open_fn):
            raise MeterHoldConfigError(
                "Asynchronous step function requires AsyncMeterHoldClient or AsyncRunTranche (got sync gate/tranche)"
            )
        self._open_governed_lease: Callable[
            [Mapping[str, Any]], Awaitable[LeaseView[AsyncReservationLease]]
        ] = open_fn
        raw_tenant = getattr(target, "tenant_id", None)
        raw_run = getattr(target, "run_id", None)
        raw_cap = getattr(target, "run_hard_cap_micro_usd", None)
        raw_cat = getattr(target, "cost_category", None)
        raw_fb = getattr(target, "fallback_model", None)
        self._bound_tenant_id: str | None = (
            raw_tenant if isinstance(raw_tenant, str) and len(raw_tenant) > 0 else None
        )
        self._bound_run_id: str | None = (
            raw_run if isinstance(raw_run, str) and len(raw_run) > 0 else None
        )
        self._bound_run_hard_cap_micro_usd: int | None = (
            int(raw_cap) if isinstance(raw_cap, int) and not isinstance(raw_cap, bool) else None
        )
        self._bound_cost_category: CostCategory | None = (
            raw_cat if raw_cat in ("COGS", "R_AND_D", "EVAL") else None
        )
        self._bound_fallback_model: str | None = (
            raw_fb if isinstance(raw_fb, str) and len(raw_fb) > 0 else None
        )

    @property
    def bound_tenant_id(self) -> str | None:
        return self._bound_tenant_id

    @property
    def bound_run_id(self) -> str | None:
        return self._bound_run_id

    @property
    def bound_run_hard_cap_micro_usd(self) -> int | None:
        return self._bound_run_hard_cap_micro_usd

    @property
    def bound_cost_category(self) -> CostCategory | None:
        return self._bound_cost_category

    @property
    def bound_fallback_model(self) -> str | None:
        return self._bound_fallback_model

    async def acquire_view(self, request: Mapping[str, Any]) -> LeaseView[AsyncReservationLease]:
        return await self._open_governed_lease(request)


def _extract_result_usage(
    view: LeaseView[Any],
    result: Any,
    extract_usage: Callable[[Any], Mapping[str, Any] | None] | None,
    *,
    kind: Literal["llm", "action"] = "llm",
    default_action_micro_usd: int | None = None,
) -> dict[str, int]:
    usage: dict[str, int] = {}
    if view._recorded_usage is not None:
        usage = dict(view._recorded_usage)
    elif extract_usage is not None:
        extracted = extract_usage(result)
        usage = normalize_usage_dict(extracted if isinstance(extracted, Mapping) else None)
    elif isinstance(result, Mapping):
        nested = result.get("usage")
        usage = normalize_usage_dict(nested if isinstance(nested, Mapping) else None)
        usage.update(normalize_usage_dict(result))
    else:
        raw_usage = getattr(result, "usage", None)
        if isinstance(raw_usage, Mapping):
            usage = normalize_usage_dict(raw_usage)
        elif raw_usage is not None:
            usage_attrs = getattr(raw_usage, "__dict__", None)
            if isinstance(usage_attrs, Mapping):
                usage = normalize_usage_dict(usage_attrs)

    if (
        kind == "action"
        and default_action_micro_usd is not None
        and "actualMicroUsd" not in usage
        and "actual_micro_usd" not in usage
    ):
        usage["actual_micro_usd"] = int(default_action_micro_usd)
    return usage


def _build_step_reserve_request(
    *,
    adapter_tenant_id: str | None,
    adapter_run_id: str | None,
    adapter_run_hard_cap: int | None,
    adapter_cost_category: CostCategory | None,
    adapter_fallback_model: str | None,
    resolved_step_name: str,
    kind: Literal["llm", "action"],
    model: str | Callable[..., str] | None,
    est_micro_usd: int | float | Callable[..., int | float] | None,
    estimated_input_tokens: int | Callable[..., int] | None,
    max_output_tokens: int,
    tenant_id: str | Callable[..., str | None] | None,
    run_id: str | Callable[..., str | None] | None,
    run_hard_cap_micro_usd: int | None,
    root_run_id: str | None,
    max_root_run_micro_usd: int | None,
    cost_category: CostCategory | None,
    fallback_model: str | None,
    on_loop_or_run_cap: LoopPolicy,
    max_identical_step_repeats: int | None,
    state_to_args: Callable[..., Any] | None,
    args: tuple[Any, ...],
    kwargs: Mapping[str, Any],
) -> dict[str, Any]:
    ctx = get_typed_meterhold_context()

    call_tenant = tenant_id(*args, **kwargs) if callable(tenant_id) else tenant_id
    explicit_tenant = call_tenant if call_tenant is not None else adapter_tenant_id

    if explicit_tenant is not None:
        if not isinstance(explicit_tenant, str) or len(explicit_tenant.strip()) == 0:
            raise MeterHoldDeniedError(
                "VALIDATION_ERROR",
                400,
                {"error": "VALIDATION_ERROR", "message": "tenant_id is required"},
            )
        if ctx.tenant_id is not None and explicit_tenant != ctx.tenant_id:
            raise MeterHoldDeniedError(
                "VALIDATION_ERROR",
                400,
                {
                    "error": "VALIDATION_ERROR",
                    "message": "tenant_id conflicts with active MeterHold context",
                },
            )
        resolved_tenant = explicit_tenant
    elif ctx.tenant_id is not None:
        resolved_tenant = ctx.tenant_id
    else:
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {"error": "VALIDATION_ERROR", "message": "tenant_id is required"},
        )

    call_run = run_id(*args, **kwargs) if callable(run_id) else run_id
    if adapter_run_id is not None:
        resolved_run_id: str | None = adapter_run_id
    elif isinstance(call_run, str) and len(call_run) > 0:
        resolved_run_id = call_run
    else:
        resolved_run_id = ctx.run_id

    resolved_run_cap = (
        adapter_run_hard_cap
        if adapter_run_id is not None
        else run_hard_cap_micro_usd
    )
    resolved_root_id = root_run_id if root_run_id is not None else ctx.root_run_id
    resolved_root_cap = (
        max_root_run_micro_usd
        if max_root_run_micro_usd is not None
        else (ctx.max_root_run_micro_usd if resolved_root_id == ctx.root_run_id else None)
    )
    resolved_category = (
        cost_category
        if cost_category is not None
        else (ctx.cost_category if ctx.cost_category is not None else adapter_cost_category)
    )
    resolved_fallback = (
        fallback_model
        if fallback_model is not None
        else (ctx.fallback_model if ctx.fallback_model is not None else adapter_fallback_model)
    )

    extracted_args = state_to_args(*args, **kwargs) if state_to_args is not None else None
    fingerprint = hash_step(resolved_step_name, extracted_args)

    raw_est = est_micro_usd(*args, **kwargs) if callable(est_micro_usd) else est_micro_usd
    resolved_est = (
        math.ceil(float(raw_est))
        if isinstance(raw_est, (int, float)) and not isinstance(raw_est, bool)
        else None
    )

    req: dict[str, Any] = {
        "tenant_id": resolved_tenant,
        "kind": kind,
        "on_loop_or_run_cap": on_loop_or_run_cap,
    }

    if kind == "action":
        req["action_name"] = resolved_step_name
        req["max_output_tokens"] = 0
        if resolved_est is None or resolved_est <= 0:
            raise MeterHoldConfigError("guard_agent_step(kind='action') requires positive est_micro_usd")
        req["est_micro_usd"] = resolved_est
        if resolved_run_id is not None and resolved_run_cap is None and adapter_run_id is None:
            resolved_run_cap = resolved_est
    else:
        resolved_model = model(*args, **kwargs) if callable(model) else model
        if not isinstance(resolved_model, str) or len(resolved_model.strip()) == 0:
            raise MeterHoldConfigError("guard_agent_step(kind='llm') requires a non-empty model")
        req["model"] = resolved_model
        raw_in_tok = (
            estimated_input_tokens(*args, **kwargs)
            if callable(estimated_input_tokens)
            else estimated_input_tokens
        )
        req["estimated_input_tokens"] = int(raw_in_tok) if raw_in_tok is not None else 0
        req["max_output_tokens"] = int(max_output_tokens)
        if resolved_est is not None:
            req["est_micro_usd"] = resolved_est

    if resolved_run_id is not None:
        req["run_id"] = resolved_run_id
        req["step_fingerprint"] = fingerprint
        if resolved_run_cap is not None and adapter_run_id is None:
            req["run_hard_cap_micro_usd"] = int(resolved_run_cap)

    if resolved_root_id is not None and resolved_root_cap is not None and adapter_run_id is None:
        req["root_run_id"] = resolved_root_id
        req["max_root_run_micro_usd"] = int(resolved_root_cap)

    if resolved_category is not None:
        req["cost_category"] = resolved_category
    if resolved_fallback is not None:
        req["fallback_model"] = resolved_fallback
    if max_identical_step_repeats is not None:
        req["max_identical_step_repeats"] = int(max_identical_step_repeats)

    return req


@overload
def guard_agent_step(
    gate_or_tranche: Any,
    *,
    step_name: str | None = ...,
    kind: Literal["llm", "action"] = ...,
    model: str | Callable[..., str] | None = ...,
    est_micro_usd: int | float | Callable[..., int | float] | None = ...,
    estimated_input_tokens: int | Callable[..., int] | None = ...,
    max_output_tokens: int = ...,
    tenant_id: str | Callable[..., str | None] | None = ...,
    run_id: str | Callable[..., str | None] | None = ...,
    run_hard_cap_micro_usd: int | None = ...,
    root_run_id: str | None = ...,
    max_root_run_micro_usd: int | None = ...,
    cost_category: CostCategory | None = ...,
    fallback_model: str | None = ...,
    on_loop_or_run_cap: LoopPolicy = ...,
    max_identical_step_repeats: int | None = ...,
    state_to_args: Callable[..., Any] | None = ...,
    extract_usage: Callable[[Any], Mapping[str, Any] | None] | None = ...,
    on_salvage: Callable[..., Any] | None = ...,
) -> Callable[[F], F]: ...


def guard_agent_step(
    gate_or_tranche: Any,
    *,
    step_name: str | None = None,
    kind: Literal["llm", "action"] = "llm",
    model: str | Callable[..., str] | None = None,
    est_micro_usd: int | float | Callable[..., int | float] | None = None,
    estimated_input_tokens: int | Callable[..., int] | None = None,
    max_output_tokens: int = 4096,
    tenant_id: str | Callable[..., str | None] | None = None,
    run_id: str | Callable[..., str | None] | None = None,
    run_hard_cap_micro_usd: int | None = None,
    root_run_id: str | None = None,
    max_root_run_micro_usd: int | None = None,
    cost_category: CostCategory | None = None,
    fallback_model: str | None = None,
    on_loop_or_run_cap: LoopPolicy = "throw",
    max_identical_step_repeats: int | None = None,
    state_to_args: Callable[..., Any] | None = None,
    extract_usage: Callable[[Any], Mapping[str, Any] | None] | None = None,
    on_salvage: Callable[..., Any] | None = None,
) -> Callable[[F], F]:
    """Decorate a sync or async agent node/tool function with MeterHold pre-execution holds and signature preservation."""
    if kind not in ("llm", "action"):
        raise MeterHoldConfigError('kind must be "llm" or "action"')
    if on_loop_or_run_cap not in ("throw", "salvage-final-answer"):
        raise MeterHoldConfigError('on_loop_or_run_cap must be "throw" or "salvage-final-answer"')
    if not isinstance(max_output_tokens, int) or isinstance(max_output_tokens, bool) or max_output_tokens <= 0:
        raise MeterHoldConfigError("max_output_tokens must be a positive integer")

    def decorator(fn: F) -> F:
        resolved_name = step_name if isinstance(step_name, str) and len(step_name) > 0 else fn.__name__
        original_sig = inspect.signature(fn)

        if inspect.iscoroutinefunction(fn):
            async_adapter = _AsyncStepGateAdapter(gate_or_tranche)

            @functools.wraps(fn)
            async def _async_wrapped(*args: Any, **kwargs: Any) -> Any:
                req = _build_step_reserve_request(
                    adapter_tenant_id=async_adapter.bound_tenant_id,
                    adapter_run_id=async_adapter.bound_run_id,
                    adapter_run_hard_cap=async_adapter.bound_run_hard_cap_micro_usd,
                    adapter_cost_category=async_adapter.bound_cost_category,
                    adapter_fallback_model=async_adapter.bound_fallback_model,
                    resolved_step_name=resolved_name,
                    kind=kind,
                    model=model,
                    est_micro_usd=est_micro_usd,
                    estimated_input_tokens=estimated_input_tokens,
                    max_output_tokens=max_output_tokens,
                    tenant_id=tenant_id,
                    run_id=run_id,
                    run_hard_cap_micro_usd=run_hard_cap_micro_usd,
                    root_run_id=root_run_id,
                    max_root_run_micro_usd=max_root_run_micro_usd,
                    cost_category=cost_category,
                    fallback_model=fallback_model,
                    on_loop_or_run_cap=on_loop_or_run_cap,
                    max_identical_step_repeats=max_identical_step_repeats,
                    state_to_args=state_to_args,
                    args=args,
                    kwargs=kwargs,
                )
                view = await async_adapter.acquire_view(req)
                token = _ACTIVE_LEASE_VIEW_VAR.set(view)
                try:
                    target_fn = on_salvage if (view.is_salvage_turn and on_salvage is not None) else fn
                    maybe_coro = target_fn(*args, **kwargs)
                    result = await maybe_coro if inspect.isawaitable(maybe_coro) else maybe_coro
                except BaseException:
                    try:
                        await view.lease.cancel()
                    except Exception:
                        pass
                    raise
                finally:
                    _ACTIVE_LEASE_VIEW_VAR.reset(token)

                if not view.lease.is_settled:
                    raw_req_est = req.get("est_micro_usd")
                    usage = _extract_result_usage(
                        view,
                        result,
                        extract_usage,
                        kind=kind,
                        default_action_micro_usd=(
                            int(raw_req_est)
                            if isinstance(raw_req_est, int) and not isinstance(raw_req_est, bool)
                            else None
                        ),
                    )
                    view.receipt = await view.lease.settle(usage)
                return result

            _async_wrapped.__signature__ = original_sig  # type: ignore[attr-defined]
            return _async_wrapped  # type: ignore[return-value]

        sync_adapter = _SyncStepGateAdapter(gate_or_tranche)

        @functools.wraps(fn)
        def _sync_wrapped(*args: Any, **kwargs: Any) -> Any:
            req = _build_step_reserve_request(
                adapter_tenant_id=sync_adapter.bound_tenant_id,
                adapter_run_id=sync_adapter.bound_run_id,
                adapter_run_hard_cap=sync_adapter.bound_run_hard_cap_micro_usd,
                adapter_cost_category=sync_adapter.bound_cost_category,
                adapter_fallback_model=sync_adapter.bound_fallback_model,
                resolved_step_name=resolved_name,
                kind=kind,
                model=model,
                est_micro_usd=est_micro_usd,
                estimated_input_tokens=estimated_input_tokens,
                max_output_tokens=max_output_tokens,
                tenant_id=tenant_id,
                run_id=run_id,
                run_hard_cap_micro_usd=run_hard_cap_micro_usd,
                root_run_id=root_run_id,
                max_root_run_micro_usd=max_root_run_micro_usd,
                cost_category=cost_category,
                fallback_model=fallback_model,
                on_loop_or_run_cap=on_loop_or_run_cap,
                max_identical_step_repeats=max_identical_step_repeats,
                state_to_args=state_to_args,
                args=args,
                kwargs=kwargs,
            )
            view = sync_adapter.acquire_view(req)
            token = _ACTIVE_LEASE_VIEW_VAR.set(view)
            try:
                target_fn = on_salvage if (view.is_salvage_turn and on_salvage is not None) else fn
                result = target_fn(*args, **kwargs)
            except BaseException:
                try:
                    view.lease.cancel()
                except Exception:
                    pass
                raise
            finally:
                _ACTIVE_LEASE_VIEW_VAR.reset(token)

            if not view.lease.is_settled:
                raw_req_est = req.get("est_micro_usd")
                usage = _extract_result_usage(
                    view,
                    result,
                    extract_usage,
                    kind=kind,
                    default_action_micro_usd=(
                        int(raw_req_est)
                        if isinstance(raw_req_est, int) and not isinstance(raw_req_est, bool)
                        else None
                    ),
                )
                view.receipt = view.lease.settle(usage)
            return result

        _sync_wrapped.__signature__ = original_sig  # type: ignore[attr-defined]
        return _sync_wrapped  # type: ignore[return-value]

    return decorator


__all__ = [
    "_AsyncStepGateAdapter",
    "_SyncStepGateAdapter",
    "get_current_lease_view",
    "guard_agent_step",
]
