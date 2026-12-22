"""Non-mutating multi-tenant AWS Bedrock Runtime Converse & ConverseStream wrapper."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from ..context import get_meterhold_context
from ..types import CostCategory, LoopPolicy
from ._shared import (
    _AttributeProxy,
    _ManagedSyncStream,
    _ProviderStreamTracker,
    _WrapperDefaults,
    _apply_salvage_strip_tools,
    _as_non_neg_int,
    _get_field,
    _pop_meterhold_kwarg,
    _resolve_call_governance,
    _sync_acquire_view,
    _validate_defaults,
    _validate_sync_gate,
)


def _extract_bedrock_usage(usage_obj: Any) -> dict[str, int]:
    if usage_obj is None:
        return {}
    out: dict[str, int] = {}
    in_tok = _as_non_neg_int(_get_field(usage_obj, "inputTokens"))
    if in_tok is not None:
        out["inputTokens"] = in_tok

    out_tok = _as_non_neg_int(_get_field(usage_obj, "outputTokens"))
    if out_tok is not None:
        out["outputTokens"] = out_tok

    cr_tok = _as_non_neg_int(_get_field(usage_obj, "cacheReadInputTokens"))
    if cr_tok is not None:
        out["cacheReadTokens"] = cr_tok

    cw_tok = _as_non_neg_int(_get_field(usage_obj, "cacheWriteInputTokens"))
    if cw_tok is not None:
        out["cacheWriteTokens"] = cw_tok
    return out


def _inspect_bedrock_stream_event(event: Any) -> tuple[dict[str, int], bool, int]:
    usage_patch: dict[str, int] = {}
    is_content = False
    chars = 0

    cb_delta = _get_field(event, "contentBlockDelta")
    if cb_delta is not None:
        delta = _get_field(cb_delta, "delta")
        is_content = True
        txt = _get_field(delta, "text")
        if isinstance(txt, str) and len(txt) > 0:
            chars += len(txt)
        tool_use = _get_field(delta, "toolUse")
        tool_input = _get_field(tool_use, "input")
        if isinstance(tool_input, str) and len(tool_input) > 0:
            chars += len(tool_input)

    cb_start = _get_field(event, "contentBlockStart")
    if cb_start is not None:
        start_obj = _get_field(cb_start, "start")
        if _get_field(start_obj, "toolUse") is not None:
            is_content = True

    metadata = _get_field(event, "metadata")
    if metadata is not None:
        usage_patch = _extract_bedrock_usage(_get_field(metadata, "usage"))

    return usage_patch, is_content, chars


def _collect_bedrock_inputs(provider_kwargs: Mapping[str, Any]) -> list[Any]:
    return [
        provider_kwargs[k]
        for k in ("system", "messages")
        if k in provider_kwargs and provider_kwargs[k] is not None
    ]


def _explicit_bedrock_max_tokens(provider_kwargs: Mapping[str, Any]) -> int | None:
    inf_cfg = provider_kwargs.get("inferenceConfig")
    if isinstance(inf_cfg, Mapping):
        return _as_non_neg_int(inf_cfg.get("maxTokens"))
    return None


def _apply_bedrock_salvage_rewrite(provider_kwargs: dict[str, Any]) -> None:
    _apply_salvage_strip_tools(provider_kwargs)
    raw_inf = provider_kwargs.get("inferenceConfig")
    inf_copy = dict(raw_inf) if isinstance(raw_inf, Mapping) else {}
    existing = _as_non_neg_int(inf_copy.get("maxTokens"))
    inf_copy["maxTokens"] = min(existing, 512) if existing is not None else 512
    provider_kwargs["inferenceConfig"] = inf_copy


class _WrappedBedrockRuntime(_AttributeProxy):
    def __init__(self, client: Any, gate: Any, defaults: _WrapperDefaults) -> None:
        super().__init__(client)
        object.__setattr__(self, "_gate", gate)
        object.__setattr__(self, "_defaults", defaults)

    def converse(self, *args: Any, **kwargs: Any) -> Any:
        raw_client = object.__getattribute__(self, "_target")
        gate = object.__getattribute__(self, "_gate")
        defaults: _WrapperDefaults = object.__getattribute__(self, "_defaults")

        provider_kwargs = dict(kwargs)
        call_override = _pop_meterhold_kwarg(provider_kwargs)
        gov = _resolve_call_governance(
            gate=gate,
            defaults=defaults,
            ctx_snapshot=get_meterhold_context(),
            call_override=call_override,
            requested_model=provider_kwargs.get("modelId"),
            input_payloads=_collect_bedrock_inputs(provider_kwargs),
            explicit_max_tokens=_explicit_bedrock_max_tokens(provider_kwargs),
        )

        view = _sync_acquire_view(gate, gov.reserve_request)
        provider_kwargs["modelId"] = view.approved_model
        if view.is_salvage_turn:
            _apply_bedrock_salvage_rewrite(provider_kwargs)

        try:
            resp = raw_client.converse(*args, **provider_kwargs)
        except BaseException:
            try:
                view.lease.cancel()
            except Exception:
                pass
            raise

        usage = _extract_bedrock_usage(_get_field(resp, "usage"))
        view.lease.settle(usage)
        return resp

    def converse_stream(self, *args: Any, **kwargs: Any) -> Any:
        raw_client = object.__getattribute__(self, "_target")
        gate = object.__getattribute__(self, "_gate")
        defaults: _WrapperDefaults = object.__getattribute__(self, "_defaults")

        provider_kwargs = dict(kwargs)
        call_override = _pop_meterhold_kwarg(provider_kwargs)
        gov = _resolve_call_governance(
            gate=gate,
            defaults=defaults,
            ctx_snapshot=get_meterhold_context(),
            call_override=call_override,
            requested_model=provider_kwargs.get("modelId"),
            input_payloads=_collect_bedrock_inputs(provider_kwargs),
            explicit_max_tokens=_explicit_bedrock_max_tokens(provider_kwargs),
        )

        view = _sync_acquire_view(gate, gov.reserve_request)
        provider_kwargs["modelId"] = view.approved_model
        if view.is_salvage_turn:
            _apply_bedrock_salvage_rewrite(provider_kwargs)

        try:
            resp = raw_client.converse_stream(*args, **provider_kwargs)
        except BaseException:
            try:
                view.lease.cancel()
            except Exception:
                pass
            raise

        tracker = _ProviderStreamTracker(
            estimated_input_tokens=gov.estimated_input_tokens,
            settle_partial_on_abort=gov.settle_partial_on_abort,
            inspector=_inspect_bedrock_stream_event,
        )
        if isinstance(resp, Mapping) and "stream" in resp:
            wrapped_resp = dict(resp)
            wrapped_resp["stream"] = _ManagedSyncStream(resp["stream"], view.lease, tracker)
            return wrapped_resp

        view.lease.settle({"inputTokens": gov.estimated_input_tokens})
        return resp


def wrap_bedrock(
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
    """Return a non-mutating MeterHold-governed proxy around a boto3 bedrock-runtime client."""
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
    return _WrappedBedrockRuntime(client, gate_or_tranche, defaults)


__all__ = ["wrap_bedrock"]
