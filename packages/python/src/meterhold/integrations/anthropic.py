"""Non-mutating multi-tenant Anthropic sync and async SDK wrappers (`messages.create` & `messages.stream`)."""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable, Iterator, Mapping
from types import TracebackType
from typing import Any, Literal

from ..context import get_meterhold_context
from ..lease import AsyncReservationLease, ReservationLease
from ..types import CostCategory, LoopPolicy
from ._shared import (
    _AttributeProxy,
    _ManagedAsyncStream,
    _ManagedSyncStream,
    _ProviderStreamTracker,
    _ResolvedGovernance,
    _WrapperDefaults,
    _apply_salvage_strip_tools,
    _as_non_neg_int,
    _async_acquire_view,
    _get_field,
    _pop_meterhold_kwarg,
    _resolve_call_governance,
    _sync_acquire_view,
    _validate_async_gate,
    _validate_defaults,
    _validate_sync_gate,
)


def _extract_anthropic_message_usage(usage_obj: Any, *, include_output: bool = True) -> dict[str, int]:
    if usage_obj is None:
        return {}
    out: dict[str, int] = {}
    in_tok = _as_non_neg_int(_get_field(usage_obj, "input_tokens"))
    if in_tok is not None:
        out["inputTokens"] = in_tok

    if include_output:
        out_tok = _as_non_neg_int(_get_field(usage_obj, "output_tokens"))
        if out_tok is not None:
            out["outputTokens"] = out_tok

    cr_tok = _as_non_neg_int(_get_field(usage_obj, "cache_read_input_tokens"))
    if cr_tok is not None:
        out["cacheReadTokens"] = cr_tok

    cw_tok = _as_non_neg_int(_get_field(usage_obj, "cache_creation_input_tokens"))
    if cw_tok is not None:
        out["cacheWriteTokens"] = cw_tok
    return out


def _inspect_anthropic_stream_event(event: Any) -> tuple[dict[str, int], bool, int]:
    """Merge message_start input/cache usage with message_delta output_tokens without dropping input tokens."""
    ev_type = _get_field(event, "type")
    usage_patch: dict[str, int] = {}
    is_content = False
    chars = 0

    if ev_type == "message_start":
        msg = _get_field(event, "message")
        # Ignore message_start's placeholder output_tokens=1 so partial aborts compute true output chars!
        usage_patch = _extract_anthropic_message_usage(_get_field(msg, "usage"), include_output=False)
    elif ev_type == "message_delta":
        usage_patch = _extract_anthropic_message_usage(_get_field(event, "usage"), include_output=True)
    elif ev_type == "content_block_delta":
        delta = _get_field(event, "delta")
        is_content = True
        for text_key in ("text", "partial_json", "thinking"):
            txt = _get_field(delta, text_key)
            if isinstance(txt, str) and len(txt) > 0:
                chars += len(txt)
    elif ev_type == "content_block_start":
        cb = _get_field(event, "content_block")
        cb_type = _get_field(cb, "type")
        txt = _get_field(cb, "text")
        if cb_type == "tool_use":
            is_content = True
        elif isinstance(txt, str) and len(txt) > 0:
            is_content = True
            chars += len(txt)

    return usage_patch, is_content, chars


def _collect_anthropic_inputs(provider_kwargs: Mapping[str, Any]) -> list[Any]:
    return [
        provider_kwargs[k]
        for k in ("system", "messages")
        if k in provider_kwargs and provider_kwargs[k] is not None
    ]


def _apply_anthropic_salvage_rewrite(provider_kwargs: dict[str, Any]) -> None:
    _apply_salvage_strip_tools(provider_kwargs)
    existing = _as_non_neg_int(provider_kwargs.get("max_tokens"))
    provider_kwargs["max_tokens"] = min(existing, 512) if existing is not None else 512


class _SyncAnthropicStreamContextProxy:
    """Wraps `client.messages.stream(...)` supporting `.text_stream`, event iteration, and `.get_final_message()`."""

    def __init__(
        self,
        *,
        gate: Any,
        raw_stream_fn: Callable[..., Any],
        args: tuple[Any, ...],
        provider_kwargs: dict[str, Any],
        governance: _ResolvedGovernance,
    ) -> None:
        self._gate = gate
        self._raw_stream_fn = raw_stream_fn
        self._args = args
        self._provider_kwargs = provider_kwargs
        self._gov = governance
        self._lease: ReservationLease | None = None
        self._raw_mgr: Any = None
        self._raw_stream: Any = None
        self._tracker: _ProviderStreamTracker | None = None
        self._completed_normally = False

    def __enter__(self) -> _SyncAnthropicStreamHandle:
        view = _sync_acquire_view(self._gate, self._gov.reserve_request)
        self._lease = view.lease
        call_kwargs = dict(self._provider_kwargs)
        call_kwargs["model"] = view.approved_model
        if view.is_salvage_turn:
            _apply_anthropic_salvage_rewrite(call_kwargs)

        self._tracker = _ProviderStreamTracker(
            estimated_input_tokens=self._gov.estimated_input_tokens,
            settle_partial_on_abort=self._gov.settle_partial_on_abort,
            inspector=_inspect_anthropic_stream_event,
        )

        try:
            self._raw_mgr = self._raw_stream_fn(*self._args, **call_kwargs)
            self._raw_stream = self._raw_mgr.__enter__()
        except BaseException:
            try:
                view.lease.cancel()
            except Exception:
                pass
            raise

        return _SyncAnthropicStreamHandle(self)

    def _harvest_snapshot_input_usage(self) -> None:
        if self._raw_stream is None or self._tracker is None:
            return
        snap = getattr(self._raw_stream, "current_message_snapshot", None)
        if snap is not None:
            # Harvest non-blocking message_start input & cache tokens without draining unfinished output!
            patch = _extract_anthropic_message_usage(_get_field(snap, "usage"), include_output=False)
            for key, val in patch.items():
                self._tracker.observed_usage.setdefault(key, val)

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> Literal[False]:
        try:
            self._harvest_snapshot_input_usage()
            if self._raw_mgr is not None:
                self._raw_mgr.__exit__(exc_type, exc, tb)
        finally:
            if self._lease is not None and self._tracker is not None and not self._tracker.finalized:
                self._tracker.finalized = True
                if self._completed_normally:
                    self._lease.finalize(self._tracker.build_completed_action())
                else:
                    self._lease.finalize(self._tracker.build_abort_or_error_action())
        return False


class _SyncAnthropicStreamHandle:
    def __init__(self, owner: _SyncAnthropicStreamContextProxy) -> None:
        object.__setattr__(self, "_owner", owner)

    def __iter__(self) -> Iterator[Any]:
        owner: _SyncAnthropicStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        for ev in owner._raw_stream:
            owner._tracker.record_event(ev)
            yield ev
        owner._completed_normally = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            owner._lease.finalize(owner._tracker.build_completed_action())

    @staticmethod
    def _harvest_final_usage(owner: _SyncAnthropicStreamContextProxy) -> None:
        assert owner._tracker is not None
        get_final = getattr(owner._raw_stream, "get_final_message", None)
        if callable(get_final):
            try:
                final_msg = get_final()
                patch = _extract_anthropic_message_usage(_get_field(final_msg, "usage"), include_output=True)
                owner._tracker.merge_usage(patch)
                if "outputTokens" not in owner._tracker.observed_usage and owner._tracker.chars == 0:
                    content = _get_field(final_msg, "content")
                    if isinstance(content, (list, tuple)):
                        for block in content:
                            txt = _get_field(block, "text")
                            if isinstance(txt, str) and len(txt) > 0:
                                owner._tracker.record_text_delta(txt)
                return
            except Exception:
                pass
        owner._harvest_snapshot_input_usage()

    @property
    def text_stream(self) -> Iterator[str]:
        owner: _SyncAnthropicStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None

        def _gen() -> Iterator[str]:
            for txt in owner._raw_stream.text_stream:
                owner._tracker.record_text_delta(txt)
                yield txt
            # Stream finished naturally -> safe to harvest final assembled message usage!
            self._harvest_final_usage(owner)
            owner._completed_normally = True
            if not owner._tracker.finalized:
                owner._tracker.finalized = True
                owner._lease.finalize(owner._tracker.build_completed_action())

        return _gen()

    def get_final_message(self) -> Any:
        owner: _SyncAnthropicStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        final_msg = owner._raw_stream.get_final_message()
        owner._tracker.merge_usage(
            _extract_anthropic_message_usage(_get_field(final_msg, "usage"), include_output=True)
        )
        owner._completed_normally = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            owner._lease.finalize(owner._tracker.build_completed_action())
        return final_msg

    def get_final_text(self) -> Any:
        owner: _SyncAnthropicStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        final_text = owner._raw_stream.get_final_text()
        if isinstance(final_text, str) and len(final_text) > 0 and owner._tracker.chars == 0:
            owner._tracker.record_text_delta(final_text)
        self._harvest_final_usage(owner)
        owner._completed_normally = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            owner._lease.finalize(owner._tracker.build_completed_action())
        return final_text

    def until_done(self) -> Any:
        owner: _SyncAnthropicStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        result = owner._raw_stream.until_done()
        self._harvest_final_usage(owner)
        owner._completed_normally = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            owner._lease.finalize(owner._tracker.build_completed_action())
        return result

    def __getattr__(self, name: str) -> Any:
        owner: _SyncAnthropicStreamContextProxy = object.__getattribute__(self, "_owner")
        return getattr(owner._raw_stream, name)


class _AsyncAnthropicStreamContextProxy:
    """Wraps async `client.messages.stream(...)` supporting `.text_stream`, event iteration, and `.get_final_message()`."""

    def __init__(
        self,
        *,
        gate: Any,
        raw_stream_fn: Callable[..., Any],
        args: tuple[Any, ...],
        provider_kwargs: dict[str, Any],
        governance: _ResolvedGovernance,
    ) -> None:
        self._gate = gate
        self._raw_stream_fn = raw_stream_fn
        self._args = args
        self._provider_kwargs = provider_kwargs
        self._gov = governance
        self._lease: AsyncReservationLease | None = None
        self._raw_mgr: Any = None
        self._raw_stream: Any = None
        self._tracker: _ProviderStreamTracker | None = None
        self._completed_normally = False

    async def __aenter__(self) -> _AsyncAnthropicStreamHandle:
        view = await _async_acquire_view(self._gate, self._gov.reserve_request)
        self._lease = view.lease
        call_kwargs = dict(self._provider_kwargs)
        call_kwargs["model"] = view.approved_model
        if view.is_salvage_turn:
            _apply_anthropic_salvage_rewrite(call_kwargs)

        self._tracker = _ProviderStreamTracker(
            estimated_input_tokens=self._gov.estimated_input_tokens,
            settle_partial_on_abort=self._gov.settle_partial_on_abort,
            inspector=_inspect_anthropic_stream_event,
        )

        try:
            maybe_mgr = self._raw_stream_fn(*self._args, **call_kwargs)
            self._raw_mgr = await maybe_mgr if hasattr(maybe_mgr, "__await__") else maybe_mgr
            self._raw_stream = await self._raw_mgr.__aenter__()
        except BaseException:
            try:
                await view.lease.cancel()
            except Exception:
                pass
            raise

        return _AsyncAnthropicStreamHandle(self)

    def _harvest_snapshot_input_usage(self) -> None:
        if self._raw_stream is None or self._tracker is None:
            return
        snap = getattr(self._raw_stream, "current_message_snapshot", None)
        if snap is not None:
            patch = _extract_anthropic_message_usage(_get_field(snap, "usage"), include_output=False)
            for key, val in patch.items():
                self._tracker.observed_usage.setdefault(key, val)

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> Literal[False]:
        try:
            self._harvest_snapshot_input_usage()
            if self._raw_mgr is not None:
                await self._raw_mgr.__aexit__(exc_type, exc, tb)
        finally:
            if self._lease is not None and self._tracker is not None and not self._tracker.finalized:
                self._tracker.finalized = True
                if self._completed_normally:
                    await self._lease.finalize(self._tracker.build_completed_action())
                else:
                    await self._lease.finalize(self._tracker.build_abort_or_error_action())
        return False


class _AsyncAnthropicStreamHandle:
    def __init__(self, owner: _AsyncAnthropicStreamContextProxy) -> None:
        object.__setattr__(self, "_owner", owner)

    async def __aiter__(self) -> AsyncIterator[Any]:
        owner: _AsyncAnthropicStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        async for ev in owner._raw_stream:
            owner._tracker.record_event(ev)
            yield ev
        owner._completed_normally = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            await owner._lease.finalize(owner._tracker.build_completed_action())

    @staticmethod
    async def _harvest_final_usage(owner: _AsyncAnthropicStreamContextProxy) -> None:
        assert owner._tracker is not None
        get_final = getattr(owner._raw_stream, "get_final_message", None)
        if callable(get_final):
            try:
                maybe_final = get_final()
                final_msg = await maybe_final if hasattr(maybe_final, "__await__") else maybe_final
                patch = _extract_anthropic_message_usage(_get_field(final_msg, "usage"), include_output=True)
                owner._tracker.merge_usage(patch)
                if "outputTokens" not in owner._tracker.observed_usage and owner._tracker.chars == 0:
                    content = _get_field(final_msg, "content")
                    if isinstance(content, (list, tuple)):
                        for block in content:
                            txt = _get_field(block, "text")
                            if isinstance(txt, str) and len(txt) > 0:
                                owner._tracker.record_text_delta(txt)
                return
            except Exception:
                pass
        owner._harvest_snapshot_input_usage()

    @property
    def text_stream(self) -> AsyncIterator[str]:
        owner: _AsyncAnthropicStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None

        async def _agen() -> AsyncIterator[str]:
            async for txt in owner._raw_stream.text_stream:
                owner._tracker.record_text_delta(txt)
                yield txt
            await self._harvest_final_usage(owner)
            owner._completed_normally = True
            if not owner._tracker.finalized:
                owner._tracker.finalized = True
                await owner._lease.finalize(owner._tracker.build_completed_action())

        return _agen()

    async def get_final_message(self) -> Any:
        owner: _AsyncAnthropicStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        maybe_final = owner._raw_stream.get_final_message()
        final_msg = await maybe_final if hasattr(maybe_final, "__await__") else maybe_final
        owner._tracker.merge_usage(
            _extract_anthropic_message_usage(_get_field(final_msg, "usage"), include_output=True)
        )
        owner._completed_normally = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            await owner._lease.finalize(owner._tracker.build_completed_action())
        return final_msg

    async def get_final_text(self) -> Any:
        owner: _AsyncAnthropicStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        maybe_text = owner._raw_stream.get_final_text()
        final_text = await maybe_text if hasattr(maybe_text, "__await__") else maybe_text
        if isinstance(final_text, str) and len(final_text) > 0 and owner._tracker.chars == 0:
            owner._tracker.record_text_delta(final_text)
        await self._harvest_final_usage(owner)
        owner._completed_normally = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            await owner._lease.finalize(owner._tracker.build_completed_action())
        return final_text

    async def until_done(self) -> Any:
        owner: _AsyncAnthropicStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        maybe_res = owner._raw_stream.until_done()
        result = await maybe_res if hasattr(maybe_res, "__await__") else maybe_res
        await self._harvest_final_usage(owner)
        owner._completed_normally = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            await owner._lease.finalize(owner._tracker.build_completed_action())
        return result

    def __getattr__(self, name: str) -> Any:
        owner: _AsyncAnthropicStreamContextProxy = object.__getattribute__(self, "_owner")
        return getattr(owner._raw_stream, name)


class _SyncMessagesProxy(_AttributeProxy):
    def __init__(self, target: Any, gate: Any, defaults: _WrapperDefaults) -> None:
        super().__init__(target)
        object.__setattr__(self, "_gate", gate)
        object.__setattr__(self, "_defaults", defaults)

    def create(self, *args: Any, **kwargs: Any) -> Any:
        raw_target = object.__getattribute__(self, "_target")
        gate = object.__getattribute__(self, "_gate")
        defaults: _WrapperDefaults = object.__getattribute__(self, "_defaults")

        provider_kwargs = dict(kwargs)
        call_override = _pop_meterhold_kwarg(provider_kwargs)
        gov = _resolve_call_governance(
            gate=gate,
            defaults=defaults,
            ctx_snapshot=get_meterhold_context(),
            call_override=call_override,
            requested_model=provider_kwargs.get("model"),
            input_payloads=_collect_anthropic_inputs(provider_kwargs),
            explicit_max_tokens=_as_non_neg_int(provider_kwargs.get("max_tokens")),
        )

        view = _sync_acquire_view(gate, gov.reserve_request)
        provider_kwargs["model"] = view.approved_model
        if view.is_salvage_turn:
            _apply_anthropic_salvage_rewrite(provider_kwargs)

        is_stream = bool(provider_kwargs.get("stream"))
        try:
            resp = raw_target.create(*args, **provider_kwargs)
        except BaseException:
            try:
                view.lease.cancel()
            except Exception:
                pass
            raise

        if is_stream:
            tracker = _ProviderStreamTracker(
                estimated_input_tokens=gov.estimated_input_tokens,
                settle_partial_on_abort=gov.settle_partial_on_abort,
                inspector=_inspect_anthropic_stream_event,
            )
            return _ManagedSyncStream(resp, view.lease, tracker)

        usage = _extract_anthropic_message_usage(_get_field(resp, "usage"), include_output=True)
        view.lease.settle(usage)
        return resp

    def stream(self, *args: Any, **kwargs: Any) -> _SyncAnthropicStreamContextProxy:
        raw_target = object.__getattribute__(self, "_target")
        gate = object.__getattribute__(self, "_gate")
        defaults: _WrapperDefaults = object.__getattribute__(self, "_defaults")
        raw_stream_fn = getattr(raw_target, "stream")

        provider_kwargs = dict(kwargs)
        call_override = _pop_meterhold_kwarg(provider_kwargs)
        gov = _resolve_call_governance(
            gate=gate,
            defaults=defaults,
            ctx_snapshot=get_meterhold_context(),
            call_override=call_override,
            requested_model=provider_kwargs.get("model"),
            input_payloads=_collect_anthropic_inputs(provider_kwargs),
            explicit_max_tokens=_as_non_neg_int(provider_kwargs.get("max_tokens")),
        )
        return _SyncAnthropicStreamContextProxy(
            gate=gate,
            raw_stream_fn=raw_stream_fn,
            args=args,
            provider_kwargs=provider_kwargs,
            governance=gov,
        )


class _AsyncMessagesProxy(_AttributeProxy):
    def __init__(self, target: Any, gate: Any, defaults: _WrapperDefaults) -> None:
        super().__init__(target)
        object.__setattr__(self, "_gate", gate)
        object.__setattr__(self, "_defaults", defaults)

    async def create(self, *args: Any, **kwargs: Any) -> Any:
        raw_target = object.__getattribute__(self, "_target")
        gate = object.__getattribute__(self, "_gate")
        defaults: _WrapperDefaults = object.__getattribute__(self, "_defaults")

        provider_kwargs = dict(kwargs)
        call_override = _pop_meterhold_kwarg(provider_kwargs)
        gov = _resolve_call_governance(
            gate=gate,
            defaults=defaults,
            ctx_snapshot=get_meterhold_context(),
            call_override=call_override,
            requested_model=provider_kwargs.get("model"),
            input_payloads=_collect_anthropic_inputs(provider_kwargs),
            explicit_max_tokens=_as_non_neg_int(provider_kwargs.get("max_tokens")),
        )

        view = await _async_acquire_view(gate, gov.reserve_request)
        provider_kwargs["model"] = view.approved_model
        if view.is_salvage_turn:
            _apply_anthropic_salvage_rewrite(provider_kwargs)

        is_stream = bool(provider_kwargs.get("stream"))
        try:
            resp = await raw_target.create(*args, **provider_kwargs)
        except BaseException:
            try:
                await view.lease.cancel()
            except Exception:
                pass
            raise

        if is_stream:
            tracker = _ProviderStreamTracker(
                estimated_input_tokens=gov.estimated_input_tokens,
                settle_partial_on_abort=gov.settle_partial_on_abort,
                inspector=_inspect_anthropic_stream_event,
            )
            return _ManagedAsyncStream(resp, view.lease, tracker)

        usage = _extract_anthropic_message_usage(_get_field(resp, "usage"), include_output=True)
        await view.lease.settle(usage)
        return resp

    def stream(self, *args: Any, **kwargs: Any) -> _AsyncAnthropicStreamContextProxy:
        raw_target = object.__getattribute__(self, "_target")
        gate = object.__getattribute__(self, "_gate")
        defaults: _WrapperDefaults = object.__getattribute__(self, "_defaults")
        raw_stream_fn = getattr(raw_target, "stream")

        provider_kwargs = dict(kwargs)
        call_override = _pop_meterhold_kwarg(provider_kwargs)
        gov = _resolve_call_governance(
            gate=gate,
            defaults=defaults,
            ctx_snapshot=get_meterhold_context(),
            call_override=call_override,
            requested_model=provider_kwargs.get("model"),
            input_payloads=_collect_anthropic_inputs(provider_kwargs),
            explicit_max_tokens=_as_non_neg_int(provider_kwargs.get("max_tokens")),
        )
        return _AsyncAnthropicStreamContextProxy(
            gate=gate,
            raw_stream_fn=raw_stream_fn,
            args=args,
            provider_kwargs=provider_kwargs,
            governance=gov,
        )


class _WrappedAnthropicClient(_AttributeProxy):
    def __init__(self, client: Any, gate: Any, defaults: _WrapperDefaults, *, is_async: bool) -> None:
        super().__init__(client)
        object.__setattr__(self, "_gate", gate)
        object.__setattr__(self, "_defaults", defaults)
        object.__setattr__(self, "_is_async", is_async)

    def __getattr__(self, name: str) -> Any:
        raw_client = object.__getattribute__(self, "_target")
        if name == "messages" and hasattr(raw_client, "messages"):
            raw_msgs = getattr(raw_client, "messages")
            gate = object.__getattribute__(self, "_gate")
            defaults: _WrapperDefaults = object.__getattribute__(self, "_defaults")
            is_async: bool = object.__getattribute__(self, "_is_async")
            return (
                _AsyncMessagesProxy(raw_msgs, gate, defaults)
                if is_async
                else _SyncMessagesProxy(raw_msgs, gate, defaults)
            )
        return getattr(raw_client, name)


def wrap_anthropic(
    client: Any,
    gate_or_tranche: Any,
    *,
    tenant_id: str | None = None,
    default_max_output_tokens: int = 4096,
    cost_category: CostCategory | None = None,
    on_loop_or_run_cap: LoopPolicy = "throw",
    fallback_model: str | None = None,
    settle_partial_on_abort: bool = True,
    run_id: str | None = None,
    run_hard_cap_micro_usd: int | None = None,
    root_run_id: str | None = None,
    max_root_run_micro_usd: int | None = None,
    lease_ttl_seconds: int | None = None,
    max_identical_step_repeats: int | None = None,
) -> Any:
    """Return a non-mutating MeterHold-governed proxy around a synchronous Anthropic SDK client."""
    _validate_sync_gate(gate_or_tranche)
    defaults = _WrapperDefaults(
        tenant_id=tenant_id,
        default_max_output_tokens=default_max_output_tokens,
        cost_category=cost_category,
        on_loop_or_run_cap=on_loop_or_run_cap,
        fallback_model=fallback_model,
        settle_partial_on_abort=settle_partial_on_abort,
        run_id=run_id,
        run_hard_cap_micro_usd=run_hard_cap_micro_usd,
        root_run_id=root_run_id,
        max_root_run_micro_usd=max_root_run_micro_usd,
        lease_ttl_seconds=lease_ttl_seconds,
        max_identical_step_repeats=max_identical_step_repeats,
    )
    _validate_defaults(defaults)
    return _WrappedAnthropicClient(client, gate_or_tranche, defaults, is_async=False)


def wrap_async_anthropic(
    client: Any,
    gate_or_tranche: Any,
    *,
    tenant_id: str | None = None,
    default_max_output_tokens: int = 4096,
    cost_category: CostCategory | None = None,
    on_loop_or_run_cap: LoopPolicy = "throw",
    fallback_model: str | None = None,
    settle_partial_on_abort: bool = True,
    run_id: str | None = None,
    run_hard_cap_micro_usd: int | None = None,
    root_run_id: str | None = None,
    max_root_run_micro_usd: int | None = None,
    lease_ttl_seconds: int | None = None,
    max_identical_step_repeats: int | None = None,
) -> Any:
    """Return a non-mutating MeterHold-governed proxy around an asynchronous AsyncAnthropic SDK client."""
    _validate_async_gate(gate_or_tranche)
    defaults = _WrapperDefaults(
        tenant_id=tenant_id,
        default_max_output_tokens=default_max_output_tokens,
        cost_category=cost_category,
        on_loop_or_run_cap=on_loop_or_run_cap,
        fallback_model=fallback_model,
        settle_partial_on_abort=settle_partial_on_abort,
        run_id=run_id,
        run_hard_cap_micro_usd=run_hard_cap_micro_usd,
        root_run_id=root_run_id,
        max_root_run_micro_usd=max_root_run_micro_usd,
        lease_ttl_seconds=lease_ttl_seconds,
        max_identical_step_repeats=max_identical_step_repeats,
    )
    _validate_defaults(defaults)
    return _WrappedAnthropicClient(client, gate_or_tranche, defaults, is_async=True)


__all__ = ["wrap_anthropic", "wrap_async_anthropic"]
