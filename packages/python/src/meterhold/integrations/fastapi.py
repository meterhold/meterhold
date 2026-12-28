"""Pure-ASGI 3.0 middleware binding per-request MeterHoldContext with zero FastAPI/Starlette dependency."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterable, Mapping
import inspect
import json
import re
from typing import Any

from ..baggage import MeterHoldBaggage, _strict_decode_uri_component, parse_meterhold_baggage
from ..context import canonicalize_context_overrides, meterhold_context
from ..types import CostCategory

_ASCII_DIGITS_RE = re.compile(r"^[0-9]+$")
_MAX_SAFE_INT = 9_007_199_254_740_991

AsgiReceive = Callable[[], Awaitable[Mapping[str, Any]]]
AsgiSend = Callable[[Mapping[str, Any]], Awaitable[None]]
AsgiApp = Callable[[Mapping[str, Any], AsgiReceive, AsgiSend], Awaitable[None]]


def _extract_raw_baggage_header(headers: Iterable[tuple[bytes, bytes]] | None) -> tuple[bool, str | None, str]:
    if not headers:
        return True, None, ""
    values: list[str] = []
    for raw_name, raw_val in headers:
        if bytes(raw_name).lower() == b"baggage":
            try:
                values.append(bytes(raw_val).decode("utf-8", errors="strict"))
            except UnicodeDecodeError:
                return False, None, "invalid UTF-8 encoding in baggage header"
    if not values:
        return True, None, ""
    return True, ",".join(values), ""


def _validate_and_parse_baggage(header_value: str | None) -> tuple[bool, MeterHoldBaggage, str]:
    if header_value is None or len(header_value.strip()) == 0:
        return True, MeterHoldBaggage(), ""

    seen_tenant: str | None = None
    seen_root: str | None = None
    seen_cap: int | None = None

    for raw_member in header_value.split(","):
        trimmed = raw_member.strip()
        if not trimmed:
            continue
        semi = trimmed.find(";")
        pair = (trimmed if semi == -1 else trimmed[:semi]).strip()
        eq = pair.find("=")
        if eq <= 0:
            if pair.startswith("meterhold-"):
                return False, MeterHoldBaggage(), f"invalid baggage member: {pair}"
            continue
        key = pair[:eq].strip()
        raw_val = pair[eq + 1 :].strip()
        if not key.startswith("meterhold-"):
            continue
        try:
            decoded = _strict_decode_uri_component(raw_val)
        except (ValueError, UnicodeDecodeError):
            return False, MeterHoldBaggage(), f"invalid URI encoding in baggage key {key}"

        if key == "meterhold-tenant":
            if len(decoded.strip()) == 0:
                return False, MeterHoldBaggage(), "baggage meterhold-tenant must not be empty"
            if seen_tenant is not None and seen_tenant != decoded:
                return False, MeterHoldBaggage(), "conflicting duplicate meterhold-tenant in baggage"
            seen_tenant = decoded
        elif key == "meterhold-root-run":
            if len(decoded.strip()) == 0:
                return False, MeterHoldBaggage(), "baggage meterhold-root-run must not be empty"
            if seen_root is not None and seen_root != decoded:
                return False, MeterHoldBaggage(), "conflicting duplicate meterhold-root-run in baggage"
            seen_root = decoded
        elif key == "meterhold-root-cap":
            if not _ASCII_DIGITS_RE.fullmatch(decoded):
                return False, MeterHoldBaggage(), "baggage meterhold-root-cap must be a non-negative integer"
            cap = int(decoded)
            if cap < 0 or cap > _MAX_SAFE_INT:
                return (
                    False,
                    MeterHoldBaggage(),
                    "baggage meterhold-root-cap must be a safe non-negative integer",
                )
            if seen_cap is not None and seen_cap != cap:
                return False, MeterHoldBaggage(), "conflicting duplicate meterhold-root-cap in baggage"
            seen_cap = cap

    return True, parse_meterhold_baggage(header_value), ""


class MeterHoldAsgiMiddleware:
    """Pure-ASGI 3.0 multi-tenant scoping middleware compatible with FastAPI, Starlette, Litestar, and Quart."""

    __slots__ = (
        "app",
        "_cost_category",
        "_extract_context",
        "_extract_tenant",
        "_fallback_model",
        "_parse_baggage",
    )

    def __init__(
        self,
        app: AsgiApp,
        extract_tenant: Callable[[Mapping[str, Any]], str | None | Awaitable[str | None]],
        *,
        parse_baggage: bool = True,
        cost_category: CostCategory | None = None,
        fallback_model: str | None = None,
        extract_context: Callable[
            [Mapping[str, Any], str],
            Mapping[str, Any] | None | Awaitable[Mapping[str, Any] | None],
        ]
        | None = None,
    ) -> None:
        self.app = app
        self._extract_tenant = extract_tenant
        self._parse_baggage = bool(parse_baggage)
        self._cost_category = cost_category
        self._fallback_model = fallback_model
        self._extract_context = extract_context

    async def __call__(
        self,
        scope: Mapping[str, Any],
        receive: AsgiReceive,
        send: AsgiSend,
    ) -> None:
        scope_type = scope.get("type")
        if scope_type not in ("http", "websocket"):
            await self.app(scope, receive, send)
            return

        response_started = False

        async def guarded_send(message: Mapping[str, Any]) -> None:
            nonlocal response_started
            if message.get("type") in ("http.response.start", "websocket.accept", "websocket.close"):
                response_started = True
            await send(message)

        maybe_tenant = self._extract_tenant(scope)
        raw_tenant = await maybe_tenant if inspect.isawaitable(maybe_tenant) else maybe_tenant
        if not isinstance(raw_tenant, str) or len(raw_tenant.strip()) == 0:
            await self.app(scope, receive, send)
            return

        tenant_id = raw_tenant.strip()
        overrides: dict[str, Any] = {}
        if self._cost_category is not None:
            overrides["cost_category"] = self._cost_category
        if self._fallback_model is not None:
            overrides["fallback_model"] = self._fallback_model

        if self._extract_context is not None:
            maybe_extra = self._extract_context(scope, tenant_id)
            raw_extra = await maybe_extra if inspect.isawaitable(maybe_extra) else maybe_extra
            if isinstance(raw_extra, Mapping):
                overrides.update(canonicalize_context_overrides(raw_extra))

        overrides["tenant_id"] = tenant_id

        if self._parse_baggage:
            ok_utf8, raw_baggage, utf8_issue = _extract_raw_baggage_header(scope.get("headers"))
            if not ok_utf8:
                await self._reject_invalid_baggage(scope_type, guarded_send, response_started, utf8_issue)
                return

            ok_baggage, parsed, baggage_issue = _validate_and_parse_baggage(raw_baggage)
            if not ok_baggage:
                await self._reject_invalid_baggage(scope_type, guarded_send, response_started, baggage_issue)
                return

            if parsed.tenant_id is not None and parsed.tenant_id != tenant_id:
                await self._reject_invalid_baggage(
                    scope_type,
                    guarded_send,
                    response_started,
                    "baggage meterhold-tenant conflicts with authenticated tenant_id",
                )
                return

            if parsed.root_run_id is not None and "root_run_id" not in overrides:
                overrides["root_run_id"] = parsed.root_run_id
            if parsed.max_root_run_micro_usd is not None and "max_root_run_micro_usd" not in overrides:
                overrides["max_root_run_micro_usd"] = parsed.max_root_run_micro_usd

        async with meterhold_context(overrides):
            await self.app(scope, receive, guarded_send)

    @staticmethod
    async def _reject_invalid_baggage(
        scope_type: Any,
        send: AsgiSend,
        response_started: bool,
        message: str,
    ) -> None:
        if response_started:
            return
        if scope_type == "websocket":
            await send({"type": "websocket.close", "code": 1008, "reason": message[:120]})
            return
        body = json.dumps(
            {"error": "VALIDATION_ERROR", "message": message},
            separators=(",", ":"),
        ).encode("utf-8")
        await send(
            {
                "type": "http.response.start",
                "status": 400,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode("ascii")),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body, "more_body": False})


__all__ = ["MeterHoldAsgiMiddleware"]
