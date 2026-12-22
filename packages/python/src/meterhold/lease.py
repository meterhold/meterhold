"""Synchronous and asynchronous reservation leases and partial-stream iterator wrappers."""

from __future__ import annotations

import asyncio
import math
import threading
from collections.abc import AsyncIterable, AsyncIterator, Awaitable, Callable, Iterable, Iterator, Mapping
from types import TracebackType
from typing import Any, Literal, Protocol, TypeVar

from .errors import MeterHoldUnavailableError
from .types import (
    ActiveTenantStatusLiteral,
    SettlementReceipt,
    normalize_usage_dict,
    normalize_wire_dict,
)

T = TypeVar("T")


class SyncStreamFinalizer(Protocol):
    """Protocol satisfied by ReservationLease for synchronous stream wrapping."""

    def finalize(
        self,
        action: Mapping[str, Any] | None = None,
        *,
        outcome: Literal["COMPLETED", "CANCELLED"] | None = None,
        usage: Mapping[str, Any] | None = None,
    ) -> Any: ...


class AsyncStreamFinalizer(Protocol):
    """Protocol satisfied by AsyncReservationLease for asynchronous stream wrapping."""

    def finalize(
        self,
        action: Mapping[str, Any] | None = None,
        *,
        outcome: Literal["COMPLETED", "CANCELLED"] | None = None,
        usage: Mapping[str, Any] | None = None,
    ) -> Awaitable[Any]: ...


def _parse_finalize_args(
    action: Mapping[str, Any] | None,
    outcome: Literal["COMPLETED", "CANCELLED"] | None,
    usage: Mapping[str, Any] | None,
) -> tuple[Literal["COMPLETED", "CANCELLED"], dict[str, int]]:
    if action is not None:
        raw_outcome = action.get("outcome", "COMPLETED")
        raw_usage = action.get("usage")
        resolved_outcome: Literal["COMPLETED", "CANCELLED"] = (
            "CANCELLED" if raw_outcome == "CANCELLED" else "COMPLETED"
        )
        resolved_usage = normalize_usage_dict(raw_usage if isinstance(raw_usage, Mapping) else None)
        return resolved_outcome, resolved_usage

    resolved_outcome = "CANCELLED" if outcome == "CANCELLED" else "COMPLETED"
    return resolved_outcome, normalize_usage_dict(usage)


class ReservationLease:
    """Thread-safe synchronous two-phase reservation lease supporting `with lease:`."""

    reservation_id: str
    approved_model: str
    downgraded: bool
    tenant_status: ActiveTenantStatusLiteral | None

    def __init__(
        self,
        reservation_id: str,
        approved_model: str,
        downgraded: bool,
        post_settle: Callable[[dict[str, Any]], Mapping[str, Any]],
        extras: Mapping[str, Any] | None = None,
        tenant_status: ActiveTenantStatusLiteral | None = None,
    ) -> None:
        self.reservation_id = reservation_id
        self.approved_model = approved_model
        self.downgraded = downgraded
        self.tenant_status = tenant_status
        self._post_settle = post_settle
        self._extras = normalize_wire_dict(extras)
        self._lock = threading.Lock()
        self._state: Literal["open", "done"] = "open"
        self._receipt: SettlementReceipt | None = None
        self._error: BaseException | None = None

    @property
    def reservationId(self) -> str:  # noqa: N802
        return self.reservation_id

    @property
    def approvedModel(self) -> str:  # noqa: N802
        return self.approved_model

    @property
    def tenantStatus(self) -> ActiveTenantStatusLiteral | None:  # noqa: N802
        return self.tenant_status

    @property
    def is_settled(self) -> bool:
        return self._state == "done"

    def settle(self, usage: Mapping[str, Any] | None = None, **kwargs: Any) -> SettlementReceipt:
        """Settle the reservation as COMPLETED with optional token/cost usage."""
        merged = normalize_usage_dict(usage, **kwargs)
        return self.finalize(outcome="COMPLETED", usage=merged)

    def cancel(self) -> SettlementReceipt:
        """Release the reservation hold with outcome=CANCELLED."""
        return self.finalize(outcome="CANCELLED")

    def finalize(
        self,
        action: Mapping[str, Any] | None = None,
        *,
        outcome: Literal["COMPLETED", "CANCELLED"] | None = None,
        usage: Mapping[str, Any] | None = None,
    ) -> SettlementReceipt:
        """Idempotently settle or cancel the lease at most once."""
        with self._lock:
            if self._state == "done":
                if self._error is not None:
                    raise self._error
                assert self._receipt is not None
                return self._receipt

            resolved_outcome, resolved_usage = _parse_finalize_args(action, outcome, usage)
            body: dict[str, Any] = {
                "reservationId": self.reservation_id,
                "outcome": resolved_outcome,
            }
            if resolved_outcome == "COMPLETED":
                body.update(resolved_usage)
            body.update(self._extras)

            try:
                raw_receipt = self._post_settle(body)
                receipt = (
                    raw_receipt
                    if isinstance(raw_receipt, SettlementReceipt)
                    else SettlementReceipt(raw_receipt)
                )
                self._receipt = receipt
                self._state = "done"
                return receipt
            except MeterHoldUnavailableError:
                raise
            except BaseException as exc:
                self._error = exc
                self._state = "done"
                raise

    def __enter__(self) -> ReservationLease:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> Literal[False]:
        if self._state == "open":
            try:
                self.cancel()
            except Exception:
                pass
        return False


class AsyncReservationLease:
    """Single-flight asynchronous two-phase reservation lease supporting `async with lease:`."""

    reservation_id: str
    approved_model: str
    downgraded: bool
    tenant_status: ActiveTenantStatusLiteral | None

    def __init__(
        self,
        reservation_id: str,
        approved_model: str,
        downgraded: bool,
        post_settle: Callable[[dict[str, Any]], Awaitable[Mapping[str, Any]]],
        extras: Mapping[str, Any] | None = None,
        tenant_status: ActiveTenantStatusLiteral | None = None,
    ) -> None:
        self.reservation_id = reservation_id
        self.approved_model = approved_model
        self.downgraded = downgraded
        self.tenant_status = tenant_status
        self._post_settle = post_settle
        self._extras = normalize_wire_dict(extras)
        self._state: Literal["open", "pending", "done"] = "open"
        self._inflight: asyncio.Future[SettlementReceipt] | None = None

    @property
    def reservationId(self) -> str:  # noqa: N802
        return self.reservation_id

    @property
    def approvedModel(self) -> str:  # noqa: N802
        return self.approved_model

    @property
    def tenantStatus(self) -> ActiveTenantStatusLiteral | None:  # noqa: N802
        return self.tenant_status

    @property
    def is_settled(self) -> bool:
        return self._state != "open"

    async def settle(self, usage: Mapping[str, Any] | None = None, **kwargs: Any) -> SettlementReceipt:
        """Settle the reservation asynchronously as COMPLETED."""
        merged = normalize_usage_dict(usage, **kwargs)
        return await self.finalize(outcome="COMPLETED", usage=merged)

    async def cancel(self) -> SettlementReceipt:
        """Release the reservation asynchronously with outcome=CANCELLED."""
        return await self.finalize(outcome="CANCELLED")

    async def finalize(
        self,
        action: Mapping[str, Any] | None = None,
        *,
        outcome: Literal["COMPLETED", "CANCELLED"] | None = None,
        usage: Mapping[str, Any] | None = None,
    ) -> SettlementReceipt:
        """Idempotently settle or cancel the async lease at most once."""
        if self._state != "open":
            assert self._inflight is not None
            return await asyncio.shield(self._inflight)

        self._state = "pending"
        resolved_outcome, resolved_usage = _parse_finalize_args(action, outcome, usage)
        body: dict[str, Any] = {
            "reservationId": self.reservation_id,
            "outcome": resolved_outcome,
        }
        if resolved_outcome == "COMPLETED":
            body.update(resolved_usage)
        body.update(self._extras)

        loop = asyncio.get_running_loop()
        future: asyncio.Future[SettlementReceipt] = loop.create_future()
        self._inflight = future

        try:
            raw_receipt = await self._post_settle(body)
            receipt = (
                raw_receipt
                if isinstance(raw_receipt, SettlementReceipt)
                else SettlementReceipt(raw_receipt)
            )
            self._state = "done"
            future.set_result(receipt)
            return receipt
        except MeterHoldUnavailableError as exc:
            self._state = "open"
            self._inflight = None
            future.set_exception(exc)
            # Mark exception retrieved so unawaited callers do not emit loop warnings
            future.exception()
            raise
        except BaseException as exc:
            self._state = "done"
            future.set_exception(exc)
            # Mark exception retrieved so unawaited callers do not emit loop warnings
            future.exception()
            raise

    async def __aenter__(self) -> AsyncReservationLease:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> Literal[False]:
        try:
            if self._state == "open":
                await self.cancel()
            elif self._inflight is not None:
                await asyncio.shield(self._inflight)
        except Exception:
            pass
        return False


class _StreamUsageTracker:
    """Shared chunk usage and partial-disconnect settlement state machine."""

    def __init__(
        self,
        *,
        base_usage: Mapping[str, Any] | None,
        settle_partial_on_abort: bool,
        estimated_input_tokens: int | None,
        usage_extractor: Callable[[Any], Mapping[str, Any] | None] | None,
        estimate_chunk_output_chars: Callable[[Any], int] | None,
    ) -> None:
        self.finalized = False
        self.yielded_chunks = 0
        self.chars: float = 0
        self.base_usage = normalize_usage_dict(base_usage)
        self.has_base = len(self.base_usage) > 0
        self.merged_usage: dict[str, int] = {}
        self.has_merged = False
        self.settle_partial_on_abort = settle_partial_on_abort
        self.estimated_input_tokens: int | None = (
            math.ceil(estimated_input_tokens)
            if isinstance(estimated_input_tokens, (int, float))
            and not isinstance(estimated_input_tokens, bool)
            and math.isfinite(estimated_input_tokens)
            and estimated_input_tokens >= 0
            else None
        )
        self.usage_extractor = usage_extractor
        self.estimate_chunk_output_chars = estimate_chunk_output_chars

    def record_chunk(self, chunk: Any) -> None:
        if self.usage_extractor is not None:
            patch = normalize_usage_dict(self.usage_extractor(chunk))
            if patch:
                self.merged_usage.update(patch)
                self.has_merged = True

        if self.estimate_chunk_output_chars is not None:
            raw_chars = self.estimate_chunk_output_chars(chunk)
            if (
                isinstance(raw_chars, (int, float))
                and not isinstance(raw_chars, bool)
                and math.isfinite(raw_chars)
                and raw_chars > 0
            ):
                self.chars += raw_chars
        elif isinstance(chunk, str):
            self.chars += len(chunk)
        elif isinstance(chunk, (bytes, bytearray)):
            self.chars += len(chunk)

        self.yielded_chunks += 1

    def build_completed_action(self) -> dict[str, Any]:
        combined: dict[str, int] = {}
        combined.update(self.base_usage)
        combined.update(self.merged_usage)

        if self.estimate_chunk_output_chars is not None and "outputTokens" not in combined:
            combined["outputTokens"] = math.ceil(self.chars / 4)
            return {"outcome": "COMPLETED", "usage": combined}

        if self.has_base or self.has_merged:
            return {"outcome": "COMPLETED", "usage": combined}
        return {"outcome": "COMPLETED"}

    def build_abort_or_error_action(self) -> dict[str, Any]:
        if not self.settle_partial_on_abort or self.yielded_chunks == 0:
            return {"outcome": "CANCELLED"}

        partial_usage: dict[str, int] = {}
        partial_usage.update(self.base_usage)
        partial_usage.update(self.merged_usage)

        input_tokens = (
            self.merged_usage["inputTokens"]
            if "inputTokens" in self.merged_usage
            else (
                self.base_usage["inputTokens"]
                if "inputTokens" in self.base_usage
                else self.estimated_input_tokens
            )
        )
        if input_tokens is not None:
            partial_usage["inputTokens"] = int(input_tokens)

        output_tokens = (
            self.merged_usage["outputTokens"]
            if "outputTokens" in self.merged_usage
            else (
                self.base_usage["outputTokens"]
                if "outputTokens" in self.base_usage
                else max(1, math.ceil(self.chars / 4))
            )
        )
        partial_usage["outputTokens"] = int(output_tokens)
        return {"outcome": "COMPLETED", "usage": partial_usage}


def wrap_iterator(
    lease: SyncStreamFinalizer,
    source: Iterable[T],
    *,
    usage: Mapping[str, Any] | None = None,
    settle_partial_on_abort: bool = True,
    estimated_input_tokens: int | None = None,
    usage_extractor: Callable[[T], Mapping[str, Any] | None] | None = None,
    estimate_chunk_output_chars: Callable[[T], int] | None = None,
) -> Iterator[T]:
    """Wrap a synchronous stream iterator, settling on completion or handling partial aborts."""
    tracker = _StreamUsageTracker(
        base_usage=usage,
        settle_partial_on_abort=settle_partial_on_abort,
        estimated_input_tokens=estimated_input_tokens,
        usage_extractor=usage_extractor,
        estimate_chunk_output_chars=estimate_chunk_output_chars,
    )

    def _finalize_once(action: dict[str, Any]) -> None:
        if tracker.finalized:
            return
        tracker.finalized = True
        lease.finalize(action)

    iterator = iter(source)
    try:
        for item in iterator:
            tracker.record_chunk(item)
            yield item
        _finalize_once(tracker.build_completed_action())
    except BaseException:
        _finalize_once(tracker.build_abort_or_error_action())
        raise
    finally:
        _finalize_once(tracker.build_abort_or_error_action())
        close_fn = getattr(iterator, "close", None)
        if callable(close_fn):
            try:
                close_fn()
            except Exception:
                pass


async def wrap_async_iterator(
    lease: AsyncStreamFinalizer,
    source: AsyncIterable[T],
    *,
    usage: Mapping[str, Any] | None = None,
    settle_partial_on_abort: bool = True,
    estimated_input_tokens: int | None = None,
    usage_extractor: Callable[[T], Mapping[str, Any] | None] | None = None,
    estimate_chunk_output_chars: Callable[[T], int] | None = None,
) -> AsyncIterator[T]:
    """Wrap an asynchronous stream iterator, settling on completion or handling partial aborts."""
    tracker = _StreamUsageTracker(
        base_usage=usage,
        settle_partial_on_abort=settle_partial_on_abort,
        estimated_input_tokens=estimated_input_tokens,
        usage_extractor=usage_extractor,
        estimate_chunk_output_chars=estimate_chunk_output_chars,
    )

    async def _finalize_once(action: dict[str, Any]) -> None:
        if tracker.finalized:
            return
        tracker.finalized = True
        await lease.finalize(action)

    aiterator = aiter(source)
    try:
        async for item in aiterator:
            tracker.record_chunk(item)
            yield item
        await _finalize_once(tracker.build_completed_action())
    except BaseException:
        await _finalize_once(tracker.build_abort_or_error_action())
        raise
    finally:
        await _finalize_once(tracker.build_abort_or_error_action())
        aclose_fn = getattr(aiterator, "aclose", None)
        if callable(aclose_fn):
            try:
                await aclose_fn()
            except Exception:
                pass
