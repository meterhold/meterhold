"""Unit tests for meterhold_context and OpenAI, Anthropic, and Bedrock multi-tenant wrappers."""

from __future__ import annotations

import asyncio
import json
import math
import threading
from types import SimpleNamespace
import unittest
from typing import Any, AsyncIterator, Callable, Iterator

from meterhold import (
    AsyncMeterHoldClient,
    MeterHoldClient,
    MeterHoldConfigError,
    MeterHoldDeniedError,
    estimate_tokens,
    hash_step,
    meterhold_context,
    wrap_anthropic,
    wrap_async_anthropic,
    wrap_async_openai,
    wrap_bedrock,
    wrap_openai,
)


class RecordingGateBackend:
    """Thread-safe fake MeterHold transport supporting downgrades, loop/run caps, and salvage."""

    def __init__(
        self,
        *,
        downgrade_to: str | None = None,
        deny_first_with: tuple[str, str | None] | None = None,
    ) -> None:
        self._lock = threading.Lock()
        self.downgrade_to = downgrade_to
        self.deny_first_with = deny_first_with
        self._denied_once = False
        self._seq = 0
        self.reserves: list[dict[str, Any]] = []
        self.settles: list[dict[str, Any]] = []

    def reserve(self, body: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self.reserves.append(json.loads(json.dumps(body)))
            if self.deny_first_with is not None and not self._denied_once:
                self._denied_once = True
                code, rescue_model = self.deny_first_with
                err_body: dict[str, Any] = {
                    "error": code,
                    "tenantId": body.get("tenantId", ""),
                    "requestedMicroUsd": 12_000,
                }
                if rescue_model is not None:
                    err_body["suggestedRescueModel"] = rescue_model
                return {"ok": False, "code": code, "status": 429, "body": err_body}

            self._seq += 1
            res_id = f"res_{self._seq}"
            req_model = str(body.get("model") or f"action:{body.get('actionName', 'unknown')}")
            approved = (
                self.downgrade_to
                if self.downgrade_to is not None and body.get("kind") != "action"
                else req_model
            )
            return {
                "ok": True,
                "value": {
                    "reservationId": res_id,
                    "tenantId": body["tenantId"],
                    "period": "2026-12",
                    "requestedModel": req_model,
                    "approvedModel": approved,
                    "estMicroUsd": int(body.get("estMicroUsd", 5_000)),
                    "downgraded": approved != req_model,
                    "tenantStatus": "THROTTLED" if approved != req_model else "ACTIVE",
                    "expiresAt": "2026-12-22T15:10:00.000Z",
                    "idempotent": False,
                },
            }

    def settle(self, body: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self.settles.append(json.loads(json.dumps(body)))
            return {
                "ok": True,
                "value": {
                    "reservationId": body["reservationId"],
                    "tenantId": "acme",
                    "period": "2026-12",
                    "requestedModel": "gpt-5.2",
                    "approvedModel": "gpt-5.2",
                    "actualMicroUsd": int(body.get("actualMicroUsd", 1_000)),
                    "settledAt": "2026-12-22T15:05:01.000Z",
                },
            }

    def async_transport(self) -> Any:
        parent = self

        class _Async:
            async def reserve(self, body: dict[str, Any]) -> dict[str, Any]:
                await asyncio.sleep(0)
                return parent.reserve(body)

            async def settle(self, body: dict[str, Any]) -> dict[str, Any]:
                await asyncio.sleep(0)
                return parent.settle(body)

        return _Async()


# ---------------------------------------------------------------------------
# Strict-signature Fake OpenAI, Anthropic, and Bedrock SDK clients
# (NO **kwargs catch-alls so leaked `meterhold=` or invalid kwargs raise TypeError!)
# ---------------------------------------------------------------------------


class _FrozenAttrMixin:
    """Forbids post-init attribute mutation to prove wrappers never mutate shared clients."""

    _frozen: bool = False

    def __setattr__(self, name: str, value: Any) -> None:
        if getattr(self, "_frozen", False):
            raise AssertionError(f"Wrapper mutated shared SDK client attribute: {name!r}")
        object.__setattr__(self, name, value)


class FakeSyncStream:
    def __init__(self, items: list[Any], *, error_after: int | None = None) -> None:
        self._items = items
        self._error_after = error_after
        self.closed = False

    def __iter__(self) -> Iterator[Any]:
        for idx, item in enumerate(self._items):
            if self._error_after is not None and idx == self._error_after:
                raise ConnectionError("upstream mid-stream disconnect")
            yield item
        if self._error_after is not None and len(self._items) <= self._error_after:
            raise ConnectionError("upstream mid-stream disconnect")

    def close(self) -> None:
        self.closed = True


class FakeAsyncStream:
    def __init__(self, items: list[Any], *, error_after: int | None = None, slow: bool = False) -> None:
        self._items = items
        self._error_after = error_after
        self._slow = slow
        self.closed = False

    async def __aiter__(self) -> AsyncIterator[Any]:
        for idx, item in enumerate(self._items):
            if self._slow and idx > 0:
                await asyncio.sleep(10.0)
            else:
                await asyncio.sleep(0)
            if self._error_after is not None and idx == self._error_after:
                raise ConnectionError("upstream async mid-stream disconnect")
            yield item
        if self._error_after is not None and len(self._items) <= self._error_after:
            raise ConnectionError("upstream async mid-stream disconnect")

    async def aclose(self) -> None:
        self.closed = True


class FakeOpenAIChatStreamManager:
    def __init__(self, chunks: list[Any], final_completion: Any) -> None:
        self._chunks = chunks
        self._final = final_completion
        self.closed = False

    def __enter__(self) -> FakeOpenAIChatStreamManager:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.closed = True

    def __iter__(self) -> Iterator[Any]:
        yield from self._chunks

    @property
    def text_deltas(self) -> Iterator[str]:
        for c in self._chunks:
            txt = c.choices[0].delta.content
            if txt:
                yield txt

    def get_final_completion(self) -> Any:
        return self._final

    def until_done(self) -> None:
        return None


class FakeOpenAIResponseStreamManager:
    def __init__(self, events: list[Any], final_response: Any) -> None:
        self._events = events
        self._final = final_response
        self.closed = False

    def __enter__(self) -> FakeOpenAIResponseStreamManager:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.closed = True

    def __iter__(self) -> Iterator[Any]:
        yield from self._events

    def get_final_response(self) -> Any:
        return self._final

    def until_done(self) -> None:
        return None


class FakeSyncOpenAI(_FrozenAttrMixin):
    def __init__(
        self,
        *,
        stream_factory: Callable[[dict[str, Any]], Any] | None = None,
        responses_stream_factory: Callable[[dict[str, Any]], Any] | None = None,
    ) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.api_key = "sk-test-untouched"
        self.embeddings = SimpleNamespace(create=lambda *, model, input: {"model": model, "input": input})

        parent = self

        class _ChatCompletions(_FrozenAttrMixin):
            def __init__(self) -> None:
                self._frozen = True

            def create(
                self,
                *,
                model: str,
                messages: list[Any],
                max_tokens: int | None = None,
                max_completion_tokens: int | None = None,
                tools: list[Any] | None = None,
                tool_choice: Any | None = None,
                stream: bool = False,
                stream_options: dict[str, Any] | None = None,
            ) -> Any:
                call_info = {
                    "model": model,
                    "messages": messages,
                    "max_tokens": max_tokens,
                    "max_completion_tokens": max_completion_tokens,
                    "tools": tools,
                    "tool_choice": tool_choice,
                    "stream": stream,
                    "stream_options": stream_options,
                }
                parent.calls.append(("chat.completions.create", call_info))
                if stream:
                    if stream_factory is not None:
                        return stream_factory(call_info)
                    chunks: list[Any] = [
                        SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="Hello "))], usage=None),
                        SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="world!"))], usage=None),
                    ]
                    if stream_options and stream_options.get("include_usage"):
                        chunks.append(
                            SimpleNamespace(
                                choices=[],
                                usage=SimpleNamespace(
                                    prompt_tokens=120,
                                    completion_tokens=18,
                                    prompt_tokens_details=SimpleNamespace(cached_tokens=40),
                                    completion_tokens_details=SimpleNamespace(reasoning_tokens=5),
                                ),
                            )
                        )
                    return FakeSyncStream(chunks)
                return SimpleNamespace(
                    id="chatcmpl_1",
                    model=model,
                    choices=[SimpleNamespace(message=SimpleNamespace(content="ok"))],
                    usage=SimpleNamespace(
                        prompt_tokens=100,
                        completion_tokens=25,
                        prompt_tokens_details=SimpleNamespace(cached_tokens=20),
                        completion_tokens_details=SimpleNamespace(reasoning_tokens=10),
                    ),
                )

            def stream(
                self,
                *,
                model: str,
                messages: list[Any],
                max_tokens: int | None = None,
                tools: list[Any] | None = None,
                tool_choice: Any | None = None,
            ) -> FakeOpenAIChatStreamManager:
                parent.calls.append(
                    (
                        "chat.completions.stream",
                        {
                            "model": model,
                            "messages": messages,
                            "max_tokens": max_tokens,
                            "tools": tools,
                            "tool_choice": tool_choice,
                        },
                    )
                )
                chunks = [
                    SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="Alpha "))], usage=None),
                    SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="Beta"))], usage=None),
                ]
                final = SimpleNamespace(
                    usage=SimpleNamespace(
                        prompt_tokens=80,
                        completion_tokens=12,
                        prompt_tokens_details=SimpleNamespace(cached_tokens=0),
                        completion_tokens_details=SimpleNamespace(reasoning_tokens=0),
                    )
                )
                return FakeOpenAIChatStreamManager(chunks, final)

        class _BetaChatCompletions(_FrozenAttrMixin):
            def __init__(self) -> None:
                self._frozen = True

            def parse(
                self,
                *,
                model: str,
                messages: list[Any],
                response_format: Any = None,
                max_tokens: int | None = None,
                max_completion_tokens: int | None = None,
                tools: list[Any] | None = None,
                tool_choice: Any | None = None,
            ) -> Any:
                parent.calls.append(
                    (
                        "beta.chat.completions.parse",
                        {
                            "model": model,
                            "messages": messages,
                            "response_format": response_format,
                            "max_tokens": max_tokens,
                            "max_completion_tokens": max_completion_tokens,
                            "tools": tools,
                            "tool_choice": tool_choice,
                        },
                    )
                )
                return SimpleNamespace(
                    model=model,
                    choices=[SimpleNamespace(message=SimpleNamespace(parsed={"answer": 42}))],
                    usage=SimpleNamespace(
                        prompt_tokens=90,
                        completion_tokens=15,
                        prompt_tokens_details=SimpleNamespace(cached_tokens=10),
                        completion_tokens_details=SimpleNamespace(reasoning_tokens=0),
                    ),
                )

            def stream(
                self,
                *,
                model: str,
                messages: list[Any],
                response_format: Any = None,
                max_tokens: int | None = None,
            ) -> FakeOpenAIChatStreamManager:
                parent.calls.append(
                    (
                        "beta.chat.completions.stream",
                        {"model": model, "messages": messages, "max_tokens": max_tokens},
                    )
                )
                chunks = [SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content='{"a":1}'))], usage=None)]
                final = SimpleNamespace(usage=SimpleNamespace(prompt_tokens=50, completion_tokens=8))
                return FakeOpenAIChatStreamManager(chunks, final)

        class _Responses(_FrozenAttrMixin):
            def __init__(self) -> None:
                self._frozen = True

            def create(
                self,
                *,
                model: str,
                input: Any,
                instructions: str | None = None,
                max_output_tokens: int | None = None,
                tools: list[Any] | None = None,
                tool_choice: Any | None = None,
                stream: bool = False,
            ) -> Any:
                call_info = {
                    "model": model,
                    "input": input,
                    "instructions": instructions,
                    "max_output_tokens": max_output_tokens,
                    "tools": tools,
                    "tool_choice": tool_choice,
                    "stream": stream,
                }
                parent.calls.append(("responses.create", call_info))
                if stream:
                    if responses_stream_factory is not None:
                        return responses_stream_factory(call_info)
                    return FakeSyncStream(
                        [
                            SimpleNamespace(type="response.created"),
                            SimpleNamespace(type="response.output_text.delta", delta="Resp "),
                            SimpleNamespace(type="response.output_text.delta", delta="stream!"),
                            SimpleNamespace(
                                type="response.completed",
                                response=SimpleNamespace(
                                    usage=SimpleNamespace(
                                        input_tokens=140,
                                        output_tokens=22,
                                        input_tokens_details=SimpleNamespace(cached_tokens=50),
                                        output_tokens_details=SimpleNamespace(reasoning_tokens=12),
                                    )
                                ),
                            ),
                        ]
                    )
                return SimpleNamespace(
                    id="resp_1",
                    model=model,
                    output_text="response ok",
                    usage=SimpleNamespace(
                        input_tokens=110,
                        output_tokens=30,
                        input_tokens_details=SimpleNamespace(cached_tokens=30),
                        output_tokens_details=SimpleNamespace(reasoning_tokens=8),
                    ),
                )

            def stream(
                self,
                *,
                model: str,
                input: Any,
                instructions: str | None = None,
                max_output_tokens: int | None = None,
                tools: list[Any] | None = None,
            ) -> FakeOpenAIResponseStreamManager:
                parent.calls.append(
                    (
                        "responses.stream",
                        {
                            "model": model,
                            "input": input,
                            "instructions": instructions,
                            "max_output_tokens": max_output_tokens,
                            "tools": tools,
                        },
                    )
                )
                events = [
                    SimpleNamespace(type="response.output_text.delta", delta="Ctx "),
                    SimpleNamespace(type="response.output_text.delta", delta="resp"),
                ]
                final = SimpleNamespace(
                    usage=SimpleNamespace(
                        input_tokens=70,
                        output_tokens=14,
                        input_tokens_details=SimpleNamespace(cached_tokens=5),
                        output_tokens_details=SimpleNamespace(reasoning_tokens=2),
                    )
                )
                return FakeOpenAIResponseStreamManager(events, final)

        chat_completions = _ChatCompletions()
        self.chat = SimpleNamespace(completions=chat_completions)
        self.beta = SimpleNamespace(chat=SimpleNamespace(completions=_BetaChatCompletions()))
        self.responses = _Responses()
        self._frozen = True


class FakeAsyncOpenAIChatStreamManager:
    def __init__(self, chunks: list[Any], final_completion: Any) -> None:
        self._chunks = chunks
        self._final = final_completion
        self.closed = False

    async def __aenter__(self) -> FakeAsyncOpenAIChatStreamManager:
        await asyncio.sleep(0)
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await asyncio.sleep(0)
        self.closed = True

    async def __aiter__(self) -> AsyncIterator[Any]:
        for c in self._chunks:
            await asyncio.sleep(0)
            yield c

    @property
    def text_deltas(self) -> AsyncIterator[str]:
        async def _gen() -> AsyncIterator[str]:
            for c in self._chunks:
                await asyncio.sleep(0)
                txt = c.choices[0].delta.content
                if txt:
                    yield txt

        return _gen()

    async def get_final_completion(self) -> Any:
        await asyncio.sleep(0)
        return self._final

    async def until_done(self) -> None:
        await asyncio.sleep(0)
        return None


class FakeAsyncOpenAIResponseStreamManager:
    def __init__(self, events: list[Any], final_response: Any) -> None:
        self._events = events
        self._final = final_response
        self.closed = False

    async def __aenter__(self) -> FakeAsyncOpenAIResponseStreamManager:
        await asyncio.sleep(0)
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await asyncio.sleep(0)
        self.closed = True

    async def __aiter__(self) -> AsyncIterator[Any]:
        for ev in self._events:
            await asyncio.sleep(0)
            yield ev

    async def get_final_response(self) -> Any:
        await asyncio.sleep(0)
        return self._final

    async def until_done(self) -> None:
        await asyncio.sleep(0)
        return None


class FakeAsyncOpenAI(_FrozenAttrMixin):
    def __init__(self, *, stream_factory: Callable[[dict[str, Any]], Any] | None = None) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        parent = self

        class _AsyncChatCompletions(_FrozenAttrMixin):
            def __init__(self) -> None:
                self._frozen = True

            async def create(
                self,
                *,
                model: str,
                messages: list[Any],
                max_tokens: int | None = None,
                max_completion_tokens: int | None = None,
                tools: list[Any] | None = None,
                tool_choice: Any | None = None,
                stream: bool = False,
                stream_options: dict[str, Any] | None = None,
            ) -> Any:
                await asyncio.sleep(0)
                call_info = {
                    "model": model,
                    "messages": messages,
                    "max_tokens": max_tokens,
                    "max_completion_tokens": max_completion_tokens,
                    "tools": tools,
                    "tool_choice": tool_choice,
                    "stream": stream,
                    "stream_options": stream_options,
                }
                parent.calls.append(("chat.completions.create", call_info))
                if stream:
                    if stream_factory is not None:
                        return stream_factory(call_info)
                    return FakeAsyncStream(
                        [
                            SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="Async "))], usage=None),
                            SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="chunk"))], usage=None),
                            SimpleNamespace(
                                choices=[],
                                usage=SimpleNamespace(
                                    prompt_tokens=60,
                                    completion_tokens=10,
                                    prompt_tokens_details=SimpleNamespace(cached_tokens=0),
                                    completion_tokens_details=SimpleNamespace(reasoning_tokens=0),
                                ),
                            ),
                        ]
                    )
                return SimpleNamespace(
                    model=model,
                    choices=[SimpleNamespace(message=SimpleNamespace(content="async-ok"))],
                    usage=SimpleNamespace(prompt_tokens=55, completion_tokens=11),
                )

            def stream(
                self,
                *,
                model: str,
                messages: list[Any],
                max_tokens: int | None = None,
                max_completion_tokens: int | None = None,
                tools: list[Any] | None = None,
                tool_choice: Any | None = None,
            ) -> FakeAsyncOpenAIChatStreamManager:
                parent.calls.append(
                    (
                        "chat.completions.stream",
                        {
                            "model": model,
                            "messages": messages,
                            "max_tokens": max_tokens,
                            "max_completion_tokens": max_completion_tokens,
                            "tools": tools,
                            "tool_choice": tool_choice,
                        },
                    )
                )
                chunks = [
                    SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="AsyncAlpha "))], usage=None),
                    SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="AsyncBeta"))], usage=None),
                ]
                final = SimpleNamespace(
                    usage=SimpleNamespace(
                        prompt_tokens=85,
                        completion_tokens=17,
                        prompt_tokens_details=SimpleNamespace(cached_tokens=15),
                        completion_tokens_details=SimpleNamespace(reasoning_tokens=4),
                    )
                )
                return FakeAsyncOpenAIChatStreamManager(chunks, final)

        class _AsyncBetaChatCompletions(_FrozenAttrMixin):
            def __init__(self) -> None:
                self._frozen = True

            async def parse(
                self,
                *,
                model: str,
                messages: list[Any],
                response_format: Any = None,
                max_tokens: int | None = None,
                max_completion_tokens: int | None = None,
                tools: list[Any] | None = None,
                tool_choice: Any | None = None,
            ) -> Any:
                await asyncio.sleep(0)
                parent.calls.append(
                    (
                        "beta.chat.completions.parse",
                        {
                            "model": model,
                            "messages": messages,
                            "response_format": response_format,
                            "max_tokens": max_tokens,
                            "max_completion_tokens": max_completion_tokens,
                            "tools": tools,
                            "tool_choice": tool_choice,
                        },
                    )
                )
                return SimpleNamespace(
                    model=model,
                    choices=[SimpleNamespace(message=SimpleNamespace(parsed={"async_answer": 99}))],
                    usage=SimpleNamespace(
                        prompt_tokens=95,
                        completion_tokens=19,
                        prompt_tokens_details=SimpleNamespace(cached_tokens=12),
                        completion_tokens_details=SimpleNamespace(reasoning_tokens=3),
                    ),
                )

            def stream(
                self,
                *,
                model: str,
                messages: list[Any],
                response_format: Any = None,
                max_tokens: int | None = None,
                max_completion_tokens: int | None = None,
            ) -> FakeAsyncOpenAIChatStreamManager:
                parent.calls.append(
                    (
                        "beta.chat.completions.stream",
                        {
                            "model": model,
                            "messages": messages,
                            "max_tokens": max_tokens,
                            "max_completion_tokens": max_completion_tokens,
                        },
                    )
                )
                chunks = [
                    SimpleNamespace(
                        choices=[SimpleNamespace(delta=SimpleNamespace(content='{"async_a":1}'))],
                        usage=None,
                    )
                ]
                final = SimpleNamespace(usage=SimpleNamespace(prompt_tokens=52, completion_tokens=7))
                return FakeAsyncOpenAIChatStreamManager(chunks, final)

        class _AsyncResponses(_FrozenAttrMixin):
            def __init__(self) -> None:
                self._frozen = True

            async def create(
                self,
                *,
                model: str,
                input: Any,
                instructions: str | None = None,
                max_output_tokens: int | None = None,
                tools: list[Any] | None = None,
                tool_choice: Any | None = None,
                stream: bool = False,
            ) -> Any:
                await asyncio.sleep(0)
                parent.calls.append(
                    (
                        "responses.create",
                        {
                            "model": model,
                            "stream": stream,
                            "max_output_tokens": max_output_tokens,
                            "tools": tools,
                            "tool_choice": tool_choice,
                        },
                    )
                )
                if stream:
                    return FakeAsyncStream(
                        [
                            SimpleNamespace(type="response.output_text.delta", delta="Async resp"),
                            SimpleNamespace(
                                type="response.completed",
                                response=SimpleNamespace(
                                    usage=SimpleNamespace(input_tokens=45, output_tokens=9)
                                ),
                            ),
                        ]
                    )
                return SimpleNamespace(
                    model=model,
                    usage=SimpleNamespace(input_tokens=45, output_tokens=9),
                )

            def stream(
                self,
                *,
                model: str,
                input: Any,
                instructions: str | None = None,
                max_output_tokens: int | None = None,
                tools: list[Any] | None = None,
                tool_choice: Any | None = None,
            ) -> FakeAsyncOpenAIResponseStreamManager:
                parent.calls.append(
                    (
                        "responses.stream",
                        {
                            "model": model,
                            "input": input,
                            "instructions": instructions,
                            "max_output_tokens": max_output_tokens,
                            "tools": tools,
                            "tool_choice": tool_choice,
                        },
                    )
                )
                events = [
                    SimpleNamespace(type="response.output_text.delta", delta="AsyncCtx "),
                    SimpleNamespace(type="response.output_text.delta", delta="resp!"),
                ]
                final = SimpleNamespace(
                    usage=SimpleNamespace(
                        input_tokens=75,
                        output_tokens=15,
                        input_tokens_details=SimpleNamespace(cached_tokens=6),
                        output_tokens_details=SimpleNamespace(reasoning_tokens=2),
                    )
                )
                return FakeAsyncOpenAIResponseStreamManager(events, final)

        self.chat = SimpleNamespace(completions=_AsyncChatCompletions())
        self.beta = SimpleNamespace(chat=SimpleNamespace(completions=_AsyncBetaChatCompletions()))
        self.responses = _AsyncResponses()
        self._frozen = True


class FakeAnthropicStreamManager:
    def __init__(self, events: list[Any], texts: list[str], final_message: Any, *, error_text_at: int | None = None) -> None:
        self._events = events
        self._texts = texts
        self._final_message = final_message
        self._error_text_at = error_text_at
        self.current_message_snapshot = SimpleNamespace(
            usage=SimpleNamespace(
                input_tokens=210,
                cache_read_input_tokens=90,
                cache_creation_input_tokens=30,
                output_tokens=1,
            )
        )
        self.closed = False

    def __enter__(self) -> FakeAnthropicStreamManager:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.closed = True

    def __iter__(self) -> Iterator[Any]:
        yield from self._events

    @property
    def text_stream(self) -> Iterator[str]:
        for idx, t in enumerate(self._texts):
            if self._error_text_at is not None and idx == self._error_text_at:
                raise ConnectionError("anthropic text_stream broken")
            yield t

    def get_final_message(self) -> Any:
        return self._final_message

    def get_final_text(self) -> str:
        return "".join(self._texts)

    def until_done(self) -> None:
        return None


class FakeAsyncAnthropicStreamManager:
    def __init__(self, events: list[Any], texts: list[str], final_message: Any) -> None:
        self._events = events
        self._texts = texts
        self._final_message = final_message
        self.current_message_snapshot = SimpleNamespace(
            usage=SimpleNamespace(
                input_tokens=130,
                cache_read_input_tokens=15,
                cache_creation_input_tokens=5,
                output_tokens=1,
            )
        )
        self.closed = False

    async def __aenter__(self) -> FakeAsyncAnthropicStreamManager:
        await asyncio.sleep(0)
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await asyncio.sleep(0)
        self.closed = True

    async def __aiter__(self) -> AsyncIterator[Any]:
        for ev in self._events:
            await asyncio.sleep(0)
            yield ev

    @property
    def text_stream(self) -> AsyncIterator[str]:
        async def _gen() -> AsyncIterator[str]:
            for t in self._texts:
                await asyncio.sleep(0)
                yield t

        return _gen()

    async def get_final_message(self) -> Any:
        await asyncio.sleep(0)
        return self._final_message

    async def get_final_text(self) -> str:
        await asyncio.sleep(0)
        return "".join(self._texts)

    async def until_done(self) -> None:
        await asyncio.sleep(0)
        return None


class FakeSyncAnthropic(_FrozenAttrMixin):
    def __init__(self, *, stream_factory: Callable[[dict[str, Any]], Any] | None = None) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        parent = self

        class _Messages(_FrozenAttrMixin):
            def __init__(self) -> None:
                self.count_tokens = lambda *, model, messages: {"input_tokens": 42}
                self._frozen = True

            def create(
                self,
                *,
                model: str,
                messages: list[Any],
                max_tokens: int = 1024,
                system: Any = None,
                tools: list[Any] | None = None,
                tool_choice: Any | None = None,
                stream: bool = False,
            ) -> Any:
                call_info = {
                    "model": model,
                    "messages": messages,
                    "max_tokens": max_tokens,
                    "system": system,
                    "tools": tools,
                    "tool_choice": tool_choice,
                    "stream": stream,
                }
                parent.calls.append(("messages.create", call_info))
                if stream:
                    if stream_factory is not None:
                        return stream_factory(call_info)
                    return FakeSyncStream(
                        [
                            SimpleNamespace(
                                type="message_start",
                                message=SimpleNamespace(
                                    usage=SimpleNamespace(
                                        input_tokens=250,
                                        cache_read_input_tokens=100,
                                        cache_creation_input_tokens=50,
                                        output_tokens=1,  # Placeholder that must NOT override partial or final delta!
                                    )
                                ),
                            ),
                            SimpleNamespace(
                                type="content_block_delta",
                                delta=SimpleNamespace(type="text_delta", text="Claude "),
                            ),
                            SimpleNamespace(
                                type="content_block_delta",
                                delta=SimpleNamespace(type="text_delta", text="response"),
                            ),
                            SimpleNamespace(
                                type="message_delta",
                                usage=SimpleNamespace(output_tokens=44),
                            ),
                            SimpleNamespace(type="message_stop"),
                        ]
                    )
                return SimpleNamespace(
                    id="msg_1",
                    model=model,
                    content=[SimpleNamespace(type="text", text="claude ok")],
                    usage=SimpleNamespace(
                        input_tokens=200,
                        output_tokens=35,
                        cache_read_input_tokens=80,
                        cache_creation_input_tokens=25,
                    ),
                )

            def stream(
                self,
                *,
                model: str,
                messages: list[Any],
                max_tokens: int = 1024,
                system: Any = None,
                tools: list[Any] | None = None,
                tool_choice: Any | None = None,
            ) -> FakeAnthropicStreamManager:
                parent.calls.append(
                    (
                        "messages.stream",
                        {
                            "model": model,
                            "messages": messages,
                            "max_tokens": max_tokens,
                            "system": system,
                            "tools": tools,
                            "tool_choice": tool_choice,
                        },
                    )
                )
                events = [
                    SimpleNamespace(
                        type="message_start",
                        message=SimpleNamespace(
                            usage=SimpleNamespace(
                                input_tokens=210,
                                cache_read_input_tokens=90,
                                cache_creation_input_tokens=30,
                                output_tokens=1,
                            )
                        ),
                    ),
                    SimpleNamespace(
                        type="content_block_delta",
                        delta=SimpleNamespace(type="text_delta", text="Streamed "),
                    ),
                    SimpleNamespace(
                        type="content_block_delta",
                        delta=SimpleNamespace(type="text_delta", text="message!"),
                    ),
                    SimpleNamespace(type="message_delta", usage=SimpleNamespace(output_tokens=33)),
                ]
                final_msg = SimpleNamespace(
                    model=model,
                    usage=SimpleNamespace(
                        input_tokens=210,
                        output_tokens=33,
                        cache_read_input_tokens=90,
                        cache_creation_input_tokens=30,
                    ),
                )
                return FakeAnthropicStreamManager(events, ["Streamed ", "message!"], final_msg)

        self.messages = _Messages()
        self._frozen = True


class FakeAsyncAnthropic(_FrozenAttrMixin):
    def __init__(self) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        parent = self

        class _AsyncMessages(_FrozenAttrMixin):
            def __init__(self) -> None:
                self._frozen = True

            async def create(
                self,
                *,
                model: str,
                messages: list[Any],
                max_tokens: int = 1024,
                system: Any = None,
                tools: list[Any] | None = None,
                tool_choice: Any | None = None,
                stream: bool = False,
            ) -> Any:
                await asyncio.sleep(0)
                parent.calls.append(("messages.create", {"model": model, "max_tokens": max_tokens, "stream": stream}))
                if stream:
                    return FakeAsyncStream(
                        [
                            SimpleNamespace(
                                type="message_start",
                                message=SimpleNamespace(
                                    usage=SimpleNamespace(
                                        input_tokens=150,
                                        cache_read_input_tokens=20,
                                        cache_creation_input_tokens=10,
                                        output_tokens=1,
                                    )
                                ),
                            ),
                            SimpleNamespace(
                                type="content_block_delta",
                                delta=SimpleNamespace(type="text_delta", text="Async Claude"),
                            ),
                            SimpleNamespace(type="message_delta", usage=SimpleNamespace(output_tokens=19)),
                        ]
                    )
                return SimpleNamespace(
                    model=model,
                    usage=SimpleNamespace(
                        input_tokens=150,
                        output_tokens=19,
                        cache_read_input_tokens=20,
                        cache_creation_input_tokens=10,
                    ),
                )

            def stream(
                self,
                *,
                model: str,
                messages: list[Any],
                max_tokens: int = 1024,
                system: Any = None,
            ) -> FakeAsyncAnthropicStreamManager:
                parent.calls.append(("messages.stream", {"model": model, "max_tokens": max_tokens}))
                events = [
                    SimpleNamespace(
                        type="message_start",
                        message=SimpleNamespace(usage=SimpleNamespace(input_tokens=130, output_tokens=1)),
                    ),
                    SimpleNamespace(
                        type="content_block_delta",
                        delta=SimpleNamespace(type="text_delta", text="Async text"),
                    ),
                    SimpleNamespace(type="message_delta", usage=SimpleNamespace(output_tokens=16)),
                ]
                final_msg = SimpleNamespace(
                    model=model,
                    usage=SimpleNamespace(input_tokens=130, output_tokens=16),
                )
                return FakeAsyncAnthropicStreamManager(events, ["Async ", "text"], final_msg)

        self.messages = _AsyncMessages()
        self._frozen = True


class FakeBedrockRuntime(_FrozenAttrMixin):
    def __init__(self, *, stream_factory: Callable[[dict[str, Any]], Any] | None = None) -> None:
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.meta = SimpleNamespace(region_name="us-east-1")
        self._stream_factory = stream_factory
        self._frozen = True

    def converse(
        self,
        *,
        modelId: str,
        messages: list[Any],
        system: list[Any] | None = None,
        inferenceConfig: dict[str, Any] | None = None,
        toolConfig: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self.calls.append(
            (
                "converse",
                {
                    "modelId": modelId,
                    "messages": messages,
                    "system": system,
                    "inferenceConfig": inferenceConfig,
                    "toolConfig": toolConfig,
                },
            )
        )
        return {
            "output": {"message": {"role": "assistant", "content": [{"text": "nova ok"}]}},
            "usage": {
                "inputTokens": 180,
                "outputTokens": 28,
                "cacheReadInputTokens": 60,
                "cacheWriteInputTokens": 15,
            },
        }

    def converse_stream(
        self,
        *,
        modelId: str,
        messages: list[Any],
        system: list[Any] | None = None,
        inferenceConfig: dict[str, Any] | None = None,
        toolConfig: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        call_info = {
            "modelId": modelId,
            "messages": messages,
            "system": system,
            "inferenceConfig": inferenceConfig,
            "toolConfig": toolConfig,
        }
        self.calls.append(("converse_stream", call_info))
        if self._stream_factory is not None:
            return {"stream": self._stream_factory(call_info)}
        return {
            "stream": FakeSyncStream(
                [
                    {"messageStart": {"role": "assistant"}},
                    {"contentBlockDelta": {"delta": {"text": "Bedrock "}, "contentBlockIndex": 0}},
                    {"contentBlockDelta": {"delta": {"text": "streamed!"}, "contentBlockIndex": 0}},
                    {
                        "metadata": {
                            "usage": {
                                "inputTokens": 190,
                                "outputTokens": 31,
                                "cacheReadInputTokens": 45,
                                "cacheWriteInputTokens": 12,
                            }
                        }
                    },
                ]
            )
        }


class TestContextAndProviderWrappersSync(unittest.TestCase):
    def test_three_tier_scoping_precedence_nested_context_reset_and_missing_tenant_error(self) -> None:
        gate_backend = RecordingGateBackend()
        mh = MeterHoldClient(transport=gate_backend)
        raw_oai = FakeSyncOpenAI()

        # Wrapper without bound tenant_id raises MeterHoldConfigError when no context/override is given
        unbound = wrap_openai(raw_oai, mh)
        self.assertEqual(unbound.api_key, "sk-test-untouched")
        self.assertEqual(unbound.embeddings.create(model="text-embedding-3-small", input="hi")["model"], "text-embedding-3-small")

        with self.assertRaises(MeterHoldConfigError):
            unbound.chat.completions.create(model="gpt-5.2", messages=[{"role": "user", "content": "hi"}])

        bound = wrap_openai(
            raw_oai,
            mh,
            tenant_id="tenant-default",
            cost_category="R_AND_D",
            default_max_output_tokens=2048,
        )

        # Tier 1: bound wrapper defaults (note: max_tokens NOT injected onto provider kwargs!)
        bound.chat.completions.create(
            model="gpt-5.2",
            messages=[{"role": "user", "content": "hello"}],
            meterhold=None,  # Must still be popped cleanly!
        )
        self.assertEqual(gate_backend.reserves[-1]["tenantId"], "tenant-default")
        self.assertEqual(gate_backend.reserves[-1]["costCategory"], "R_AND_D")
        self.assertEqual(gate_backend.reserves[-1]["maxOutputTokens"], 2048)
        self.assertIsNone(raw_oai.calls[-1][1]["max_tokens"])

        # Tier 2: nested meterhold_context overrides defaults and resets cleanly on exit
        with meterhold_context(tenant_id="tenant-ctx-outer", cost_category="COGS", run_id="r-outer", run_hard_cap_micro_usd=500_000):
            bound.chat.completions.create(model="gpt-5.2", messages=[{"role": "user", "content": "outer"}])
            self.assertEqual(gate_backend.reserves[-1]["tenantId"], "tenant-ctx-outer")
            self.assertEqual(gate_backend.reserves[-1]["costCategory"], "COGS")
            self.assertEqual(gate_backend.reserves[-1]["runId"], "r-outer")

            with meterhold_context(tenant_id="tenant-ctx-inner", step_fingerprint="fp-inner"):
                bound.chat.completions.create(model="gpt-5.2", messages=[{"role": "user", "content": "inner"}])
                self.assertEqual(gate_backend.reserves[-1]["tenantId"], "tenant-ctx-inner")
                self.assertEqual(gate_backend.reserves[-1]["costCategory"], "COGS")  # inherited from outer!
                self.assertEqual(gate_backend.reserves[-1]["stepFingerprint"], "fp-inner")

                # Tier 3: per-call meterhold={...} overrides context and is ALWAYS popped from kwargs
                bound.chat.completions.create(
                    model="gpt-5.2",
                    messages=[{"role": "user", "content": "per-call"}],
                    meterhold={"tenant_id": "tenant-call", "cost_category": "EVAL"},
                )
                self.assertEqual(gate_backend.reserves[-1]["tenantId"], "tenant-call")
                self.assertEqual(gate_backend.reserves[-1]["costCategory"], "EVAL")

            # Inner exited -> back to outer context
            bound.chat.completions.create(model="gpt-5.2", messages=[{"role": "user", "content": "outer-again"}])
            self.assertEqual(gate_backend.reserves[-1]["tenantId"], "tenant-ctx-outer")
            self.assertNotIn("stepFingerprint", gate_backend.reserves[-1])

        # Outer exited -> back to Tier 1 bound default
        bound.chat.completions.create(model="gpt-5.2", messages=[{"role": "user", "content": "default-again"}])
        self.assertEqual(gate_backend.reserves[-1]["tenantId"], "tenant-default")
        self.assertEqual(gate_backend.reserves[-1]["costCategory"], "R_AND_D")

    def test_openai_surfaces_multimodal_estimate_downgrade_salvage_and_streams(self) -> None:
        # 1. Multimodal base64 image block capped at 1_600 tokens + all OpenAI surfaces
        gate_backend = RecordingGateBackend(downgrade_to="gpt-5.2-mini")
        mh = MeterHoldClient(transport=gate_backend)
        raw_oai = FakeSyncOpenAI()
        oai = wrap_openai(raw_oai, mh, tenant_id="acme")

        huge_b64 = "data:image/png;base64," + ("A" * 200_000)
        multimodal_msgs = [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "Describe this image"},
                    {"type": "image_url", "image_url": {"url": huge_b64}},
                ],
            }
        ]
        oai.chat.completions.create(model="gpt-5.2", messages=multimodal_msgs)
        self.assertLess(gate_backend.reserves[-1]["estimatedInputTokens"], 1_700)
        # Approved model downgrade forwarded to OpenAI
        self.assertEqual(raw_oai.calls[-1][1]["model"], "gpt-5.2-mini")
        self.assertEqual(
            gate_backend.settles[-1],
            {
                "reservationId": "res_1",
                "outcome": "COMPLETED",
                "inputTokens": 100,
                "outputTokens": 25,
                "cacheReadTokens": 20,
                "reasoningTokens": 10,
            },
        )

        # chat.completions.create(stream=True) injects stream_options={"include_usage": True}
        stream = oai.chat.completions.create(
            model="gpt-5.2",
            messages=[{"role": "user", "content": "stream please"}],
            stream=True,
            stream_options={"continuous_usage_stats": True},
        )
        self.assertEqual(
            raw_oai.calls[-1][1]["stream_options"],
            {"include_usage": True, "continuous_usage_stats": True},
        )
        chunks = list(stream)
        self.assertEqual(len(chunks), 3)
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 120)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 18)
        self.assertEqual(gate_backend.settles[-1]["cacheReadTokens"], 40)
        self.assertEqual(gate_backend.settles[-1]["reasoningTokens"], 5)

        # inject_stream_usage=False leaves stream_options untouched
        oai_no_inject = wrap_openai(raw_oai, mh, tenant_id="acme", inject_stream_usage=False)
        list(
            oai_no_inject.chat.completions.create(
                model="gpt-5.2",
                messages=[{"role": "user", "content": "no inject"}],
                stream=True,
            )
        )
        self.assertIsNone(raw_oai.calls[-1][1]["stream_options"])

        # chat.completions.stream(...) context manager (both .get_final_completion() and .text_deltas)
        with oai.chat.completions.stream(model="gpt-5.2", messages=[{"role": "user", "content": "ctx"}]) as s:
            final_comp = s.get_final_completion()
            self.assertEqual(final_comp.usage.prompt_tokens, 80)
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 80)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 12)

        with oai.chat.completions.stream(model="gpt-5.2", messages=[{"role": "user", "content": "deltas"}]) as s_td:
            self.assertEqual("".join(s_td.text_deltas), "Alpha Beta")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 80)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 12)

        # beta.chat.completions.parse(...) and .stream(...)
        parsed = oai.beta.chat.completions.parse(
            model="gpt-5.2",
            messages=[{"role": "user", "content": "parse"}],
            response_format={"type": "json_object"},
        )
        self.assertEqual(parsed.choices[0].message.parsed, {"answer": 42})
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 90)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 15)

        with oai.beta.chat.completions.stream(model="gpt-5.2", messages=[{"role": "user", "content": "bstream"}]) as bs:
            for _ in bs:
                pass
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 50)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 8)

        # responses.create (non-streaming & stream=True) + responses.stream(...)
        oai.responses.create(model="gpt-5.2", input="hello responses", instructions="be concise")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 110)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 30)
        self.assertEqual(gate_backend.settles[-1]["cacheReadTokens"], 30)
        self.assertEqual(gate_backend.settles[-1]["reasoningTokens"], 8)

        resp_events = list(oai.responses.create(model="gpt-5.2", input="stream responses", stream=True))
        self.assertEqual(len(resp_events), 4)
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 140)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 22)
        self.assertEqual(gate_backend.settles[-1]["cacheReadTokens"], 50)
        self.assertEqual(gate_backend.settles[-1]["reasoningTokens"], 12)

        with oai.responses.stream(model="gpt-5.2", input="ctx responses") as rs:
            final_resp = rs.get_final_response()
            self.assertEqual(final_resp.usage.input_tokens, 70)
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 70)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 14)

        # 2. Salvage rewrite strips tools & tool_choice and prefers max_completion_tokens=512 (removing max_tokens)
        salvage_backend = RecordingGateBackend(deny_first_with=("LOOP_DETECTED", "gpt-5.2-mini"))
        salvage_mh = MeterHoldClient(transport=salvage_backend)
        salvage_oai = wrap_openai(
            raw_oai,
            salvage_mh,
            tenant_id="acme",
            on_loop_or_run_cap="salvage-final-answer",
        )
        salvage_oai.chat.completions.create(
            model="gpt-5.2",
            messages=[{"role": "user", "content": "stuck"}],
            max_tokens=2000,
            tools=[{"type": "function", "function": {"name": "web_search"}}],
            tool_choice="auto",
        )
        last_chat_call = raw_oai.calls[-1][1]
        self.assertEqual(last_chat_call["model"], "gpt-5.2-mini")
        self.assertEqual(last_chat_call["max_completion_tokens"], 512)
        self.assertIsNone(last_chat_call["max_tokens"])
        self.assertIsNone(last_chat_call["tools"])
        self.assertIsNone(last_chat_call["tool_choice"])

        # Also verify salvage when caller omits BOTH max_tokens and max_completion_tokens -> max_completion_tokens=512
        salvage_oai_omitted = wrap_openai(
            raw_oai,
            MeterHoldClient(transport=RecordingGateBackend(deny_first_with=("LOOP_DETECTED", "gpt-5.2-mini"))),
            tenant_id="acme",
            on_loop_or_run_cap="salvage-final-answer",
        )
        salvage_oai_omitted.chat.completions.create(
            model="gpt-5.2",
            messages=[{"role": "user", "content": "stuck without max tokens"}],
            tools=[{"type": "function", "function": {"name": "web_search"}}],
        )
        omitted_call = raw_oai.calls[-1][1]
        self.assertEqual(omitted_call["model"], "gpt-5.2-mini")
        self.assertEqual(omitted_call["max_completion_tokens"], 512)
        self.assertIsNone(omitted_call["max_tokens"])
        self.assertIsNone(omitted_call["tools"])

        # Legacy stub signature accepting ONLY max_tokens (no max_completion_tokens) still falls back to max_tokens=512
        with wrap_openai(
            raw_oai,
            MeterHoldClient(transport=RecordingGateBackend(deny_first_with=("LOOP_DETECTED", "gpt-5.2-mini"))),
            tenant_id="acme",
            on_loop_or_run_cap="salvage-final-answer",
        ).chat.completions.stream(
            model="gpt-5.2",
            messages=[{"role": "user", "content": "legacy stream sig"}],
            tools=[{"type": "function", "function": {"name": "web_search"}}],
        ) as legacy_s:
            legacy_s.get_final_completion()
        self.assertEqual(raw_oai.calls[-1][1]["max_tokens"], 512)

        salvage_backend_2 = RecordingGateBackend(deny_first_with=("RUN_BUDGET_EXCEEDED", "gpt-5.2-mini"))
        salvage_oai_2 = wrap_openai(
            raw_oai,
            MeterHoldClient(transport=salvage_backend_2),
            tenant_id="acme",
            on_loop_or_run_cap="salvage-final-answer",
        )
        salvage_oai_2.responses.create(
            model="gpt-5.2",
            input="stuck responses",
            max_output_tokens=4000,
            tools=[{"type": "web_search_preview"}],
            tool_choice="required",
        )
        last_resp_call = raw_oai.calls[-1][1]
        self.assertEqual(last_resp_call["model"], "gpt-5.2-mini")
        self.assertEqual(last_resp_call["max_output_tokens"], 512)
        self.assertIsNone(last_resp_call["tools"])
        self.assertIsNone(last_resp_call["tool_choice"])

    def test_anthropic_surfaces_usage_merging_stream_context_manager_and_salvage(self) -> None:
        gate_backend = RecordingGateBackend()
        mh = MeterHoldClient(transport=gate_backend)
        raw_anth = FakeSyncAnthropic()
        anth = wrap_anthropic(raw_anth, mh, tenant_id="acme")
        self.assertEqual(anth.messages.count_tokens(model="claude-sonnet-4-5", messages=[])["input_tokens"], 42)

        # Non-streaming messages.create
        anth.messages.create(
            model="claude-sonnet-4-5",
            system="You are helpful.",
            messages=[{"role": "user", "content": "hi"}],
            max_tokens=1024,
        )
        self.assertEqual(
            gate_backend.settles[-1],
            {
                "reservationId": "res_1",
                "outcome": "COMPLETED",
                "inputTokens": 200,
                "outputTokens": 35,
                "cacheReadTokens": 80,
                "cacheWriteTokens": 25,
            },
        )

        # Streaming messages.create(stream=True): merges message_start input/cache tokens with message_delta output_tokens
        events = list(
            anth.messages.create(
                model="claude-sonnet-4-5",
                messages=[{"role": "user", "content": "stream"}],
                max_tokens=1024,
                stream=True,
            )
        )
        self.assertEqual(len(events), 5)
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 250)
        self.assertEqual(gate_backend.settles[-1]["cacheReadTokens"], 100)
        self.assertEqual(gate_backend.settles[-1]["cacheWriteTokens"], 50)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 44)

        # messages.stream(...) via .text_stream
        with anth.messages.stream(
            model="claude-sonnet-4-5",
            messages=[{"role": "user", "content": "text_stream"}],
            max_tokens=1024,
        ) as ms:
            joined = "".join(ms.text_stream)
        self.assertEqual(joined, "Streamed message!")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 210)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 33)
        self.assertEqual(gate_backend.settles[-1]["cacheReadTokens"], 90)
        self.assertEqual(gate_backend.settles[-1]["cacheWriteTokens"], 30)

        # messages.stream(...) via event iteration
        with anth.messages.stream(
            model="claude-sonnet-4-5",
            messages=[{"role": "user", "content": "event_iter"}],
            max_tokens=1024,
        ) as ms2:
            ev_list = list(ms2)
        self.assertEqual(len(ev_list), 4)
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 210)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 33)

        # messages.stream(...) via .get_final_message()
        with anth.messages.stream(
            model="claude-sonnet-4-5",
            messages=[{"role": "user", "content": "final_msg"}],
            max_tokens=1024,
        ) as ms3:
            final_msg = ms3.get_final_message()
            self.assertEqual(final_msg.usage.output_tokens, 33)
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 210)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 33)

        # messages.stream(...) early abort after 1 text chunk settles partial usage (NOT message_start output_tokens=1!)
        with anth.messages.stream(
            model="claude-sonnet-4-5",
            messages=[{"role": "user", "content": "early_break"}],
            max_tokens=1024,
        ) as ms_early:
            for chunk_txt in ms_early.text_stream:
                self.assertEqual(chunk_txt, "Streamed ")  # 9 chars -> ceil(9/4) = 3 output tokens
                break
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 210)
        self.assertEqual(gate_backend.settles[-1]["cacheReadTokens"], 90)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], math.ceil(len("Streamed ") / 4))

        # Salvage rewrite on Anthropic strips tools/tool_choice and clamps max_tokens <= 512
        salvage_anth = wrap_anthropic(
            raw_anth,
            MeterHoldClient(transport=RecordingGateBackend(deny_first_with=("LOOP_DETECTED", "claude-haiku-4-5"))),
            tenant_id="acme",
            on_loop_or_run_cap="salvage-final-answer",
        )
        salvage_anth.messages.create(
            model="claude-sonnet-4-5",
            messages=[{"role": "user", "content": "loop"}],
            max_tokens=4096,
            tools=[{"name": "bash"}],
            tool_choice={"type": "auto"},
        )
        last_anth_call = raw_anth.calls[-1][1]
        self.assertEqual(last_anth_call["model"], "claude-haiku-4-5")
        self.assertEqual(last_anth_call["max_tokens"], 512)
        self.assertIsNone(last_anth_call["tools"])
        self.assertIsNone(last_anth_call["tool_choice"])

    def test_bedrock_converse_and_converse_stream_multimodal_bytes_and_salvage(self) -> None:
        gate_backend = RecordingGateBackend()
        mh = MeterHoldClient(transport=gate_backend)
        raw_br = FakeBedrockRuntime()
        br = wrap_bedrock(raw_br, mh, tenant_id="acme")
        self.assertEqual(br.meta.region_name, "us-east-1")

        # Binary PDF bytes in document block capped at 1_600 tokens; no inferenceConfig injected on normal call
        pdf_messages = [
            {
                "role": "user",
                "content": [
                    {"text": "Summarize PDF"},
                    {"document": {"format": "pdf", "name": "doc", "source": {"bytes": b"%PDF-" * 50_000}}},
                ],
            }
        ]
        resp = br.converse(modelId="amazon.nova-pro", messages=pdf_messages)
        self.assertEqual(resp["output"]["message"]["content"][0]["text"], "nova ok")
        self.assertLess(gate_backend.reserves[-1]["estimatedInputTokens"], 1_700)
        self.assertIsNone(raw_br.calls[-1][1]["inferenceConfig"])
        self.assertEqual(
            gate_backend.settles[-1],
            {
                "reservationId": "res_1",
                "outcome": "COMPLETED",
                "inputTokens": 180,
                "outputTokens": 28,
                "cacheReadTokens": 60,
                "cacheWriteTokens": 15,
            },
        )

        # converse_stream full completion
        stream_resp = br.converse_stream(modelId="amazon.nova-pro", messages=[{"role": "user", "content": [{"text": "hi"}]}])
        stream_events = list(stream_resp["stream"])
        self.assertEqual(len(stream_events), 4)
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 190)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 31)
        self.assertEqual(gate_backend.settles[-1]["cacheReadTokens"], 45)
        self.assertEqual(gate_backend.settles[-1]["cacheWriteTokens"], 12)

        # Salvage rewrite on Bedrock strips toolConfig and clamps inferenceConfig["maxTokens"] <= 512 without mutating caller dict
        caller_inf_cfg = {"maxTokens": 2048, "temperature": 0.2}
        salvage_br = wrap_bedrock(
            raw_br,
            MeterHoldClient(transport=RecordingGateBackend(deny_first_with=("RUN_BUDGET_EXCEEDED", "amazon.nova-lite"))),
            tenant_id="acme",
            on_loop_or_run_cap="salvage-final-answer",
        )
        salvage_br.converse(
            modelId="amazon.nova-pro",
            messages=[{"role": "user", "content": [{"text": "salvage"}]}],
            inferenceConfig=caller_inf_cfg,
            toolConfig={"tools": [{"toolSpec": {"name": "calc"}}]},
        )
        self.assertEqual(caller_inf_cfg["maxTokens"], 2048)  # Caller dict untouched!
        last_br_call = raw_br.calls[-1][1]
        self.assertEqual(last_br_call["modelId"], "amazon.nova-lite")
        self.assertIsNone(last_br_call["toolConfig"])
        self.assertEqual(last_br_call["inferenceConfig"], {"maxTokens": 512, "temperature": 0.2})

        # Non-stream fallback on Bedrock converse_stream settles with estimated_input_tokens instead of {}
        class NonStreamBedrock:
            def converse_stream(self, **_kwargs: Any) -> dict[str, Any]:
                return {"unexpected": True}

        fallback_backend = RecordingGateBackend()
        fallback_br = wrap_bedrock(NonStreamBedrock(), MeterHoldClient(transport=fallback_backend), tenant_id="acme")
        fallback_msgs = [{"role": "user", "content": [{"text": "fallback input tokens"}]}]
        non_stream_resp = fallback_br.converse_stream(modelId="amazon.nova-pro", messages=fallback_msgs)
        self.assertEqual(non_stream_resp, {"unexpected": True})
        self.assertEqual(
            fallback_backend.settles[-1],
            {
                "reservationId": "res_1",
                "outcome": "COMPLETED",
                "inputTokens": estimate_tokens([fallback_msgs]),
            },
        )

    def test_partial_stream_disconnect_and_mid_stream_error_policies(self) -> None:
        gate_backend = RecordingGateBackend()
        mh = MeterHoldClient(transport=gate_backend)

        # Case 1a: Pre-first-event error (zero events, zero observed usage) -> CANCELLED ($0)
        raw_anth_err_zero = FakeSyncAnthropic(
            stream_factory=lambda _c: FakeSyncStream([], error_after=0)
        )
        anth_zero = wrap_anthropic(raw_anth_err_zero, mh, tenant_id="acme")
        with self.assertRaises(ConnectionError):
            list(
                anth_zero.messages.create(
                    model="claude-sonnet-4-5",
                    messages=[{"role": "user", "content": "fail before any event"}],
                    stream=True,
                )
            )
        self.assertEqual(gate_backend.settles[-1], {"reservationId": "res_1", "outcome": "CANCELLED"})

        # Case 1b: Error AFTER Anthropic message_start (observed input_tokens, zero text deltas) -> COMPLETED with inputTokens & outputTokens=0
        raw_anth_err_early = FakeSyncAnthropic(
            stream_factory=lambda _c: FakeSyncStream(
                [
                    SimpleNamespace(
                        type="message_start",
                        message=SimpleNamespace(usage=SimpleNamespace(input_tokens=100, output_tokens=1)),
                    )
                ],
                error_after=1,  # Raises after message_start, BEFORE any content_block_delta!
            )
        )
        anth_early = wrap_anthropic(raw_anth_err_early, mh, tenant_id="acme")
        with self.assertRaises(ConnectionError):
            list(
                anth_early.messages.create(
                    model="claude-sonnet-4-5",
                    messages=[{"role": "user", "content": "fail after message_start"}],
                    stream=True,
                )
            )
        self.assertEqual(
            gate_backend.settles[-1],
            {"reservationId": "res_2", "outcome": "COMPLETED", "inputTokens": 100, "outputTokens": 0},
        )

        # Case 2: Mid-stream error AFTER >= 1 content chunk yielded -> COMPLETED with partial usage
        raw_anth_err_mid = FakeSyncAnthropic(
            stream_factory=lambda _c: FakeSyncStream(
                [
                    SimpleNamespace(
                        type="message_start",
                        message=SimpleNamespace(
                            usage=SimpleNamespace(
                                input_tokens=120,
                                cache_read_input_tokens=40,
                                cache_creation_input_tokens=0,
                                output_tokens=1,
                            )
                        ),
                    ),
                    SimpleNamespace(
                        type="content_block_delta",
                        delta=SimpleNamespace(type="text_delta", text="123456789"),  # 9 chars -> ceil(9/4)=3 tokens
                    ),
                ],
                error_after=2,
            )
        )
        anth_mid = wrap_anthropic(raw_anth_err_mid, mh, tenant_id="acme")
        with self.assertRaises(ConnectionError):
            list(
                anth_mid.messages.create(
                    model="claude-sonnet-4-5",
                    messages=[{"role": "user", "content": "fail mid stream"}],
                    stream=True,
                )
            )
        self.assertEqual(
            gate_backend.settles[-1],
            {
                "reservationId": "res_3",
                "outcome": "COMPLETED",
                "inputTokens": 120,
                "cacheReadTokens": 40,
                "cacheWriteTokens": 0,
                "outputTokens": 3,
            },
        )

        # Case 3: Consumer early break / .close() on OpenAI stream (no usage chunk yet -> uses estimated_input_tokens + ceil(chars/4))
        fake_oai_stream = FakeSyncStream(
            [
                SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="ABCDEFGHIJ"))], usage=None),
                SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="KLMNOPQRST"))], usage=None),
            ]
        )
        raw_oai_abort = FakeSyncOpenAI(stream_factory=lambda _c: fake_oai_stream)
        oai_abort = wrap_openai(raw_oai_abort, mh, tenant_id="acme")
        prompt_msgs = [{"role": "user", "content": "abort after first chunk"}]
        expected_est_in = estimate_tokens([prompt_msgs])

        s = oai_abort.chat.completions.create(model="gpt-5.2", messages=prompt_msgs, stream=True)
        for _chunk in s:
            break
        self.assertTrue(fake_oai_stream.closed)
        self.assertEqual(
            gate_backend.settles[-1],
            {
                "reservationId": "res_4",
                "outcome": "COMPLETED",
                "inputTokens": expected_est_in,
                "outputTokens": math.ceil(10 / 4),
            },
        )

        # Case 4: Bedrock converse_stream explicit .close() after 1 content delta
        fake_br_stream = FakeSyncStream(
            [
                {"messageStart": {"role": "assistant"}},
                {"contentBlockDelta": {"delta": {"text": "HelloBedrock"}, "contentBlockIndex": 0}},
                {"contentBlockDelta": {"delta": {"text": "NeverRead"}, "contentBlockIndex": 0}},
            ]
        )
        raw_br_abort = FakeBedrockRuntime(stream_factory=lambda _c: fake_br_stream)
        br_abort = wrap_bedrock(raw_br_abort, mh, tenant_id="acme")
        br_msgs = [{"role": "user", "content": [{"text": "bedrock abort"}]}]
        br_resp = br_abort.converse_stream(modelId="amazon.nova-pro", messages=br_msgs)
        it = iter(br_resp["stream"])
        next(it)  # messageStart
        next(it)  # contentBlockDelta ("HelloBedrock" = 12 chars -> 3 tokens)
        br_resp["stream"].close()
        self.assertTrue(fake_br_stream.closed)
        self.assertEqual(
            gate_backend.settles[-1],
            {
                "reservationId": "res_5",
                "outcome": "COMPLETED",
                "inputTokens": estimate_tokens([br_msgs]),
                "outputTokens": 3,
            },
        )

    def test_multi_provider_wrappers_directly_backed_by_single_run_tranche(self) -> None:
        from test_tranche import FakeLedgerBackend

        ledger = FakeLedgerBackend()
        mh = MeterHoldClient(transport=ledger)
        raw_oai = FakeSyncOpenAI()
        raw_anth = FakeSyncAnthropic()
        raw_br = FakeBedrockRuntime()

        with mh.tranche(
            tenant_id="acme",
            run_id="r-polyglot-agent",
            run_hard_cap_micro_usd=500_000,
            cost_category="COGS",
        ) as tranche:
            oai = wrap_openai(raw_oai, tranche)
            anth = wrap_anthropic(raw_anth, tranche)
            br = wrap_bedrock(raw_br, tranche)

            oai.chat.completions.create(model="gpt-5.2", messages=[{"role": "user", "content": "step 1"}])
            anth.messages.create(
                model="claude-sonnet-4-5",
                messages=[{"role": "user", "content": "step 2"}],
                max_tokens=512,
            )
            br.converse(modelId="amazon.nova-pro", messages=[{"role": "user", "content": [{"text": "step 3"}]}])

        # All 3 provider SDK calls collapsed into 1 /v1/reserve and 1 /v1/settle!
        self.assertEqual(len(ledger.reserves), 1)
        self.assertEqual(len(ledger.settles), 1)
        summary = json.loads(ledger.settles[0]["receiptSummary"])
        self.assertEqual(summary["stepsCompleted"], 3)
        self.assertEqual(set(summary["models"].keys()), {"gpt-5.2", "claude-sonnet-4-5", "amazon.nova-pro"})

        # Verify sync/async gate mismatch raises MeterHoldConfigError immediately at wrap time
        amh = AsyncMeterHoldClient(async_transport=ledger.async_transport())
        with self.assertRaises(MeterHoldConfigError):
            wrap_openai(raw_oai, amh)
        with self.assertRaises(MeterHoldConfigError):
            wrap_async_openai(FakeAsyncOpenAI(), mh)

        # Verify settle_partial_on_abort=False cancels instead of charging partial chunks
        no_partial_backend = RecordingGateBackend()
        no_partial_oai = wrap_openai(
            FakeSyncOpenAI(
                stream_factory=lambda _c: FakeSyncStream(
                    [SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="partial"))], usage=None)]
                )
            ),
            MeterHoldClient(transport=no_partial_backend),
            tenant_id="acme",
            settle_partial_on_abort=False,
        )
        for _ in no_partial_oai.chat.completions.create(
            model="gpt-5.2",
            messages=[{"role": "user", "content": "abort no partial"}],
            stream=True,
        ):
            break
        self.assertEqual(no_partial_backend.settles[-1], {"reservationId": "res_1", "outcome": "CANCELLED"})

    def test_post_get_final_user_exceptions_still_settle_completed_with_exact_tokens(self) -> None:
        gate_backend = RecordingGateBackend()
        mh = MeterHoldClient(transport=gate_backend)
        oai = wrap_openai(FakeSyncOpenAI(), mh, tenant_id="acme")
        anth = wrap_anthropic(FakeSyncAnthropic(), mh, tenant_id="acme")

        # 1. OpenAI chat.completions.stream -> get_final_completion() -> user raises RuntimeError
        with self.assertRaisesRegex(RuntimeError, "post-completion app bug"):
            with oai.chat.completions.stream(model="gpt-5.2", messages=[{"role": "user", "content": "hi"}]) as s:
                comp = s.get_final_completion()
                self.assertEqual(comp.usage.prompt_tokens, 80)
                raise RuntimeError("post-completion app bug")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 80)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 12)

        # 2. OpenAI responses.stream -> get_final_response() -> user raises RuntimeError
        with self.assertRaisesRegex(RuntimeError, "post-response app bug"):
            with oai.responses.stream(model="gpt-5.2", input="hi") as rs:
                resp = rs.get_final_response()
                self.assertEqual(resp.usage.input_tokens, 70)
                raise RuntimeError("post-response app bug")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 70)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 14)

        # 3. Anthropic messages.stream -> get_final_message() -> user raises RuntimeError
        with self.assertRaisesRegex(RuntimeError, "post-message app bug"):
            with anth.messages.stream(
                model="claude-sonnet-4-5",
                messages=[{"role": "user", "content": "hi"}],
                max_tokens=512,
            ) as ms:
                msg = ms.get_final_message()
                self.assertEqual(msg.usage.output_tokens, 33)
                raise RuntimeError("post-message app bug")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 210)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 33)
        self.assertEqual(gate_backend.settles[-1]["cacheReadTokens"], 90)
        self.assertEqual(gate_backend.settles[-1]["cacheWriteTokens"], 30)

    def test_get_final_text_and_until_done_settle_completed_and_survive_post_return_user_exceptions(self) -> None:
        gate_backend = RecordingGateBackend()
        mh = MeterHoldClient(transport=gate_backend)
        oai = wrap_openai(FakeSyncOpenAI(), mh, tenant_id="acme")
        anth = wrap_anthropic(FakeSyncAnthropic(), mh, tenant_id="acme")

        # 1. Anthropic get_final_text() normal + post-return exception
        with anth.messages.stream(
            model="claude-sonnet-4-5",
            messages=[{"role": "user", "content": "final text"}],
            max_tokens=512,
        ) as ms_txt:
            text = ms_txt.get_final_text()
            self.assertEqual(text, "Streamed message!")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 210)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 33)

        with self.assertRaisesRegex(RuntimeError, "after get_final_text"):
            with anth.messages.stream(
                model="claude-sonnet-4-5",
                messages=[{"role": "user", "content": "final text exc"}],
                max_tokens=512,
            ) as ms_txt_exc:
                self.assertEqual(ms_txt_exc.get_final_text(), "Streamed message!")
                raise RuntimeError("after get_final_text")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 210)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 33)

        # 1b. Anthropic get_final_text() fallback when mock/raw stream lacks get_final_message()
        class TextOnlyAnthropicStream:
            def __enter__(self) -> TextOnlyAnthropicStream:
                return self

            def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
                return None

            def get_final_text(self) -> str:
                return "twelve-chars"

        class TextOnlyAnthropicClient:
            def __init__(self) -> None:
                self.messages = SimpleNamespace(stream=lambda **kwargs: TextOnlyAnthropicStream())

        text_only_anth = wrap_anthropic(TextOnlyAnthropicClient(), mh, tenant_id="acme")
        prompt_msgs = [{"role": "user", "content": "fallback text stream"}]
        with text_only_anth.messages.stream(model="claude-sonnet-4-5", messages=prompt_msgs, max_tokens=256) as ms_fb:
            self.assertEqual(ms_fb.get_final_text(), "twelve-chars")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], estimate_tokens([prompt_msgs]))
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 3)

        # 2. Anthropic until_done() normal + post-return exception
        with anth.messages.stream(
            model="claude-sonnet-4-5",
            messages=[{"role": "user", "content": "until done"}],
            max_tokens=512,
        ) as ms_ud:
            ms_ud.until_done()
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 210)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 33)

        with self.assertRaisesRegex(RuntimeError, "after anthropic until_done"):
            with anth.messages.stream(
                model="claude-sonnet-4-5",
                messages=[{"role": "user", "content": "until done exc"}],
                max_tokens=512,
            ) as ms_ud_exc:
                ms_ud_exc.until_done()
                raise RuntimeError("after anthropic until_done")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 33)

        # 3. OpenAI chat.completions.stream until_done() + responses.stream until_done() (+ post-return exceptions)
        with oai.chat.completions.stream(model="gpt-5.2", messages=[{"role": "user", "content": "oai ud"}]) as os_ud:
            os_ud.until_done()
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 80)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 12)

        with self.assertRaisesRegex(RuntimeError, "after openai chat until_done"):
            with oai.chat.completions.stream(
                model="gpt-5.2",
                messages=[{"role": "user", "content": "oai ud exc"}],
            ) as os_ud_exc:
                os_ud_exc.until_done()
                raise RuntimeError("after openai chat until_done")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 80)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 12)

        with oai.responses.stream(model="gpt-5.2", input="resp ud") as rs_ud:
            rs_ud.until_done()
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 70)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 14)

        with self.assertRaisesRegex(RuntimeError, "after openai resp until_done"):
            with oai.responses.stream(model="gpt-5.2", input="resp ud exc") as rs_ud_exc:
                rs_ud_exc.until_done()
                raise RuntimeError("after openai resp until_done")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 70)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 14)

    def test_ambient_meterhold_context_run_id_does_not_break_nested_run_tranche_while_tenant_and_explicit_run_mismatch_fail(
        self,
    ) -> None:
        from test_tranche import FakeLedgerBackend

        ledger = FakeLedgerBackend()
        mh = MeterHoldClient(transport=ledger)
        raw_oai = FakeSyncOpenAI()

        # Request-level meterhold_context with outer run_id + inner sub-agent RunTranche succeeds!
        with meterhold_context(tenant_id="acme", run_id="req-outer-123", run_hard_cap_micro_usd=1_500_000):
            with mh.tranche(
                tenant_id="acme",
                run_id="sub-agent-1",
                run_hard_cap_micro_usd=250_000,
                root_run_id="req-outer-123",
                max_root_run_micro_usd=1_500_000,
            ) as sub_tranche:
                sub_oai = wrap_openai(raw_oai, sub_tranche)
                resp = sub_oai.chat.completions.create(
                    model="gpt-5.2-mini",
                    messages=[{"role": "user", "content": "hello from sub-agent"}],
                )
                self.assertEqual(resp.model, "gpt-5.2-mini")

                # Explicit per-call run_id mismatch MUST still fail closed with 400 VALIDATION_ERROR
                with self.assertRaises(MeterHoldDeniedError) as bad_call_run:
                    sub_oai.chat.completions.create(
                        model="gpt-5.2-mini",
                        messages=[{"role": "user", "content": "explicit wrong run"}],
                        meterhold={"run_id": "wrong-explicit-run"},
                    )
                self.assertEqual(bad_call_run.exception.code, "VALIDATION_ERROR")
                self.assertEqual(bad_call_run.exception.status, 400)

                # Explicit wrapper-default run_id mismatch MUST also fail closed
                bad_default_oai = wrap_openai(raw_oai, sub_tranche, run_id="wrong-default-run")
                with self.assertRaises(MeterHoldDeniedError) as bad_def_run:
                    bad_default_oai.chat.completions.create(
                        model="gpt-5.2-mini",
                        messages=[{"role": "user", "content": "wrong default"}],
                    )
                self.assertEqual(bad_def_run.exception.code, "VALIDATION_ERROR")

        self.assertEqual(ledger.reserves[-1]["runId"], "sub-agent-1")

        # Cross-tenant ambient meterhold_context MUST still fail closed against sub_tranche!
        with meterhold_context(tenant_id="other-tenant", run_id="req-outer-123", run_hard_cap_micro_usd=1_500_000):
            with mh.tranche(
                tenant_id="acme",
                run_id="sub-agent-cross-tenant",
                run_hard_cap_micro_usd=250_000,
            ) as sub_tranche_2:
                sub_oai_2 = wrap_openai(raw_oai, sub_tranche_2)
                with self.assertRaises(MeterHoldDeniedError) as bad_tenant:
                    sub_oai_2.chat.completions.create(
                        model="gpt-5.2-mini",
                        messages=[{"role": "user", "content": "cross tenant leak attempt"}],
                    )
                self.assertEqual(bad_tenant.exception.code, "VALIDATION_ERROR")
                self.assertEqual(bad_tenant.exception.status, 400)

    def test_uncoerced_model_validation_and_output_only_stream_estimated_input_tokens_fallback(self) -> None:
        gate_backend = RecordingGateBackend()
        mh = MeterHoldClient(transport=gate_backend)
        oai = wrap_openai(FakeSyncOpenAI(), mh, tenant_id="acme")
        anth = wrap_anthropic(FakeSyncAnthropic(), mh, tenant_id="acme")
        br = wrap_bedrock(FakeBedrockRuntime(), mh, tenant_id="acme")

        # 1. None, omitted, whitespace, and non-string models raise MeterHoldConfigError without calling /v1/reserve
        for bad_model in (None, "", "   ", 123):
            with self.assertRaises(MeterHoldConfigError):
                oai.chat.completions.create(model=bad_model, messages=[{"role": "user", "content": "hi"}])
            with self.assertRaises(MeterHoldConfigError):
                oai.chat.completions.stream(model=bad_model, messages=[{"role": "user", "content": "hi"}])
            with self.assertRaises(MeterHoldConfigError):
                oai.beta.chat.completions.parse(model=bad_model, messages=[{"role": "user", "content": "hi"}])
            with self.assertRaises(MeterHoldConfigError):
                oai.beta.chat.completions.stream(model=bad_model, messages=[{"role": "user", "content": "hi"}])
            with self.assertRaises(MeterHoldConfigError):
                oai.responses.create(model=bad_model, input="hi")
            with self.assertRaises(MeterHoldConfigError):
                oai.responses.stream(model=bad_model, input="hi")
            with self.assertRaises(MeterHoldConfigError):
                anth.messages.create(model=bad_model, messages=[{"role": "user", "content": "hi"}])
            with self.assertRaises(MeterHoldConfigError):
                anth.messages.stream(model=bad_model, messages=[{"role": "user", "content": "hi"}])
            with self.assertRaises(MeterHoldConfigError):
                br.converse(modelId=bad_model, messages=[{"role": "user", "content": [{"text": "hi"}]}])
            with self.assertRaises(MeterHoldConfigError):
                br.converse_stream(modelId=bad_model, messages=[{"role": "user", "content": [{"text": "hi"}]}])

        # Also omitted model / modelId entirely
        with self.assertRaises(MeterHoldConfigError):
            oai.chat.completions.create(messages=[{"role": "user", "content": "hi"}])
        with self.assertRaises(MeterHoldConfigError):
            anth.messages.create(messages=[{"role": "user", "content": "hi"}])
        with self.assertRaises(MeterHoldConfigError):
            br.converse(messages=[{"role": "user", "content": [{"text": "hi"}]}])
        self.assertEqual(len(gate_backend.reserves), 0)

        # 2. Stream emitting output-only usage metadata (without inputTokens) still falls back to estimated_input_tokens
        output_only_anth = wrap_anthropic(
            FakeSyncAnthropic(
                stream_factory=lambda _c: FakeSyncStream(
                    [
                        SimpleNamespace(
                            type="content_block_delta",
                            delta=SimpleNamespace(type="text_delta", text="Partial telemetry"),
                        ),
                        SimpleNamespace(
                            type="message_delta",
                            usage=SimpleNamespace(output_tokens=44),
                        ),
                    ]
                )
            ),
            mh,
            tenant_id="acme",
        )
        prompt_msgs = [{"role": "user", "content": "stream without message_start input_tokens"}]
        list(output_only_anth.messages.create(model="claude-sonnet-4-5", messages=prompt_msgs, stream=True))
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 44)
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], estimate_tokens([prompt_msgs]))


class TestAsyncContextAndWrappers(unittest.IsolatedAsyncioTestCase):
    async def test_concurrent_asyncio_gather_contextvars_isolation_on_shared_wrapper(self) -> None:
        gate_backend = RecordingGateBackend()
        amh = AsyncMeterHoldClient(async_transport=gate_backend.async_transport())
        raw_aoai = FakeAsyncOpenAI()
        # Single shared multi-tenant wrapped client (like a FastAPI app.state singleton!)
        shared_oai = wrap_async_openai(raw_aoai, amh)

        async def _handle_request(idx: int) -> str:
            tenant = f"tenant-{idx}"
            fp = hash_step(tool_name="req", canonical_args={"i": idx})
            async with meterhold_context(
                tenant_id=tenant,
                run_id=f"run-{idx}",
                run_hard_cap_micro_usd=250_000,
                step_fingerprint=fp,
            ):
                await asyncio.sleep(0.005 * (idx % 3))
                if idx % 2 == 0:
                    await shared_oai.chat.completions.create(
                        model="gpt-5.2",
                        messages=[{"role": "user", "content": f"hello from {tenant}"}],
                    )
                else:
                    async with await shared_oai.chat.completions.create(
                        model="gpt-5.2",
                        messages=[{"role": "user", "content": f"stream from {tenant}"}],
                        stream=True,
                    ) as s:
                        async for _chunk in s:
                            pass
                return tenant

        tenants = await asyncio.gather(*(_handle_request(i) for i in range(10)))
        self.assertEqual(len(tenants), 10)
        reserved_pairs = {(r["tenantId"], r["runId"]) for r in gate_backend.reserves}
        self.assertEqual(reserved_pairs, {(f"tenant-{i}", f"run-{i}") for i in range(10)})
        self.assertEqual(len(gate_backend.settles), 10)

    async def test_async_anthropic_wrapper_cancelled_stream_and_async_tranche(self) -> None:
        from test_tranche import FakeLedgerBackend

        # 1. CancelledError mid-stream on wrap_async_openai settles partial tokens
        gate_backend = RecordingGateBackend()
        amh = AsyncMeterHoldClient(async_transport=gate_backend.async_transport())
        slow_stream = FakeAsyncStream(
            [
                SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="FirstChunk12"))], usage=None),
                SimpleNamespace(choices=[SimpleNamespace(delta=SimpleNamespace(content="SecondChunk!"))], usage=None),
            ],
            slow=True,
        )
        raw_aoai = FakeAsyncOpenAI(stream_factory=lambda _c: slow_stream)
        aoai = wrap_async_openai(raw_aoai, amh, tenant_id="acme")
        got_first = asyncio.Event()

        async def _consume() -> None:
            s = await aoai.chat.completions.create(
                model="gpt-5.2",
                messages=[{"role": "user", "content": "cancel me"}],
                stream=True,
            )
            async for _chunk in s:
                got_first.set()

        task = asyncio.create_task(_consume())
        await got_first.wait()
        await asyncio.sleep(0)  # Let _consume advance into awaiting chunk #2 inside __aiter__
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task

        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], math.ceil(len("FirstChunk12") / 4))

        # 1b. CancelledError inside `async with stream:` body also settles partial tokens cleanly
        got_first_ctx = asyncio.Event()

        async def _consume_ctx() -> None:
            async with await aoai.chat.completions.create(
                model="gpt-5.2",
                messages=[{"role": "user", "content": "cancel in async with"}],
                stream=True,
            ) as s:
                async for _chunk in s:
                    got_first_ctx.set()
                    await asyncio.sleep(10.0)

        task_ctx = asyncio.create_task(_consume_ctx())
        await got_first_ctx.wait()
        task_ctx.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task_ctx

        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], math.ceil(len("FirstChunk12") / 4))

        # 2. wrap_async_anthropic + wrap_async_openai sharing an AsyncRunTranche
        ledger = FakeLedgerBackend()
        ledger_amh = AsyncMeterHoldClient(async_transport=ledger.async_transport())
        raw_aanth = FakeAsyncAnthropic()

        async with ledger_amh.atranche(
            tenant_id="acme",
            run_id="r-async-polyglot",
            run_hard_cap_micro_usd=400_000,
        ) as atranche:
            aanth = wrap_async_anthropic(raw_aanth, atranche)
            aoai_tranche = wrap_async_openai(FakeAsyncOpenAI(), atranche)

            await aanth.messages.create(
                model="claude-sonnet-4-5",
                messages=[{"role": "user", "content": "hi"}],
                max_tokens=512,
            )
            async with await aanth.messages.create(
                model="claude-sonnet-4-5",
                messages=[{"role": "user", "content": "stream"}],
                max_tokens=512,
                stream=True,
            ) as s:
                async for _ev in s:
                    pass
            async with aanth.messages.stream(
                model="claude-sonnet-4-5",
                messages=[{"role": "user", "content": "ctx stream"}],
                max_tokens=512,
            ) as ms:
                chunks = [t async for t in ms.text_stream]
                self.assertEqual("".join(chunks), "Async text")

            await aoai_tranche.responses.create(model="gpt-5.2", input="async responses", stream=False)

        self.assertEqual(len(ledger.reserves), 1)
        self.assertEqual(len(ledger.settles), 1)
        summary = json.loads(ledger.settles[0]["receiptSummary"])
        self.assertEqual(summary["stepsCompleted"], 4)

        # 3. Async get_final_message() followed by user exception still settles COMPLETED with exact tokens
        post_err_backend = RecordingGateBackend()
        post_err_aanth = wrap_async_anthropic(
            raw_aanth,
            AsyncMeterHoldClient(async_transport=post_err_backend.async_transport()),
            tenant_id="acme",
        )
        with self.assertRaisesRegex(RuntimeError, "async post-final bug"):
            async with post_err_aanth.messages.stream(
                model="claude-sonnet-4-5",
                messages=[{"role": "user", "content": "async final"}],
                max_tokens=512,
            ) as ams:
                amsg = await ams.get_final_message()
                self.assertEqual(amsg.usage.output_tokens, 16)
                raise RuntimeError("async post-final bug")
        self.assertEqual(post_err_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(post_err_backend.settles[-1]["inputTokens"], 130)
        self.assertEqual(post_err_backend.settles[-1]["outputTokens"], 16)

    async def test_async_openai_stream_parse_until_done_get_final_text_salvage_and_nested_tranche_context(
        self,
    ) -> None:
        from test_tranche import FakeLedgerBackend

        gate_backend = RecordingGateBackend()
        amh = AsyncMeterHoldClient(async_transport=gate_backend.async_transport())
        raw_aoai = FakeAsyncOpenAI()
        aoai = wrap_async_openai(raw_aoai, amh, tenant_id="acme")
        raw_aanth = FakeAsyncAnthropic()
        aanth = wrap_async_anthropic(raw_aanth, amh, tenant_id="acme")

        # 0. Async model=None / invalid model validation
        for bad_model in (None, "", "  ", 42):
            with self.assertRaises(MeterHoldConfigError):
                await aoai.chat.completions.create(model=bad_model, messages=[{"role": "user", "content": "hi"}])
            with self.assertRaises(MeterHoldConfigError):
                aoai.chat.completions.stream(model=bad_model, messages=[{"role": "user", "content": "hi"}])
            with self.assertRaises(MeterHoldConfigError):
                await aoai.beta.chat.completions.parse(model=bad_model, messages=[{"role": "user", "content": "hi"}])
            with self.assertRaises(MeterHoldConfigError):
                aoai.beta.chat.completions.stream(model=bad_model, messages=[{"role": "user", "content": "hi"}])
            with self.assertRaises(MeterHoldConfigError):
                await aoai.responses.create(model=bad_model, input="hi")
            with self.assertRaises(MeterHoldConfigError):
                aoai.responses.stream(model=bad_model, input="hi")
            with self.assertRaises(MeterHoldConfigError):
                await aanth.messages.create(model=bad_model, messages=[{"role": "user", "content": "hi"}])
            with self.assertRaises(MeterHoldConfigError):
                aanth.messages.stream(model=bad_model, messages=[{"role": "user", "content": "hi"}])

        # 1. Async Anthropic get_final_text() & until_done() (+ post-return exceptions)
        async with aanth.messages.stream(
            model="claude-sonnet-4-5",
            messages=[{"role": "user", "content": "async get_final_text"}],
            max_tokens=512,
        ) as ams_txt:
            self.assertEqual(await ams_txt.get_final_text(), "Async text")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 130)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 16)

        with self.assertRaisesRegex(RuntimeError, "async post get_final_text"):
            async with aanth.messages.stream(
                model="claude-sonnet-4-5",
                messages=[{"role": "user", "content": "async final text exc"}],
                max_tokens=512,
            ) as ams_ud:
                await ams_ud.until_done()
                raise RuntimeError("async post get_final_text")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 130)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 16)

        # 2. Async OpenAI chat.completions.stream: normal iteration, get_final_completion(), until_done(), early abort
        async with aoai.chat.completions.stream(
            model="gpt-5.2",
            messages=[{"role": "user", "content": "async chat stream iter"}],
        ) as acs:
            deltas = [d async for d in acs.text_deltas]
            self.assertEqual("".join(deltas), "AsyncAlpha AsyncBeta")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 85)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 17)

        async with aoai.chat.completions.stream(
            model="gpt-5.2",
            messages=[{"role": "user", "content": "async chat final"}],
        ) as acs_final:
            fc = await acs_final.get_final_completion()
            self.assertEqual(fc.usage.prompt_tokens, 85)
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 17)

        with self.assertRaisesRegex(RuntimeError, "post async chat until_done"):
            async with aoai.chat.completions.stream(
                model="gpt-5.2",
                messages=[{"role": "user", "content": "async chat ud"}],
            ) as acs_ud:
                await acs_ud.until_done()
                raise RuntimeError("post async chat until_done")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 85)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 17)

        # Early abort on async chat.completions.stream after 1 chunk settles partial tokens
        abort_msgs = [{"role": "user", "content": "async chat early break"}]
        async with aoai.chat.completions.stream(model="gpt-5.2", messages=abort_msgs) as acs_abort:
            async for chunk in acs_abort:
                self.assertEqual(chunk.choices[0].delta.content, "AsyncAlpha ")
                break
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], estimate_tokens([abort_msgs]))
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], math.ceil(len("AsyncAlpha ") / 4))

        # 3. Async OpenAI responses.stream: normal iteration, get_final_response(), until_done(), early abort
        async with aoai.responses.stream(model="gpt-5.2", input="async resp iter") as ars:
            evs = [e async for e in ars]
            self.assertEqual(len(evs), 2)
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 75)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 15)

        async with aoai.responses.stream(model="gpt-5.2", input="async resp final") as ars_f:
            fr = await ars_f.get_final_response()
            self.assertEqual(fr.usage.input_tokens, 75)
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 15)

        with self.assertRaisesRegex(RuntimeError, "post async resp until_done"):
            async with aoai.responses.stream(model="gpt-5.2", input="async resp ud") as ars_ud:
                await ars_ud.until_done()
                raise RuntimeError("post async resp until_done")
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 75)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 15)

        async with aoai.responses.stream(model="gpt-5.2", input="async resp early break") as ars_abort:
            async for _ev in ars_abort:
                break
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], math.ceil(len("AsyncCtx ") / 4))

        # 4. Async OpenAI beta.chat.completions.parse & .stream
        parsed = await aoai.beta.chat.completions.parse(
            model="gpt-5.2",
            messages=[{"role": "user", "content": "async parse"}],
            response_format={"type": "json_object"},
        )
        self.assertEqual(parsed.choices[0].message.parsed, {"async_answer": 99})
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 95)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 19)

        async with aoai.beta.chat.completions.stream(
            model="gpt-5.2",
            messages=[{"role": "user", "content": "async beta stream"}],
        ) as abs_s:
            await abs_s.until_done()
        self.assertEqual(gate_backend.settles[-1]["outcome"], "COMPLETED")
        self.assertEqual(gate_backend.settles[-1]["inputTokens"], 52)
        self.assertEqual(gate_backend.settles[-1]["outputTokens"], 7)

        # 5. Salvage rewrite across async chat.completions.stream, responses.stream, and beta.chat.completions.parse
        for surface in ("chat.stream", "responses.stream", "beta.parse"):
            salvage_amh = AsyncMeterHoldClient(
                async_transport=RecordingGateBackend(
                    deny_first_with=("LOOP_DETECTED", "gpt-5.2-mini")
                ).async_transport()
            )
            salvage_aoai = wrap_async_openai(
                raw_aoai,
                salvage_amh,
                tenant_id="acme",
                on_loop_or_run_cap="salvage-final-answer",
            )
            if surface == "chat.stream":
                async with salvage_aoai.chat.completions.stream(
                    model="gpt-5.2",
                    messages=[{"role": "user", "content": "salvage chat stream"}],
                    max_tokens=2000,
                    tools=[{"type": "function", "function": {"name": "search"}}],
                    tool_choice="auto",
                ) as s_cs:
                    await s_cs.until_done()
                call_kwargs = raw_aoai.calls[-1][1]
                self.assertEqual(call_kwargs["model"], "gpt-5.2-mini")
                self.assertEqual(call_kwargs["max_completion_tokens"], 512)
                self.assertIsNone(call_kwargs["max_tokens"])
                self.assertIsNone(call_kwargs["tools"])
                self.assertIsNone(call_kwargs["tool_choice"])
            elif surface == "responses.stream":
                async with salvage_aoai.responses.stream(
                    model="gpt-5.2",
                    input="salvage resp stream",
                    max_output_tokens=2000,
                    tools=[{"type": "web_search_preview"}],
                    tool_choice="required",
                ) as s_rs:
                    await s_rs.until_done()
                call_kwargs = raw_aoai.calls[-1][1]
                self.assertEqual(call_kwargs["model"], "gpt-5.2-mini")
                self.assertEqual(call_kwargs["max_output_tokens"], 512)
                self.assertIsNone(call_kwargs["tools"])
                self.assertIsNone(call_kwargs["tool_choice"])
            else:
                await salvage_aoai.beta.chat.completions.parse(
                    model="gpt-5.2",
                    messages=[{"role": "user", "content": "salvage beta parse"}],
                    max_tokens=2000,
                    tools=[{"type": "function", "function": {"name": "search"}}],
                    tool_choice="auto",
                )
                call_kwargs = raw_aoai.calls[-1][1]
                self.assertEqual(call_kwargs["model"], "gpt-5.2-mini")
                self.assertEqual(call_kwargs["max_completion_tokens"], 512)
                self.assertIsNone(call_kwargs["max_tokens"])
                self.assertIsNone(call_kwargs["tools"])
                self.assertIsNone(call_kwargs["tool_choice"])

        # 6. Async nested AsyncRunTranche inside ambient meterhold_context(run_id="outer")
        ledger = FakeLedgerBackend()
        ledger_amh = AsyncMeterHoldClient(async_transport=ledger.async_transport())
        async with meterhold_context(tenant_id="acme", run_id="async-outer-req", run_hard_cap_micro_usd=1_000_000):
            async with ledger_amh.atranche(
                tenant_id="acme",
                run_id="async-sub-agent",
                run_hard_cap_micro_usd=200_000,
            ) as sub_atranche:
                sub_aoai = wrap_async_openai(raw_aoai, sub_atranche)
                await sub_aoai.chat.completions.create(
                    model="gpt-5.2-mini",
                    messages=[{"role": "user", "content": "async nested"}],
                )
        self.assertEqual(ledger.reserves[-1]["runId"], "async-sub-agent")


if __name__ == "__main__":
    unittest.main()
