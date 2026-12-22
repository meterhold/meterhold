"""Non-mutating multi-tenant OpenAI sync and async SDK wrappers (Chat Completions, Beta Parse, Responses)."""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable, Iterator, Mapping, Sequence
from types import TracebackType
from typing import Any, Literal

from ..context import get_meterhold_context
from ..lease import AsyncReservationLease, ReservationLease
from ..types import CostCategory, LoopPolicy
from ._shared import (
    StreamEventInspector,
    _AttributeProxy,
    _ManagedAsyncStream,
    _ManagedSyncStream,
    _ProviderStreamTracker,
    _ResolvedGovernance,
    _WrapperDefaults,
    _accepts_kwarg,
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


def _extract_chat_usage(usage_obj: Any) -> dict[str, int]:
    if usage_obj is None:
        return {}
    out: dict[str, int] = {}
    prompt = _as_non_neg_int(_get_field(usage_obj, "prompt_tokens"))
    if prompt is None:
        prompt = _as_non_neg_int(_get_field(usage_obj, "input_tokens"))
    if prompt is not None:
        out["inputTokens"] = prompt

    comp = _as_non_neg_int(_get_field(usage_obj, "completion_tokens"))
    if comp is None:
        comp = _as_non_neg_int(_get_field(usage_obj, "output_tokens"))
    if comp is not None:
        out["outputTokens"] = comp

    prompt_details = _get_field(usage_obj, "prompt_tokens_details") or _get_field(
        usage_obj, "input_tokens_details"
    )
    cached = _as_non_neg_int(_get_field(prompt_details, "cached_tokens"))
    if cached is not None:
        out["cacheReadTokens"] = cached

    comp_details = _get_field(usage_obj, "completion_tokens_details") or _get_field(
        usage_obj, "output_tokens_details"
    )
    reasoning = _as_non_neg_int(_get_field(comp_details, "reasoning_tokens"))
    if reasoning is not None:
        out["reasoningTokens"] = reasoning
    return out


def _extract_responses_usage(usage_obj: Any) -> dict[str, int]:
    if usage_obj is None:
        return {}
    out: dict[str, int] = {}
    in_tok = _as_non_neg_int(_get_field(usage_obj, "input_tokens"))
    if in_tok is not None:
        out["inputTokens"] = in_tok

    out_tok = _as_non_neg_int(_get_field(usage_obj, "output_tokens"))
    if out_tok is not None:
        out["outputTokens"] = out_tok

    in_details = _get_field(usage_obj, "input_tokens_details")
    cached = _as_non_neg_int(_get_field(in_details, "cached_tokens"))
    if cached is not None:
        out["cacheReadTokens"] = cached

    out_details = _get_field(usage_obj, "output_tokens_details")
    reasoning = _as_non_neg_int(_get_field(out_details, "reasoning_tokens"))
    if reasoning is not None:
        out["reasoningTokens"] = reasoning
    return out


def _inspect_chat_stream_chunk(chunk: Any) -> tuple[dict[str, int], bool, int]:
    usage_patch = _extract_chat_usage(_get_field(chunk, "usage"))
    is_content = False
    chars = 0

    delta_top = _get_field(chunk, "delta")
    if isinstance(delta_top, str) and len(delta_top) > 0:
        is_content = True
        chars += len(delta_top)

    choices = _get_field(chunk, "choices")
    if isinstance(choices, Sequence) and not isinstance(choices, (str, bytes)):
        for choice in choices:
            delta = _get_field(choice, "delta")
            if delta is None:
                continue
            for text_key in ("content", "refusal"):
                txt = _get_field(delta, text_key)
                if isinstance(txt, str) and len(txt) > 0:
                    is_content = True
                    chars += len(txt)
            fn_call = _get_field(delta, "function_call")
            if fn_call is not None:
                is_content = True
                fn_args = _get_field(fn_call, "arguments")
                if isinstance(fn_args, str):
                    chars += len(fn_args)
            tool_calls = _get_field(delta, "tool_calls")
            if isinstance(tool_calls, Sequence) and len(tool_calls) > 0:
                is_content = True
                for tc in tool_calls:
                    fn_obj = _get_field(tc, "function")
                    tc_args = _get_field(fn_obj, "arguments")
                    if isinstance(tc_args, str):
                        chars += len(tc_args)

    return usage_patch, is_content, chars


def _inspect_responses_stream_event(event: Any) -> tuple[dict[str, int], bool, int]:
    ev_type = _get_field(event, "type")
    usage_patch: dict[str, int] = {}
    is_content = False
    chars = 0

    if ev_type in (
        "response.output_text.delta",
        "response.refusal.delta",
        "response.function_call_arguments.delta",
    ):
        delta = _get_field(event, "delta")
        is_content = True
        if isinstance(delta, str):
            chars += len(delta)

    if ev_type == "response.completed":
        resp_obj = _get_field(event, "response")
        usage_patch = _extract_responses_usage(
            _get_field(resp_obj, "usage") or _get_field(event, "usage")
        )
    else:
        direct_usage = _get_field(event, "usage")
        if direct_usage is not None:
            usage_patch = _extract_responses_usage(direct_usage)

    return usage_patch, is_content, chars


def _collect_openai_inputs(provider_kwargs: Mapping[str, Any]) -> list[Any]:
    return [
        provider_kwargs[k]
        for k in ("messages", "input", "system", "instructions")
        if k in provider_kwargs and provider_kwargs[k] is not None
    ]


def _explicit_chat_max_tokens(provider_kwargs: Mapping[str, Any]) -> int | None:
    mct = _as_non_neg_int(provider_kwargs.get("max_completion_tokens"))
    if mct is not None:
        return mct
    return _as_non_neg_int(provider_kwargs.get("max_tokens"))


def _apply_chat_salvage_rewrite(
    provider_kwargs: dict[str, Any],
    target_fn: Callable[..., Any],
    *,
    model_switched: bool = False,
) -> None:
    _apply_salvage_strip_tools(provider_kwargs)
    supports_mct = _accepts_kwarg(target_fn, "max_completion_tokens")
    supports_mt = _accepts_kwarg(target_fn, "max_tokens")

    has_mct = (
        "max_completion_tokens" in provider_kwargs
        and provider_kwargs["max_completion_tokens"] is not None
    )
    has_mt = "max_tokens" in provider_kwargs and provider_kwargs["max_tokens"] is not None

    if has_mct:
        clamped = min(int(provider_kwargs["max_completion_tokens"]), 512)
        if has_mt:
            clamped = min(clamped, int(provider_kwargs["max_tokens"]))
            provider_kwargs.pop("max_tokens", None)
        provider_kwargs["max_completion_tokens"] = clamped
        return

    if has_mt:
        clamped = min(int(provider_kwargs["max_tokens"]), 512)
        if model_switched and supports_mct:
            provider_kwargs.pop("max_tokens", None)
            provider_kwargs["max_completion_tokens"] = clamped
        else:
            provider_kwargs["max_tokens"] = clamped
        return

    if supports_mct:
        provider_kwargs["max_completion_tokens"] = 512
    elif supports_mt:
        provider_kwargs["max_tokens"] = 512


def _apply_responses_salvage_rewrite(
    provider_kwargs: dict[str, Any],
    target_fn: Callable[..., Any],
) -> None:
    _apply_salvage_strip_tools(provider_kwargs)
    if "max_output_tokens" in provider_kwargs and provider_kwargs["max_output_tokens"] is not None:
        provider_kwargs["max_output_tokens"] = min(int(provider_kwargs["max_output_tokens"]), 512)
    elif _accepts_kwarg(target_fn, "max_output_tokens"):
        provider_kwargs["max_output_tokens"] = 512


class _SyncOpenAIStreamContextProxy:
    """Wraps OpenAI sync `.stream(...)` context managers (`chat.completions.stream` & `responses.stream`)."""

    def __init__(
        self,
        *,
        gate: Any,
        raw_stream_fn: Callable[..., Any],
        args: tuple[Any, ...],
        provider_kwargs: dict[str, Any],
        governance: _ResolvedGovernance,
        is_responses_api: bool,
    ) -> None:
        self._gate = gate
        self._raw_stream_fn = raw_stream_fn
        self._args = args
        self._provider_kwargs = provider_kwargs
        self._gov = governance
        self._is_responses = is_responses_api
        self._lease: ReservationLease | None = None
        self._raw_mgr: Any = None
        self._raw_stream: Any = None
        self._tracker: _ProviderStreamTracker | None = None
        self._completed_via_final = False

    def __enter__(self) -> _SyncOpenAIStreamHandle:
        view = _sync_acquire_view(self._gate, self._gov.reserve_request)
        self._lease = view.lease
        call_kwargs = dict(self._provider_kwargs)
        requested_model = str(call_kwargs.get("model", ""))
        call_kwargs["model"] = view.approved_model
        if view.is_salvage_turn:
            if self._is_responses:
                _apply_responses_salvage_rewrite(call_kwargs, self._raw_stream_fn)
            else:
                _apply_chat_salvage_rewrite(
                    call_kwargs,
                    self._raw_stream_fn,
                    model_switched=view.approved_model != requested_model,
                )

        inspector: StreamEventInspector = (
            _inspect_responses_stream_event if self._is_responses else _inspect_chat_stream_chunk
        )
        self._tracker = _ProviderStreamTracker(
            estimated_input_tokens=self._gov.estimated_input_tokens,
            settle_partial_on_abort=self._gov.settle_partial_on_abort,
            inspector=inspector,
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

        return _SyncOpenAIStreamHandle(self)

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> Literal[False]:
        try:
            if self._raw_mgr is not None:
                self._raw_mgr.__exit__(exc_type, exc, tb)
        finally:
            if self._lease is not None and self._tracker is not None and not self._tracker.finalized:
                self._tracker.finalized = True
                if self._completed_via_final:
                    self._lease.finalize(self._tracker.build_completed_action())
                else:
                    self._lease.finalize(self._tracker.build_abort_or_error_action())
        return False


class _SyncOpenAIStreamHandle:
    def __init__(self, owner: _SyncOpenAIStreamContextProxy) -> None:
        object.__setattr__(self, "_owner", owner)

    def __iter__(self) -> Iterator[Any]:
        owner: _SyncOpenAIStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        for ev in owner._raw_stream:
            owner._tracker.record_event(ev)
            yield ev
        # Try harvesting final completion/response usage when iteration exhausts cleanly
        if "inputTokens" not in owner._tracker.observed_usage or "outputTokens" not in owner._tracker.observed_usage:
            self._try_harvest_final_usage(owner)
        owner._completed_via_final = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            owner._lease.finalize(owner._tracker.build_completed_action())

    @staticmethod
    def _try_harvest_final_usage(owner: _SyncOpenAIStreamContextProxy) -> None:
        assert owner._tracker is not None
        getter_name = "get_final_response" if owner._is_responses else "get_final_completion"
        getter = getattr(owner._raw_stream, getter_name, None)
        if callable(getter):
            try:
                final_obj = getter()
                usage = (
                    _extract_responses_usage(_get_field(final_obj, "usage"))
                    if owner._is_responses
                    else _extract_chat_usage(_get_field(final_obj, "usage"))
                )
                owner._tracker.merge_usage(usage)
            except Exception:
                pass

    def get_final_completion(self) -> Any:
        owner: _SyncOpenAIStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        final_obj = owner._raw_stream.get_final_completion()
        owner._tracker.merge_usage(_extract_chat_usage(_get_field(final_obj, "usage")))
        owner._completed_via_final = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            owner._lease.finalize(owner._tracker.build_completed_action())
        return final_obj

    def get_final_response(self) -> Any:
        owner: _SyncOpenAIStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        final_obj = owner._raw_stream.get_final_response()
        owner._tracker.merge_usage(_extract_responses_usage(_get_field(final_obj, "usage")))
        owner._completed_via_final = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            owner._lease.finalize(owner._tracker.build_completed_action())
        return final_obj

    def until_done(self) -> Any:
        owner: _SyncOpenAIStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        result = owner._raw_stream.until_done()
        self._try_harvest_final_usage(owner)
        owner._completed_via_final = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            owner._lease.finalize(owner._tracker.build_completed_action())
        return result

    def __getattr__(self, name: str) -> Any:
        owner: _SyncOpenAIStreamContextProxy = object.__getattribute__(self, "_owner")
        if name == "text_deltas" and hasattr(owner._raw_stream, "text_deltas"):
            assert owner._tracker is not None
            assert owner._lease is not None

            def _gen() -> Iterator[str]:
                assert owner._tracker is not None
                assert owner._lease is not None
                for txt in owner._raw_stream.text_deltas:
                    owner._tracker.record_text_delta(txt)
                    yield txt
                self._try_harvest_final_usage(owner)
                owner._completed_via_final = True
                if not owner._tracker.finalized:
                    owner._tracker.finalized = True
                    owner._lease.finalize(owner._tracker.build_completed_action())

            return _gen()
        return getattr(owner._raw_stream, name)


class _AsyncOpenAIStreamContextProxy:
    """Wraps OpenAI async `.stream(...)` context managers (`chat.completions.stream` & `responses.stream`)."""

    def __init__(
        self,
        *,
        gate: Any,
        raw_stream_fn: Callable[..., Any],
        args: tuple[Any, ...],
        provider_kwargs: dict[str, Any],
        governance: _ResolvedGovernance,
        is_responses_api: bool,
    ) -> None:
        self._gate = gate
        self._raw_stream_fn = raw_stream_fn
        self._args = args
        self._provider_kwargs = provider_kwargs
        self._gov = governance
        self._is_responses = is_responses_api
        self._lease: AsyncReservationLease | None = None
        self._raw_mgr: Any = None
        self._raw_stream: Any = None
        self._tracker: _ProviderStreamTracker | None = None
        self._completed_via_final = False

    async def __aenter__(self) -> _AsyncOpenAIStreamHandle:
        view = await _async_acquire_view(self._gate, self._gov.reserve_request)
        self._lease = view.lease
        call_kwargs = dict(self._provider_kwargs)
        requested_model = str(call_kwargs.get("model", ""))
        call_kwargs["model"] = view.approved_model
        if view.is_salvage_turn:
            if self._is_responses:
                _apply_responses_salvage_rewrite(call_kwargs, self._raw_stream_fn)
            else:
                _apply_chat_salvage_rewrite(
                    call_kwargs,
                    self._raw_stream_fn,
                    model_switched=view.approved_model != requested_model,
                )

        inspector: StreamEventInspector = (
            _inspect_responses_stream_event if self._is_responses else _inspect_chat_stream_chunk
        )
        self._tracker = _ProviderStreamTracker(
            estimated_input_tokens=self._gov.estimated_input_tokens,
            settle_partial_on_abort=self._gov.settle_partial_on_abort,
            inspector=inspector,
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

        return _AsyncOpenAIStreamHandle(self)

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> Literal[False]:
        try:
            if self._raw_mgr is not None:
                await self._raw_mgr.__aexit__(exc_type, exc, tb)
        finally:
            if self._lease is not None and self._tracker is not None and not self._tracker.finalized:
                self._tracker.finalized = True
                if self._completed_via_final:
                    await self._lease.finalize(self._tracker.build_completed_action())
                else:
                    await self._lease.finalize(self._tracker.build_abort_or_error_action())
        return False


class _AsyncOpenAIStreamHandle:
    def __init__(self, owner: _AsyncOpenAIStreamContextProxy) -> None:
        object.__setattr__(self, "_owner", owner)

    async def __aiter__(self) -> AsyncIterator[Any]:
        owner: _AsyncOpenAIStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        async for ev in owner._raw_stream:
            owner._tracker.record_event(ev)
            yield ev
        if "inputTokens" not in owner._tracker.observed_usage or "outputTokens" not in owner._tracker.observed_usage:
            await self._try_harvest_final_usage(owner)
        owner._completed_via_final = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            await owner._lease.finalize(owner._tracker.build_completed_action())

    @staticmethod
    async def _try_harvest_final_usage(owner: _AsyncOpenAIStreamContextProxy) -> None:
        assert owner._tracker is not None
        getter_name = "get_final_response" if owner._is_responses else "get_final_completion"
        getter = getattr(owner._raw_stream, getter_name, None)
        if callable(getter):
            try:
                maybe = getter()
                final_obj = await maybe if hasattr(maybe, "__await__") else maybe
                usage = (
                    _extract_responses_usage(_get_field(final_obj, "usage"))
                    if owner._is_responses
                    else _extract_chat_usage(_get_field(final_obj, "usage"))
                )
                owner._tracker.merge_usage(usage)
            except Exception:
                pass

    async def get_final_completion(self) -> Any:
        owner: _AsyncOpenAIStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        maybe = owner._raw_stream.get_final_completion()
        final_obj = await maybe if hasattr(maybe, "__await__") else maybe
        owner._tracker.merge_usage(_extract_chat_usage(_get_field(final_obj, "usage")))
        owner._completed_via_final = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            await owner._lease.finalize(owner._tracker.build_completed_action())
        return final_obj

    async def get_final_response(self) -> Any:
        owner: _AsyncOpenAIStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        maybe = owner._raw_stream.get_final_response()
        final_obj = await maybe if hasattr(maybe, "__await__") else maybe
        owner._tracker.merge_usage(_extract_responses_usage(_get_field(final_obj, "usage")))
        owner._completed_via_final = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            await owner._lease.finalize(owner._tracker.build_completed_action())
        return final_obj

    async def until_done(self) -> Any:
        owner: _AsyncOpenAIStreamContextProxy = object.__getattribute__(self, "_owner")
        assert owner._tracker is not None
        assert owner._lease is not None
        maybe_res = owner._raw_stream.until_done()
        result = await maybe_res if hasattr(maybe_res, "__await__") else maybe_res
        await self._try_harvest_final_usage(owner)
        owner._completed_via_final = True
        if not owner._tracker.finalized:
            owner._tracker.finalized = True
            await owner._lease.finalize(owner._tracker.build_completed_action())
        return result

    def __getattr__(self, name: str) -> Any:
        owner: _AsyncOpenAIStreamContextProxy = object.__getattribute__(self, "_owner")
        if name == "text_deltas" and hasattr(owner._raw_stream, "text_deltas"):
            assert owner._tracker is not None
            assert owner._lease is not None

            async def _agen() -> AsyncIterator[str]:
                assert owner._tracker is not None
                assert owner._lease is not None
                async for txt in owner._raw_stream.text_deltas:
                    owner._tracker.record_text_delta(txt)
                    yield txt
                await self._try_harvest_final_usage(owner)
                owner._completed_via_final = True
                if not owner._tracker.finalized:
                    owner._tracker.finalized = True
                    await owner._lease.finalize(owner._tracker.build_completed_action())

            return _agen()
        return getattr(owner._raw_stream, name)


class _SyncChatCompletionsProxy(_AttributeProxy):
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
            input_payloads=_collect_openai_inputs(provider_kwargs),
            explicit_max_tokens=_explicit_chat_max_tokens(provider_kwargs),
        )

        requested_model = str(provider_kwargs.get("model", ""))
        view = _sync_acquire_view(gate, gov.reserve_request)
        provider_kwargs["model"] = view.approved_model
        if view.is_salvage_turn:
            _apply_chat_salvage_rewrite(
                provider_kwargs,
                raw_target.create,
                model_switched=view.approved_model != requested_model,
            )

        is_stream = bool(provider_kwargs.get("stream"))
        if is_stream and gov.inject_stream_usage:
            existing_opts = provider_kwargs.get("stream_options")
            existing_map = dict(existing_opts) if isinstance(existing_opts, Mapping) else {}
            provider_kwargs["stream_options"] = {"include_usage": True, **existing_map}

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
                inspector=_inspect_chat_stream_chunk,
            )
            return _ManagedSyncStream(resp, view.lease, tracker)

        usage = _extract_chat_usage(_get_field(resp, "usage"))
        view.lease.settle(usage)
        return resp

    def stream(self, *args: Any, **kwargs: Any) -> _SyncOpenAIStreamContextProxy:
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
            input_payloads=_collect_openai_inputs(provider_kwargs),
            explicit_max_tokens=_explicit_chat_max_tokens(provider_kwargs),
        )
        return _SyncOpenAIStreamContextProxy(
            gate=gate,
            raw_stream_fn=raw_stream_fn,
            args=args,
            provider_kwargs=provider_kwargs,
            governance=gov,
            is_responses_api=False,
        )


class _SyncBetaChatCompletionsProxy(_AttributeProxy):
    def __init__(self, target: Any, gate: Any, defaults: _WrapperDefaults) -> None:
        super().__init__(target)
        object.__setattr__(self, "_gate", gate)
        object.__setattr__(self, "_defaults", defaults)

    def parse(self, *args: Any, **kwargs: Any) -> Any:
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
            input_payloads=_collect_openai_inputs(provider_kwargs),
            explicit_max_tokens=_explicit_chat_max_tokens(provider_kwargs),
        )

        requested_model = str(provider_kwargs.get("model", ""))
        view = _sync_acquire_view(gate, gov.reserve_request)
        provider_kwargs["model"] = view.approved_model
        if view.is_salvage_turn:
            _apply_chat_salvage_rewrite(
                provider_kwargs,
                raw_target.parse,
                model_switched=view.approved_model != requested_model,
            )

        try:
            resp = raw_target.parse(*args, **provider_kwargs)
        except BaseException:
            try:
                view.lease.cancel()
            except Exception:
                pass
            raise

        usage = _extract_chat_usage(_get_field(resp, "usage"))
        view.lease.settle(usage)
        return resp

    def __getattr__(self, name: str) -> Any:
        raw_target = object.__getattribute__(self, "_target")
        if name == "stream" and hasattr(raw_target, "stream"):
            raw_stream_fn = getattr(raw_target, "stream")
            gate = object.__getattribute__(self, "_gate")
            defaults: _WrapperDefaults = object.__getattribute__(self, "_defaults")

            def _wrapped_stream(*args: Any, **kwargs: Any) -> _SyncOpenAIStreamContextProxy:
                provider_kwargs = dict(kwargs)
                call_override = _pop_meterhold_kwarg(provider_kwargs)
                gov = _resolve_call_governance(
                    gate=gate,
                    defaults=defaults,
                    ctx_snapshot=get_meterhold_context(),
                    call_override=call_override,
                    requested_model=provider_kwargs.get("model"),
                    input_payloads=_collect_openai_inputs(provider_kwargs),
                    explicit_max_tokens=_explicit_chat_max_tokens(provider_kwargs),
                )
                return _SyncOpenAIStreamContextProxy(
                    gate=gate,
                    raw_stream_fn=raw_stream_fn,
                    args=args,
                    provider_kwargs=provider_kwargs,
                    governance=gov,
                    is_responses_api=False,
                )

            return _wrapped_stream
        return getattr(raw_target, name)


class _SyncResponsesProxy(_AttributeProxy):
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
            input_payloads=_collect_openai_inputs(provider_kwargs),
            explicit_max_tokens=_as_non_neg_int(provider_kwargs.get("max_output_tokens")),
        )

        view = _sync_acquire_view(gate, gov.reserve_request)
        provider_kwargs["model"] = view.approved_model
        if view.is_salvage_turn:
            _apply_responses_salvage_rewrite(provider_kwargs, raw_target.create)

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
                inspector=_inspect_responses_stream_event,
            )
            return _ManagedSyncStream(resp, view.lease, tracker)

        usage = _extract_responses_usage(_get_field(resp, "usage"))
        view.lease.settle(usage)
        return resp

    def stream(self, *args: Any, **kwargs: Any) -> _SyncOpenAIStreamContextProxy:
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
            input_payloads=_collect_openai_inputs(provider_kwargs),
            explicit_max_tokens=_as_non_neg_int(provider_kwargs.get("max_output_tokens")),
        )
        return _SyncOpenAIStreamContextProxy(
            gate=gate,
            raw_stream_fn=raw_stream_fn,
            args=args,
            provider_kwargs=provider_kwargs,
            governance=gov,
            is_responses_api=True,
        )


class _AsyncChatCompletionsProxy(_AttributeProxy):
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
            input_payloads=_collect_openai_inputs(provider_kwargs),
            explicit_max_tokens=_explicit_chat_max_tokens(provider_kwargs),
        )

        requested_model = str(provider_kwargs.get("model", ""))
        view = await _async_acquire_view(gate, gov.reserve_request)
        provider_kwargs["model"] = view.approved_model
        if view.is_salvage_turn:
            _apply_chat_salvage_rewrite(
                provider_kwargs,
                raw_target.create,
                model_switched=view.approved_model != requested_model,
            )

        is_stream = bool(provider_kwargs.get("stream"))
        if is_stream and gov.inject_stream_usage:
            existing_opts = provider_kwargs.get("stream_options")
            existing_map = dict(existing_opts) if isinstance(existing_opts, Mapping) else {}
            provider_kwargs["stream_options"] = {"include_usage": True, **existing_map}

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
                inspector=_inspect_chat_stream_chunk,
            )
            return _ManagedAsyncStream(resp, view.lease, tracker)

        usage = _extract_chat_usage(_get_field(resp, "usage"))
        await view.lease.settle(usage)
        return resp

    def stream(self, *args: Any, **kwargs: Any) -> _AsyncOpenAIStreamContextProxy:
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
            input_payloads=_collect_openai_inputs(provider_kwargs),
            explicit_max_tokens=_explicit_chat_max_tokens(provider_kwargs),
        )
        return _AsyncOpenAIStreamContextProxy(
            gate=gate,
            raw_stream_fn=raw_stream_fn,
            args=args,
            provider_kwargs=provider_kwargs,
            governance=gov,
            is_responses_api=False,
        )


class _AsyncBetaChatCompletionsProxy(_AttributeProxy):
    def __init__(self, target: Any, gate: Any, defaults: _WrapperDefaults) -> None:
        super().__init__(target)
        object.__setattr__(self, "_gate", gate)
        object.__setattr__(self, "_defaults", defaults)

    async def parse(self, *args: Any, **kwargs: Any) -> Any:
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
            input_payloads=_collect_openai_inputs(provider_kwargs),
            explicit_max_tokens=_explicit_chat_max_tokens(provider_kwargs),
        )

        requested_model = str(provider_kwargs.get("model", ""))
        view = await _async_acquire_view(gate, gov.reserve_request)
        provider_kwargs["model"] = view.approved_model
        if view.is_salvage_turn:
            _apply_chat_salvage_rewrite(
                provider_kwargs,
                raw_target.parse,
                model_switched=view.approved_model != requested_model,
            )

        try:
            resp = await raw_target.parse(*args, **provider_kwargs)
        except BaseException:
            try:
                await view.lease.cancel()
            except Exception:
                pass
            raise

        usage = _extract_chat_usage(_get_field(resp, "usage"))
        await view.lease.settle(usage)
        return resp

    def __getattr__(self, name: str) -> Any:
        raw_target = object.__getattribute__(self, "_target")
        if name == "stream" and hasattr(raw_target, "stream"):
            raw_stream_fn = getattr(raw_target, "stream")
            gate = object.__getattribute__(self, "_gate")
            defaults: _WrapperDefaults = object.__getattribute__(self, "_defaults")

            def _wrapped_stream(*args: Any, **kwargs: Any) -> _AsyncOpenAIStreamContextProxy:
                provider_kwargs = dict(kwargs)
                call_override = _pop_meterhold_kwarg(provider_kwargs)
                gov = _resolve_call_governance(
                    gate=gate,
                    defaults=defaults,
                    ctx_snapshot=get_meterhold_context(),
                    call_override=call_override,
                    requested_model=provider_kwargs.get("model"),
                    input_payloads=_collect_openai_inputs(provider_kwargs),
                    explicit_max_tokens=_explicit_chat_max_tokens(provider_kwargs),
                )
                return _AsyncOpenAIStreamContextProxy(
                    gate=gate,
                    raw_stream_fn=raw_stream_fn,
                    args=args,
                    provider_kwargs=provider_kwargs,
                    governance=gov,
                    is_responses_api=False,
                )

            return _wrapped_stream
        return getattr(raw_target, name)


class _AsyncResponsesProxy(_AttributeProxy):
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
            input_payloads=_collect_openai_inputs(provider_kwargs),
            explicit_max_tokens=_as_non_neg_int(provider_kwargs.get("max_output_tokens")),
        )

        view = await _async_acquire_view(gate, gov.reserve_request)
        provider_kwargs["model"] = view.approved_model
        if view.is_salvage_turn:
            _apply_responses_salvage_rewrite(provider_kwargs, raw_target.create)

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
                inspector=_inspect_responses_stream_event,
            )
            return _ManagedAsyncStream(resp, view.lease, tracker)

        usage = _extract_responses_usage(_get_field(resp, "usage"))
        await view.lease.settle(usage)
        return resp

    def stream(self, *args: Any, **kwargs: Any) -> _AsyncOpenAIStreamContextProxy:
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
            input_payloads=_collect_openai_inputs(provider_kwargs),
            explicit_max_tokens=_as_non_neg_int(provider_kwargs.get("max_output_tokens")),
        )
        return _AsyncOpenAIStreamContextProxy(
            gate=gate,
            raw_stream_fn=raw_stream_fn,
            args=args,
            provider_kwargs=provider_kwargs,
            governance=gov,
            is_responses_api=True,
        )


class _NamespaceChatProxy(_AttributeProxy):
    def __init__(self, target: Any, completions_proxy: Any) -> None:
        super().__init__(target)
        object.__setattr__(self, "completions", completions_proxy)


class _NamespaceBetaProxy(_AttributeProxy):
    def __init__(self, target: Any, beta_chat_proxy: Any) -> None:
        super().__init__(target)
        object.__setattr__(self, "chat", beta_chat_proxy)


class _WrappedOpenAIClient(_AttributeProxy):
    def __init__(self, client: Any, gate: Any, defaults: _WrapperDefaults, *, is_async: bool) -> None:
        super().__init__(client)
        object.__setattr__(self, "_gate", gate)
        object.__setattr__(self, "_defaults", defaults)
        object.__setattr__(self, "_is_async", is_async)

    def __getattr__(self, name: str) -> Any:
        raw_client = object.__getattribute__(self, "_target")
        gate = object.__getattribute__(self, "_gate")
        defaults: _WrapperDefaults = object.__getattribute__(self, "_defaults")
        is_async: bool = object.__getattribute__(self, "_is_async")

        if name == "chat" and hasattr(raw_client, "chat"):
            raw_chat = getattr(raw_client, "chat")
            raw_comp = getattr(raw_chat, "completions")
            comp_proxy = (
                _AsyncChatCompletionsProxy(raw_comp, gate, defaults)
                if is_async
                else _SyncChatCompletionsProxy(raw_comp, gate, defaults)
            )
            return _NamespaceChatProxy(raw_chat, comp_proxy)

        if name == "beta" and hasattr(raw_client, "beta"):
            raw_beta = getattr(raw_client, "beta")
            if hasattr(raw_beta, "chat"):
                raw_beta_chat = getattr(raw_beta, "chat")
                raw_beta_comp = getattr(raw_beta_chat, "completions")
                beta_comp_proxy = (
                    _AsyncBetaChatCompletionsProxy(raw_beta_comp, gate, defaults)
                    if is_async
                    else _SyncBetaChatCompletionsProxy(raw_beta_comp, gate, defaults)
                )
                return _NamespaceBetaProxy(
                    raw_beta,
                    _NamespaceChatProxy(raw_beta_chat, beta_comp_proxy),
                )

        if name == "responses" and hasattr(raw_client, "responses"):
            raw_resp = getattr(raw_client, "responses")
            return (
                _AsyncResponsesProxy(raw_resp, gate, defaults)
                if is_async
                else _SyncResponsesProxy(raw_resp, gate, defaults)
            )

        return getattr(raw_client, name)


def wrap_openai(
    client: Any,
    gate_or_tranche: Any,
    *,
    tenant_id: str | None = None,
    default_max_output_tokens: int = 4096,
    cost_category: CostCategory | None = None,
    on_loop_or_run_cap: LoopPolicy = "throw",
    fallback_model: str | None = None,
    settle_partial_on_abort: bool = True,
    inject_stream_usage: bool = True,
    run_id: str | None = None,
    run_hard_cap_micro_usd: int | None = None,
    root_run_id: str | None = None,
    max_root_run_micro_usd: int | None = None,
    lease_ttl_seconds: int | None = None,
    max_identical_step_repeats: int | None = None,
) -> Any:
    """Return a non-mutating MeterHold-governed proxy around a synchronous OpenAI SDK client."""
    _validate_sync_gate(gate_or_tranche)
    defaults = _WrapperDefaults(
        tenant_id=tenant_id,
        default_max_output_tokens=default_max_output_tokens,
        cost_category=cost_category,
        on_loop_or_run_cap=on_loop_or_run_cap,
        fallback_model=fallback_model,
        settle_partial_on_abort=settle_partial_on_abort,
        inject_stream_usage=inject_stream_usage,
        run_id=run_id,
        run_hard_cap_micro_usd=run_hard_cap_micro_usd,
        root_run_id=root_run_id,
        max_root_run_micro_usd=max_root_run_micro_usd,
        lease_ttl_seconds=lease_ttl_seconds,
        max_identical_step_repeats=max_identical_step_repeats,
    )
    _validate_defaults(defaults)
    return _WrappedOpenAIClient(client, gate_or_tranche, defaults, is_async=False)


def wrap_async_openai(
    client: Any,
    gate_or_tranche: Any,
    *,
    tenant_id: str | None = None,
    default_max_output_tokens: int = 4096,
    cost_category: CostCategory | None = None,
    on_loop_or_run_cap: LoopPolicy = "throw",
    fallback_model: str | None = None,
    settle_partial_on_abort: bool = True,
    inject_stream_usage: bool = True,
    run_id: str | None = None,
    run_hard_cap_micro_usd: int | None = None,
    root_run_id: str | None = None,
    max_root_run_micro_usd: int | None = None,
    lease_ttl_seconds: int | None = None,
    max_identical_step_repeats: int | None = None,
) -> Any:
    """Return a non-mutating MeterHold-governed proxy around an asynchronous AsyncOpenAI SDK client."""
    _validate_async_gate(gate_or_tranche)
    defaults = _WrapperDefaults(
        tenant_id=tenant_id,
        default_max_output_tokens=default_max_output_tokens,
        cost_category=cost_category,
        on_loop_or_run_cap=on_loop_or_run_cap,
        fallback_model=fallback_model,
        settle_partial_on_abort=settle_partial_on_abort,
        inject_stream_usage=inject_stream_usage,
        run_id=run_id,
        run_hard_cap_micro_usd=run_hard_cap_micro_usd,
        root_run_id=root_run_id,
        max_root_run_micro_usd=max_root_run_micro_usd,
        lease_ttl_seconds=lease_ttl_seconds,
        max_identical_step_repeats=max_identical_step_repeats,
    )
    _validate_defaults(defaults)
    return _WrappedOpenAIClient(client, gate_or_tranche, defaults, is_async=True)


__all__ = ["wrap_async_openai", "wrap_openai"]
