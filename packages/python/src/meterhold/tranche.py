"""Thread-safe RunTranche and asyncio-safe AsyncRunTranche amortizing multi-step agent runs."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator, Awaitable, Callable, Generator, Iterator, Mapping
from contextlib import asynccontextmanager, contextmanager
import math
import threading
from types import TracebackType
from typing import TYPE_CHECKING, Any, Literal, TypeVar

from ._tranche_core import (
    TrancheConfig,
    TrancheModelStats,
    TrancheSummaryV1,
    _IoCmd,
    _RegisteredSubLease,
    _ReserveCmd,
    _TrancheCore,
    _is_finite_number,
    coerce_tranche_config,
    serialize_tranche_summary,
)
from .errors import MeterHoldConfigError, MeterHoldDeniedError, MeterHoldUnavailableError
from .lease import AsyncReservationLease, ReservationLease
from .types import (
    CapResult,
    CostCategory,
    HoldActionResult,
    LeaseView,
    SettlementReceipt,
    normalize_usage_dict,
)

if TYPE_CHECKING:
    from .client import AsyncMeterHoldClient, MeterHoldClient

T = TypeVar("T")


def _drive_sync(client: MeterHoldClient, gen: Generator[_IoCmd, Any, T]) -> T:
    try:
        try:
            cmd = next(gen)
        except StopIteration as stop:
            return stop.value  # type: ignore[no-any-return]
        while True:
            try:
                if isinstance(cmd, _ReserveCmd):
                    resp: Any = client.reserve(cmd.body)
                else:
                    resp = client.settle(cmd.body)
            except BaseException as exc:
                try:
                    cmd = gen.throw(exc)
                except StopIteration as stop:
                    return stop.value  # type: ignore[no-any-return]
            else:
                try:
                    cmd = gen.send(resp)
                except StopIteration as stop:
                    return stop.value  # type: ignore[no-any-return]
    finally:
        gen.close()


async def _drive_async(client: AsyncMeterHoldClient, gen: Generator[_IoCmd, Any, T]) -> T:
    try:
        try:
            cmd = next(gen)
        except StopIteration as stop:
            return stop.value  # type: ignore[no-any-return]
        while True:
            try:
                if isinstance(cmd, _ReserveCmd):
                    resp: Any = await client.reserve(cmd.body)
                else:
                    resp = await client.settle(cmd.body)
            except BaseException as exc:
                try:
                    cmd = gen.throw(exc)
                except StopIteration as stop:
                    return stop.value  # type: ignore[no-any-return]
            else:
                try:
                    cmd = gen.send(resp)
                except StopIteration as stop:
                    return stop.value  # type: ignore[no-any-return]
    finally:
        gen.close()


def _extract_step_output_and_usage(result: Any) -> tuple[Any, dict[str, int]]:
    if isinstance(result, Mapping) and "output" in result:
        nested_usage = result.get("usage")
        base = normalize_usage_dict(nested_usage if isinstance(nested_usage, Mapping) else None)
        base.update(normalize_usage_dict(result))
        return result["output"], base
    if hasattr(result, "output"):
        raw_dict = getattr(result, "__dict__", None)
        usage = normalize_usage_dict(raw_dict if isinstance(raw_dict, Mapping) else None)
        return getattr(result, "output"), usage
    return result, {}


def _prepare_tranche_hold_action(
    input_or_fn: Mapping[str, Any] | Callable[[], Any] | None,
    fn: Callable[[], Any] | None,
    kwargs: Mapping[str, Any],
) -> tuple[str, int, int | None, str | None, bool, Callable[[], Any]]:
    merged: dict[str, Any] = {}
    callback: Callable[[], Any] | None = fn
    if callable(input_or_fn) and not isinstance(input_or_fn, Mapping):
        callback = input_or_fn
    elif isinstance(input_or_fn, Mapping):
        merged.update(input_or_fn)
    merged.update(kwargs)
    if callback is None and callable(merged.get("fn")):
        callback = merged.pop("fn")
    if callback is None:
        raise MeterHoldConfigError("hold_action requires an action callback fn")

    action_name = merged.get("action") or merged.get("action_name") or merged.get("actionName")
    if not isinstance(action_name, str) or len(action_name) == 0:
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {"error": "VALIDATION_ERROR", "message": "action is required"},
        )

    raw_est = merged["est_micro_usd"] if "est_micro_usd" in merged else merged.get("estMicroUsd")
    if not _is_finite_number(raw_est) or float(raw_est) <= 0:  # type: ignore[arg-type]
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {"error": "VALIDATION_ERROR", "message": "estMicroUsd must be a positive number"},
        )
    est_micro_usd = math.ceil(float(raw_est))  # type: ignore[arg-type]

    raw_actual = (
        merged["actual_micro_usd"] if "actual_micro_usd" in merged else merged.get("actualMicroUsd")
    )
    actual_micro_usd: int | None = None
    if raw_actual is not None:
        if not _is_finite_number(raw_actual) or float(raw_actual) < 0:  # type: ignore[arg-type]
            raise MeterHoldDeniedError(
                "VALIDATION_ERROR",
                400,
                {
                    "error": "VALIDATION_ERROR",
                    "message": "actualMicroUsd must be a non-negative finite number",
                },
            )
        actual_micro_usd = math.ceil(float(raw_actual))  # type: ignore[arg-type]

    fp_raw = (
        merged["step_fingerprint"] if "step_fingerprint" in merged else merged.get("stepFingerprint")
    )
    step_fingerprint = str(fp_raw) if isinstance(fp_raw, str) and len(fp_raw) > 0 else None
    retryable = bool(
        merged["retryable_on_throw"]
        if "retryable_on_throw" in merged
        else merged.get("retryableOnThrow", False)
    )
    return action_name, est_micro_usd, actual_micro_usd, step_fingerprint, retryable, callback


class TrancheTransport:
    """In-process synchronous transport adapter exposing a RunTranche to MeterHoldClient."""

    _accepts_cap_options: bool = True

    def __init__(self, tranche: RunTranche) -> None:
        self._tranche = tranche

    def reserve(self, body: Mapping[str, Any]) -> dict[str, Any]:
        return self._tranche._transport_reserve(body)

    def settle(self, body: Mapping[str, Any]) -> dict[str, Any]:
        return self._tranche._transport_settle(body)


class AsyncTrancheTransport:
    """In-process asynchronous transport adapter exposing an AsyncRunTranche to AsyncMeterHoldClient."""

    _accepts_cap_options: bool = True

    def __init__(self, tranche: AsyncRunTranche) -> None:
        self._tranche = tranche

    async def reserve(self, body: Mapping[str, Any]) -> dict[str, Any]:
        return await self._tranche._transport_reserve(body)

    async def settle(self, body: Mapping[str, Any]) -> dict[str, Any]:
        return await self._tranche._transport_settle(body)


class RunTranche:
    """Thread-safe synchronous run tranche backed by threading.Lock."""

    def __init__(
        self,
        client: MeterHoldClient,
        config: TrancheConfig | Mapping[str, Any] | None = None,
        client_rate_card: Mapping[str, Mapping[str, Any]] | None = None,
        /,
        **kwargs: Any,
    ) -> None:
        resolved_cfg = coerce_tranche_config(config, kwargs)
        effective_client_card = client_rate_card if client_rate_card is not None else client.rate_card
        self._client = client
        self._core = _TrancheCore(resolved_cfg, effective_client_card)
        self._lock = threading.Lock()

    @property
    def config(self) -> TrancheConfig:
        return self._core.config

    @property
    def tenant_id(self) -> str:
        return self._core.config.tenant_id

    @property
    def run_id(self) -> str:
        return self._core.config.run_id

    @property
    def run_hard_cap_micro_usd(self) -> int:
        return self._core.config.run_hard_cap_micro_usd

    @property
    def cost_category(self) -> CostCategory | None:
        return self._core.config.cost_category

    @property
    def fallback_model(self) -> str | None:
        return self._core.config.fallback_model

    @property
    def receipts(self) -> list[SettlementReceipt]:
        with self._lock:
            return self._core.receipts

    def __enter__(self) -> RunTranche:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> Literal[False]:
        if exc_type is not None:
            try:
                self.close()
            except Exception:
                pass
        else:
            self.close()
        return False

    def _settle_sub_lease_locked(self, sub_id: str, body: Mapping[str, Any]) -> SettlementReceipt:
        with self._lock:
            return _drive_sync(self._client, self._core.settle_sub_lease(sub_id, body))

    def _build_lease_view(self, reg: _RegisteredSubLease) -> LeaseView[ReservationLease]:
        extras = {"isSalvageTurn": True} if reg.is_salvage_turn else None
        lease = ReservationLease(
            reservation_id=reg.reservation_id,
            approved_model=reg.approved_model,
            downgraded=reg.downgraded,
            post_settle=lambda body: self._settle_sub_lease_locked(reg.reservation_id, body),
            extras=extras,
            tenant_status=reg.tenant_status,
        )
        return LeaseView(
            reservation_id=reg.reservation_id,
            approved_model=reg.approved_model,
            downgraded=reg.downgraded,
            est_micro_usd=reg.est_micro_usd,
            expires_at=reg.expires_at,
            is_salvage_turn=reg.is_salvage_turn,
            disable_tools=reg.is_salvage_turn,
            lease=lease,
            tenant_status=reg.tenant_status,
        )

    def open_governed_lease(
        self,
        request: Mapping[str, Any] | None = None,
        /,
        **kwargs: Any,
    ) -> LeaseView[ReservationLease]:
        """Acquire a governed step sub-lease under the tranche lock."""
        combined: dict[str, Any] = {}
        if request is not None:
            combined.update(request)
        if kwargs:
            combined.update(kwargs)
        with self._lock:
            reg = _drive_sync(
                self._client,
                self._core.acquire_sub_lease(combined, allow_inline_salvage=True),
            )
        return self._build_lease_view(reg)

    @contextmanager
    def cap(
        self,
        request: Mapping[str, Any] | None = None,
        /,
        **kwargs: Any,
    ) -> Iterator[LeaseView[ReservationLease]]:
        """Context manager placing a step sub-lease hold and cancelling on unhandled exceptions."""
        view = self.open_governed_lease(request, **kwargs)
        try:
            yield view
        except BaseException:
            try:
                view.lease.cancel()
            except Exception:
                pass
            raise
        else:
            if not view.lease.is_settled:
                if view._recorded_usage is not None:
                    view.receipt = view.lease.settle(view._recorded_usage)
                else:
                    try:
                        view.lease.cancel()
                    except Exception:
                        pass

    def with_step(
        self,
        request: Mapping[str, Any],
        fn: Callable[[LeaseView[ReservationLease]], Any],
    ) -> CapResult[Any]:
        """Execute fn(view) outside the tranche lock and settle with returned usage."""
        view = self.open_governed_lease(request)
        try:
            result = fn(view)
            output, usage = _extract_step_output_and_usage(result)
            receipt = view.lease.settle(usage)
            view.receipt = receipt
            return CapResult(output=output, receipt=receipt)
        except BaseException:
            try:
                view.lease.cancel()
            except Exception:
                pass
            raise

    with_cap = with_step

    def hold_action(
        self,
        input_or_fn: Mapping[str, Any] | Callable[[], T] | None = None,
        fn: Callable[[], T] | None = None,
        /,
        **kwargs: Any,
    ) -> HoldActionResult[T]:
        """Execute a deterministic tool/API action under the run tranche."""
        action_name, est_micro_usd, actual_micro_usd, step_fingerprint, retryable, callback = (
            _prepare_tranche_hold_action(input_or_fn, fn, kwargs)
        )
        req: dict[str, Any] = {
            "kind": "action",
            "actionName": action_name,
            "estMicroUsd": est_micro_usd,
            "maxOutputTokens": 0,
        }
        if step_fingerprint is not None:
            req["stepFingerprint"] = step_fingerprint

        with self._lock:
            reg = _drive_sync(
                self._client,
                self._core.acquire_sub_lease(req, allow_inline_salvage=False),
            )

        try:
            value = callback()
            charged = actual_micro_usd if actual_micro_usd is not None else est_micro_usd
            receipt = self._settle_sub_lease_locked(
                reg.reservation_id,
                {
                    "reservationId": reg.reservation_id,
                    "outcome": "COMPLETED",
                    "actualMicroUsd": charged,
                },
            )
            return HoldActionResult(
                {
                    "decision": "HELD",
                    "value": value,
                    "receipt": receipt,
                    "chargedMicroUsd": charged,
                }
            )
        except BaseException:
            outcome = "FAILED_RETRYABLE" if retryable else "CANCELLED"
            try:
                self._settle_sub_lease_locked(
                    reg.reservation_id,
                    {
                        "reservationId": reg.reservation_id,
                        "outcome": outcome,
                        "actualMicroUsd": 0,
                    },
                )
            except Exception:
                pass
            raise

    def checkpoint(self) -> None:
        """Flush eligible open tranche blocks without closing the tranche."""
        with self._lock:
            _drive_sync(self._client, self._core.checkpoint())

    def close(self) -> list[SettlementReceipt]:
        """Settle all remaining open tranche blocks with a meterhold.tranche.v1 receiptSummary."""
        with self._lock:
            return _drive_sync(self._client, self._core.close())

    def as_transport(self) -> TrancheTransport:
        """Expose this RunTranche as an object transport compatible with MeterHoldClient(transport=...)."""
        return TrancheTransport(self)

    def _transport_reserve(self, body: Mapping[str, Any]) -> dict[str, Any]:
        try:
            with self._lock:
                reg = _drive_sync(
                    self._client,
                    self._core.acquire_sub_lease(body, allow_inline_salvage=False),
                )
            val: dict[str, Any] = {
                "reservationId": reg.reservation_id,
                "tenantId": self.tenant_id,
                "period": reg.period,
                "requestedModel": reg.requested_model,
                "approvedModel": reg.approved_model,
                "estMicroUsd": reg.est_micro_usd,
                "downgraded": reg.downgraded,
                "expiresAt": reg.expires_at,
                "idempotent": False,
            }
            if reg.tenant_status is not None:
                val["tenantStatus"] = reg.tenant_status
            return {"ok": True, "value": val}
        except MeterHoldDeniedError as err:
            return {"ok": False, "code": err.code, "status": err.status, "body": err.body}
        except MeterHoldUnavailableError:
            raise

    def _transport_settle(self, body: Mapping[str, Any]) -> dict[str, Any]:
        res_id = body.get("reservationId")
        if not isinstance(res_id, str) or len(res_id) == 0:
            return {
                "ok": False,
                "code": "VALIDATION_ERROR",
                "status": 400,
                "body": {"error": "VALIDATION_ERROR", "message": "reservationId is required"},
            }
        try:
            receipt = self._settle_sub_lease_locked(res_id, body)
            return {"ok": True, "value": receipt}
        except MeterHoldDeniedError as err:
            return {"ok": False, "code": err.code, "status": err.status, "body": err.body}
        except MeterHoldUnavailableError:
            raise


class AsyncRunTranche:
    """Single-flight asynchronous run tranche backed by asyncio.Lock."""

    def __init__(
        self,
        client: AsyncMeterHoldClient,
        config: TrancheConfig | Mapping[str, Any] | None = None,
        client_rate_card: Mapping[str, Mapping[str, Any]] | None = None,
        /,
        **kwargs: Any,
    ) -> None:
        resolved_cfg = coerce_tranche_config(config, kwargs)
        effective_client_card = client_rate_card if client_rate_card is not None else client.rate_card
        self._client = client
        self._core = _TrancheCore(resolved_cfg, effective_client_card)
        self._lock = asyncio.Lock()

    @property
    def config(self) -> TrancheConfig:
        return self._core.config

    @property
    def tenant_id(self) -> str:
        return self._core.config.tenant_id

    @property
    def run_id(self) -> str:
        return self._core.config.run_id

    @property
    def run_hard_cap_micro_usd(self) -> int:
        return self._core.config.run_hard_cap_micro_usd

    @property
    def cost_category(self) -> CostCategory | None:
        return self._core.config.cost_category

    @property
    def fallback_model(self) -> str | None:
        return self._core.config.fallback_model

    @property
    def receipts(self) -> list[SettlementReceipt]:
        return self._core.receipts

    async def __aenter__(self) -> AsyncRunTranche:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> Literal[False]:
        if exc_type is not None:
            try:
                await self.aclose()
            except Exception:
                pass
        else:
            await self.aclose()
        return False

    async def _settle_sub_lease_locked(self, sub_id: str, body: Mapping[str, Any]) -> SettlementReceipt:
        async with self._lock:
            return await _drive_async(self._client, self._core.settle_sub_lease(sub_id, body))

    def _build_lease_view(self, reg: _RegisteredSubLease) -> LeaseView[AsyncReservationLease]:
        extras = {"isSalvageTurn": True} if reg.is_salvage_turn else None

        async def _post_settle(body: dict[str, Any]) -> SettlementReceipt:
            return await self._settle_sub_lease_locked(reg.reservation_id, body)

        lease = AsyncReservationLease(
            reservation_id=reg.reservation_id,
            approved_model=reg.approved_model,
            downgraded=reg.downgraded,
            post_settle=_post_settle,
            extras=extras,
            tenant_status=reg.tenant_status,
        )
        return LeaseView(
            reservation_id=reg.reservation_id,
            approved_model=reg.approved_model,
            downgraded=reg.downgraded,
            est_micro_usd=reg.est_micro_usd,
            expires_at=reg.expires_at,
            is_salvage_turn=reg.is_salvage_turn,
            disable_tools=reg.is_salvage_turn,
            lease=lease,
            tenant_status=reg.tenant_status,
        )

    async def open_governed_lease(
        self,
        request: Mapping[str, Any] | None = None,
        /,
        **kwargs: Any,
    ) -> LeaseView[AsyncReservationLease]:
        """Asynchronously acquire a governed step sub-lease under the tranche lock."""
        combined: dict[str, Any] = {}
        if request is not None:
            combined.update(request)
        if kwargs:
            combined.update(kwargs)
        async with self._lock:
            reg = await _drive_async(
                self._client,
                self._core.acquire_sub_lease(combined, allow_inline_salvage=True),
            )
        return self._build_lease_view(reg)

    @asynccontextmanager
    async def acap(
        self,
        request: Mapping[str, Any] | None = None,
        /,
        **kwargs: Any,
    ) -> AsyncIterator[LeaseView[AsyncReservationLease]]:
        """Async context manager placing a step sub-lease hold and cancelling on unhandled exceptions."""
        view = await self.open_governed_lease(request, **kwargs)
        try:
            yield view
        except BaseException:
            try:
                await view.lease.cancel()
            except Exception:
                pass
            raise
        else:
            if not view.lease.is_settled:
                if view._recorded_usage is not None:
                    view.receipt = await view.lease.settle(view._recorded_usage)
                else:
                    try:
                        await view.lease.cancel()
                    except Exception:
                        pass

    cap = acap

    async def with_step(
        self,
        request: Mapping[str, Any],
        fn: Callable[[LeaseView[AsyncReservationLease]], Awaitable[Any] | Any],
    ) -> CapResult[Any]:
        """Execute async/sync fn(view) outside the tranche lock and settle with returned usage."""
        view = await self.open_governed_lease(request)
        try:
            maybe_coro = fn(view)
            result = await maybe_coro if hasattr(maybe_coro, "__await__") else maybe_coro
            output, usage = _extract_step_output_and_usage(result)
            receipt = await view.lease.settle(usage)
            view.receipt = receipt
            return CapResult(output=output, receipt=receipt)
        except BaseException:
            try:
                await view.lease.cancel()
            except Exception:
                pass
            raise

    with_cap = with_step

    async def ahold_action(
        self,
        input_or_fn: Mapping[str, Any] | Callable[[], Awaitable[T] | T] | None = None,
        fn: Callable[[], Awaitable[T] | T] | None = None,
        /,
        **kwargs: Any,
    ) -> HoldActionResult[T]:
        """Asynchronously execute a deterministic tool/API action under the run tranche."""
        action_name, est_micro_usd, actual_micro_usd, step_fingerprint, retryable, callback = (
            _prepare_tranche_hold_action(input_or_fn, fn, kwargs)
        )
        req: dict[str, Any] = {
            "kind": "action",
            "actionName": action_name,
            "estMicroUsd": est_micro_usd,
            "maxOutputTokens": 0,
        }
        if step_fingerprint is not None:
            req["stepFingerprint"] = step_fingerprint

        async with self._lock:
            reg = await _drive_async(
                self._client,
                self._core.acquire_sub_lease(req, allow_inline_salvage=False),
            )

        try:
            maybe_coro = callback()
            value: T = await maybe_coro if hasattr(maybe_coro, "__await__") else maybe_coro
            charged = actual_micro_usd if actual_micro_usd is not None else est_micro_usd
            receipt = await self._settle_sub_lease_locked(
                reg.reservation_id,
                {
                    "reservationId": reg.reservation_id,
                    "outcome": "COMPLETED",
                    "actualMicroUsd": charged,
                },
            )
            return HoldActionResult(
                {
                    "decision": "HELD",
                    "value": value,
                    "receipt": receipt,
                    "chargedMicroUsd": charged,
                }
            )
        except BaseException:
            outcome = "FAILED_RETRYABLE" if retryable else "CANCELLED"
            try:
                await self._settle_sub_lease_locked(
                    reg.reservation_id,
                    {
                        "reservationId": reg.reservation_id,
                        "outcome": outcome,
                        "actualMicroUsd": 0,
                    },
                )
            except Exception:
                pass
            raise

    hold_action = ahold_action

    async def checkpoint(self) -> None:
        """Asynchronously flush eligible open tranche blocks without closing the tranche."""
        async with self._lock:
            await _drive_async(self._client, self._core.checkpoint())

    acheckpoint = checkpoint

    async def aclose(self) -> list[SettlementReceipt]:
        """Asynchronously settle all remaining open tranche blocks with meterhold.tranche.v1 summary."""
        async with self._lock:
            return await _drive_async(self._client, self._core.close())

    close = aclose

    def as_async_transport(self) -> AsyncTrancheTransport:
        """Expose this AsyncRunTranche as an async transport for AsyncMeterHoldClient(async_transport=...)."""
        return AsyncTrancheTransport(self)

    as_transport = as_async_transport

    async def _transport_reserve(self, body: Mapping[str, Any]) -> dict[str, Any]:
        try:
            async with self._lock:
                reg = await _drive_async(
                    self._client,
                    self._core.acquire_sub_lease(body, allow_inline_salvage=False),
                )
            val: dict[str, Any] = {
                "reservationId": reg.reservation_id,
                "tenantId": self.tenant_id,
                "period": reg.period,
                "requestedModel": reg.requested_model,
                "approvedModel": reg.approved_model,
                "estMicroUsd": reg.est_micro_usd,
                "downgraded": reg.downgraded,
                "expiresAt": reg.expires_at,
                "idempotent": False,
            }
            if reg.tenant_status is not None:
                val["tenantStatus"] = reg.tenant_status
            return {"ok": True, "value": val}
        except MeterHoldDeniedError as err:
            return {"ok": False, "code": err.code, "status": err.status, "body": err.body}
        except MeterHoldUnavailableError:
            raise

    async def _transport_settle(self, body: Mapping[str, Any]) -> dict[str, Any]:
        res_id = body.get("reservationId")
        if not isinstance(res_id, str) or len(res_id) == 0:
            return {
                "ok": False,
                "code": "VALIDATION_ERROR",
                "status": 400,
                "body": {"error": "VALIDATION_ERROR", "message": "reservationId is required"},
            }
        try:
            receipt = await self._settle_sub_lease_locked(res_id, body)
            return {"ok": True, "value": receipt}
        except MeterHoldDeniedError as err:
            return {"ok": False, "code": err.code, "status": err.status, "body": err.body}
        except MeterHoldUnavailableError:
            raise


__all__ = [
    "AsyncRunTranche",
    "AsyncTrancheTransport",
    "RunTranche",
    "TrancheConfig",
    "TrancheModelStats",
    "TrancheSummaryV1",
    "TrancheTransport",
    "serialize_tranche_summary",
]
