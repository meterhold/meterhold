"""Synchronous and asynchronous MeterHold clients with keep-alive HTTP, SigV4, salvage, and action holds."""

from __future__ import annotations

import json
import os
import urllib.parse
from collections.abc import Awaitable, Callable, Iterator, Mapping
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime
from types import TracebackType
from typing import Any, AsyncIterator, TypeVar

from ._http_pool import HttpResponse, KeepAliveHttpPool
from .errors import (
    MeterHoldConfigError,
    MeterHoldDeniedError,
    MeterHoldUnavailableError,
    is_loop_or_run_cap,
)
from .lease import AsyncReservationLease, ReservationLease
from .tranche import AsyncRunTranche, RunTranche, TrancheConfig
from .sigv4 import (
    AwsCredentials,
    infer_aws_endpoint_target,
    resolve_aws_credentials_provider,
    sign_aws_request,
)
from .types import (
    CapResult,
    HoldActionResult,
    LeaseView,
    ReserveResponse,
    SettlementReceipt,
    TenantStatusResponse,
    UnavailablePolicy,
    normalize_usage_dict,
    normalize_wire_dict,
)

T = TypeVar("T")

_SALVAGE_SUFFIX = ":salvage"
_IDEMPOTENCY_LIMIT = 128
_EPOCH_ISO = "1970-01-01T00:00:00.000Z"
_CAP_ONLY_WIRE_KEYS: frozenset[str] = frozenset(
    {"onLoopOrRunCap", "on_loop_or_run_cap", "fallbackModel", "fallback_model"}
)


def salvage_reserve_body(
    request: Mapping[str, Any],
    error: MeterHoldDeniedError,
    fallback_model: str | None = None,
) -> dict[str, Any]:
    """Build a bounded, single-turn salvage reserve request matching @meterhold/sdk."""
    wire_req = normalize_wire_dict(request, exclude_keys=_CAP_ONLY_WIRE_KEYS)
    max_tokens_raw = (
        wire_req["maxOutputTokens"]
        if "maxOutputTokens" in wire_req
        else wire_req.get("maxTokens", 512)
    )
    max_tokens = int(max_tokens_raw) if isinstance(max_tokens_raw, (int, float)) else 512

    suggested = error.body.get("suggestedRescueModel")
    req_model = wire_req.get("model")
    if isinstance(suggested, str) and len(suggested) > 0:
        model = suggested
    elif fallback_model is not None:
        model = fallback_model
    else:
        model = req_model

    salvage_idem = error.body.get("salvageIdempotencyKey")
    raw_idem = wire_req.get("idempotencyKey")
    idempotency_key: str | None = None
    if isinstance(salvage_idem, str) and len(salvage_idem) > 0:
        idempotency_key = salvage_idem
    elif isinstance(raw_idem, str):
        max_prefix = _IDEMPOTENCY_LIMIT - len(_SALVAGE_SUFFIX)
        idempotency_key = f"{raw_idem[:max_prefix]}{_SALVAGE_SUFFIX}"

    reasoning_raw = wire_req.get("reasoningTokens", 0)
    reasoning_tokens = min(int(reasoning_raw) if isinstance(reasoning_raw, (int, float)) else 0, 512)

    salvage: dict[str, Any] = {
        "tenantId": wire_req["tenantId"],
        "maxOutputTokens": min(max_tokens, 512),
        "reasoningTokens": reasoning_tokens,
    }
    if model is not None:
        salvage["model"] = model
    if "estimatedInputTokens" in wire_req:
        salvage["estimatedInputTokens"] = wire_req["estimatedInputTokens"]
    if "cacheReadTokens" in wire_req:
        salvage["cacheReadTokens"] = wire_req["cacheReadTokens"]
    if "cacheWriteTokens" in wire_req:
        salvage["cacheWriteTokens"] = wire_req["cacheWriteTokens"]
    if model == req_model and "estMicroUsd" in wire_req:
        salvage["estMicroUsd"] = wire_req["estMicroUsd"]
    if idempotency_key is not None:
        salvage["idempotencyKey"] = idempotency_key
    if "costCategory" in wire_req:
        salvage["costCategory"] = wire_req["costCategory"]
    if "leaseTtlSeconds" in wire_req:
        salvage["leaseTtlSeconds"] = wire_req["leaseTtlSeconds"]
    return salvage


def _validate_unavailable_policy(policy: UnavailablePolicy) -> str | None:
    """Validate on_unavailable policy and return fallback_model string when policy is a dict."""
    if policy in ("fail-closed", "fail-open"):
        return None
    if isinstance(policy, Mapping):
        fb = policy.get("fallback_model") if "fallback_model" in policy else policy.get("fallbackModel")
        if isinstance(fb, str) and len(fb) > 0:
            return fb
    raise MeterHoldConfigError(
        'on_unavailable must be "fail-closed", "fail-open", or {"fallback_model": "<model>"}'
    )


def _extract_cap_fn_output_and_usage(result: Any) -> tuple[Any, dict[str, int]]:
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


def _unavailable_receipt(tenant_id: str, requested_model: str, approved_model: str) -> SettlementReceipt:
    return SettlementReceipt(
        {
            "reservationId": "res_unavailable",
            "tenantId": tenant_id,
            "period": "",
            "requestedModel": requested_model,
            "approvedModel": approved_model,
            "actualMicroUsd": 0,
            "settledAt": _EPOCH_ISO,
        }
    )


def _parse_json_response(status: int, raw_body: bytes | str) -> dict[str, Any]:
    text = raw_body.decode("utf-8", errors="replace") if isinstance(raw_body, bytes) else raw_body
    ok = 200 <= status < 300
    if len(text) == 0:
        if ok:
            return {}
        if status >= 500:
            raise MeterHoldUnavailableError("UNAVAILABLE", status, {})
        raise MeterHoldDeniedError("INTERNAL", status, {})

    parsed: Any = None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        parsed = None

    if isinstance(parsed, dict):
        if ok:
            return parsed
        code = parsed["error"] if isinstance(parsed.get("error"), str) else "INTERNAL"
        if status >= 500:
            raise MeterHoldUnavailableError(code, status, parsed)
        raise MeterHoldDeniedError(code, status, parsed)

    if not ok and status < 500:
        raise MeterHoldDeniedError("INTERNAL", status, {})
    raise MeterHoldUnavailableError("UNAVAILABLE", status, {})


def _unwrap_transport_result(result: Any) -> dict[str, Any]:
    if isinstance(result, Mapping) and "ok" in result and isinstance(result["ok"], bool):
        if result["ok"]:
            val = result.get("value", {})
            return dict(val) if isinstance(val, Mapping) else {}
        code = str(result.get("code", "INTERNAL"))
        status = int(result.get("status", 500))
        body = dict(result["body"]) if isinstance(result.get("body"), Mapping) else {}
        if status >= 500:
            raise MeterHoldUnavailableError(code, status, body)
        raise MeterHoldDeniedError(code, status, body)
    if isinstance(result, Mapping):
        return dict(result)
    raise MeterHoldUnavailableError("UNAVAILABLE", 0, {}, message="Invalid transport result")


def _coerce_http_tuple(raw: Any) -> tuple[int, dict[str, str], bytes]:
    if isinstance(raw, HttpResponse):
        return raw.status, raw.headers, raw.body
    if isinstance(raw, tuple) and len(raw) == 3:
        status, headers, body = raw
        body_bytes = body.encode("utf-8") if isinstance(body, str) else bytes(body)
        return int(status), dict(headers or {}), body_bytes
    if isinstance(raw, Mapping) and "status" in raw and "body" in raw:
        raw_body = raw["body"]
        body_bytes = (
            raw_body.encode("utf-8")
            if isinstance(raw_body, str)
            else (
                bytes(raw_body)
                if isinstance(raw_body, (bytes, bytearray))
                else json.dumps(raw_body).encode("utf-8")
            )
        )
        return int(raw["status"]), dict(raw.get("headers") or {}), body_bytes
    raise MeterHoldUnavailableError("UNAVAILABLE", 0, {}, message="Unsupported custom transport return value")


def _prepare_hold_action_args(
    input_or_fn: Mapping[str, Any] | Callable[[], Any] | None,
    fn: Callable[[], Any] | None,
    kwargs: Mapping[str, Any],
) -> tuple[dict[str, Any], Callable[[], Any]]:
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
    return merged, callback


def _build_hold_action_reserve(raw_input: Mapping[str, Any]) -> tuple[dict[str, Any], int, int | None, str | None, bool]:
    action_name = raw_input.get("action") or raw_input.get("action_name") or raw_input.get("actionName")
    tenant_id = raw_input.get("tenant_id") or raw_input.get("tenantId")
    run_id = raw_input.get("run_id") or raw_input.get("runId")
    if not isinstance(tenant_id, str) or not tenant_id:
        raise MeterHoldConfigError("hold_action requires tenant_id")
    if not isinstance(run_id, str) or not run_id:
        raise MeterHoldConfigError("hold_action requires run_id")
    if not isinstance(action_name, str) or not action_name:
        raise MeterHoldConfigError("hold_action requires action")

    hold_override = (
        raw_input["hold_micro_usd"]
        if "hold_micro_usd" in raw_input
        else raw_input.get("holdMicroUsd")
    )
    rate_override = (
        raw_input["rate_card_override"]
        if "rate_card_override" in raw_input
        else raw_input.get("rateCardOverride")
    )
    base_est = (
        raw_input["est_micro_usd"]
        if "est_micro_usd" in raw_input
        else raw_input.get("estMicroUsd")
    )
    if hold_override is not None:
        est_micro_usd = int(hold_override)
    elif isinstance(rate_override, Mapping) and action_name in rate_override:
        est_micro_usd = int(rate_override[action_name])
    elif base_est is not None:
        est_micro_usd = int(base_est)
    else:
        raise MeterHoldConfigError("hold_action requires est_micro_usd (or hold_micro_usd)")

    max_run = (
        raw_input["max_run_micro_usd"]
        if "max_run_micro_usd" in raw_input
        else (
            raw_input["maxRunMicroUsd"]
            if "maxRunMicroUsd" in raw_input
            else (
                raw_input["run_hard_cap_micro_usd"]
                if "run_hard_cap_micro_usd" in raw_input
                else raw_input.get("runHardCapMicroUsd")
            )
        )
    )
    actual_raw = (
        raw_input["actual_micro_usd"]
        if "actual_micro_usd" in raw_input
        else raw_input.get("actualMicroUsd")
    )
    actual_micro_usd = int(actual_raw) if actual_raw is not None else None
    receipt_summary = (
        raw_input["receipt_summary"]
        if "receipt_summary" in raw_input
        else raw_input.get("receiptSummary")
    )
    retryable = bool(
        raw_input["retryable_on_throw"]
        if "retryable_on_throw" in raw_input
        else raw_input.get("retryableOnThrow", False)
    )

    reserve_body: dict[str, Any] = {
        "tenantId": tenant_id,
        "kind": "action",
        "actionName": action_name,
        "estMicroUsd": est_micro_usd,
        "maxOutputTokens": 0,
        "runId": run_id,
        "runHardCapMicroUsd": int(max_run) if max_run is not None else est_micro_usd,
    }
    optional_pairs = (
        ("rootRunId", ("root_run_id", "rootRunId")),
        ("maxRootRunMicroUsd", ("max_root_run_micro_usd", "maxRootRunMicroUsd")),
        ("stepFingerprint", ("step_fingerprint", "stepFingerprint")),
        ("idempotencyKey", ("idempotency_key", "idempotencyKey")),
        ("actionId", ("action_id", "actionId")),
        ("toolVendor", ("tool_vendor", "toolVendor")),
        ("args", ("args",)),
        ("costCategory", ("cost_category", "costCategory")),
        ("leaseTtlSeconds", ("lease_ttl_seconds", "leaseTtlSeconds")),
        ("idempotency", ("idempotency",)),
    )
    for wire_key, aliases in optional_pairs:
        for alias in aliases:
            if alias in raw_input and raw_input[alias] is not None:
                val = raw_input[alias]
                if wire_key == "idempotency" and isinstance(val, Mapping):
                    reserve_body[wire_key] = normalize_wire_dict(val)
                else:
                    reserve_body[wire_key] = val
                break

    return (
        reserve_body,
        est_micro_usd,
        actual_micro_usd,
        str(receipt_summary) if receipt_summary is not None else None,
        retryable,
    )


class MeterHoldClient:
    """Zero-dependency synchronous MeterHold client using KeepAliveHttpPool and optional SigV4."""

    timeout_ms: int | float
    on_unavailable: UnavailablePolicy
    on_degraded: Callable[[MeterHoldUnavailableError], None] | None
    rate_card: dict[str, dict[str, Any]] | None

    def __init__(
        self,
        endpoint: str | None = None,
        *,
        api_key: str | None = None,
        sigv4: bool = False,
        region: str | None = None,
        service: str | None = None,
        credentials: AwsCredentials | Callable[[], AwsCredentials] | None = None,
        timeout_ms: int | float = 3000,
        headers: Mapping[str, str] | None = None,
        on_unavailable: UnavailablePolicy = "fail-closed",
        on_degraded: Callable[[MeterHoldUnavailableError], None] | None = None,
        transport: Any | None = None,
        rate_card: Mapping[str, Mapping[str, Any]] | None = None,
    ) -> None:
        if transport is None and (endpoint is None or len(endpoint.strip()) == 0):
            raise MeterHoldConfigError("MeterHoldClient requires a non-empty endpoint or a transport")
        if timeout_ms <= 0:
            raise MeterHoldConfigError("timeout_ms must be > 0")

        self._fallback_on_unavailable = _validate_unavailable_policy(on_unavailable)
        self._endpoint = (endpoint or "").strip().rstrip("/")
        self.timeout_ms = timeout_ms
        self._timeout_s = float(timeout_ms) / 1000.0
        self.on_unavailable = on_unavailable
        self.on_degraded = on_degraded
        self.rate_card = {k: dict(v) for k, v in rate_card.items()} if rate_card is not None else None
        self._transport = transport
        self._sigv4 = sigv4
        self._region = region
        self._service = service

        self._base_headers: dict[str, str] = dict(headers) if headers is not None else {}
        if api_key is not None:
            self._base_headers["x-meterhold-key"] = api_key

        self._pool: KeepAliveHttpPool | None = KeepAliveHttpPool() if transport is None else None
        self._credentials_provider: Callable[[], AwsCredentials] | None = None
        if sigv4:
            self._credentials_provider = resolve_aws_credentials_provider(
                credentials,
                http_pool=self._pool,
            )

    def __enter__(self) -> MeterHoldClient:
        return self

    def __exit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        self.close()

    def close(self) -> None:
        """Close all pooled idle HTTP/HTTPS sockets."""
        if self._pool is not None:
            self._pool.close()

    def status(self, tenant_id: str, period: str | None = None) -> TenantStatusResponse:
        """Inspect monthly cap, spend, holds, and cost buckets (`GET /v1/tenants/{tenant_id}/status`)."""
        if not tenant_id:
            raise MeterHoldConfigError("tenant_id must be a non-empty string")
        if self._transport is not None and not callable(self._transport):
            status_fn = getattr(self._transport, "status", None)
            if not callable(status_fn):
                raise MeterHoldConfigError(
                    "Configured transport does not implement 'status' and no HTTP endpoint/pool is active"
                )
            raw = self._invoke_object_transport(lambda: status_fn(tenant_id, period))
            return TenantStatusResponse(raw)

        encoded_tenant = urllib.parse.quote(tenant_id, safe="-._~")
        path = f"/v1/tenants/{encoded_tenant}/status"
        if period is not None:
            path = f"{path}?{urllib.parse.urlencode({'period': period})}"
        payload = self._http_json("GET", path, body=None, idempotent=True)
        return TenantStatusResponse(payload)

    def reserve(
        self,
        body: Mapping[str, Any] | None = None,
        /,
        *,
        headers: Mapping[str, str] | None = None,
        **kwargs: Any,
    ) -> ReserveResponse:
        """Atomically place a pre-execution budget hold (`POST /v1/reserve`)."""
        combined: dict[str, Any] = {}
        if body is not None:
            combined.update(body)
        if kwargs:
            combined.update(kwargs)
        wire_body = normalize_wire_dict(combined, exclude_keys=_CAP_ONLY_WIRE_KEYS)

        if self._transport is not None and not callable(self._transport):
            reserve_fn = getattr(self._transport, "reserve", None)
            if not callable(reserve_fn):
                raise MeterHoldConfigError(
                    "Configured transport does not implement 'reserve' and no HTTP endpoint/pool is active"
                )
            transport_body = (
                normalize_wire_dict(combined)
                if getattr(self._transport, "_accepts_cap_options", False)
                else wire_body
            )
            raw = self._invoke_object_transport(lambda: reserve_fn(transport_body))
            return ReserveResponse(raw)

        payload = self._http_json(
            "POST",
            "/v1/reserve",
            body=wire_body,
            extra_headers=headers,
            idempotent=isinstance(wire_body.get("idempotencyKey"), str)
            and len(wire_body["idempotencyKey"]) > 0,
        )
        return ReserveResponse(payload)

    def settle(self, body: Mapping[str, Any] | None = None, /, **kwargs: Any) -> SettlementReceipt:
        """Reconcile an open or expired reservation (`POST /v1/settle`)."""
        combined: dict[str, Any] = {}
        if body is not None:
            combined.update(body)
        if kwargs:
            combined.update(kwargs)
        wire_body = normalize_wire_dict(combined)

        if self._transport is not None and not callable(self._transport):
            settle_fn = getattr(self._transport, "settle", None)
            if not callable(settle_fn):
                raise MeterHoldConfigError(
                    "Configured transport does not implement 'settle' and no HTTP endpoint/pool is active"
                )
            raw = self._invoke_object_transport(lambda: settle_fn(wire_body))
            receipt_obj = raw["receipt"] if isinstance(raw.get("receipt"), Mapping) else raw
            return SettlementReceipt(receipt_obj)

        payload = self._http_json("POST", "/v1/settle", body=wire_body, idempotent=True)
        receipt_data = payload["receipt"] if isinstance(payload.get("receipt"), Mapping) else payload
        return SettlementReceipt(receipt_data)

    def open_lease(
        self,
        response: Mapping[str, Any],
        extras: Mapping[str, Any] | None = None,
    ) -> ReservationLease:
        """Wrap a ReserveResponse into an idempotent context-managed ReservationLease."""
        tenant_status = response.get("tenantStatus") or response.get("tenant_status")
        return ReservationLease(
            reservation_id=str(response["reservationId"]),
            approved_model=str(response["approvedModel"]),
            downgraded=bool(response["downgraded"]),
            post_settle=self.settle,
            extras=extras,
            tenant_status=tenant_status if tenant_status in ("ACTIVE", "THROTTLED", "SHADOW") else None,
        )

    def noop_lease(self, model: str, downgraded: bool = False) -> ReservationLease:
        """Create a local no-op lease used under fail-open / fallback_model degradation."""
        receipt = _unavailable_receipt("", model, model)
        return ReservationLease("res_unavailable", model, downgraded, lambda _body: receipt)

    def open_governed_lease(
        self,
        request: Mapping[str, Any] | None = None,
        /,
        **kwargs: Any,
    ) -> LeaseView[ReservationLease]:
        """Open a governed LeaseView handling salvage-final-answer and on_unavailable policies."""
        combined = self._merge_request(request, kwargs)
        loop_policy = combined.get("on_loop_or_run_cap") or combined.get("onLoopOrRunCap") or "throw"
        fallback_model = combined.get("fallback_model") or combined.get("fallbackModel")

        try:
            return self._reserved_view(combined, salvage=False)
        except MeterHoldUnavailableError as err:
            return self._degraded_view(combined, err)
        except MeterHoldDeniedError as err:
            if loop_policy == "salvage-final-answer" and is_loop_or_run_cap(err):
                salvage_req = salvage_reserve_body(
                    combined,
                    err,
                    str(fallback_model) if isinstance(fallback_model, str) else None,
                )
                try:
                    return self._reserved_view(salvage_req, salvage=True, denied=err)
                except (MeterHoldDeniedError, MeterHoldUnavailableError):
                    raise err from None
            raise

    @contextmanager
    def cap(
        self,
        request: Mapping[str, Any] | None = None,
        /,
        **kwargs: Any,
    ) -> Iterator[LeaseView[ReservationLease]]:
        """Context manager placing a governed budget hold and cancelling if an exception escapes."""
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

    def with_cap(
        self,
        request: Mapping[str, Any],
        fn: Callable[[LeaseView[ReservationLease]], Any],
    ) -> CapResult[Any]:
        """Execute fn(view) under a governed budget reservation and settle with returned usage."""
        wire_req = normalize_wire_dict(request, exclude_keys=_CAP_ONLY_WIRE_KEYS)
        tenant_id = str(wire_req.get("tenantId", ""))
        requested_model = str(wire_req.get("model", ""))

        view = self.open_governed_lease(request)
        if view.reservation_id == "res_unavailable":
            result = fn(view)
            output, _ = _extract_cap_fn_output_and_usage(result)
            return CapResult(
                output=output,
                receipt=_unavailable_receipt(tenant_id, requested_model, view.approved_model),
            )

        try:
            result = fn(view)
        except BaseException:
            try:
                view.lease.cancel()
            except Exception:
                pass
            raise
        output, usage = _extract_cap_fn_output_and_usage(result)
        receipt = view.lease.settle(usage)
        view.receipt = receipt
        return CapResult(output=output, receipt=receipt)

    def open_tranche(
        self,
        config: TrancheConfig | Mapping[str, Any] | None = None,
        /,
        **kwargs: Any,
    ) -> RunTranche:
        """Open a thread-safe RunTranche amortizing multi-step agent runs into block holds."""
        return RunTranche(self, config, self.rate_card, **kwargs)

    @contextmanager
    def tranche(
        self,
        config: TrancheConfig | Mapping[str, Any] | None = None,
        /,
        **kwargs: Any,
    ) -> Iterator[RunTranche]:
        """Context manager opening a RunTranche and settling all remaining blocks on exit."""
        run_tranche = self.open_tranche(config, **kwargs)
        with run_tranche:
            yield run_tranche

    def hold_action(
        self,
        input_or_fn: Mapping[str, Any] | Callable[[], T] | None = None,
        fn: Callable[[], T] | None = None,
        /,
        **kwargs: Any,
    ) -> HoldActionResult[T]:
        """Enforce a pre-execution budget and idempotency hold around a paid tool/API action."""
        raw_input, callback = _prepare_hold_action_args(input_or_fn, fn, kwargs)
        reserve_body, est_micro_usd, actual_micro_usd, receipt_summary, retryable = (
            _build_hold_action_reserve(raw_input)
        )

        try:
            reserved = self.reserve(reserve_body)
        except MeterHoldDeniedError as err:
            if err.code == "IN_FLIGHT_CONFLICT":
                retry_after = err.body.get("retryAfterMs")
                return HoldActionResult(
                    {
                        "decision": "IN_FLIGHT_CONFLICT",
                        "retryAfterMs": int(retry_after) if isinstance(retry_after, (int, float)) else 0,
                    }
                )
            raise

        if reserved.get("decision") == "DEDUPED_REPLAY":
            replay_payload: dict[str, Any] = {
                "decision": "DEDUPED_REPLAY",
                "chargedMicroUsd": 0,
                "preventedMicroUsd": int(reserved.get("preventedMicroUsd", est_micro_usd)),
            }
            if "cachedReceipt" in reserved:
                replay_payload["cachedReceipt"] = reserved["cachedReceipt"]
            return HoldActionResult(replay_payload)

        try:
            value = callback()
        except BaseException:
            outcome = "FAILED_RETRYABLE" if retryable else "CANCELLED"
            try:
                self.settle(
                    {
                        "reservationId": reserved["reservationId"],
                        "actualMicroUsd": 0,
                        "outcome": outcome,
                    }
                )
            except Exception:
                pass
            raise

        charged = actual_micro_usd if actual_micro_usd is not None else est_micro_usd
        settle_body: dict[str, Any] = {
            "reservationId": reserved["reservationId"],
            "actualMicroUsd": charged,
            "outcome": "COMPLETED",
        }
        if receipt_summary is not None:
            settle_body["receiptSummary"] = receipt_summary
        try:
            receipt = self.settle(settle_body)
        except MeterHoldUnavailableError:
            receipt = self.settle(settle_body)
        return HoldActionResult(
            {
                "decision": "HELD",
                "value": value,
                "receipt": receipt,
                "chargedMicroUsd": charged,
            }
        )

    def _reserved_view(
        self,
        request: Mapping[str, Any],
        *,
        salvage: bool,
        denied: MeterHoldDeniedError | None = None,
    ) -> LeaseView[ReservationLease]:
        reserved = self.reserve(request)
        downgraded = salvage or bool(reserved["downgraded"])
        prior = denied.body.get("requestedMicroUsd") if denied is not None else None
        extras = (
            {
                "isSalvageTurn": True,
                "maxExpectedLoopSteps": 10,
                "salvageTriggerStep": 3,
                "preSalvageStepEstMicroUsd": (
                    int(prior)
                    if isinstance(prior, (int, float)) and not isinstance(prior, bool)
                    else int(reserved["estMicroUsd"])
                ),
            }
            if salvage
            else None
        )
        lease_payload = dict(reserved)
        lease_payload["downgraded"] = downgraded
        lease = self.open_lease(lease_payload, extras=extras)
        return LeaseView(
            reservation_id=reserved.reservation_id,
            approved_model=reserved.approved_model,
            downgraded=downgraded,
            est_micro_usd=reserved.est_micro_usd,
            expires_at=reserved.expires_at,
            is_salvage_turn=salvage,
            disable_tools=salvage,
            lease=lease,
            tenant_status=reserved.tenant_status,
        )

    def _degraded_view(
        self,
        request: Mapping[str, Any],
        error: MeterHoldUnavailableError,
    ) -> LeaseView[ReservationLease]:
        if self.on_unavailable == "fail-closed":
            raise error
        wire_req = normalize_wire_dict(request, exclude_keys=_CAP_ONLY_WIRE_KEYS)
        req_model = str(wire_req.get("model", ""))
        approved_model = req_model if self.on_unavailable == "fail-open" else (self._fallback_on_unavailable or "")
        if self.on_degraded is not None:
            self.on_degraded(error)
        downgraded = approved_model != req_model
        lease = self.noop_lease(approved_model, downgraded=downgraded)
        return LeaseView(
            reservation_id=lease.reservation_id,
            approved_model=approved_model,
            downgraded=downgraded,
            est_micro_usd=0,
            expires_at=_EPOCH_ISO,
            is_salvage_turn=False,
            disable_tools=False,
            lease=lease,
        )

    @staticmethod
    def _merge_request(request: Mapping[str, Any] | None, kwargs: Mapping[str, Any]) -> dict[str, Any]:
        combined: dict[str, Any] = {}
        if request is not None:
            combined.update(request)
        if kwargs:
            combined.update(kwargs)
        return combined

    def _invoke_object_transport(self, call: Callable[[], Any]) -> dict[str, Any]:
        try:
            result = call()
        except (MeterHoldDeniedError, MeterHoldUnavailableError):
            raise
        except TimeoutError as exc:
            raise MeterHoldUnavailableError("TIMEOUT", 0, {}, message=str(exc)) from exc
        except Exception as exc:
            raise MeterHoldUnavailableError("UNAVAILABLE", 0, {}, message=str(exc)) from exc
        return _unwrap_transport_result(result)

    def _prepare_signed_request(
        self,
        method: str,
        path: str,
        body: Mapping[str, Any] | None,
        extra_headers: Mapping[str, str] | None = None,
    ) -> tuple[str, dict[str, str], str | None]:
        url = f"{self._endpoint}{path}"
        serialized = (
            json.dumps(body, separators=(",", ":"), ensure_ascii=False)
            if body is not None
            else None
        )
        req_headers = dict(self._base_headers)
        if serialized is not None and not any(k.lower() == "content-type" for k in req_headers):
            req_headers["content-type"] = "application/json"
        if extra_headers:
            req_headers.update(extra_headers)

        if self._sigv4:
            if self._credentials_provider is None:
                raise MeterHoldConfigError("SigV4 credentials provider is not initialized")
            inferred_service, inferred_region = infer_aws_endpoint_target(url)
            target_service = self._service or inferred_service
            target_region = (
                self._region
                or inferred_region
                or os.environ.get("AWS_REGION")
                or os.environ.get("AWS_DEFAULT_REGION")
                or "us-east-1"
            )
            req_headers = sign_aws_request(
                method=method,
                url=url,
                headers=req_headers,
                body=serialized if serialized is not None else "",
                region=target_region,
                service=target_service,
                credentials=self._credentials_provider(),
            )
        return url, req_headers, serialized

    def _http_json(
        self,
        method: str,
        path: str,
        *,
        body: Mapping[str, Any] | None,
        extra_headers: Mapping[str, str] | None = None,
        idempotent: bool | None = None,
    ) -> dict[str, Any]:
        url, req_headers, serialized = self._prepare_signed_request(
            method, path, body, extra_headers=extra_headers
        )
        if callable(self._transport):
            try:
                raw = self._transport(method, url, req_headers, serialized)
            except (MeterHoldDeniedError, MeterHoldUnavailableError):
                raise
            except TimeoutError as exc:
                raise MeterHoldUnavailableError("TIMEOUT", 0, {}, message=str(exc)) from exc
            except Exception as exc:
                raise MeterHoldUnavailableError("UNAVAILABLE", 0, {}, message=str(exc)) from exc
            status, _hdrs, resp_bytes = _coerce_http_tuple(raw)
            return _parse_json_response(status, resp_bytes)

        if self._pool is None or not self._endpoint:
            raise MeterHoldConfigError("No HTTP endpoint/pool is active for direct HTTP requests")
        resp = self._pool.request(
            method,
            url,
            headers=req_headers,
            body=serialized.encode("utf-8") if serialized is not None else None,
            timeout_s=self._timeout_s,
            idempotent=idempotent,
        )
        return _parse_json_response(resp.status, resp.body)


class AsyncMeterHoldClient:
    """Asynchronous MeterHold client supporting zero-dep `async_transport` or optional `httpx`."""

    timeout_ms: int | float
    on_unavailable: UnavailablePolicy
    on_degraded: Callable[[MeterHoldUnavailableError], None] | None
    rate_card: dict[str, dict[str, Any]] | None

    def __init__(
        self,
        endpoint: str | None = None,
        *,
        api_key: str | None = None,
        sigv4: bool = False,
        region: str | None = None,
        service: str | None = None,
        credentials: AwsCredentials | Callable[[], AwsCredentials] | None = None,
        timeout_ms: int | float = 3000,
        headers: Mapping[str, str] | None = None,
        on_unavailable: UnavailablePolicy = "fail-closed",
        on_degraded: Callable[[MeterHoldUnavailableError], None] | None = None,
        async_transport: Any | None = None,
        transport: Any | None = None,
        rate_card: Mapping[str, Mapping[str, Any]] | None = None,
    ) -> None:
        resolved_transport = async_transport if async_transport is not None else transport
        if resolved_transport is None and (endpoint is None or len(endpoint.strip()) == 0):
            raise MeterHoldConfigError(
                "AsyncMeterHoldClient requires a non-empty endpoint or an async_transport"
            )
        if timeout_ms <= 0:
            raise MeterHoldConfigError("timeout_ms must be > 0")

        self._fallback_on_unavailable = _validate_unavailable_policy(on_unavailable)
        self._endpoint = (endpoint or "").strip().rstrip("/")
        self.timeout_ms = timeout_ms
        self._timeout_s = float(timeout_ms) / 1000.0
        self.on_unavailable = on_unavailable
        self.on_degraded = on_degraded
        self.rate_card = {k: dict(v) for k, v in rate_card.items()} if rate_card is not None else None
        self._async_transport = resolved_transport
        self._sigv4 = sigv4
        self._region = region
        self._service = service

        self._base_headers: dict[str, str] = dict(headers) if headers is not None else {}
        if api_key is not None:
            self._base_headers["x-meterhold-key"] = api_key

        self._credentials_provider: Callable[[], AwsCredentials] | None = None
        if sigv4:
            self._credentials_provider = resolve_aws_credentials_provider(credentials)

        self._httpx_mod: Any | None = None
        self._httpx_client: Any | None = None
        if self._async_transport is None:
            try:
                import httpx  # type: ignore[import-not-found]
            except ImportError as exc:
                raise MeterHoldConfigError(
                    "AsyncMeterHoldClient requires httpx when no async_transport is provided. "
                    'Install optional async dependencies via: pip install "meterhold[async]"'
                ) from exc
            self._httpx_mod = httpx
            self._httpx_client = httpx.AsyncClient(timeout=self._timeout_s)

    async def __aenter__(self) -> AsyncMeterHoldClient:
        return self

    async def __aexit__(
        self,
        exc_type: type[BaseException] | None,
        exc: BaseException | None,
        tb: TracebackType | None,
    ) -> None:
        await self.aclose()

    async def aclose(self) -> None:
        """Close the underlying httpx.AsyncClient connection pool if active."""
        if self._httpx_client is not None:
            await self._httpx_client.aclose()

    async def status(self, tenant_id: str, period: str | None = None) -> TenantStatusResponse:
        """Inspect monthly cap, spend, holds, and cost buckets asynchronously."""
        if not tenant_id:
            raise MeterHoldConfigError("tenant_id must be a non-empty string")
        if self._async_transport is not None and not callable(self._async_transport):
            status_fn = getattr(self._async_transport, "status", None)
            if not callable(status_fn):
                raise MeterHoldConfigError(
                    "Configured async_transport does not implement 'status' and no HTTP endpoint/client is active"
                )
            raw = await self._invoke_object_transport(lambda: status_fn(tenant_id, period))
            return TenantStatusResponse(raw)

        encoded_tenant = urllib.parse.quote(tenant_id, safe="-._~")
        path = f"/v1/tenants/{encoded_tenant}/status"
        if period is not None:
            path = f"{path}?{urllib.parse.urlencode({'period': period})}"
        payload = await self._http_json("GET", path, body=None)
        return TenantStatusResponse(payload)

    async def reserve(
        self,
        body: Mapping[str, Any] | None = None,
        /,
        *,
        headers: Mapping[str, str] | None = None,
        **kwargs: Any,
    ) -> ReserveResponse:
        """Atomically place a pre-execution budget hold asynchronously (`POST /v1/reserve`)."""
        combined: dict[str, Any] = {}
        if body is not None:
            combined.update(body)
        if kwargs:
            combined.update(kwargs)
        wire_body = normalize_wire_dict(combined, exclude_keys=_CAP_ONLY_WIRE_KEYS)

        if self._async_transport is not None and not callable(self._async_transport):
            reserve_fn = getattr(self._async_transport, "reserve", None)
            if not callable(reserve_fn):
                raise MeterHoldConfigError(
                    "Configured async_transport does not implement 'reserve' and no HTTP endpoint/client is active"
                )
            transport_body = (
                normalize_wire_dict(combined)
                if getattr(self._async_transport, "_accepts_cap_options", False)
                else wire_body
            )
            raw = await self._invoke_object_transport(lambda: reserve_fn(transport_body))
            return ReserveResponse(raw)

        payload = await self._http_json("POST", "/v1/reserve", body=wire_body, extra_headers=headers)
        return ReserveResponse(payload)

    async def settle(self, body: Mapping[str, Any] | None = None, /, **kwargs: Any) -> SettlementReceipt:
        """Reconcile an open or expired reservation asynchronously (`POST /v1/settle`)."""
        combined: dict[str, Any] = {}
        if body is not None:
            combined.update(body)
        if kwargs:
            combined.update(kwargs)
        wire_body = normalize_wire_dict(combined)

        if self._async_transport is not None and not callable(self._async_transport):
            settle_fn = getattr(self._async_transport, "settle", None)
            if not callable(settle_fn):
                raise MeterHoldConfigError(
                    "Configured async_transport does not implement 'settle' and no HTTP endpoint/client is active"
                )
            raw = await self._invoke_object_transport(lambda: settle_fn(wire_body))
            receipt_obj = raw["receipt"] if isinstance(raw.get("receipt"), Mapping) else raw
            return SettlementReceipt(receipt_obj)

        payload = await self._http_json("POST", "/v1/settle", body=wire_body)
        receipt_data = payload["receipt"] if isinstance(payload.get("receipt"), Mapping) else payload
        return SettlementReceipt(receipt_data)

    def open_lease(
        self,
        response: Mapping[str, Any],
        extras: Mapping[str, Any] | None = None,
    ) -> AsyncReservationLease:
        """Wrap a ReserveResponse into an idempotent AsyncReservationLease."""
        tenant_status = response.get("tenantStatus") or response.get("tenant_status")
        return AsyncReservationLease(
            reservation_id=str(response["reservationId"]),
            approved_model=str(response["approvedModel"]),
            downgraded=bool(response["downgraded"]),
            post_settle=self.settle,
            extras=extras,
            tenant_status=tenant_status if tenant_status in ("ACTIVE", "THROTTLED", "SHADOW") else None,
        )

    def noop_lease(self, model: str, downgraded: bool = False) -> AsyncReservationLease:
        """Create a local no-op async lease used under fail-open / fallback_model degradation."""
        receipt = _unavailable_receipt("", model, model)

        async def _noop_settle(_body: dict[str, Any]) -> SettlementReceipt:
            return receipt

        return AsyncReservationLease("res_unavailable", model, downgraded, _noop_settle)

    async def open_governed_lease(
        self,
        request: Mapping[str, Any] | None = None,
        /,
        **kwargs: Any,
    ) -> LeaseView[AsyncReservationLease]:
        """Open an async governed LeaseView handling salvage-final-answer and on_unavailable."""
        combined = MeterHoldClient._merge_request(request, kwargs)
        loop_policy = combined.get("on_loop_or_run_cap") or combined.get("onLoopOrRunCap") or "throw"
        fallback_model = combined.get("fallback_model") or combined.get("fallbackModel")

        try:
            return await self._reserved_view(combined, salvage=False)
        except MeterHoldUnavailableError as err:
            return self._degraded_view(combined, err)
        except MeterHoldDeniedError as err:
            if loop_policy == "salvage-final-answer" and is_loop_or_run_cap(err):
                salvage_req = salvage_reserve_body(
                    combined,
                    err,
                    str(fallback_model) if isinstance(fallback_model, str) else None,
                )
                try:
                    return await self._reserved_view(salvage_req, salvage=True, denied=err)
                except (MeterHoldDeniedError, MeterHoldUnavailableError):
                    raise err from None
            raise

    @asynccontextmanager
    async def acap(
        self,
        request: Mapping[str, Any] | None = None,
        /,
        **kwargs: Any,
    ) -> AsyncIterator[LeaseView[AsyncReservationLease]]:
        """Async context manager placing a governed budget hold and cancelling on unhandled exceptions."""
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

    async def with_cap(
        self,
        request: Mapping[str, Any],
        fn: Callable[[LeaseView[AsyncReservationLease]], Awaitable[Any] | Any],
    ) -> CapResult[Any]:
        """Execute async fn(view) under a governed budget reservation and settle with returned usage."""
        wire_req = normalize_wire_dict(request, exclude_keys=_CAP_ONLY_WIRE_KEYS)
        tenant_id = str(wire_req.get("tenantId", ""))
        requested_model = str(wire_req.get("model", ""))

        view = await self.open_governed_lease(request)
        if view.reservation_id == "res_unavailable":
            maybe_coro = fn(view)
            result = await maybe_coro if hasattr(maybe_coro, "__await__") else maybe_coro
            output, _ = _extract_cap_fn_output_and_usage(result)
            return CapResult(
                output=output,
                receipt=_unavailable_receipt(tenant_id, requested_model, view.approved_model),
            )

        try:
            maybe_coro = fn(view)
            result = await maybe_coro if hasattr(maybe_coro, "__await__") else maybe_coro
        except BaseException:
            try:
                await view.lease.cancel()
            except Exception:
                pass
            raise
        output, usage = _extract_cap_fn_output_and_usage(result)
        receipt = await view.lease.settle(usage)
        view.receipt = receipt
        return CapResult(output=output, receipt=receipt)

    async def ahold_action(
        self,
        input_or_fn: Mapping[str, Any] | Callable[[], Awaitable[T] | T] | None = None,
        fn: Callable[[], Awaitable[T] | T] | None = None,
        /,
        **kwargs: Any,
    ) -> HoldActionResult[T]:
        """Asynchronously enforce a pre-execution budget and idempotency hold around a paid tool action."""
        raw_input, callback = _prepare_hold_action_args(input_or_fn, fn, kwargs)
        reserve_body, est_micro_usd, actual_micro_usd, receipt_summary, retryable = (
            _build_hold_action_reserve(raw_input)
        )

        try:
            reserved = await self.reserve(reserve_body)
        except MeterHoldDeniedError as err:
            if err.code == "IN_FLIGHT_CONFLICT":
                retry_after = err.body.get("retryAfterMs")
                return HoldActionResult(
                    {
                        "decision": "IN_FLIGHT_CONFLICT",
                        "retryAfterMs": int(retry_after) if isinstance(retry_after, (int, float)) else 0,
                    }
                )
            raise

        if reserved.get("decision") == "DEDUPED_REPLAY":
            replay_payload: dict[str, Any] = {
                "decision": "DEDUPED_REPLAY",
                "chargedMicroUsd": 0,
                "preventedMicroUsd": int(reserved.get("preventedMicroUsd", est_micro_usd)),
            }
            if "cachedReceipt" in reserved:
                replay_payload["cachedReceipt"] = reserved["cachedReceipt"]
            return HoldActionResult(replay_payload)

        try:
            maybe_coro = callback()
            value: T = await maybe_coro if hasattr(maybe_coro, "__await__") else maybe_coro
        except BaseException:
            outcome = "FAILED_RETRYABLE" if retryable else "CANCELLED"
            try:
                await self.settle(
                    {
                        "reservationId": reserved["reservationId"],
                        "actualMicroUsd": 0,
                        "outcome": outcome,
                    }
                )
            except Exception:
                pass
            raise

        charged = actual_micro_usd if actual_micro_usd is not None else est_micro_usd
        settle_body: dict[str, Any] = {
            "reservationId": reserved["reservationId"],
            "actualMicroUsd": charged,
            "outcome": "COMPLETED",
        }
        if receipt_summary is not None:
            settle_body["receiptSummary"] = receipt_summary
        try:
            receipt = await self.settle(settle_body)
        except MeterHoldUnavailableError:
            receipt = await self.settle(settle_body)
        return HoldActionResult(
            {
                "decision": "HELD",
                "value": value,
                "receipt": receipt,
                "chargedMicroUsd": charged,
            }
        )

    hold_action = ahold_action

    async def aopen_tranche(
        self,
        config: TrancheConfig | Mapping[str, Any] | None = None,
        /,
        **kwargs: Any,
    ) -> AsyncRunTranche:
        """Open a single-flight AsyncRunTranche amortizing multi-step async agent runs."""
        return AsyncRunTranche(self, config, self.rate_card, **kwargs)

    open_tranche = aopen_tranche

    @asynccontextmanager
    async def atranche(
        self,
        config: TrancheConfig | Mapping[str, Any] | None = None,
        /,
        **kwargs: Any,
    ) -> AsyncIterator[AsyncRunTranche]:
        """Async context manager opening an AsyncRunTranche and settling remaining blocks on exit."""
        run_tranche = await self.aopen_tranche(config, **kwargs)
        async with run_tranche:
            yield run_tranche

    tranche = atranche

    async def _reserved_view(
        self,
        request: Mapping[str, Any],
        *,
        salvage: bool,
        denied: MeterHoldDeniedError | None = None,
    ) -> LeaseView[AsyncReservationLease]:
        reserved = await self.reserve(request)
        downgraded = salvage or bool(reserved["downgraded"])
        prior = denied.body.get("requestedMicroUsd") if denied is not None else None
        extras = (
            {
                "isSalvageTurn": True,
                "maxExpectedLoopSteps": 10,
                "salvageTriggerStep": 3,
                "preSalvageStepEstMicroUsd": (
                    int(prior)
                    if isinstance(prior, (int, float)) and not isinstance(prior, bool)
                    else int(reserved["estMicroUsd"])
                ),
            }
            if salvage
            else None
        )
        lease_payload = dict(reserved)
        lease_payload["downgraded"] = downgraded
        lease = self.open_lease(lease_payload, extras=extras)
        return LeaseView(
            reservation_id=reserved.reservation_id,
            approved_model=reserved.approved_model,
            downgraded=downgraded,
            est_micro_usd=reserved.est_micro_usd,
            expires_at=reserved.expires_at,
            is_salvage_turn=salvage,
            disable_tools=salvage,
            lease=lease,
            tenant_status=reserved.tenant_status,
        )

    def _degraded_view(
        self,
        request: Mapping[str, Any],
        error: MeterHoldUnavailableError,
    ) -> LeaseView[AsyncReservationLease]:
        if self.on_unavailable == "fail-closed":
            raise error
        wire_req = normalize_wire_dict(request, exclude_keys=_CAP_ONLY_WIRE_KEYS)
        req_model = str(wire_req.get("model", ""))
        approved_model = req_model if self.on_unavailable == "fail-open" else (self._fallback_on_unavailable or "")
        if self.on_degraded is not None:
            self.on_degraded(error)
        downgraded = approved_model != req_model
        lease = self.noop_lease(approved_model, downgraded=downgraded)
        return LeaseView(
            reservation_id=lease.reservation_id,
            approved_model=approved_model,
            downgraded=downgraded,
            est_micro_usd=0,
            expires_at=_EPOCH_ISO,
            is_salvage_turn=False,
            disable_tools=False,
            lease=lease,
        )

    async def _invoke_object_transport(self, call: Callable[[], Any]) -> dict[str, Any]:
        try:
            maybe_coro = call()
            result = await maybe_coro if hasattr(maybe_coro, "__await__") else maybe_coro
        except (MeterHoldDeniedError, MeterHoldUnavailableError):
            raise
        except TimeoutError as exc:
            raise MeterHoldUnavailableError("TIMEOUT", 0, {}, message=str(exc)) from exc
        except Exception as exc:
            raise MeterHoldUnavailableError("UNAVAILABLE", 0, {}, message=str(exc)) from exc
        return _unwrap_transport_result(result)

    def _prepare_signed_request(
        self,
        method: str,
        path: str,
        body: Mapping[str, Any] | None,
        extra_headers: Mapping[str, str] | None = None,
    ) -> tuple[str, dict[str, str], str | None]:
        url = f"{self._endpoint}{path}"
        serialized = (
            json.dumps(body, separators=(",", ":"), ensure_ascii=False)
            if body is not None
            else None
        )
        req_headers = dict(self._base_headers)
        if serialized is not None and not any(k.lower() == "content-type" for k in req_headers):
            req_headers["content-type"] = "application/json"
        if extra_headers:
            req_headers.update(extra_headers)

        if self._sigv4:
            if self._credentials_provider is None:
                raise MeterHoldConfigError("SigV4 credentials provider is not initialized")
            inferred_service, inferred_region = infer_aws_endpoint_target(url)
            target_service = self._service or inferred_service
            target_region = (
                self._region
                or inferred_region
                or os.environ.get("AWS_REGION")
                or os.environ.get("AWS_DEFAULT_REGION")
                or "us-east-1"
            )
            req_headers = sign_aws_request(
                method=method,
                url=url,
                headers=req_headers,
                body=serialized if serialized is not None else "",
                region=target_region,
                service=target_service,
                credentials=self._credentials_provider(),
            )
        return url, req_headers, serialized

    async def _http_json(
        self,
        method: str,
        path: str,
        *,
        body: Mapping[str, Any] | None,
        extra_headers: Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        url, req_headers, serialized = self._prepare_signed_request(
            method, path, body, extra_headers=extra_headers
        )
        if callable(self._async_transport):
            try:
                maybe_coro = self._async_transport(method, url, req_headers, serialized)
                raw = await maybe_coro if hasattr(maybe_coro, "__await__") else maybe_coro
            except (MeterHoldDeniedError, MeterHoldUnavailableError):
                raise
            except TimeoutError as exc:
                raise MeterHoldUnavailableError("TIMEOUT", 0, {}, message=str(exc)) from exc
            except Exception as exc:
                raise MeterHoldUnavailableError("UNAVAILABLE", 0, {}, message=str(exc)) from exc
            status, _hdrs, resp_bytes = _coerce_http_tuple(raw)
            return _parse_json_response(status, resp_bytes)

        if self._httpx_client is None or self._httpx_mod is None or not self._endpoint:
            raise MeterHoldConfigError("No HTTP endpoint/httpx client is active for direct HTTP requests")
        timeout_exc_cls = getattr(self._httpx_mod, "TimeoutException", TimeoutError)
        http_err_cls = getattr(self._httpx_mod, "HTTPError", OSError)
        try:
            resp = await self._httpx_client.request(
                method,
                url,
                headers=req_headers,
                content=serialized.encode("utf-8") if serialized is not None else None,
            )
        except (MeterHoldDeniedError, MeterHoldUnavailableError):
            raise
        except timeout_exc_cls as exc:
            raise MeterHoldUnavailableError("TIMEOUT", 0, {}, message=str(exc)) from exc
        except (http_err_cls, OSError) as exc:
            raise MeterHoldUnavailableError("UNAVAILABLE", 0, {}, message=str(exc)) from exc
        return _parse_json_response(int(resp.status_code), bytes(resp.content))
