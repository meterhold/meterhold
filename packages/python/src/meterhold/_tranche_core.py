"""Sans-I/O state machine, local token pricing, loop detection, and summary compaction for RunTranche."""

from __future__ import annotations

from collections.abc import Callable, Generator, Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import math
import re
import time
from typing import Any, Literal, NotRequired, TypedDict

from ._default_rate_card import DEFAULT_RATE_CARD
from .errors import MeterHoldConfigError, MeterHoldDeniedError, MeterHoldUnavailableError
from .types import (
    ActiveTenantStatusLiteral,
    CostCategory,
    ReserveResponse,
    SettlementReceipt,
    normalize_wire_dict,
)

DEFAULT_TRANCHE_MAX_MICRO_USD: int = 250_000
DEFAULT_MAX_REFILLS: int = 8
DEFAULT_TRANCHE_LEASE_TTL_SECONDS: int = 300
MIN_TRANCHE_LEASE_TTL_SECONDS: int = 60
MAX_TRANCHE_LEASE_TTL_SECONDS: int = 900
DEFAULT_TRANCHE_MAX_OUTPUT_TOKENS: int = 4_096
TRANCHE_SUMMARY_MAX_BYTES: int = 4_096
LOOP_WINDOW: int = 6
AGE_FLUSH_RATIO: float = 0.6

_BEDROCK_REGION_PREFIX_RE = re.compile(r"^(?:us|eu|apac|global)\.")
_BEDROCK_VERSION_SUFFIX_RE = re.compile(r"(?:-v\d+(?::\d+)?|:\d+)$")
_DATE_SNAPSHOT_SUFFIX_RE = re.compile(r"-(?:20\d{6}|20\d{2}-\d{2}-\d{2})$")
_FORBIDDEN_KEYS: frozenset[str] = frozenset({"__proto__", "constructor", "prototype"})
_EPOCH_MS_CUTOFF: float = 100_000_000_000.0


class TrancheModelStats(TypedDict):
    """Per-model aggregated usage inside a TrancheSummaryV1 payload."""

    calls: int
    inputTokens: int
    outputTokens: int
    microUsd: int


class TrancheSummaryV1(TypedDict):
    """Wire schema attached as receiptSummary on the final settled tranche block."""

    kind: Literal["meterhold.tranche.v1"]
    stepsCompleted: int
    downgradedSteps: int
    salvaged: bool
    shadowMode: NotRequired[bool]
    shadowWouldDenySteps: NotRequired[int]
    shadowWouldDowngradeSteps: NotRequired[int]
    models: dict[str, TrancheModelStats]


@dataclass
class TrancheConfig:
    """Configuration for a checkpointed single-flight RunTranche / AsyncRunTranche."""

    tenant_id: str
    run_id: str
    run_hard_cap_micro_usd: int
    tranche_micro_usd: int | None = None
    max_refills: int | None = None
    lease_ttl_seconds: int | None = None
    max_unflushed_micro_usd: int | None = None
    root_run_id: str | None = None
    max_root_run_micro_usd: int | None = None
    cost_category: CostCategory | None = None
    fallback_model: str | None = None
    shadow_mode: bool | None = None
    rate_card: Mapping[str, Mapping[str, Any]] | None = None
    clock: Callable[[], float | int | datetime] | None = None

    @property
    def tenantId(self) -> str:  # noqa: N802
        return self.tenant_id

    @property
    def runId(self) -> str:  # noqa: N802
        return self.run_id

    @property
    def runHardCapMicroUsd(self) -> int:  # noqa: N802
        return self.run_hard_cap_micro_usd


def _is_finite_number(val: object) -> bool:
    return isinstance(val, (int, float)) and not isinstance(val, bool) and math.isfinite(val)


def _is_strict_int(val: object) -> bool:
    return isinstance(val, int) and not isinstance(val, bool)


def coerce_tranche_config(
    config: TrancheConfig | Mapping[str, Any] | None,
    kwargs: Mapping[str, Any],
) -> TrancheConfig:
    """Coerce a TrancheConfig instance, mapping, and/or keyword overrides into a validated TrancheConfig."""
    if isinstance(config, TrancheConfig) and not kwargs:
        validate_tranche_config(config)
        return config

    merged: dict[str, Any] = {}
    if isinstance(config, TrancheConfig):
        merged.update(
            {
                "tenantId": config.tenant_id,
                "runId": config.run_id,
                "runHardCapMicroUsd": config.run_hard_cap_micro_usd,
                "trancheMicroUsd": config.tranche_micro_usd,
                "maxRefills": config.max_refills,
                "leaseTtlSeconds": config.lease_ttl_seconds,
                "maxUnflushedMicroUsd": config.max_unflushed_micro_usd,
                "rootRunId": config.root_run_id,
                "maxRootRunMicroUsd": config.max_root_run_micro_usd,
                "costCategory": config.cost_category,
                "fallbackModel": config.fallback_model,
                "shadowMode": config.shadow_mode,
                "rateCard": config.rate_card,
                "clock": config.clock,
            }
        )
    elif isinstance(config, Mapping):
        for k, v in config.items():
            if k in ("rate_card", "rateCard"):
                merged["rateCard"] = v
            elif k == "clock":
                merged["clock"] = v
            else:
                merged.update(normalize_wire_dict({k: v}))
    elif config is not None:
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {"error": "VALIDATION_ERROR", "message": "Invalid TrancheConfig"},
        )

    for k, v in kwargs.items():
        if k in ("rate_card", "rateCard"):
            merged["rateCard"] = v
        elif k == "clock":
            merged["clock"] = v
        else:
            merged.update(normalize_wire_dict({k: v}))

    built = TrancheConfig(
        tenant_id=merged.get("tenantId", ""),
        run_id=merged.get("runId", ""),
        run_hard_cap_micro_usd=merged.get("runHardCapMicroUsd", 0),
        tranche_micro_usd=merged.get("trancheMicroUsd"),
        max_refills=merged.get("maxRefills"),
        lease_ttl_seconds=merged.get("leaseTtlSeconds"),
        max_unflushed_micro_usd=merged.get("maxUnflushedMicroUsd"),
        root_run_id=merged.get("rootRunId"),
        max_root_run_micro_usd=merged.get("maxRootRunMicroUsd"),
        cost_category=merged.get("costCategory"),
        fallback_model=merged.get("fallbackModel"),
        shadow_mode=merged.get("shadowMode"),
        rate_card=merged.get("rateCard"),
        clock=merged.get("clock"),
    )
    validate_tranche_config(built)
    return built


def validate_tranche_config(config: TrancheConfig) -> None:
    """Validate TrancheConfig invariants matching @meterhold/sdk RunTranche."""
    if not isinstance(config.tenant_id, str) or len(config.tenant_id) == 0:
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {"error": "VALIDATION_ERROR", "message": "tenantId is required"},
        )
    if not isinstance(config.run_id, str) or len(config.run_id) == 0:
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {"error": "VALIDATION_ERROR", "message": "runId is required"},
        )
    if not _is_finite_number(config.run_hard_cap_micro_usd) or config.run_hard_cap_micro_usd <= 0:
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {"error": "VALIDATION_ERROR", "message": "runHardCapMicroUsd must be positive"},
        )
    if config.tranche_micro_usd is not None and (
        not _is_finite_number(config.tranche_micro_usd) or config.tranche_micro_usd <= 0
    ):
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {"error": "VALIDATION_ERROR", "message": "trancheMicroUsd must be positive"},
        )
    if config.max_refills is not None and (
        not _is_strict_int(config.max_refills) or config.max_refills < 0
    ):
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {"error": "VALIDATION_ERROR", "message": "maxRefills must be a non-negative integer"},
        )
    if config.lease_ttl_seconds is not None and (
        not _is_strict_int(config.lease_ttl_seconds)
        or config.lease_ttl_seconds < MIN_TRANCHE_LEASE_TTL_SECONDS
        or config.lease_ttl_seconds > MAX_TRANCHE_LEASE_TTL_SECONDS
    ):
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {
                "error": "VALIDATION_ERROR",
                "message": (
                    f"leaseTtlSeconds must be an integer between "
                    f"{MIN_TRANCHE_LEASE_TTL_SECONDS} and {MAX_TRANCHE_LEASE_TTL_SECONDS}"
                ),
            },
        )
    if config.max_unflushed_micro_usd is not None and (
        not _is_finite_number(config.max_unflushed_micro_usd) or config.max_unflushed_micro_usd <= 0
    ):
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {"error": "VALIDATION_ERROR", "message": "maxUnflushedMicroUsd must be positive"},
        )
    has_root = config.root_run_id is not None
    has_root_cap = config.max_root_run_micro_usd is not None
    if has_root != has_root_cap:
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {
                "error": "VALIDATION_ERROR",
                "message": "rootRunId and maxRootRunMicroUsd must both be set or both omitted",
            },
        )
    if has_root and (
        not isinstance(config.root_run_id, str)
        or len(config.root_run_id) == 0
        or not _is_finite_number(config.max_root_run_micro_usd)
        or (config.max_root_run_micro_usd or 0) <= 0
    ):
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {
                "error": "VALIDATION_ERROR",
                "message": "rootRunId must be non-empty and maxRootRunMicroUsd must be positive",
            },
        )
    if config.shadow_mode is not None and not isinstance(config.shadow_mode, bool):
        raise MeterHoldDeniedError(
            "VALIDATION_ERROR",
            400,
            {"error": "VALIDATION_ERROR", "message": "shadowMode must be a boolean"},
        )


@dataclass(frozen=True)
class _SdkTokenCounts:
    input: int
    output: int
    cache_read: int
    cache_write: int
    reasoning: int


@dataclass(frozen=True)
class _ResolvedFallback:
    model: str
    entry: dict[str, Any]


_REQUIRED_RATE_CARD_FIELDS: tuple[str, ...] = (
    "inputMicroUsdPer1M",
    "outputMicroUsdPer1M",
    "cacheReadMicroUsdPer1M",
    "cacheWriteMicroUsdPer1M",
    "reasoningMicroUsdPer1M",
)

_RATE_CARD_KEY_ALIASES: dict[str, str] = {
    "inputMicroUsdPer1M": "inputMicroUsdPer1M",
    "inputMicroUsdPer1m": "inputMicroUsdPer1M",
    "input_micro_usd_per_1m": "inputMicroUsdPer1M",
    "input_micro_usd_per1m": "inputMicroUsdPer1M",
    "input_micro_usd_per_1M": "inputMicroUsdPer1M",
    "outputMicroUsdPer1M": "outputMicroUsdPer1M",
    "outputMicroUsdPer1m": "outputMicroUsdPer1M",
    "output_micro_usd_per_1m": "outputMicroUsdPer1M",
    "output_micro_usd_per1m": "outputMicroUsdPer1M",
    "output_micro_usd_per_1M": "outputMicroUsdPer1M",
    "cacheReadMicroUsdPer1M": "cacheReadMicroUsdPer1M",
    "cacheReadMicroUsdPer1m": "cacheReadMicroUsdPer1M",
    "cache_read_micro_usd_per_1m": "cacheReadMicroUsdPer1M",
    "cache_read_micro_usd_per1m": "cacheReadMicroUsdPer1M",
    "cache_read_micro_usd_per_1M": "cacheReadMicroUsdPer1M",
    "cacheWriteMicroUsdPer1M": "cacheWriteMicroUsdPer1M",
    "cacheWriteMicroUsdPer1m": "cacheWriteMicroUsdPer1M",
    "cache_write_micro_usd_per_1m": "cacheWriteMicroUsdPer1M",
    "cache_write_micro_usd_per1m": "cacheWriteMicroUsdPer1M",
    "cache_write_micro_usd_per_1M": "cacheWriteMicroUsdPer1M",
    "reasoningMicroUsdPer1M": "reasoningMicroUsdPer1M",
    "reasoningMicroUsdPer1m": "reasoningMicroUsdPer1M",
    "reasoning_micro_usd_per_1m": "reasoningMicroUsdPer1M",
    "reasoning_micro_usd_per1m": "reasoningMicroUsdPer1M",
    "reasoning_micro_usd_per_1M": "reasoningMicroUsdPer1M",
    "fallbackModel": "fallbackModel",
    "fallback_model": "fallbackModel",
    "longContextThresholdTokens": "longContextThresholdTokens",
    "long_context_threshold_tokens": "longContextThresholdTokens",
    "longContextInputMultiplierBps": "longContextInputMultiplierBps",
    "long_context_input_multiplier_bps": "longContextInputMultiplierBps",
    "longContextOutputMultiplierBps": "longContextOutputMultiplierBps",
    "long_context_output_multiplier_bps": "longContextOutputMultiplierBps",
}


def _canonicalize_and_validate_rate_entry(model_key: str, entry: Mapping[str, Any]) -> dict[str, Any]:
    canonical: dict[str, Any] = {}
    for raw_k, raw_v in entry.items():
        if raw_v is None:
            continue
        mapped_key = _RATE_CARD_KEY_ALIASES.get(str(raw_k))
        if mapped_key is None:
            normalized_dict = normalize_wire_dict({str(raw_k): raw_v})
            for nk, nv in normalized_dict.items():
                canonical[_RATE_CARD_KEY_ALIASES.get(nk, nk)] = nv
        else:
            canonical[mapped_key] = raw_v

    for req_field in _REQUIRED_RATE_CARD_FIELDS:
        if req_field not in canonical:
            raise MeterHoldConfigError(
                f"rate_card[{model_key!r}] is missing required numeric field {req_field!r}"
            )
        val = canonical[req_field]
        if not _is_finite_number(val) or float(val) < 0:
            raise MeterHoldConfigError(
                f"rate_card[{model_key!r}].{req_field} must be a non-negative finite number"
            )
        canonical[req_field] = math.ceil(float(val))

    if "fallbackModel" in canonical:
        fb = canonical["fallbackModel"]
        if not isinstance(fb, str) or len(fb) == 0:
            raise MeterHoldConfigError(
                f"rate_card[{model_key!r}].fallbackModel must be a non-empty string"
            )

    for opt_int_field in (
        "longContextThresholdTokens",
        "longContextInputMultiplierBps",
        "longContextOutputMultiplierBps",
    ):
        if opt_int_field in canonical:
            opt_val = canonical[opt_int_field]
            if not _is_strict_int(opt_val) or int(opt_val) <= 0:
                raise MeterHoldConfigError(
                    f"rate_card[{model_key!r}].{opt_int_field} must be a positive integer"
                )

    return canonical


def merge_sdk_rate_cards(
    *cards: Mapping[str, Mapping[str, Any]] | None,
) -> dict[str, dict[str, Any]]:
    """Merge DEFAULT_RATE_CARD with optional client and tranche rate cards safely."""
    merged: dict[str, dict[str, Any]] = {}
    sources: tuple[Mapping[str, Mapping[str, Any]] | None, ...] = (DEFAULT_RATE_CARD, *cards)  # type: ignore[assignment]
    for card in sources:
        if card is None:
            continue
        if not isinstance(card, Mapping):
            raise MeterHoldConfigError("rate_card must be a mapping of model IDs to rate entries")
        for key, entry in card.items():
            if key in _FORBIDDEN_KEYS:
                continue
            if not isinstance(entry, Mapping):
                raise MeterHoldConfigError(f"rate_card[{key!r}] must be a mapping")
            model_key = str(key)
            merged[model_key] = _canonicalize_and_validate_rate_entry(model_key, entry)
    return merged


def lookup_sdk_rate(
    card: Mapping[str, dict[str, Any]],
    model: str,
) -> dict[str, Any] | None:
    """Lookup a model rate-card entry with Bedrock regional/version and ISO date-snapshot suffix stripping."""
    no_region = _BEDROCK_REGION_PREFIX_RE.sub("", model)
    no_version = _BEDROCK_VERSION_SUFFIX_RE.sub("", no_region)
    no_date = _DATE_SNAPSHOT_SUFFIX_RE.sub("", no_version)
    for candidate in (model, no_region, no_version, no_date):
        if candidate in _FORBIDDEN_KEYS:
            continue
        entry = card.get(candidate)
        if entry is not None:
            return entry
    return None


def _scale_rate_bps(rate: int, bps: int) -> int:
    return (int(rate) * int(bps) + 9_999) // 10_000


def scale_sdk_long_context(entry: Mapping[str, Any], total_input_tokens: int) -> dict[str, Any]:
    """Ceiling-scale input/cache and output/reasoning rates once total context tokens cross threshold."""
    threshold = entry.get("longContextThresholdTokens")
    if not _is_strict_int(threshold) or total_input_tokens <= int(threshold):  # type: ignore[arg-type]
        return dict(entry)
    in_bps = entry.get("longContextInputMultiplierBps")
    out_bps = entry.get("longContextOutputMultiplierBps")
    scale_in = _is_strict_int(in_bps) and int(in_bps) != 10_000  # type: ignore[arg-type]
    scale_out = _is_strict_int(out_bps) and int(out_bps) != 10_000  # type: ignore[arg-type]
    if not scale_in and not scale_out:
        return dict(entry)

    scaled = dict(entry)
    if scale_in:
        assert isinstance(in_bps, int)
        scaled["inputMicroUsdPer1M"] = _scale_rate_bps(int(entry["inputMicroUsdPer1M"]), in_bps)
        scaled["cacheReadMicroUsdPer1M"] = _scale_rate_bps(int(entry["cacheReadMicroUsdPer1M"]), in_bps)
        scaled["cacheWriteMicroUsdPer1M"] = _scale_rate_bps(int(entry["cacheWriteMicroUsdPer1M"]), in_bps)
    if scale_out:
        assert isinstance(out_bps, int)
        scaled["outputMicroUsdPer1M"] = _scale_rate_bps(int(entry["outputMicroUsdPer1M"]), out_bps)
        scaled["reasoningMicroUsdPer1M"] = _scale_rate_bps(int(entry["reasoningMicroUsdPer1M"]), out_bps)
    return scaled


def ceil_sdk_micro_usd(tokens: int | float, rate_micro_usd_per_1m: int) -> int:
    """Exact arbitrary-precision integer ceiling division for token-to-micro-USD conversion."""
    if tokens <= 0 or rate_micro_usd_per_1m <= 0:
        return 0
    return (math.ceil(tokens) * int(rate_micro_usd_per_1m) + 999_999) // 1_000_000


def quote_sdk_model_tokens(tokens: _SdkTokenCounts, entry: Mapping[str, Any]) -> int:
    """Quote total micro-USD for a token bundle against a rate-card entry (including long-context Bps)."""
    total_ctx = tokens.input + tokens.cache_read + tokens.cache_write
    scaled = scale_sdk_long_context(entry, total_ctx)
    return (
        ceil_sdk_micro_usd(tokens.input, int(scaled.get("inputMicroUsdPer1M", 0)))
        + ceil_sdk_micro_usd(tokens.output, int(scaled.get("outputMicroUsdPer1M", 0)))
        + ceil_sdk_micro_usd(tokens.cache_read, int(scaled.get("cacheReadMicroUsdPer1M", 0)))
        + ceil_sdk_micro_usd(tokens.cache_write, int(scaled.get("cacheWriteMicroUsdPer1M", 0)))
        + ceil_sdk_micro_usd(tokens.reasoning, int(scaled.get("reasoningMicroUsdPer1M", 0)))
    )


def quote_primary_llm_micro_usd(
    card: Mapping[str, dict[str, Any]],
    model: str,
    tokens: _SdkTokenCounts,
    explicit_est_micro_usd: object,
) -> tuple[int, dict[str, Any] | None]:
    """Price an LLM step or fail closed with 400 UNKNOWN_MODEL when estMicroUsd is omitted."""
    primary_entry = lookup_sdk_rate(card, model)
    if explicit_est_micro_usd is not None:
        if not _is_finite_number(explicit_est_micro_usd) or float(explicit_est_micro_usd) < 0:  # type: ignore[arg-type]
            raise MeterHoldDeniedError(
                "VALIDATION_ERROR",
                400,
                {
                    "error": "VALIDATION_ERROR",
                    "message": "estMicroUsd must be a non-negative finite number",
                },
            )
        return math.ceil(float(explicit_est_micro_usd)), primary_entry  # type: ignore[arg-type]
    if primary_entry is None:
        raise MeterHoldDeniedError(
            "UNKNOWN_MODEL",
            400,
            {"error": "UNKNOWN_MODEL", "model": model},
        )
    return quote_sdk_model_tokens(tokens, primary_entry), primary_entry


def resolve_candidate_fallback(
    card: Mapping[str, dict[str, Any]],
    requested_model: str,
    step_fallback_model: str | None,
    tranche_fallback_model: str | None,
    primary_entry: Mapping[str, Any] | None,
) -> _ResolvedFallback | None:
    """Resolve candidate fallback model and rate-card entry if known and distinct from requested_model."""
    entry_fb = primary_entry.get("fallbackModel") if primary_entry is not None else None
    candidate = (
        step_fallback_model
        or tranche_fallback_model
        or (entry_fb if isinstance(entry_fb, str) else None)
    )
    if candidate is None or len(candidate) == 0 or candidate == requested_model:
        return None
    fb_entry = lookup_sdk_rate(card, candidate)
    if fb_entry is None:
        return None
    return _ResolvedFallback(model=candidate, entry=fb_entry)


def serialize_tranche_summary(summary: Mapping[str, Any]) -> str:
    """Serialize TrancheSummaryV1 into compact JSON strictly bounded to <= 4,096 UTF-8 bytes."""
    full = json.dumps(summary, separators=(",", ":"), ensure_ascii=False)
    if len(full.encode("utf-8")) <= TRANCHE_SUMMARY_MAX_BYTES:
        return full

    raw_models = summary.get("models")
    models_map = dict(raw_models) if isinstance(raw_models, Mapping) else {}
    entries = sorted(
        models_map.items(),
        key=lambda kv: int(kv[1].get("microUsd", 0)) if isinstance(kv[1], Mapping) else 0,
        reverse=True,
    )

    extra_shadow_fields: dict[str, Any] = {}
    if summary.get("shadowMode") is True:
        extra_shadow_fields["shadowMode"] = True
    if _is_strict_int(summary.get("shadowWouldDenySteps")) and int(summary["shadowWouldDenySteps"]) > 0:
        extra_shadow_fields["shadowWouldDenySteps"] = int(summary["shadowWouldDenySteps"])
    if (
        _is_strict_int(summary.get("shadowWouldDowngradeSteps"))
        and int(summary["shadowWouldDowngradeSteps"]) > 0
    ):
        extra_shadow_fields["shadowWouldDowngradeSteps"] = int(summary["shadowWouldDowngradeSteps"])

    for keep in range(len(entries) - 1, -1, -1):
        kept_models: dict[str, Any] = {}
        for idx in range(keep):
            k, v = entries[idx]
            kept_models[str(k)] = dict(v)
        other_stats = {"calls": 0, "inputTokens": 0, "outputTokens": 0, "microUsd": 0}
        for idx in range(keep, len(entries)):
            stats = entries[idx][1]
            other_stats["calls"] += int(stats.get("calls", 0))
            other_stats["inputTokens"] += int(stats.get("inputTokens", 0))
            other_stats["outputTokens"] += int(stats.get("outputTokens", 0))
            other_stats["microUsd"] += int(stats.get("microUsd", 0))
        other_key = "__other__" if "other" in kept_models else "other"
        kept_models[other_key] = other_stats
        candidate = {
            "kind": summary.get("kind", "meterhold.tranche.v1"),
            "stepsCompleted": int(summary.get("stepsCompleted", 0)),
            "downgradedSteps": int(summary.get("downgradedSteps", 0)),
            "salvaged": bool(summary.get("salvaged", False)),
            **extra_shadow_fields,
            "models": kept_models,
        }
        encoded = json.dumps(candidate, separators=(",", ":"), ensure_ascii=False)
        if len(encoded.encode("utf-8")) <= TRANCHE_SUMMARY_MAX_BYTES:
            return encoded

    fallback_summary = {
        "kind": summary.get("kind", "meterhold.tranche.v1"),
        "stepsCompleted": int(summary.get("stepsCompleted", 0)),
        "downgradedSteps": int(summary.get("downgradedSteps", 0)),
        "salvaged": bool(summary.get("salvaged", False)),
        **extra_shadow_fields,
        "models": {},
    }
    return json.dumps(fallback_summary, separators=(",", ":"), ensure_ascii=False)


def _evaluate_tranche_loop(
    recent_fingerprints: Sequence[str],
    step_fingerprint: str,
    max_identical_step_repeats: int,
) -> Literal["IDENTICAL_RETRY", "PING_PONG"] | None:
    identical_need = max_identical_step_repeats - 1
    if identical_need > 0 and len(recent_fingerprints) >= identical_need:
        tail = recent_fingerprints[-identical_need:]
        if all(fp == step_fingerprint for fp in tail):
            return "IDENTICAL_RETRY"
    if len(recent_fingerprints) >= 4:
        first, second, third, fourth = recent_fingerprints[-4:]
        if (
            first == third
            and second == fourth
            and first != second
            and step_fingerprint == first
        ):
            return "PING_PONG"
    return None


def _append_fingerprint(recent: Sequence[str], fingerprint: str) -> list[str]:
    return [*recent, fingerprint][-LOOP_WINDOW:]


def _finite_non_neg_int(val: object) -> int | None:
    if not _is_finite_number(val) or float(val) < 0:  # type: ignore[arg-type]
        return None
    return math.ceil(float(val))  # type: ignore[arg-type]


def _normalize_clock_seconds(raw: float | int | datetime) -> float:
    if isinstance(raw, datetime):
        return raw.timestamp()
    val = float(raw)
    if val >= _EPOCH_MS_CUTOFF:
        return val / 1000.0
    return val


def _period_from_seconds(epoch_s: float) -> str:
    dt = datetime.fromtimestamp(max(0.0, epoch_s), tz=timezone.utc)
    return f"{dt.year:04d}-{dt.month:02d}"


def _iso_from_seconds(epoch_s: float) -> str:
    dt = datetime.fromtimestamp(max(0.0, epoch_s), tz=timezone.utc)
    ms = dt.microsecond // 1000
    return f"{dt.strftime('%Y-%m-%dT%H:%M:%S')}.{ms:03d}Z"


def _extract_remaining_tenant_headroom(body: Mapping[str, Any]) -> int | None:
    rem = body.get("remainingMicroUsd")
    if _is_finite_number(rem):
        return math.trunc(float(rem))  # type: ignore[arg-type]
    hard_cap = body.get("hardCapMicroUsd")
    spent = body.get("spentMicroUsd")
    reserved = body.get("reservedMicroUsd")
    if _is_finite_number(hard_cap) and _is_finite_number(spent) and _is_finite_number(reserved):
        return math.trunc(float(hard_cap) - float(spent) - float(reserved))  # type: ignore[arg-type]
    return None


def _with_suggested_rescue_model(
    error: MeterHoldDeniedError,
    suggested_rescue_model: str | None,
) -> MeterHoldDeniedError:
    if "suggestedRescueModel" in error.body:
        return error
    next_body = dict(error.body)
    next_body["suggestedRescueModel"] = suggested_rescue_model
    return MeterHoldDeniedError(error.code, error.status, next_body)


@dataclass(frozen=True)
class _ReserveCmd:
    body: dict[str, Any]


@dataclass(frozen=True)
class _SettleCmd:
    body: dict[str, Any]


_IoCmd = _ReserveCmd | _SettleCmd


@dataclass
class _TrancheBlock:
    reservation_id: str
    reserved_micro_usd: int
    allocated_actual_micro_usd: int
    settled: bool
    opened_at_s: float
    includes_run_scope: bool
    last_receipt: SettlementReceipt | None = None


@dataclass(frozen=True)
class _InFlightSubLease:
    reservation_id: str
    kind: Literal["llm", "action"]
    requested_model: str
    approved_model: str
    est_micro_usd: int
    scoped_hold_micro_usd: int
    unscoped_hold_micro_usd: int
    uses_unscoped_capacity: bool
    downgraded: bool
    is_salvage_turn: bool
    expires_at: str


@dataclass(frozen=True)
class _PendingTransportSalvageTicket:
    salvage_idempotency_key: str
    allow: bool
    trigger_error: MeterHoldDeniedError
    original_requested_model: str
    expected_salvage_model: str


@dataclass(frozen=True)
class _RegisteredSubLease:
    reservation_id: str
    requested_model: str
    approved_model: str
    est_micro_usd: int
    downgraded: bool
    is_salvage_turn: bool
    expires_at: str
    tenant_status: ActiveTenantStatusLiteral | None
    period: str
    shadow_mode: bool = False


class _TrancheCore:
    """Deterministic sans-I/O RunTranche engine shared by RunTranche and AsyncRunTranche."""

    def __init__(
        self,
        config: TrancheConfig,
        client_rate_card: Mapping[str, Mapping[str, Any]] | None = None,
    ) -> None:
        validate_tranche_config(config)
        self.config = config
        self._rate_card = merge_sdk_rate_cards(client_rate_card, config.rate_card)
        raw_clock = config.clock if config.clock is not None else time.time
        self._now_s: Callable[[], float] = lambda: _normalize_clock_seconds(raw_clock())
        self._run_hard_cap = math.ceil(config.run_hard_cap_micro_usd)
        self._tranche_micro_usd = (
            math.ceil(config.tranche_micro_usd)
            if config.tranche_micro_usd is not None
            else min(DEFAULT_TRANCHE_MAX_MICRO_USD, self._run_hard_cap)
        )
        self._max_refills = (
            config.max_refills if config.max_refills is not None else DEFAULT_MAX_REFILLS
        )
        self._lease_ttl_seconds = (
            config.lease_ttl_seconds
            if config.lease_ttl_seconds is not None
            else DEFAULT_TRANCHE_LEASE_TTL_SECONDS
        )
        self._max_unflushed_micro_usd = (
            math.ceil(config.max_unflushed_micro_usd)
            if config.max_unflushed_micro_usd is not None
            else math.ceil(0.5 * self._tranche_micro_usd)
        )
        self._age_flush_threshold_s = AGE_FLUSH_RATIO * float(self._lease_ttl_seconds)

        self._blocks: list[_TrancheBlock] = []
        self._in_flight_sub_leases: dict[str, _InFlightSubLease] = {}
        self._completed_sub_receipts: dict[str, SettlementReceipt] = {}
        self._models: dict[str, TrancheModelStats] = {}

        self._recent_fingerprints: list[str] = []
        self._tenant_status: ActiveTenantStatusLiteral | None = None
        self._shadow_mode: bool = bool(config.shadow_mode is True)
        self._shadow_would_deny_steps: int = 0
        self._shadow_would_downgrade_steps: int = 0
        self._latest_period: str = _period_from_seconds(self._now_s())
        self._latest_expires_at: str = "1970-01-01T00:00:00.000Z"
        self._sub_sequence = 0

        self._has_opened_initial_block = False
        self._refills_used = 0
        self._age_replacement_credits = 0
        self._in_flight_steps = 0
        self._in_flight_scoped_steps = 0
        self._in_flight_unscoped_steps = 0
        self._in_flight_scoped_reserved_micro_usd = 0
        self._in_flight_unscoped_reserved_micro_usd = 0
        self._total_scoped_actual_micro_usd = 0
        self._unallocated_scoped_actual_micro_usd = 0
        self._unallocated_unscoped_actual_micro_usd = 0

        self._steps_completed = 0
        self._downgraded_steps = 0
        self._salvaged = False
        self._salvage_attempted = False
        self._salvage_nonce = 0
        self._pending_transport_salvages: list[_PendingTransportSalvageTicket] = []
        self._closing = False

    @property
    def receipts(self) -> list[SettlementReceipt]:
        return [b.last_receipt for b in self._blocks if b.last_receipt is not None]

    def build_summary(self) -> TrancheSummaryV1:
        models_copy: dict[str, TrancheModelStats] = {
            k: {
                "calls": v["calls"],
                "inputTokens": v["inputTokens"],
                "outputTokens": v["outputTokens"],
                "microUsd": v["microUsd"],
            }
            for k, v in self._models.items()
        }
        summary: TrancheSummaryV1 = {
            "kind": "meterhold.tranche.v1",
            "stepsCompleted": self._steps_completed,
            "downgradedSteps": self._downgraded_steps,
            "salvaged": self._salvaged,
            "models": models_copy,
        }
        if self._shadow_mode:
            summary["shadowMode"] = True
        if self._shadow_would_deny_steps > 0:
            summary["shadowWouldDenySteps"] = self._shadow_would_deny_steps
        if self._shadow_would_downgrade_steps > 0:
            summary["shadowWouldDowngradeSteps"] = self._shadow_would_downgrade_steps
        return summary

    def checkpoint(self) -> Generator[_IoCmd, Any, None]:
        yield from self._flush_eligible_open_blocks()

    def close(self) -> Generator[_IoCmd, Any, list[SettlementReceipt]]:
        if self._in_flight_steps > 0:
            raise MeterHoldDeniedError(
                "TRANCHE_BUSY",
                409,
                {
                    "error": "TRANCHE_BUSY",
                    "tenantId": self.config.tenant_id,
                    "runId": self.config.run_id,
                    "inFlightSteps": self._in_flight_steps,
                },
            )
        self._closing = True
        unsettled = [b for b in self._blocks if not b.settled]
        if unsettled:
            self._assign_remaining_overage_to_final_blocks(unsettled)
            summary_json = serialize_tranche_summary(self.build_summary())
            for idx, block in enumerate(unsettled):
                is_final = idx == len(unsettled) - 1
                yield from self._settle_block(
                    block,
                    summary_json if is_final else None,
                    grant_age_credit=False,
                )
        return self.receipts

    def acquire_sub_lease(
        self,
        raw_request: Mapping[str, Any],
        *,
        allow_inline_salvage: bool,
    ) -> Generator[_IoCmd, Any, _RegisteredSubLease]:
        if self._closing:
            raise MeterHoldDeniedError(
                "TRANCHE_CLOSED",
                409,
                {
                    "error": "TRANCHE_CLOSED",
                    "tenantId": self.config.tenant_id,
                    "runId": self.config.run_id,
                },
            )

        request = normalize_wire_dict(raw_request)

        req_idem_key = request.get("idempotencyKey")
        if (
            not allow_inline_salvage
            and self._pending_transport_salvages
            and isinstance(req_idem_key, str)
            and len(req_idem_key) > 0
        ):
            requested_salvage_model = str(request.get("model") or "")
            match_idx = next(
                (
                    i
                    for i, t in enumerate(self._pending_transport_salvages)
                    if t.salvage_idempotency_key == req_idem_key
                    and (
                        t.expected_salvage_model == requested_salvage_model
                        or t.original_requested_model == requested_salvage_model
                    )
                ),
                -1,
            )
            if match_idx >= 0:
                ticket = self._pending_transport_salvages.pop(match_idx)
                if not ticket.allow:
                    raise ticket.trigger_error
                salvage_model = ticket.expected_salvage_model
                max_tok_raw = (
                    request["maxOutputTokens"]
                    if "maxOutputTokens" in request
                    else request.get("maxTokens", 512)
                )
                tokens = _SdkTokenCounts(
                    input=_finite_non_neg_int(request.get("estimatedInputTokens")) or 0,
                    output=_finite_non_neg_int(max_tok_raw) or 0,
                    cache_read=_finite_non_neg_int(request.get("cacheReadTokens")) or 0,
                    cache_write=_finite_non_neg_int(request.get("cacheWriteTokens")) or 0,
                    reasoning=_finite_non_neg_int(request.get("reasoningTokens")) or 0,
                )
                entry = lookup_sdk_rate(self._rate_card, salvage_model)
                fb = None if entry is None else _ResolvedFallback(model=salvage_model, entry=entry)
                return (
                    yield from self._acquire_salvage_sub_lease(
                        request,
                        ticket.original_requested_model,
                        entry,
                        fb,
                        tokens,
                        ticket.trigger_error,
                    )
                )

        req_tenant = request.get("tenantId")
        if req_tenant is not None and req_tenant != "" and req_tenant != self.config.tenant_id:
            raise MeterHoldDeniedError(
                "VALIDATION_ERROR",
                400,
                {
                    "error": "VALIDATION_ERROR",
                    "message": "step tenantId does not match tranche tenantId",
                },
            )
        req_run = request.get("runId")
        if req_run is not None and req_run != "" and req_run != self.config.run_id:
            raise MeterHoldDeniedError(
                "VALIDATION_ERROR",
                400,
                {
                    "error": "VALIDATION_ERROR",
                    "message": "step runId does not match tranche runId",
                },
            )

        if self._has_aged_open_block():
            try:
                yield from self._flush_eligible_open_blocks()
            except MeterHoldUnavailableError:
                pass

        kind = request.get("kind", "llm")
        if kind == "action":
            return (yield from self._acquire_action_sub_lease(request))
        return (yield from self._acquire_llm_sub_lease(request, allow_inline_salvage))

    def _acquire_action_sub_lease(
        self,
        request: dict[str, Any],
    ) -> Generator[_IoCmd, Any, _RegisteredSubLease]:
        action_name = request.get("actionName")
        if not isinstance(action_name, str) or len(action_name) == 0:
            raise MeterHoldDeniedError(
                "VALIDATION_ERROR",
                400,
                {
                    "error": "VALIDATION_ERROR",
                    "message": "actionName is required for an action hold",
                },
            )
        raw_est = request.get("estMicroUsd")
        if not _is_finite_number(raw_est) or float(raw_est) <= 0:  # type: ignore[arg-type]
            raise MeterHoldDeniedError(
                "VALIDATION_ERROR",
                400,
                {
                    "error": "VALIDATION_ERROR",
                    "message": "estMicroUsd is required for an action hold",
                },
            )
        est_micro_usd = math.ceil(float(raw_est))  # type: ignore[arg-type]
        raw_model = request.get("model")
        requested_model = (
            raw_model if isinstance(raw_model, str) and len(raw_model) > 0 else f"action:{action_name}"
        )

        fp = request.get("stepFingerprint")
        loop_detected = False
        if isinstance(fp, str) and len(fp) > 0:
            repeats = int(request.get("maxIdenticalStepRepeats", 3))
            pattern = _evaluate_tranche_loop(self._recent_fingerprints, fp, repeats)
            if pattern is not None:
                if not self._shadow_mode:
                    raise MeterHoldDeniedError(
                        "LOOP_DETECTED",
                        429,
                        {
                            "error": "LOOP_DETECTED",
                            "pattern": pattern,
                            "tenantId": self.config.tenant_id,
                            "runId": self.config.run_id,
                            "suggestedRescueModel": None,
                        },
                    )
                loop_detected = True

        exceeds_local_headroom = est_micro_usd > self._remaining_local_run_headroom()
        needs_over_limit_refill = self._would_exceed_max_refills(est_micro_usd)

        if not self._shadow_mode and exceeds_local_headroom and self._has_opened_initial_block:
            raise self._run_budget_exceeded_error(est_micro_usd)

        was_shadow_before_block = self._shadow_mode
        yield from self._ensure_open_block_capacity(est_micro_usd, include_run_scope=True)

        if self._shadow_mode and (
            loop_detected
            or exceeds_local_headroom
            or (was_shadow_before_block and needs_over_limit_refill)
        ):
            self._shadow_would_deny_steps += 1

        if isinstance(fp, str) and len(fp) > 0:
            self._recent_fingerprints = _append_fingerprint(self._recent_fingerprints, fp)

        return self._register_sub_lease(
            kind="action",
            requested_model=requested_model,
            approved_model=requested_model,
            est_micro_usd=est_micro_usd,
            scoped_hold_micro_usd=est_micro_usd,
            unscoped_hold_micro_usd=0,
            uses_unscoped_capacity=False,
            downgraded=False,
            is_salvage_turn=False,
        )

    def _acquire_llm_sub_lease(
        self,
        request: dict[str, Any],
        allow_inline_salvage: bool,
    ) -> Generator[_IoCmd, Any, _RegisteredSubLease]:
        raw_model = request.get("model")
        requested_model = raw_model if isinstance(raw_model, str) else ""
        if len(requested_model) == 0:
            raise MeterHoldDeniedError(
                "VALIDATION_ERROR",
                400,
                {"error": "VALIDATION_ERROR", "message": "model is required"},
            )

        max_out_raw = (
            request["maxOutputTokens"]
            if "maxOutputTokens" in request
            else request.get("maxTokens", DEFAULT_TRANCHE_MAX_OUTPUT_TOKENS)
        )
        tokens = _SdkTokenCounts(
            input=_finite_non_neg_int(request.get("estimatedInputTokens")) or 0,
            output=_finite_non_neg_int(max_out_raw) or 0,
            cache_read=_finite_non_neg_int(request.get("cacheReadTokens")) or 0,
            cache_write=_finite_non_neg_int(request.get("cacheWriteTokens")) or 0,
            reasoning=_finite_non_neg_int(request.get("reasoningTokens")) or 0,
        )

        primary_est_micro_usd, primary_entry = quote_primary_llm_micro_usd(
            self._rate_card,
            requested_model,
            tokens,
            request.get("estMicroUsd"),
        )
        step_fb = request.get("fallbackModel")
        fallback = resolve_candidate_fallback(
            self._rate_card,
            requested_model,
            step_fb if isinstance(step_fb, str) else None,
            self.config.fallback_model,
            primary_entry,
        )
        fallback_est_micro_usd = (
            None if fallback is None else quote_sdk_model_tokens(tokens, fallback.entry)
        )
        suggested_rescue_model = fallback.model if fallback is not None else None
        primary_hold = max(1, primary_est_micro_usd)

        fp = request.get("stepFingerprint")
        loop_detected = False
        if isinstance(fp, str) and len(fp) > 0:
            repeats = int(request.get("maxIdenticalStepRepeats", 3))
            pattern = _evaluate_tranche_loop(self._recent_fingerprints, fp, repeats)
            if pattern is not None:
                if not self._shadow_mode:
                    loop_err = MeterHoldDeniedError(
                        "LOOP_DETECTED",
                        429,
                        {
                            "error": "LOOP_DETECTED",
                            "pattern": pattern,
                            "tenantId": self.config.tenant_id,
                            "runId": self.config.run_id,
                            "suggestedRescueModel": suggested_rescue_model,
                        },
                    )
                    return (
                        yield from self._route_llm_loop_or_run_cap_denial(
                            request,
                            allow_inline_salvage,
                            requested_model,
                            primary_entry,
                            fallback,
                            tokens,
                            loop_err,
                        )
                    )
                loop_detected = True

        remaining_run_headroom = self._remaining_local_run_headroom()

        if self._shadow_mode:
            needs_over_limit_refill = self._would_exceed_max_refills(primary_hold)
            fb_fits_headroom = (
                fallback is not None
                and fallback_est_micro_usd is not None
                and max(1, fallback_est_micro_usd) <= remaining_run_headroom
            )
            fb_needs_over_limit_refill = (
                fallback is not None
                and fallback_est_micro_usd is not None
                and self._would_exceed_max_refills(max(1, fallback_est_micro_usd))
            )

            yield from self._ensure_open_block_capacity(primary_hold, include_run_scope=True)

            if loop_detected:
                self._shadow_would_deny_steps += 1
            elif primary_hold > remaining_run_headroom:
                if fb_fits_headroom and not fb_needs_over_limit_refill:
                    self._shadow_would_downgrade_steps += 1
                else:
                    self._shadow_would_deny_steps += 1
            elif needs_over_limit_refill:
                self._shadow_would_deny_steps += 1
            elif (
                self._tenant_status == "THROTTLED"
                and fallback is not None
                and fallback_est_micro_usd is not None
            ):
                if not fb_fits_headroom or fb_needs_over_limit_refill:
                    self._shadow_would_deny_steps += 1
                else:
                    self._shadow_would_downgrade_steps += 1

            if isinstance(fp, str) and len(fp) > 0:
                self._recent_fingerprints = _append_fingerprint(self._recent_fingerprints, fp)

            return self._register_sub_lease(
                kind="llm",
                requested_model=requested_model,
                approved_model=requested_model,
                est_micro_usd=primary_est_micro_usd,
                scoped_hold_micro_usd=primary_hold,
                unscoped_hold_micro_usd=0,
                uses_unscoped_capacity=False,
                downgraded=False,
                is_salvage_turn=False,
            )

        approved_model = requested_model
        est_micro_usd = primary_est_micro_usd
        downgraded = False
        tentative_headroom_downgrade = False
        tentative_initial_run_overflow = False

        if (
            self._tenant_status == "THROTTLED"
            and fallback is not None
            and fallback_est_micro_usd is not None
        ):
            approved_model = fallback.model
            est_micro_usd = fallback_est_micro_usd
            downgraded = True
        elif (
            primary_hold > remaining_run_headroom
            and fallback is not None
            and fallback_est_micro_usd is not None
            and max(1, fallback_est_micro_usd) <= remaining_run_headroom
        ):
            approved_model = fallback.model
            est_micro_usd = fallback_est_micro_usd
            downgraded = True
            tentative_headroom_downgrade = True

        effective_hold_micro_usd = max(1, est_micro_usd)
        if effective_hold_micro_usd > remaining_run_headroom:
            if self._has_opened_initial_block:
                run_err = self._run_budget_exceeded_error(
                    effective_hold_micro_usd, suggested_rescue_model
                )
                return (
                    yield from self._route_llm_loop_or_run_cap_denial(
                        request,
                        allow_inline_salvage,
                        requested_model,
                        primary_entry,
                        fallback,
                        tokens,
                        run_err,
                    )
                )
            tentative_initial_run_overflow = True

        try:
            yield from self._ensure_open_block_capacity(
                effective_hold_micro_usd, include_run_scope=True
            )
        except MeterHoldDeniedError as cap_err:
            if cap_err.code == "RUN_BUDGET_EXCEEDED":
                return (
                    yield from self._route_llm_loop_or_run_cap_denial(
                        request,
                        allow_inline_salvage,
                        requested_model,
                        primary_entry,
                        fallback,
                        tokens,
                        _with_suggested_rescue_model(cap_err, suggested_rescue_model),
                    )
                )
            raise

        if self._shadow_mode:
            if tentative_initial_run_overflow:
                self._shadow_would_deny_steps += 1
            elif tentative_headroom_downgrade or (
                self._tenant_status == "THROTTLED"
                and fallback is not None
                and fallback_est_micro_usd is not None
            ):
                self._shadow_would_downgrade_steps += 1
            if downgraded:
                approved_model = requested_model
                est_micro_usd = primary_est_micro_usd
                downgraded = False
                yield from self._ensure_open_block_capacity(primary_hold, include_run_scope=True)
        elif (
            not downgraded
            and self._tenant_status == "THROTTLED"
            and fallback is not None
            and fallback_est_micro_usd is not None
        ):
            # Re-check THROTTLED right after initial/refill block response updates _tenant_status
            effective_fb_hold = max(1, fallback_est_micro_usd)
            if effective_fb_hold > remaining_run_headroom:
                run_err = self._run_budget_exceeded_error(effective_fb_hold, suggested_rescue_model)
                return (
                    yield from self._route_llm_loop_or_run_cap_denial(
                        request,
                        allow_inline_salvage,
                        requested_model,
                        primary_entry,
                        fallback,
                        tokens,
                        run_err,
                    )
                )
            if effective_fb_hold > effective_hold_micro_usd:
                try:
                    yield from self._ensure_open_block_capacity(effective_fb_hold, include_run_scope=True)
                except MeterHoldDeniedError as cap_err:
                    if cap_err.code == "RUN_BUDGET_EXCEEDED":
                        return (
                            yield from self._route_llm_loop_or_run_cap_denial(
                                request,
                                allow_inline_salvage,
                                requested_model,
                                primary_entry,
                                fallback,
                                tokens,
                                _with_suggested_rescue_model(cap_err, suggested_rescue_model),
                            )
                        )
                    raise
            approved_model = fallback.model
            est_micro_usd = fallback_est_micro_usd
            downgraded = True

        if isinstance(fp, str) and len(fp) > 0:
            self._recent_fingerprints = _append_fingerprint(self._recent_fingerprints, fp)

        return self._register_sub_lease(
            kind="llm",
            requested_model=requested_model,
            approved_model=approved_model,
            est_micro_usd=est_micro_usd,
            scoped_hold_micro_usd=max(1, est_micro_usd),
            unscoped_hold_micro_usd=0,
            uses_unscoped_capacity=False,
            downgraded=downgraded,
            is_salvage_turn=False,
        )

    def _route_llm_loop_or_run_cap_denial(
        self,
        request: dict[str, Any],
        allow_inline_salvage: bool,
        requested_model: str,
        primary_entry: dict[str, Any] | None,
        fallback: _ResolvedFallback | None,
        tokens: _SdkTokenCounts,
        denial_error: MeterHoldDeniedError,
    ) -> Generator[_IoCmd, Any, _RegisteredSubLease]:
        if request.get("onLoopOrRunCap") == "salvage-final-answer":
            if allow_inline_salvage:
                if not self._salvage_attempted:
                    return (
                        yield from self._acquire_salvage_sub_lease(
                            request,
                            requested_model,
                            primary_entry,
                            fallback,
                            tokens,
                            denial_error,
                        )
                    )
            else:
                allow = not self._salvage_attempted
                if allow:
                    self._salvage_attempted = True
                step_fb = request.get("fallbackModel")
                entry_fb = primary_entry.get("fallbackModel") if primary_entry is not None else None
                expected_salvage = (
                    (fallback.model if fallback is not None else None)
                    or (step_fb if isinstance(step_fb, str) and step_fb else None)
                    or self.config.fallback_model
                    or (entry_fb if isinstance(entry_fb, str) and entry_fb else None)
                    or requested_model
                )
                self._salvage_nonce += 1
                salvage_idempotency_key = f"mh_salvage_{self._salvage_nonce}_{self.config.run_id}"[:128]
                self._pending_transport_salvages.append(
                    _PendingTransportSalvageTicket(
                        salvage_idempotency_key=salvage_idempotency_key,
                        allow=allow,
                        trigger_error=denial_error,
                        original_requested_model=requested_model,
                        expected_salvage_model=expected_salvage,
                    )
                )
                raise MeterHoldDeniedError(
                    denial_error.code,
                    denial_error.status,
                    {**denial_error.body, "salvageIdempotencyKey": salvage_idempotency_key},
                )
        raise denial_error

    def _acquire_salvage_sub_lease(
        self,
        request: dict[str, Any],
        requested_model: str,
        primary_entry: dict[str, Any] | None,
        fallback: _ResolvedFallback | None,
        tokens: _SdkTokenCounts,
        trigger_error: MeterHoldDeniedError,
    ) -> Generator[_IoCmd, Any, _RegisteredSubLease]:
        self._salvage_attempted = True
        step_fb = request.get("fallbackModel")
        entry_fb = primary_entry.get("fallbackModel") if primary_entry is not None else None
        salvage_model = (
            (fallback.model if fallback is not None else None)
            or (step_fb if isinstance(step_fb, str) and step_fb else None)
            or self.config.fallback_model
            or (entry_fb if isinstance(entry_fb, str) and entry_fb else None)
            or requested_model
        )
        max_out_raw = (
            request["maxOutputTokens"]
            if "maxOutputTokens" in request
            else request.get("maxTokens", 512)
        )
        salvage_max_out = _finite_non_neg_int(max_out_raw)
        salvage_tokens = _SdkTokenCounts(
            input=tokens.input,
            output=min(salvage_max_out if salvage_max_out is not None else 512, 512),
            cache_read=tokens.cache_read,
            cache_write=tokens.cache_write,
            reasoning=min(tokens.reasoning, 512),
        )
        salvage_entry = lookup_sdk_rate(self._rate_card, salvage_model)
        if salvage_entry is not None:
            salvage_est_micro_usd = quote_sdk_model_tokens(salvage_tokens, salvage_entry)
        elif salvage_model == requested_model and _is_finite_number(request.get("estMicroUsd")):
            salvage_est_micro_usd = math.ceil(float(request["estMicroUsd"]))
        else:
            raise trigger_error

        effective_salvage_hold = max(1, salvage_est_micro_usd)
        remaining_run_headroom = self._remaining_local_run_headroom()
        scoped_hold_micro_usd = 0
        unscoped_hold_micro_usd = 0
        uses_unscoped_capacity = False

        def _assign_unscoped_or_mixed() -> Generator[_IoCmd, Any, None]:
            nonlocal scoped_hold_micro_usd, unscoped_hold_micro_usd, uses_unscoped_capacity
            usable_open_scoped = (
                max(0, min(remaining_run_headroom, self._net_open_available(include_run_scope=True)))
                if self._has_unsettled_block(include_run_scope=True)
                else 0
            )
            scoped_hold_micro_usd = min(effective_salvage_hold, usable_open_scoped)
            unscoped_hold_micro_usd = effective_salvage_hold - scoped_hold_micro_usd
            if unscoped_hold_micro_usd > 0:
                uses_unscoped_capacity = True
                yield from self._ensure_open_block_capacity(
                    unscoped_hold_micro_usd,
                    include_run_scope=False,
                )

        try:
            if (
                self._has_unsettled_block(include_run_scope=True)
                and self._net_open_available(include_run_scope=True) >= effective_salvage_hold
                and effective_salvage_hold <= remaining_run_headroom
            ):
                scoped_hold_micro_usd = effective_salvage_hold
                unscoped_hold_micro_usd = 0
                uses_unscoped_capacity = False
            elif (
                trigger_error.code != "RUN_BUDGET_EXCEEDED"
                and effective_salvage_hold <= remaining_run_headroom
            ):
                try:
                    yield from self._ensure_open_block_capacity(
                        effective_salvage_hold,
                        include_run_scope=True,
                    )
                    scoped_hold_micro_usd = effective_salvage_hold
                    unscoped_hold_micro_usd = 0
                    uses_unscoped_capacity = False
                except MeterHoldDeniedError as scoped_err:
                    if (
                        scoped_err.code == "RUN_BUDGET_EXCEEDED"
                        and scoped_err.body.get("reason") != "MAX_REFILLS_EXCEEDED"
                    ):
                        yield from _assign_unscoped_or_mixed()
                    else:
                        raise
            else:
                yield from _assign_unscoped_or_mixed()
        except (MeterHoldDeniedError, MeterHoldUnavailableError):
            raise trigger_error from None

        return self._register_sub_lease(
            kind="llm",
            requested_model=requested_model,
            approved_model=salvage_model,
            est_micro_usd=salvage_est_micro_usd,
            scoped_hold_micro_usd=scoped_hold_micro_usd,
            unscoped_hold_micro_usd=unscoped_hold_micro_usd,
            uses_unscoped_capacity=uses_unscoped_capacity,
            downgraded=True,
            is_salvage_turn=True,
        )

    def _register_sub_lease(
        self,
        *,
        kind: Literal["llm", "action"],
        requested_model: str,
        approved_model: str,
        est_micro_usd: int,
        scoped_hold_micro_usd: int,
        unscoped_hold_micro_usd: int,
        uses_unscoped_capacity: bool,
        downgraded: bool,
        is_salvage_turn: bool,
    ) -> _RegisteredSubLease:
        self._sub_sequence += 1
        sub_id = f"tranche_sub_{self._sub_sequence}"
        expires_at = self._latest_expires_at
        sub = _InFlightSubLease(
            reservation_id=sub_id,
            kind=kind,
            requested_model=requested_model,
            approved_model=approved_model,
            est_micro_usd=est_micro_usd,
            scoped_hold_micro_usd=scoped_hold_micro_usd,
            unscoped_hold_micro_usd=unscoped_hold_micro_usd,
            uses_unscoped_capacity=uses_unscoped_capacity,
            downgraded=downgraded,
            is_salvage_turn=is_salvage_turn,
            expires_at=expires_at,
        )
        self._in_flight_sub_leases[sub_id] = sub
        self._in_flight_steps += 1
        if not uses_unscoped_capacity or scoped_hold_micro_usd > 0:
            self._in_flight_scoped_steps += 1
        if uses_unscoped_capacity:
            self._in_flight_unscoped_steps += 1
        self._in_flight_scoped_reserved_micro_usd += scoped_hold_micro_usd
        self._in_flight_unscoped_reserved_micro_usd += unscoped_hold_micro_usd

        return _RegisteredSubLease(
            reservation_id=sub_id,
            requested_model=requested_model,
            approved_model=approved_model,
            est_micro_usd=est_micro_usd,
            downgraded=downgraded,
            is_salvage_turn=is_salvage_turn,
            expires_at=expires_at,
            tenant_status=self._tenant_status,
            period=self._latest_period,
            shadow_mode=self._shadow_mode,
        )

    def settle_sub_lease(
        self,
        sub_reservation_id: str,
        raw_body: Mapping[str, Any],
    ) -> Generator[_IoCmd, Any, SettlementReceipt]:
        cached = self._completed_sub_receipts.get(sub_reservation_id)
        if cached is not None:
            return cached

        if self._closing:
            raise MeterHoldDeniedError(
                "TRANCHE_CLOSED",
                409,
                {
                    "error": "TRANCHE_CLOSED",
                    "tenantId": self.config.tenant_id,
                    "runId": self.config.run_id,
                    "reservationId": sub_reservation_id,
                },
            )

        sub = self._in_flight_sub_leases.get(sub_reservation_id)
        if sub is None:
            raise MeterHoldDeniedError(
                "RESERVATION_NOT_FOUND",
                404,
                {"error": "RESERVATION_NOT_FOUND", "reservationId": sub_reservation_id},
            )

        body = normalize_wire_dict(raw_body)
        raw_outcome = body.get("outcome")
        outcome = (
            raw_outcome
            if raw_outcome in ("CANCELLED", "FAILED_RETRYABLE")
            else "COMPLETED"
        )

        input_tokens = _finite_non_neg_int(body.get("inputTokens")) or 0
        output_tokens = _finite_non_neg_int(body.get("outputTokens")) or 0
        cache_read_tokens = _finite_non_neg_int(body.get("cacheReadTokens")) or 0
        cache_write_tokens = _finite_non_neg_int(body.get("cacheWriteTokens")) or 0
        reasoning_tokens = _finite_non_neg_int(body.get("reasoningTokens")) or 0

        actual_micro_usd = 0
        if outcome == "COMPLETED":
            explicit_actual = _finite_non_neg_int(body.get("actualMicroUsd"))
            if explicit_actual is not None:
                actual_micro_usd = explicit_actual
            elif sub.kind == "action":
                actual_micro_usd = sub.est_micro_usd
            elif (
                "actualMicroUsd" not in body
                and "inputTokens" not in body
                and "outputTokens" not in body
                and "cacheReadTokens" not in body
                and "cacheWriteTokens" not in body
                and "reasoningTokens" not in body
            ):
                actual_micro_usd = sub.est_micro_usd
            else:
                entry = lookup_sdk_rate(self._rate_card, sub.approved_model)
                if entry is None:
                    raise MeterHoldDeniedError(
                        "UNKNOWN_MODEL",
                        400,
                        {"error": "UNKNOWN_MODEL", "model": sub.approved_model},
                    )
                actual_micro_usd = quote_sdk_model_tokens(
                    _SdkTokenCounts(
                        input=input_tokens,
                        output=output_tokens,
                        cache_read=cache_read_tokens,
                        cache_write=cache_write_tokens,
                        reasoning=reasoning_tokens,
                    ),
                    entry,
                )

        # Release in-flight hold state only after pricing succeeds so UNKNOWN_MODEL leaves the sub-lease open and retryable.
        del self._in_flight_sub_leases[sub_reservation_id]
        self._in_flight_steps = max(0, self._in_flight_steps - 1)
        if not sub.uses_unscoped_capacity or sub.scoped_hold_micro_usd > 0:
            self._in_flight_scoped_steps = max(0, self._in_flight_scoped_steps - 1)
        if sub.uses_unscoped_capacity:
            self._in_flight_unscoped_steps = max(0, self._in_flight_unscoped_steps - 1)
        self._in_flight_scoped_reserved_micro_usd = max(
            0,
            self._in_flight_scoped_reserved_micro_usd - sub.scoped_hold_micro_usd,
        )
        self._in_flight_unscoped_reserved_micro_usd = max(
            0,
            self._in_flight_unscoped_reserved_micro_usd - sub.unscoped_hold_micro_usd,
        )

        if outcome == "COMPLETED":
            self._steps_completed += 1
            if sub.approved_model != sub.requested_model:
                self._downgraded_steps += 1
            if sub.is_salvage_turn or body.get("isSalvageTurn") is True:
                self._salvaged = True
                self._salvage_attempted = True

            existing = self._models.get(sub.approved_model)
            if existing is not None:
                existing["calls"] += 1
                existing["inputTokens"] += input_tokens
                existing["outputTokens"] += output_tokens
                existing["microUsd"] += actual_micro_usd
            else:
                self._models[sub.approved_model] = {
                    "calls": 1,
                    "inputTokens": input_tokens,
                    "outputTokens": output_tokens,
                    "microUsd": actual_micro_usd,
                }

            if not sub.uses_unscoped_capacity:
                self._total_scoped_actual_micro_usd += actual_micro_usd
                self._unallocated_scoped_actual_micro_usd += actual_micro_usd
                self._allocate_pending_actuals_within_reserved(include_run_scope=True)
            elif sub.scoped_hold_micro_usd == 0:
                self._unallocated_unscoped_actual_micro_usd += actual_micro_usd
                self._allocate_pending_actuals_within_reserved(include_run_scope=False)
            else:
                scoped_portion = min(actual_micro_usd, sub.scoped_hold_micro_usd)
                unscoped_portion = actual_micro_usd - scoped_portion
                self._total_scoped_actual_micro_usd += scoped_portion
                self._unallocated_scoped_actual_micro_usd += scoped_portion
                self._allocate_pending_actuals_within_reserved(include_run_scope=True)
                self._unallocated_unscoped_actual_micro_usd += unscoped_portion
                self._allocate_pending_actuals_within_reserved(include_run_scope=False)

        receipt_payload: dict[str, Any] = {
            "reservationId": sub_reservation_id,
            "tenantId": self.config.tenant_id,
            "period": self._latest_period,
            "requestedModel": sub.requested_model,
            "approvedModel": sub.approved_model,
            "actualMicroUsd": actual_micro_usd,
            "settledAt": _iso_from_seconds(self._now_s()),
        }
        if self.config.cost_category is not None:
            receipt_payload["costCategory"] = self.config.cost_category
        sub_receipt = SettlementReceipt(receipt_payload)
        self._completed_sub_receipts[sub_reservation_id] = sub_receipt

        if self._should_trigger_checkpoint():
            try:
                yield from self._flush_eligible_open_blocks()
            except MeterHoldUnavailableError:
                pass

        return sub_receipt

    def _would_exceed_max_refills(self, required_est_micro_usd: int) -> bool:
        effective_required = max(1, required_est_micro_usd)
        net_open_available = self._net_open_available(include_run_scope=True)
        if self._has_unsettled_block(include_run_scope=True) and net_open_available >= effective_required:
            return False
        return (
            self._has_opened_initial_block
            and self._age_replacement_credits == 0
            and self._refills_used >= self._max_refills
        )

    def _ensure_open_block_capacity(
        self,
        required_est_micro_usd: int,
        *,
        include_run_scope: bool,
    ) -> Generator[_IoCmd, Any, None]:
        effective_required = max(1, required_est_micro_usd)
        net_open_available = self._net_open_available(include_run_scope=include_run_scope)
        if (
            self._has_unsettled_block(include_run_scope=include_run_scope)
            and net_open_available >= effective_required
        ):
            return

        needed_delta = max(1, effective_required - net_open_available)
        is_initial_block = not self._has_opened_initial_block
        if (
            not self._shadow_mode
            and not is_initial_block
            and self._age_replacement_credits == 0
            and self._refills_used >= self._max_refills
        ):
            raise MeterHoldDeniedError(
                "RUN_BUDGET_EXCEEDED",
                429,
                {
                    "error": "RUN_BUDGET_EXCEEDED",
                    "reason": "MAX_REFILLS_EXCEEDED",
                    "tenantId": self.config.tenant_id,
                    "runId": self.config.run_id,
                    "maxRefills": self._max_refills,
                    "refillsUsed": self._refills_used,
                },
            )

        block_micro_usd = (
            max(self._tranche_micro_usd, needed_delta) if include_run_scope else needed_delta
        )
        if include_run_scope:
            backend_run_headroom = self._backend_run_headroom()
            if backend_run_headroom < needed_delta:
                if not self._shadow_mode and not is_initial_block:
                    raise self._run_budget_exceeded_error(needed_delta)
            else:
                block_micro_usd = min(block_micro_usd, backend_run_headroom)
            if self.config.root_run_id is not None and self.config.max_root_run_micro_usd is not None:
                backend_root_headroom = self._backend_root_run_headroom()
                if backend_root_headroom < needed_delta:
                    if not self._shadow_mode and not is_initial_block:
                        raise self._root_run_budget_exceeded_error(needed_delta)
                else:
                    block_micro_usd = min(block_micro_usd, int(backend_root_headroom))

        reserve_body: dict[str, Any] = {
            "tenantId": self.config.tenant_id,
            "kind": "action",
            "actionName": "meterhold.tranche",
            "estMicroUsd": block_micro_usd,
            "maxOutputTokens": 0,
            "leaseTtlSeconds": self._lease_ttl_seconds,
        }
        if include_run_scope:
            reserve_body["runId"] = self.config.run_id
            reserve_body["runHardCapMicroUsd"] = self._run_hard_cap
            if self.config.root_run_id is not None and self.config.max_root_run_micro_usd is not None:
                reserve_body["rootRunId"] = self.config.root_run_id
                reserve_body["maxRootRunMicroUsd"] = math.ceil(self.config.max_root_run_micro_usd)
        if self.config.cost_category is not None:
            reserve_body["costCategory"] = self.config.cost_category

        reserved = yield from self._reserve_block_with_shrink(
            reserve_body,
            block_micro_usd,
            needed_delta,
        )

        if is_initial_block:
            self._has_opened_initial_block = True
        elif self._age_replacement_credits > 0:
            self._age_replacement_credits -= 1
        else:
            self._refills_used += 1

        ts = reserved.tenant_status
        if ts is not None:
            self._tenant_status = ts
        if reserved.get("shadowMode") is True or ts == "SHADOW":
            self._shadow_mode = True
        period = str(reserved.get("period", ""))
        if period:
            self._latest_period = period
        self._latest_expires_at = reserved.expires_at

        self._blocks.append(
            _TrancheBlock(
                reservation_id=reserved.reservation_id,
                reserved_micro_usd=reserved.est_micro_usd,
                allocated_actual_micro_usd=0,
                settled=False,
                opened_at_s=self._now_s(),
                includes_run_scope=include_run_scope,
            )
        )
        self._allocate_pending_actuals_within_reserved(include_run_scope=include_run_scope)

    def _reserve_block_with_shrink(
        self,
        body: dict[str, Any],
        block_micro_usd: int,
        step_needed_micro_usd: int,
    ) -> Generator[_IoCmd, Any, ReserveResponse]:
        try:
            resp: ReserveResponse = yield _ReserveCmd(body)
            return resp
        except MeterHoldDeniedError as err:
            if err.status == 429 and err.code == "BUDGET_EXCEEDED":
                remaining = _extract_remaining_tenant_headroom(err.body)
                if (
                    remaining is not None
                    and remaining >= step_needed_micro_usd
                    and remaining < block_micro_usd
                ):
                    shrunk = dict(body)
                    shrunk["estMicroUsd"] = remaining
                    shrunk_resp: ReserveResponse = yield _ReserveCmd(shrunk)
                    return shrunk_resp
            raise

    def _allocate_pending_actuals_within_reserved(self, *, include_run_scope: bool) -> None:
        pending = (
            self._unallocated_scoped_actual_micro_usd
            if include_run_scope
            else self._unallocated_unscoped_actual_micro_usd
        )
        if pending <= 0:
            return
        for block in self._blocks:
            if block.settled or block.includes_run_scope != include_run_scope:
                continue
            capacity = max(0, block.reserved_micro_usd - block.allocated_actual_micro_usd)
            if capacity <= 0:
                continue
            take = min(pending, capacity)
            block.allocated_actual_micro_usd += take
            pending -= take
            if pending <= 0:
                break
        if include_run_scope:
            self._unallocated_scoped_actual_micro_usd = pending
        else:
            self._unallocated_unscoped_actual_micro_usd = pending

    def _assign_remaining_overage_to_final_blocks(self, unsettled: Sequence[_TrancheBlock]) -> None:
        if not unsettled:
            return
        if self._unallocated_scoped_actual_micro_usd > 0:
            target = next(
                (b for b in reversed(unsettled) if b.includes_run_scope),
                unsettled[-1],
            )
            target.allocated_actual_micro_usd += self._unallocated_scoped_actual_micro_usd
            self._unallocated_scoped_actual_micro_usd = 0
        if self._unallocated_unscoped_actual_micro_usd > 0:
            target = next(
                (b for b in reversed(unsettled) if not b.includes_run_scope),
                unsettled[-1],
            )
            target.allocated_actual_micro_usd += self._unallocated_unscoped_actual_micro_usd
            self._unallocated_unscoped_actual_micro_usd = 0

    def _has_unsettled_block(self, *, include_run_scope: bool) -> bool:
        return any(
            not b.settled and b.includes_run_scope == include_run_scope for b in self._blocks
        )

    def _has_aged_open_block(self) -> bool:
        now_s = self._now_s()
        return any(
            not b.settled and (now_s - b.opened_at_s) >= self._age_flush_threshold_s
            for b in self._blocks
        )

    def _unflushed_actual_micro_usd(self) -> int:
        total = self._unallocated_scoped_actual_micro_usd + self._unallocated_unscoped_actual_micro_usd
        for block in self._blocks:
            if not block.settled:
                total += block.allocated_actual_micro_usd
        return total

    def _should_trigger_checkpoint(self) -> bool:
        if self._unflushed_actual_micro_usd() >= self._max_unflushed_micro_usd:
            return True
        return self._has_aged_open_block()

    def _flush_eligible_open_blocks(self) -> Generator[_IoCmd, Any, None]:
        unsettled = [b for b in self._blocks if not b.settled]
        if not unsettled:
            return

        if self._in_flight_steps == 0:
            self._assign_remaining_overage_to_final_blocks(unsettled)
            for block in unsettled:
                yield from self._settle_block(block, None, grant_age_credit=True)
            return

        remaining_scoped_count = 0
        remaining_unscoped_count = 0
        remaining_scoped_unallocated = 0
        remaining_unscoped_unallocated = 0
        for block in unsettled:
            unalloc = max(0, block.reserved_micro_usd - block.allocated_actual_micro_usd)
            if block.includes_run_scope:
                remaining_scoped_count += 1
                remaining_scoped_unallocated += unalloc
            else:
                remaining_unscoped_count += 1
                remaining_unscoped_unallocated += unalloc

        for block in unsettled:
            block_unallocated = max(0, block.reserved_micro_usd - block.allocated_actual_micro_usd)
            if block.includes_run_scope:
                can_settle = (
                    self._in_flight_scoped_steps == 0 or remaining_scoped_count - 1 >= 1
                ) and (
                    remaining_scoped_unallocated
                    - block_unallocated
                    - self._unallocated_scoped_actual_micro_usd
                    >= self._in_flight_scoped_reserved_micro_usd
                )
            else:
                can_settle = (
                    self._in_flight_unscoped_steps == 0 or remaining_unscoped_count - 1 >= 1
                ) and (
                    remaining_unscoped_unallocated
                    - block_unallocated
                    - self._unallocated_unscoped_actual_micro_usd
                    >= self._in_flight_unscoped_reserved_micro_usd
                )
            if not can_settle:
                break
            yield from self._settle_block(block, None, grant_age_credit=True)
            if block.includes_run_scope:
                remaining_scoped_count -= 1
                remaining_scoped_unallocated -= block_unallocated
            else:
                remaining_unscoped_count -= 1
                remaining_unscoped_unallocated -= block_unallocated

    def _settle_block(
        self,
        block: _TrancheBlock,
        receipt_summary: str | None,
        *,
        grant_age_credit: bool,
    ) -> Generator[_IoCmd, Any, SettlementReceipt]:
        aged_with_unspent_headroom = (
            grant_age_credit
            and block.includes_run_scope
            and (self._now_s() - block.opened_at_s) >= self._age_flush_threshold_s
            and block.allocated_actual_micro_usd < block.reserved_micro_usd
        )
        settle_body: dict[str, Any] = {
            "reservationId": block.reservation_id,
            "actualMicroUsd": block.allocated_actual_micro_usd,
            "outcome": "COMPLETED",
        }
        if receipt_summary is not None:
            settle_body["receiptSummary"] = receipt_summary

        receipt: SettlementReceipt = yield _SettleCmd(settle_body)
        block.settled = True
        block.last_receipt = receipt
        if aged_with_unspent_headroom:
            self._age_replacement_credits += 1
        return receipt

    def _net_open_available(self, *, include_run_scope: bool) -> int:
        open_unallocated = 0
        for block in self._blocks:
            if not block.settled and block.includes_run_scope == include_run_scope:
                open_unallocated += max(0, block.reserved_micro_usd - block.allocated_actual_micro_usd)
        unallocated_actual = (
            self._unallocated_scoped_actual_micro_usd
            if include_run_scope
            else self._unallocated_unscoped_actual_micro_usd
        )
        in_flight_reserved = (
            self._in_flight_scoped_reserved_micro_usd
            if include_run_scope
            else self._in_flight_unscoped_reserved_micro_usd
        )
        return open_unallocated - unallocated_actual - in_flight_reserved

    def _remaining_local_run_headroom(self) -> int:
        run_remaining = (
            self._run_hard_cap
            - self._total_scoped_actual_micro_usd
            - self._in_flight_scoped_reserved_micro_usd
        )
        if self.config.max_root_run_micro_usd is not None:
            root_remaining = (
                math.ceil(self.config.max_root_run_micro_usd)
                - self._total_scoped_actual_micro_usd
                - self._in_flight_scoped_reserved_micro_usd
            )
            return max(0, min(run_remaining, root_remaining))
        return max(0, run_remaining)

    def _backend_run_headroom(self) -> int:
        committed_or_reserved = 0
        for block in self._blocks:
            if not block.includes_run_scope:
                continue
            committed_or_reserved += (
                block.allocated_actual_micro_usd if block.settled else block.reserved_micro_usd
            )
        return max(0, self._run_hard_cap - committed_or_reserved)

    def _backend_root_run_headroom(self) -> float:
        if self.config.max_root_run_micro_usd is None:
            return math.inf
        committed_or_reserved = 0
        for block in self._blocks:
            if not block.includes_run_scope:
                continue
            committed_or_reserved += (
                block.allocated_actual_micro_usd if block.settled else block.reserved_micro_usd
            )
        return float(max(0, math.ceil(self.config.max_root_run_micro_usd) - committed_or_reserved))

    def _run_budget_exceeded_error(
        self,
        requested_micro_usd: int,
        suggested_rescue_model: str | None = None,
    ) -> MeterHoldDeniedError:
        return MeterHoldDeniedError(
            "RUN_BUDGET_EXCEEDED",
            429,
            {
                "error": "RUN_BUDGET_EXCEEDED",
                "tenantId": self.config.tenant_id,
                "runId": self.config.run_id,
                "hardCapMicroUsd": self._run_hard_cap,
                "spentMicroUsd": self._total_scoped_actual_micro_usd,
                "reservedMicroUsd": self._in_flight_scoped_reserved_micro_usd,
                "requestedMicroUsd": requested_micro_usd,
                "suggestedRescueModel": suggested_rescue_model,
            },
        )

    def _root_run_budget_exceeded_error(
        self,
        requested_micro_usd: int,
        suggested_rescue_model: str | None = None,
    ) -> MeterHoldDeniedError:
        return MeterHoldDeniedError(
            "RUN_BUDGET_EXCEEDED",
            429,
            {
                "error": "RUN_BUDGET_EXCEEDED",
                "tenantId": self.config.tenant_id,
                "runId": self.config.run_id,
                "rootRunId": self.config.root_run_id,
                "scope": "root_run",
                "hardCapMicroUsd": (
                    math.ceil(self.config.max_root_run_micro_usd)
                    if self.config.max_root_run_micro_usd is not None
                    else 0
                ),
                "spentMicroUsd": self._total_scoped_actual_micro_usd,
                "reservedMicroUsd": self._in_flight_scoped_reserved_micro_usd,
                "requestedMicroUsd": requested_micro_usd,
                "suggestedRescueModel": suggested_rescue_model,
            },
        )
