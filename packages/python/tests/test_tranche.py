"""Unit tests for sync RunTranche and async AsyncRunTranche (meterhold.tranche)."""

from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import math
import threading
import unittest
from typing import Any

from meterhold import (
    DEFAULT_RATE_CARD,
    AsyncMeterHoldClient,
    AsyncRunTranche,
    MeterHoldClient,
    MeterHoldConfigError,
    MeterHoldDeniedError,
    MeterHoldUnavailableError,
    RunTranche,
    TrancheConfig,
    hash_step,
)
from meterhold._tranche_core import lookup_sdk_rate, merge_sdk_rate_cards
from meterhold.tranche import serialize_tranche_summary


def _ceil_micro_usd(tokens: int, rate_per_1m: int) -> int:
    if tokens <= 0 or rate_per_1m <= 0:
        return 0
    return (math.ceil(tokens) * rate_per_1m + 999_999) // 1_000_000


def _quote_from_default_card(
    model: str,
    *,
    input_tokens: int = 0,
    output_tokens: int = 0,
    cache_read_tokens: int = 0,
    cache_write_tokens: int = 0,
    reasoning_tokens: int = 0,
) -> int:
    lookup_key = model
    for prefix in ("us.", "eu.", "apac.", "global."):
        if lookup_key.startswith(prefix):
            lookup_key = lookup_key[len(prefix) :]
            break
    entry = DEFAULT_RATE_CARD[lookup_key]
    in_rate = int(entry["inputMicroUsdPer1M"])  # type: ignore[arg-type]
    out_rate = int(entry["outputMicroUsdPer1M"])  # type: ignore[arg-type]
    cr_rate = int(entry["cacheReadMicroUsdPer1M"])  # type: ignore[arg-type]
    cw_rate = int(entry["cacheWriteMicroUsdPer1M"])  # type: ignore[arg-type]
    rs_rate = int(entry["reasoningMicroUsdPer1M"])  # type: ignore[arg-type]
    threshold = entry.get("longContextThresholdTokens")
    total_ctx = input_tokens + cache_read_tokens + cache_write_tokens
    if isinstance(threshold, int) and total_ctx > threshold:
        in_bps = entry.get("longContextInputMultiplierBps")
        out_bps = entry.get("longContextOutputMultiplierBps")
        if isinstance(in_bps, int) and in_bps != 10_000:
            in_rate = (in_rate * in_bps + 9_999) // 10_000
            cr_rate = (cr_rate * in_bps + 9_999) // 10_000
            cw_rate = (cw_rate * in_bps + 9_999) // 10_000
        if isinstance(out_bps, int) and out_bps != 10_000:
            out_rate = (out_rate * out_bps + 9_999) // 10_000
            rs_rate = (rs_rate * out_bps + 9_999) // 10_000
    return (
        _ceil_micro_usd(input_tokens, in_rate)
        + _ceil_micro_usd(output_tokens, out_rate)
        + _ceil_micro_usd(cache_read_tokens, cr_rate)
        + _ceil_micro_usd(cache_write_tokens, cw_rate)
        + _ceil_micro_usd(reasoning_tokens, rs_rate)
    )


class FakeLedgerBackend:
    """Thread-safe in-memory MeterHold /v1/reserve & /v1/settle ledger for tranche testing."""

    def __init__(
        self,
        *,
        hard_cap_micro_usd: int = 5_000_000,
        tenant_status: str = "ACTIVE",
        shadow_mode: bool = False,
        fail_settle_attempt: int | None = None,
    ) -> None:
        self._lock = threading.Lock()
        self.hard_cap_micro_usd = hard_cap_micro_usd
        self.tenant_status = tenant_status
        self.shadow_mode = shadow_mode or tenant_status == "SHADOW"
        self.fail_settle_attempt = fail_settle_attempt
        self.reserves: list[dict[str, Any]] = []
        self.settles: list[dict[str, Any]] = []
        self._seq = 0
        self._settle_attempt = 0
        self.tenant_spent: dict[str, int] = {}
        self.tenant_reserved: dict[str, int] = {}
        self.tenant_cogs_spent: dict[str, int] = {}
        self.run_spent: dict[tuple[str, str], int] = {}
        self.run_reserved: dict[tuple[str, str], int] = {}
        self._reservations: dict[str, dict[str, Any]] = {}

    def set_run_spent(self, tenant_id: str, run_id: str, spent_micro_usd: int) -> None:
        with self._lock:
            self.run_spent[(tenant_id, run_id)] = spent_micro_usd

    def reserve(self, body: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self.reserves.append(json.loads(json.dumps(body)))
            tenant_id = str(body["tenantId"])
            kind = body.get("kind", "llm")
            if kind == "action":
                est = int(body["estMicroUsd"])
                requested_model = str(body.get("model") or f"action:{body.get('actionName', 'unknown')}")
            else:
                requested_model = str(body["model"])
                if "estMicroUsd" in body:
                    est = int(body["estMicroUsd"])
                else:
                    est = _quote_from_default_card(
                        requested_model,
                        input_tokens=int(body.get("estimatedInputTokens", 0)),
                        output_tokens=int(body.get("maxOutputTokens", body.get("maxTokens", 4096))),
                        cache_read_tokens=int(body.get("cacheReadTokens", 0)),
                        cache_write_tokens=int(body.get("cacheWriteTokens", 0)),
                        reasoning_tokens=int(body.get("reasoningTokens", 0)),
                    )

            run_id = body.get("runId")
            run_cap = body.get("runHardCapMicroUsd")
            if not self.shadow_mode and isinstance(run_id, str) and isinstance(run_cap, int):
                r_key = (tenant_id, run_id)
                r_used = self.run_spent.get(r_key, 0) + self.run_reserved.get(r_key, 0)
                if r_used + est > run_cap:
                    return {
                        "ok": False,
                        "code": "RUN_BUDGET_EXCEEDED",
                        "status": 429,
                        "body": {
                            "error": "RUN_BUDGET_EXCEEDED",
                            "tenantId": tenant_id,
                            "runId": run_id,
                            "hardCapMicroUsd": run_cap,
                            "spentMicroUsd": self.run_spent.get(r_key, 0),
                            "reservedMicroUsd": self.run_reserved.get(r_key, 0),
                            "requestedMicroUsd": est,
                        },
                    }

            root_id = body.get("rootRunId")
            root_cap = body.get("maxRootRunMicroUsd")
            if not self.shadow_mode and isinstance(root_id, str) and isinstance(root_cap, int):
                rt_key = (tenant_id, root_id)
                rt_used = self.run_spent.get(rt_key, 0) + self.run_reserved.get(rt_key, 0)
                if rt_used + est > root_cap:
                    return {
                        "ok": False,
                        "code": "RUN_BUDGET_EXCEEDED",
                        "status": 429,
                        "body": {
                            "error": "RUN_BUDGET_EXCEEDED",
                            "tenantId": tenant_id,
                            "runId": run_id,
                            "rootRunId": root_id,
                            "scope": "root_run",
                            "hardCapMicroUsd": root_cap,
                            "spentMicroUsd": self.run_spent.get(rt_key, 0),
                            "reservedMicroUsd": self.run_reserved.get(rt_key, 0),
                            "requestedMicroUsd": est,
                        },
                    }

            t_spent = self.tenant_spent.get(tenant_id, 0)
            t_res = self.tenant_reserved.get(tenant_id, 0)
            remaining = self.hard_cap_micro_usd - t_spent - t_res
            if not self.shadow_mode and est > remaining:
                return {
                    "ok": False,
                    "code": "BUDGET_EXCEEDED",
                    "status": 429,
                    "body": {
                        "error": "BUDGET_EXCEEDED",
                        "tenantId": tenant_id,
                        "hardCapMicroUsd": self.hard_cap_micro_usd,
                        "spentMicroUsd": t_spent,
                        "reservedMicroUsd": t_res,
                        "remainingMicroUsd": max(0, remaining),
                        "requestedMicroUsd": est,
                    },
                }

            self._seq += 1
            res_id = f"res_blk_{self._seq}"
            self.tenant_reserved[tenant_id] = t_res + est
            if isinstance(run_id, str):
                self.run_reserved[(tenant_id, run_id)] = self.run_reserved.get((tenant_id, run_id), 0) + est
            if isinstance(root_id, str) and root_id != run_id:
                self.run_reserved[(tenant_id, root_id)] = self.run_reserved.get((tenant_id, root_id), 0) + est

            self._reservations[res_id] = {
                "tenantId": tenant_id,
                "estMicroUsd": est,
                "requestedModel": requested_model,
                "approvedModel": requested_model,
                "runId": run_id if isinstance(run_id, str) else None,
                "rootRunId": root_id if isinstance(root_id, str) else None,
                "costCategory": body.get("costCategory"),
                "settled": False,
                "receipt": None,
            }
            val_payload: dict[str, Any] = {
                "reservationId": res_id,
                "tenantId": tenant_id,
                "period": "2026-12",
                "requestedModel": requested_model,
                "approvedModel": requested_model,
                "estMicroUsd": est,
                "downgraded": False,
                "tenantStatus": self.tenant_status,
                "expiresAt": "2026-12-22T15:05:00.000Z",
                "idempotent": False,
            }
            if self.shadow_mode:
                val_payload["shadowMode"] = True
            return {"ok": True, "value": val_payload}

    def settle(self, body: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            self._settle_attempt += 1
            self.settles.append(json.loads(json.dumps(body)))
            if self.fail_settle_attempt is not None and self._settle_attempt == self.fail_settle_attempt:
                return {
                    "ok": False,
                    "code": "UNAVAILABLE",
                    "status": 503,
                    "body": {"error": "UNAVAILABLE", "transient": True},
                }

            res_id = str(body["reservationId"])
            rec = self._reservations.get(res_id)
            if rec is None:
                return {
                    "ok": False,
                    "code": "RESERVATION_NOT_FOUND",
                    "status": 404,
                    "body": {"error": "RESERVATION_NOT_FOUND", "reservationId": res_id},
                }
            if rec["settled"]:
                return {"ok": True, "value": rec["receipt"]}

            outcome = body.get("outcome", "COMPLETED")
            actual = 0 if outcome in ("CANCELLED", "FAILED_RETRYABLE") else int(body.get("actualMicroUsd", 0))
            tenant_id = rec["tenantId"]
            est = rec["estMicroUsd"]

            self.tenant_reserved[tenant_id] = max(0, self.tenant_reserved.get(tenant_id, 0) - est)
            self.tenant_spent[tenant_id] = self.tenant_spent.get(tenant_id, 0) + actual
            if rec["costCategory"] == "COGS":
                self.tenant_cogs_spent[tenant_id] = self.tenant_cogs_spent.get(tenant_id, 0) + actual

            run_id = rec["runId"]
            if run_id is not None:
                self.run_reserved[(tenant_id, run_id)] = max(
                    0, self.run_reserved.get((tenant_id, run_id), 0) - est
                )
                self.run_spent[(tenant_id, run_id)] = self.run_spent.get((tenant_id, run_id), 0) + actual

            root_id = rec["rootRunId"]
            if root_id is not None and root_id != run_id:
                self.run_reserved[(tenant_id, root_id)] = max(
                    0, self.run_reserved.get((tenant_id, root_id), 0) - est
                )
                self.run_spent[(tenant_id, root_id)] = self.run_spent.get((tenant_id, root_id), 0) + actual

            receipt: dict[str, Any] = {
                "reservationId": res_id,
                "tenantId": tenant_id,
                "period": "2026-12",
                "requestedModel": rec["requestedModel"],
                "approvedModel": rec["approvedModel"],
                "actualMicroUsd": actual,
                "settledAt": "2026-12-22T15:01:00.000Z",
            }
            if rec["costCategory"] is not None:
                receipt["costCategory"] = rec["costCategory"]
            rec["settled"] = True
            rec["receipt"] = receipt
            return {"ok": True, "value": receipt}

    def async_transport(self) -> Any:
        backend = self

        class _AsyncTransport:
            async def reserve(self, body: dict[str, Any]) -> dict[str, Any]:
                await asyncio.sleep(0)
                return backend.reserve(body)

            async def settle(self, body: dict[str, Any]) -> dict[str, Any]:
                await asyncio.sleep(0)
                return backend.settle(body)

        return _AsyncTransport()


class TestRunTrancheSync(unittest.TestCase):
    def test_lookup_sdk_rate_normalizes_bedrock_and_date_suffixes_and_respects_overrides(
        self,
    ) -> None:
        for model in (
            "gpt-4o",
            "gpt-4o-mini",
            "gpt-4.1",
            "gpt-4.1-mini",
            "o3-mini",
            "o4-mini",
            "claude-3-7-sonnet",
            "anthropic.claude-3-7-sonnet",
            "gemini-2.5-pro",
            "gemini-2.5-flash",
            "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
            "eu.anthropic.claude-3-7-sonnet-20250219-v1:0",
            "us.amazon.nova-pro-v1:0",
            "gpt-4o-2024-11-20",
            "gpt-4.1-2025-04-14",
            "claude-sonnet-4-5-20250929",
            "claude-3-7-sonnet-20250219",
        ):
            self.assertIsNotNone(lookup_sdk_rate(DEFAULT_RATE_CARD, model), f"expected match for {model}")

        self.assertEqual(
            lookup_sdk_rate(DEFAULT_RATE_CARD, "us.anthropic.claude-sonnet-4-5-20250929-v1:0"),
            DEFAULT_RATE_CARD["anthropic.claude-sonnet-4-5"],
        )
        self.assertEqual(
            lookup_sdk_rate(DEFAULT_RATE_CARD, "gpt-4o-2024-11-20"),
            DEFAULT_RATE_CARD["gpt-4o"],
        )
        self.assertEqual(
            lookup_sdk_rate(DEFAULT_RATE_CARD, "claude-3-7-sonnet-20250219"),
            DEFAULT_RATE_CARD["claude-3-7-sonnet"],
        )

        custom_entry = {
            **DEFAULT_RATE_CARD["claude-sonnet-4-5"],
            "inputMicroUsdPer1M": 9_999_999,
        }
        custom_versioned = {
            **DEFAULT_RATE_CARD["anthropic.claude-sonnet-4-5"],
            "inputMicroUsdPer1M": 7_777_777,
        }
        merged = merge_sdk_rate_cards(
            {
                "claude-sonnet-4-5-20250929": custom_entry,
                "anthropic.claude-sonnet-4-5-20250929-v1:0": custom_versioned,
            }
        )
        self.assertEqual(lookup_sdk_rate(merged, "claude-sonnet-4-5-20250929"), custom_entry)
        self.assertEqual(
            lookup_sdk_rate(merged, "us.anthropic.claude-sonnet-4-5-20250929-v1:0"),
            custom_versioned,
        )
        self.assertEqual(
            lookup_sdk_rate(merged, "eu.anthropic.claude-sonnet-4-5-20250929-v2:0"),
            DEFAULT_RATE_CARD["anthropic.claude-sonnet-4-5"],
        )
        self.assertIsNone(lookup_sdk_rate(merged, "us.unknown.model-20260101-v1:0"))
        for forbidden in ("constructor", "__proto__", "prototype", "us.constructor-20260101-v1:0"):
            self.assertIsNone(lookup_sdk_rate(merged, forbidden))

    def test_five_heterogeneous_steps_collapse_into_one_reserve_and_one_settle(self) -> None:
        backend = FakeLedgerBackend()
        client = MeterHoldClient(transport=backend)

        tranche = client.open_tranche(
            TrancheConfig(
                tenant_id="acme",
                run_id="run-5step",
                run_hard_cap_micro_usd=600_000,
                root_run_id="root-5step",
                max_root_run_micro_usd=1_000_000,
                cost_category="COGS",
            )
        )
        self.assertIsInstance(tranche, RunTranche)

        # Step 1: gpt-5.2
        s1 = tranche.with_step(
            {"model": "gpt-5.2", "estimated_input_tokens": 2_000, "max_output_tokens": 400},
            lambda view: (
                self.assertEqual(view.approved_model, "gpt-5.2")
                or self.assertFalse(view.downgraded)
                or {"output": "plan", "input_tokens": 1_500, "output_tokens": 300}
            ),
        )
        self.assertEqual(s1.output, "plan")

        # Step 2: regional Bedrock prefix stripping (us.anthropic.claude-sonnet-4-5)
        s2 = tranche.with_step(
            {
                "model": "us.anthropic.claude-sonnet-4-5",
                "estimated_input_tokens": 1_500,
                "max_output_tokens": 300,
            },
            lambda view: (
                self.assertEqual(view.approved_model, "us.anthropic.claude-sonnet-4-5")
                or {"output": "draft", "input_tokens": 1_000, "output_tokens": 200}
            ),
        )
        self.assertEqual(s2.output, "draft")

        # Step 3a: failed tool action releases hold with 0 charge
        def _failing_tool() -> None:
            raise RuntimeError("transient tool failure")

        with self.assertRaisesRegex(RuntimeError, "transient tool failure"):
            tranche.hold_action(
                {"action": "exa.search", "est_micro_usd": 50_000, "retryable_on_throw": True},
                _failing_tool,
            )

        # Step 3b: succeeded tool action
        s3 = tranche.hold_action(
            {"action": "exa.search", "est_micro_usd": 8_000, "actual_micro_usd": 5_000},
            lambda: {"hits": 3},
        )
        self.assertEqual(s3.decision, "HELD")
        self.assertEqual(s3.value, {"hits": 3})
        self.assertEqual(s3.charged_micro_usd, 5_000)

        # Step 4: >200K cached long-context turn on gemini-3-pro
        s4 = tranche.with_step(
            {
                "model": "gemini-3-pro",
                "estimated_input_tokens": 6_000,
                "cache_read_tokens": 200_000,
                "cache_write_tokens": 4_000,
                "max_output_tokens": 600,
                "reasoning_tokens": 200,
            },
            lambda _view: {
                "output": "long-synthesis",
                "input_tokens": 5_000,
                "cache_read_tokens": 200_000,
                "cache_write_tokens": 4_000,
                "output_tokens": 500,
                "reasoning_tokens": 100,
            },
        )
        self.assertEqual(s4.output, "long-synthesis")

        # Step 5: gemini-3-flash via `with tranche.cap(...)`
        with tranche.cap(
            model="gemini-3-flash",
            estimated_input_tokens=5_000,
            max_output_tokens=1_000,
        ) as view:
            view.record_usage(input_tokens=4_000, output_tokens=500)

        receipts = tranche.close()
        self.assertEqual(len(receipts), 1)
        self.assertEqual(len(backend.reserves), 1)
        self.assertEqual(len(backend.settles), 1)

        self.assertEqual(
            backend.reserves[0],
            {
                "tenantId": "acme",
                "kind": "action",
                "actionName": "meterhold.tranche",
                "estMicroUsd": 250_000,
                "maxOutputTokens": 0,
                "runId": "run-5step",
                "runHardCapMicroUsd": 600_000,
                "rootRunId": "root-5step",
                "maxRootRunMicroUsd": 1_000_000,
                "costCategory": "COGS",
                "leaseTtlSeconds": 300,
            },
        )

        expected_s1 = _quote_from_default_card("gpt-5.2", input_tokens=1_500, output_tokens=300)
        expected_s2 = _quote_from_default_card(
            "us.anthropic.claude-sonnet-4-5", input_tokens=1_000, output_tokens=200
        )
        expected_s3 = 5_000
        expected_s4 = _quote_from_default_card(
            "gemini-3-pro",
            input_tokens=5_000,
            cache_read_tokens=200_000,
            cache_write_tokens=4_000,
            output_tokens=500,
            reasoning_tokens=100,
        )
        expected_s5 = _quote_from_default_card("gemini-3-flash", input_tokens=4_000, output_tokens=500)
        expected_total = expected_s1 + expected_s2 + expected_s3 + expected_s4 + expected_s5

        self.assertEqual(receipts[0].actual_micro_usd, expected_total)
        raw_summary = backend.settles[0]["receiptSummary"]
        self.assertIsInstance(raw_summary, str)
        self.assertLessEqual(len(raw_summary.encode("utf-8")), 4_096)

        summary = json.loads(raw_summary)
        self.assertEqual(
            summary,
            {
                "kind": "meterhold.tranche.v1",
                "stepsCompleted": 5,
                "downgradedSteps": 0,
                "salvaged": False,
                "models": {
                    "gpt-5.2": {
                        "calls": 1,
                        "inputTokens": 1_500,
                        "outputTokens": 300,
                        "microUsd": expected_s1,
                    },
                    "us.anthropic.claude-sonnet-4-5": {
                        "calls": 1,
                        "inputTokens": 1_000,
                        "outputTokens": 200,
                        "microUsd": expected_s2,
                    },
                    "action:exa.search": {
                        "calls": 1,
                        "inputTokens": 0,
                        "outputTokens": 0,
                        "microUsd": expected_s3,
                    },
                    "gemini-3-pro": {
                        "calls": 1,
                        "inputTokens": 5_000,
                        "outputTokens": 500,
                        "microUsd": expected_s4,
                    },
                    "gemini-3-flash": {
                        "calls": 1,
                        "inputTokens": 4_000,
                        "outputTokens": 500,
                        "microUsd": expected_s5,
                    },
                },
            },
        )
        self.assertEqual(backend.tenant_reserved["acme"], 0)
        self.assertEqual(backend.tenant_spent["acme"], expected_total)
        self.assertEqual(backend.tenant_cogs_spent["acme"], expected_total)

        # Subsequent steps on a closed tranche fail with 409 TRANCHE_CLOSED
        with self.assertRaises(MeterHoldDeniedError) as closed_ctx:
            tranche.with_step({"model": "gpt-5.2", "max_output_tokens": 64}, lambda _v: {"output": "x"})
        self.assertEqual(closed_ctx.exception.code, "TRANCHE_CLOSED")
        self.assertEqual(closed_ctx.exception.status, 409)

    def test_validation_unknown_model_fail_closed_and_no_hold_leak_on_settle_unknown_model(self) -> None:
        backend = FakeLedgerBackend()
        client = MeterHoldClient(
            transport=backend,
            rate_card={
                "client-custom": {
                    "inputMicroUsdPer1M": 1_000_000,
                    "outputMicroUsdPer1M": 2_000_000,
                    "cacheReadMicroUsdPer1M": 0,
                    "cacheWriteMicroUsdPer1M": 0,
                    "reasoningMicroUsdPer1M": 0,
                }
            },
        )

        # Invalid lease_ttl_seconds (< 60 or > 900)
        with self.assertRaises(MeterHoldDeniedError) as ttl_err:
            client.open_tranche(
                tenant_id="acme",
                run_id="r-bad",
                run_hard_cap_micro_usd=100_000,
                lease_ttl_seconds=30,
            )
        self.assertEqual(ttl_err.exception.code, "VALIDATION_ERROR")

        # Paired root_run_id / max_root_run_micro_usd enforcement
        with self.assertRaises(MeterHoldDeniedError) as root_err:
            client.open_tranche(
                tenant_id="acme",
                run_id="r-bad",
                run_hard_cap_micro_usd=100_000,
                root_run_id="root-only",
            )
        self.assertEqual(root_err.exception.code, "VALIDATION_ERROR")

        with client.tranche(
            tenant_id="acme",
            run_id="r-custom",
            run_hard_cap_micro_usd=100_000,
            rate_card={
                "tranche-custom": {
                    "inputMicroUsdPer1M": 500_000,
                    "outputMicroUsdPer1M": 1_000_000,
                    "cacheReadMicroUsdPer1M": 0,
                    "cacheWriteMicroUsdPer1M": 0,
                    "reasoningMicroUsdPer1M": 0,
                }
            },
        ) as tranche:
            # Unknown model without est_micro_usd fails closed BEFORE hitting backend
            with self.assertRaises(MeterHoldDeniedError) as unk_err:
                tranche.with_step({"model": "mystery-99b", "max_output_tokens": 100}, lambda _v: {"output": "x"})
            self.assertEqual(unk_err.exception.code, "UNKNOWN_MODEL")
            self.assertEqual(unk_err.exception.status, 400)
            self.assertEqual(len(backend.reserves), 0)

            # Unknown model WITH est_micro_usd reserves; token-only settle raises 400 UNKNOWN_MODEL
            # WITHOUT releasing the sub-lease so close() raises TRANCHE_BUSY and retrying with actualMicroUsd succeeds!
            transport_client = MeterHoldClient(transport=tranche.as_transport())
            reserved_unk = transport_client.reserve(
                tenant_id="acme",
                model="mystery-99b",
                est_micro_usd=90_000,
                max_output_tokens=100,
            )
            with self.assertRaises(MeterHoldDeniedError) as settle_unk:
                transport_client.settle(
                    reservation_id=reserved_unk.reservation_id,
                    outcome="COMPLETED",
                    input_tokens=100,
                    output_tokens=50,
                )
            self.assertEqual(settle_unk.exception.code, "UNKNOWN_MODEL")
            self.assertEqual(settle_unk.exception.status, 400)

            # Sub-lease remains open -> close() MUST fail with 409 TRANCHE_BUSY without settling block
            with self.assertRaises(MeterHoldDeniedError) as busy_err:
                tranche.close()
            self.assertEqual(busy_err.exception.code, "TRANCHE_BUSY")
            self.assertEqual(busy_err.exception.status, 409)
            self.assertEqual(busy_err.exception.body.get("inFlightSteps"), 1)
            self.assertEqual(len(backend.settles), 0)

            # Retrying settle with explicit actual_micro_usd succeeds and records the spend!
            unk_receipt = transport_client.settle(
                reservation_id=reserved_unk.reservation_id,
                outcome="COMPLETED",
                actual_micro_usd=4_000,
            )
            self.assertEqual(unk_receipt.actual_micro_usd, 4_000)

            res = tranche.with_step(
                {"model": "client-custom", "est_micro_usd": 80_000},
                lambda _v: {"output": "ok", "input_tokens": 1_000, "output_tokens": 500},
            )
            self.assertEqual(res.output, "ok")

            res2 = tranche.with_step(
                {"model": "tranche-custom", "estimated_input_tokens": 1_000, "max_output_tokens": 500},
                lambda _v: {"output": "ok2", "input_tokens": 1_000, "output_tokens": 500},
            )
            self.assertEqual(res2.output, "ok2")

        self.assertEqual(len(tranche.receipts), 1)
        self.assertEqual(tranche.receipts[0].actual_micro_usd, 7_000)

    def test_budget_exceeded_block_shrink_retry_and_throttled_or_tight_cap_downgrade(self) -> None:
        # Tenant has only 80_000 micro-USD left (< default 250_000 tranche block), and status is THROTTLED
        backend = FakeLedgerBackend(hard_cap_micro_usd=80_000, tenant_status="THROTTLED")
        client = MeterHoldClient(transport=backend)

        with client.tranche(
            tenant_id="acme",
            run_id="r-shrink-throttle",
            run_hard_cap_micro_usd=300_000,
        ) as tranche:
            step1 = tranche.with_step(
                {"model": "gpt-5.2", "estimated_input_tokens": 1_000, "max_output_tokens": 500},
                lambda view: (
                    self.assertEqual(view.approved_model, "gpt-5.2-mini")
                    or self.assertTrue(view.downgraded)
                    or {"output": "downgraded-1", "input_tokens": 1_000, "output_tokens": 200}
                ),
            )
            self.assertEqual(step1.output, "downgraded-1")

            # Terminal fast model and hold_action remain permitted under THROTTLED
            step2 = tranche.with_step(
                {"model": "gpt-5.2-mini", "estimated_input_tokens": 500, "max_output_tokens": 200},
                lambda view: (
                    self.assertEqual(view.approved_model, "gpt-5.2-mini")
                    or self.assertFalse(view.downgraded)
                    or {"output": "fast-ok", "input_tokens": 500, "output_tokens": 100}
                ),
            )
            self.assertEqual(step2.output, "fast-ok")

            act = tranche.hold_action(
                {"action": "tavily.search", "est_micro_usd": 2_000},
                lambda: "results",
            )
            self.assertEqual(act.value, "results")

        # First reserve tried 250_000 -> 429 BUDGET_EXCEEDED -> shrank to 80_000
        self.assertEqual(len(backend.reserves), 2)
        self.assertEqual(backend.reserves[0]["estMicroUsd"], 250_000)
        self.assertEqual(backend.reserves[1]["estMicroUsd"], 80_000)
        summary = json.loads(backend.settles[0]["receiptSummary"])
        self.assertEqual(summary["stepsCompleted"], 3)
        self.assertEqual(summary["downgradedSteps"], 1)

        # Tight local run headroom downgrade (ACTIVE tenant, small run cap where gpt-5.2 exceeds but mini fits)
        tight_backend = FakeLedgerBackend()
        tight_client = MeterHoldClient(transport=tight_backend)
        with tight_client.tranche(
            tenant_id="acme",
            run_id="r-tight",
            run_hard_cap_micro_usd=5_000,  # gpt-5.2 @ 1000 in / 1000 out = 12_500 > 5_000; mini = 750 <= 5_000
        ) as tight_tranche:
            tight_res = tight_tranche.with_step(
                {"model": "gpt-5.2", "estimated_input_tokens": 1_000, "max_output_tokens": 1_000},
                lambda view: (
                    self.assertEqual(view.approved_model, "gpt-5.2-mini")
                    or self.assertTrue(view.downgraded)
                    or {"output": "tight-rescued", "input_tokens": 1_000, "output_tokens": 500}
                ),
            )
            self.assertEqual(tight_res.output, "tight-rescued")

    def test_checkpoint_threshold_and_age_flush_exemption_from_max_refills(self) -> None:
        backend = FakeLedgerBackend()
        client = MeterHoldClient(transport=backend)
        now_s = [1_700_000_000.0]

        # max_refills=0, lease_ttl_seconds=100 (0.6 * 100 = 60s age threshold)
        tranche = client.open_tranche(
            tenant_id="acme",
            run_id="r-age",
            run_hard_cap_micro_usd=200_000,
            tranche_micro_usd=50_000,
            max_refills=0,
            lease_ttl_seconds=100,
            clock=lambda: now_s[0],
        )

        # Step 1 opens initial block at t=0
        tranche.with_step(
            {"model": "gpt-5.2-mini", "estimated_input_tokens": 1_000, "max_output_tokens": 500},
            lambda _v: {"output": "s1", "input_tokens": 1_000, "output_tokens": 500},
        )
        self.assertEqual(len(backend.reserves), 1)
        self.assertEqual(len(backend.settles), 0)

        # Advance clock by 61s (>= 60s threshold): next step flushes aged block with unspent headroom,
        # earns an age-replacement credit, and opens replacement block despite max_refills=0!
        now_s[0] += 61.0
        tranche.with_step(
            {"model": "gpt-5.2-mini", "estimated_input_tokens": 1_000, "max_output_tokens": 500},
            lambda _v: {"output": "s2", "input_tokens": 1_000, "output_tokens": 500},
        )
        self.assertEqual(len(backend.settles), 1)
        self.assertNotIn("receiptSummary", backend.settles[0])
        self.assertEqual(len(backend.reserves), 2)

        # Now exhaust open block WITHOUT aging: refill attempt hits MAX_REFILLS_EXCEEDED
        with self.assertRaises(MeterHoldDeniedError) as refill_err:
            tranche.with_step(
                {"model": "gpt-5.2", "est_micro_usd": 60_000, "max_output_tokens": 100},
                lambda _v: {"output": "s3"},
            )
        self.assertEqual(refill_err.exception.code, "RUN_BUDGET_EXCEEDED")
        self.assertEqual(refill_err.exception.body.get("reason"), "MAX_REFILLS_EXCEEDED")
        self.assertEqual(refill_err.exception.body.get("suggestedRescueModel"), "gpt-5.2-mini")

        receipts = tranche.close()
        self.assertEqual(len(receipts), 2)
        self.assertIn("receiptSummary", backend.settles[-1])

    def test_loop_window_across_checkpoints_salvage_unscoped_partition_and_as_transport(self) -> None:
        backend = FakeLedgerBackend()
        client = MeterHoldClient(transport=backend)
        fp_a = hash_step(tool_name="search", canonical_args={"q": "same"})

        with client.tranche(
            tenant_id="acme",
            run_id="r-loop-salvage",
            run_hard_cap_micro_usd=500_000,
        ) as tranche:
            tranche.with_step(
                {"model": "gpt-5.2", "step_fingerprint": fp_a, "max_output_tokens": 200},
                lambda _v: {"output": "1", "input_tokens": 200, "output_tokens": 50},
            )
            tranche.checkpoint()  # Flush block 1 mid-run; fingerprint window MUST survive!
            tranche.with_step(
                {"model": "gpt-5.2", "step_fingerprint": fp_a, "max_output_tokens": 200},
                lambda _v: {"output": "2", "input_tokens": 200, "output_tokens": 50},
            )

            # 3rd identical step triggers LOOP_DETECTED -> routed to single salvage turn!
            salvaged = tranche.with_step(
                {
                    "model": "gpt-5.2",
                    "step_fingerprint": fp_a,
                    "max_output_tokens": 2_000,
                    "on_loop_or_run_cap": "salvage-final-answer",
                },
                lambda view: (
                    self.assertTrue(view.is_salvage_turn)
                    or self.assertTrue(view.disable_tools)
                    or self.assertEqual(view.approved_model, "gpt-5.2-mini")
                    or {"output": "salvaged-answer", "input_tokens": 200, "output_tokens": 80}
                ),
            )
            self.assertEqual(salvaged.output, "salvaged-answer")

            # A second salvage attempt in the same tranche is refused and raises LOOP_DETECTED
            with self.assertRaises(MeterHoldDeniedError) as loop_err:
                tranche.with_step(
                    {
                        "model": "gpt-5.2",
                        "step_fingerprint": fp_a,
                        "on_loop_or_run_cap": "salvage-final-answer",
                    },
                    lambda _v: {"output": "never"},
                )
            self.assertEqual(loop_err.exception.code, "LOOP_DETECTED")

        final_summary = json.loads(backend.settles[-1]["receiptSummary"])
        self.assertTrue(final_summary["salvaged"])

        # Shared runId exhausted externally on backend -> opens unscoped salvage block clamped to needed_delta,
        # and verifies `MeterHoldClient(transport=tranche.as_transport())` two-step salvage flow!
        shared_backend = FakeLedgerBackend()
        shared_backend.set_run_spent("acme", "shared-run", 100_000)  # Exhaust 100_000 run cap on backend
        base_client = MeterHoldClient(transport=shared_backend)
        shared_tranche = base_client.open_tranche(
            tenant_id="acme",
            run_id="shared-run",
            run_hard_cap_micro_usd=100_000,
        )
        tranche_client = MeterHoldClient(transport=shared_tranche.as_transport())
        rescued = tranche_client.with_cap(
            {
                "tenant_id": "acme",
                "model": "gpt-5.2",
                "estimated_input_tokens": 1_000,
                "max_output_tokens": 1_000,
                "on_loop_or_run_cap": "salvage-final-answer",
            },
            lambda view: (
                self.assertTrue(view.is_salvage_turn)
                or self.assertEqual(view.approved_model, "gpt-5.2-mini")
                or {"output": "unscoped-salvage", "input_tokens": 1_000, "output_tokens": 200}
            ),
        )
        self.assertEqual(rescued.output, "unscoped-salvage")
        # Reserve 0 failed with 429 RUN_BUDGET_EXCEEDED; Reserve 1 is unscoped (no runId) clamped to salvage delta!
        self.assertEqual(len(shared_backend.reserves), 2)
        self.assertNotIn("runId", shared_backend.reserves[1])
        expected_salvage_est = _quote_from_default_card("gpt-5.2-mini", input_tokens=1_000, output_tokens=512)
        self.assertEqual(shared_backend.reserves[1]["estMicroUsd"], max(1, expected_salvage_est))
        shared_tranche.close()

    def test_transient_close_retry_overage_allocation_and_4096_byte_summary_compaction(self) -> None:
        # Fail settle attempt #2 (during close of 2nd block) with 503 UNAVAILABLE
        backend = FakeLedgerBackend(fail_settle_attempt=2)
        client = MeterHoldClient(transport=backend)

        tranche = client.open_tranche(
            tenant_id="acme",
            run_id="r-retry",
            run_hard_cap_micro_usd=200_000,
            tranche_micro_usd=20_000,
            max_unflushed_micro_usd=100_000,  # Keep both blocks unsettled until close()
        )
        tranche.with_step(
            {"model": "gpt-5.2", "est_micro_usd": 15_000},
            lambda _v: {"output": "a", "actual_micro_usd": 15_000},
        )
        # Step 2 triggers 2nd block reserve and settles with overage (35_000 > remaining 25_000 reserved)
        tranche.with_step(
            {"model": "gpt-5.2", "est_micro_usd": 15_000},
            lambda _v: {"output": "b", "actual_micro_usd": 35_000},
        )
        self.assertEqual(len(backend.reserves), 2)

        # First close() settles block 1, then fails with 503 on block 2
        with self.assertRaises(MeterHoldUnavailableError):
            tranche.close()

        # Retry close(): settles ONLY unsettled block 2 (with overage allocated once!) and returns both receipts
        receipts = tranche.close()
        self.assertEqual(len(receipts), 2)
        self.assertEqual(receipts[0].actual_micro_usd + receipts[1].actual_micro_usd, 50_000)
        self.assertEqual(backend.tenant_spent["acme"], 50_000)

        # Verify serialize_tranche_summary compactor bounds 120 models strictly <= 4,096 UTF-8 bytes
        huge_models = {
            f"provider.custom-fine-tuned-model-identifier-{i:03d}": {
                "calls": i + 1,
                "inputTokens": 10_000 * (i + 1),
                "outputTokens": 2_000 * (i + 1),
                "microUsd": 5_000 * (i + 1),
            }
            for i in range(120)
        }
        huge_models["other"] = {"calls": 1, "inputTokens": 10, "outputTokens": 10, "microUsd": 999_999_999}
        compacted = serialize_tranche_summary(
            {
                "kind": "meterhold.tranche.v1",
                "stepsCompleted": 121,
                "downgradedSteps": 3,
                "salvaged": False,
                "models": huge_models,
            }
        )
        self.assertLessEqual(len(compacted.encode("utf-8")), 4_096)
        parsed_compacted = json.loads(compacted)
        self.assertIn("__other__", parsed_compacted["models"])
        total_micro = sum(m["microUsd"] for m in huge_models.values())
        compacted_micro = sum(m["microUsd"] for m in parsed_compacted["models"].values())
        self.assertEqual(compacted_micro, total_micro)

    def test_multithreaded_single_flight_reserve_releases_lock_during_provider_io(self) -> None:
        backend = FakeLedgerBackend()
        client = MeterHoldClient(transport=backend)
        worker_count = 6
        io_barrier = threading.Barrier(worker_count, timeout=5.0)

        with client.tranche(
            tenant_id="acme",
            run_id="r-threads",
            run_hard_cap_micro_usd=500_000,
        ) as tranche:

            def _worker(idx: int) -> str:
                def _run_llm(_view: Any) -> dict[str, Any]:
                    # If RunTranche held self._lock across fn(view), Barrier(6) would deadlock!
                    io_barrier.wait()
                    return {"output": f"ok-{idx}", "input_tokens": 500, "output_tokens": 100}

                res = tranche.with_step(
                    {"model": "gpt-5.2-mini", "estimated_input_tokens": 500, "max_output_tokens": 200},
                    _run_llm,
                )
                return str(res.output)

            with ThreadPoolExecutor(max_workers=worker_count) as pool:
                outputs = list(pool.map(_worker, range(worker_count)))

        self.assertEqual(outputs, [f"ok-{i}" for i in range(worker_count)])
        self.assertEqual(len(backend.reserves), 1)
        self.assertEqual(len(backend.settles), 1)
        summary = json.loads(backend.settles[0]["receiptSummary"])
        self.assertEqual(summary["stepsCompleted"], worker_count)
        self.assertEqual(summary["models"]["gpt-5.2-mini"]["calls"], worker_count)

    def test_ping_pong_loop_root_cap_salvage_in_flight_checkpoint_and_unwinding_safety(self) -> None:
        # 1. PING_PONG loop (A, B, A, B, A) + max_root_run_micro_usd salvage + min 1 micro-USD salvage hold
        backend = FakeLedgerBackend()
        client = MeterHoldClient(transport=backend)
        fp_a = hash_step("tool_a", {"k": 1})
        fp_b = hash_step("tool_b", {"k": 2})

        with client.tranche(
            tenant_id="acme",
            run_id="r-pingpong",
            run_hard_cap_micro_usd=500_000,
        ) as tranche:
            for fp in (fp_a, fp_b, fp_a, fp_b):
                tranche.with_step(
                    {"model": "gpt-5.2-mini", "step_fingerprint": fp, "max_output_tokens": 50},
                    lambda _v: {"output": "step", "input_tokens": 10, "output_tokens": 10},
                )
            with self.assertRaises(MeterHoldDeniedError) as pp_err:
                tranche.with_step(
                    {"model": "gpt-5.2", "step_fingerprint": fp_a, "max_output_tokens": 50},
                    lambda _v: {"output": "boom"},
                )
            self.assertEqual(pp_err.exception.code, "LOOP_DETECTED")
            self.assertEqual(pp_err.exception.body.get("pattern"), "PING_PONG")
            self.assertEqual(pp_err.exception.body.get("suggestedRescueModel"), "gpt-5.2-mini")

        # 2. Root run cap exceeded routes through salvage-final-answer and enforces min 1 micro-USD hold
        root_backend = FakeLedgerBackend()
        root_backend.set_run_spent("acme", "root-shared", 48_000)  # Only 2_000 left on root-shared (50_000 cap)
        root_client = MeterHoldClient(
            transport=root_backend,
            rate_card={
                "zero-salvage": {
                    "inputMicroUsdPer1M": 0,
                    "outputMicroUsdPer1M": 0,
                    "cacheReadMicroUsdPer1M": 0,
                    "cacheWriteMicroUsdPer1M": 0,
                    "reasoningMicroUsdPer1M": 0,
                }
            },
        )
        now_s = [1_700_000_000.0]
        with root_client.tranche(
            tenant_id="acme",
            run_id="child-run",
            run_hard_cap_micro_usd=100_000,
            root_run_id="root-shared",
            max_root_run_micro_usd=50_000,
            fallback_model="zero-salvage",
            max_refills=0,
            lease_ttl_seconds=100,
            clock=lambda: now_s[0],
        ) as root_tranche:
            rescued = root_tranche.with_step(
                {
                    "model": "gpt-5.2",
                    "estimated_input_tokens": 2_000,
                    "max_output_tokens": 1_000,
                    "on_loop_or_run_cap": "salvage-final-answer",
                },
                lambda view: (
                    self.assertTrue(view.is_salvage_turn)
                    or self.assertEqual(view.approved_model, "zero-salvage")
                    or {"output": "zero-rescued", "input_tokens": 100, "output_tokens": 20}
                ),
            )
            self.assertEqual(rescued.output, "zero-rescued")
            # Unscoped salvage block was clamped to max(1, 0) == 1 micro-USD
            self.assertEqual(root_backend.reserves[-1]["estMicroUsd"], 1)
            self.assertNotIn("runId", root_backend.reserves[-1])

        # 3. In-flight step prevents checkpoint() from prematurely settling the active block
        inflight_backend = FakeLedgerBackend()
        inflight_client = MeterHoldClient(transport=inflight_backend)
        t_inflight = inflight_client.open_tranche(
            tenant_id="acme",
            run_id="r-inflight",
            run_hard_cap_micro_usd=100_000,
            tranche_micro_usd=50_000,
        )
        active_view = t_inflight.open_governed_lease(model="gpt-5.2", est_micro_usd=30_000)
        t_inflight.checkpoint()  # Cannot settle sole open block while active_view holds 30_000!
        self.assertEqual(len(inflight_backend.settles), 0)
        active_view.lease.settle(actual_micro_usd=10_000)
        t_inflight.close()
        self.assertEqual(len(inflight_backend.settles), 1)
        self.assertEqual(inflight_backend.tenant_spent["acme"], 10_000)

        # 4. Unhandled body exception inside `with client.tranche(...)` settles completed steps and is never masked
        unwind_backend = FakeLedgerBackend(fail_settle_attempt=1)
        unwind_client = MeterHoldClient(transport=unwind_backend)
        with self.assertRaisesRegex(ValueError, "caller body crash"):
            with unwind_client.tranche(
                tenant_id="acme",
                run_id="r-unwind",
                run_hard_cap_micro_usd=100_000,
            ) as ut:
                ut.with_step(
                    {"model": "gpt-5.2-mini", "max_output_tokens": 100},
                    lambda _v: {"output": "done", "actual_micro_usd": 1_234},
                )
                raise ValueError("caller body crash")

    def test_snake_case_custom_rate_card_pricing_long_context_scaling_and_validation(self) -> None:
        backend = FakeLedgerBackend()
        client = MeterHoldClient(
            transport=backend,
            rate_card={
                "custom-snake-long": {
                    "input_micro_usd_per_1m": 2_000_000,
                    "output_micro_usd_per_1m": 8_000_000,
                    "cache_read_micro_usd_per_1m": 200_000,
                    "cache_write_micro_usd_per_1m": 2_500_000,
                    "reasoning_micro_usd_per_1m": 8_000_000,
                    "fallback_model": "custom-snake-mini",
                    "long_context_threshold_tokens": 200_000,
                    "long_context_input_multiplier_bps": 20_000,
                    "long_context_output_multiplier_bps": 15_000,
                },
                "custom-snake-mini": {
                    "input_micro_usd_per_1m": 200_000,
                    "output_micro_usd_per_1m": 800_000,
                    "cache_read_micro_usd_per_1m": 20_000,
                    "cache_write_micro_usd_per_1m": 250_000,
                    "reasoning_micro_usd_per_1m": 800_000,
                },
            },
        )

        with client.tranche(
            tenant_id="acme",
            run_id="r-snake-rate-card",
            run_hard_cap_micro_usd=5_000_000,
        ) as tranche:
            # Standard context (<= 200K): 1_000 in @ $2/1M = 2_000, 500 out @ $8/1M = 4_000 => 6_000 micro-USD
            s1 = tranche.with_step(
                {
                    "model": "custom-snake-long",
                    "estimated_input_tokens": 1_000,
                    "max_output_tokens": 500,
                },
                lambda _v: {"output": "std", "input_tokens": 1_000, "output_tokens": 500},
            )
            self.assertEqual(s1.receipt.actual_micro_usd, 6_000)

            # >200K long context: total input = 10_000 + 200_000 + 2_000 = 212_000 > 200_000
            # Scaled rates: in=4M, cacheRead=400K, cacheWrite=5M, out=12M, reasoning=12M
            # Cost = 40_000 + 80_000 + 10_000 + 12_000 + 6_000 = 148_000 micro-USD
            s2 = tranche.with_step(
                {
                    "model": "custom-snake-long",
                    "estimated_input_tokens": 10_000,
                    "cache_read_tokens": 200_000,
                    "cache_write_tokens": 2_000,
                    "max_output_tokens": 1_000,
                    "reasoning_tokens": 500,
                },
                lambda _v: {
                    "output": "long",
                    "input_tokens": 10_000,
                    "cache_read_tokens": 200_000,
                    "cache_write_tokens": 2_000,
                    "output_tokens": 1_000,
                    "reasoning_tokens": 500,
                },
            )
            self.assertEqual(s2.receipt.actual_micro_usd, 148_000)

        self.assertEqual(backend.tenant_spent["acme"], 154_000)

        # Missing or invalid rate-card fields fail fast with MeterHoldConfigError
        with self.assertRaises(MeterHoldConfigError):
            client.open_tranche(
                tenant_id="acme",
                run_id="r-bad-card",
                run_hard_cap_micro_usd=100_000,
                rate_card={"broken-model": {"input_micro_usd_per_1m": 1_000_000}},
            )
        with self.assertRaises(MeterHoldConfigError):
            client.open_tranche(
                tenant_id="acme",
                run_id="r-neg-card",
                run_hard_cap_micro_usd=100_000,
                rate_card={
                    "neg-model": {
                        "input_micro_usd_per_1m": -100,
                        "output_micro_usd_per_1m": 0,
                        "cache_read_micro_usd_per_1m": 0,
                        "cache_write_micro_usd_per_1m": 0,
                        "reasoning_micro_usd_per_1m": 0,
                    }
                },
            )

    def test_close_during_in_flight_step_raises_tranche_busy_and_subsequent_settle_after_close_raises_closed(
        self,
    ) -> None:
        backend = FakeLedgerBackend()
        client = MeterHoldClient(transport=backend)
        tranche = client.open_tranche(
            tenant_id="acme",
            run_id="r-busy-sync",
            run_hard_cap_micro_usd=50_000,
            tranche_micro_usd=50_000,
            max_unflushed_micro_usd=50_000,
        )

        step_entered = threading.Event()
        release_step = threading.Event()
        step_result: dict[str, Any] = {}

        def _worker() -> None:
            def _fn(_view: Any) -> dict[str, Any]:
                step_entered.set()
                release_step.wait(timeout=5.0)
                return {"output": "sync-real-work", "actual_micro_usd": 7_500}

            step_result["res"] = tranche.with_step(
                {"model": "gpt-5.2", "est_micro_usd": 10_000, "max_output_tokens": 200},
                _fn,
            )

        t = threading.Thread(target=_worker)
        t.start()
        self.assertTrue(step_entered.wait(timeout=5.0))

        # close() while step is in flight MUST raise 409 TRANCHE_BUSY without settling open blocks or marking closing
        with self.assertRaises(MeterHoldDeniedError) as busy_ctx:
            tranche.close()
        self.assertEqual(busy_ctx.exception.code, "TRANCHE_BUSY")
        self.assertEqual(busy_ctx.exception.status, 409)
        self.assertEqual(
            busy_ctx.exception.body,
            {
                "error": "TRANCHE_BUSY",
                "tenantId": "acme",
                "runId": "r-busy-sync",
                "inFlightSteps": 1,
            },
        )
        self.assertEqual(len(backend.settles), 0)

        # Let step finish; close() now succeeds and records real spend
        release_step.set()
        t.join(timeout=5.0)
        self.assertEqual(step_result["res"].output, "sync-real-work")

        receipts = tranche.close()
        self.assertEqual(len(receipts), 1)
        self.assertEqual(receipts[0].actual_micro_usd, 7_500)
        self.assertEqual(backend.tenant_spent["acme"], 7_500)

        # Settling a non-cached reservation after close() raises 409 TRANCHE_CLOSED
        transport_client = MeterHoldClient(transport=tranche.as_transport())
        with self.assertRaises(MeterHoldDeniedError) as closed_settle_ctx:
            transport_client.settle(reservation_id="tranche_sub_999", outcome="COMPLETED", actual_micro_usd=100)
        self.assertEqual(closed_settle_ctx.exception.code, "TRANCHE_CLOSED")
        self.assertEqual(closed_settle_ctx.exception.status, 409)

    def test_nonce_correlated_transport_salvage_ticket_cannot_be_stolen_by_unrelated_small_reserve(self) -> None:
        backend = FakeLedgerBackend()
        client = MeterHoldClient(transport=backend)
        fp = hash_step("loop_tool", {"q": "repeat"})

        tranche = client.open_tranche(
            tenant_id="acme",
            run_id="r-salvage-nonce",
            run_hard_cap_micro_usd=500_000,
        )
        transport = tranche.as_transport()
        tranche_client = MeterHoldClient(transport=transport)

        # Seed 2 identical fingerprints so 3rd triggers LOOP_DETECTED
        for _ in range(2):
            tranche_client.with_cap(
                {"tenant_id": "acme", "model": "gpt-5.2", "step_fingerprint": fp, "max_output_tokens": 128},
                lambda _v: {"output": "ok", "input_tokens": 100, "output_tokens": 20},
            )

        # Trigger loop denial via transport.reserve (simulating MeterHoldClient's first reserve attempt)
        denial = transport.reserve(
            {
                "tenantId": "acme",
                "model": "gpt-5.2",
                "stepFingerprint": fp,
                "maxOutputTokens": 2048,
                "onLoopOrRunCap": "salvage-final-answer",
            }
        )
        self.assertFalse(denial["ok"])
        self.assertEqual(denial["code"], "LOOP_DETECTED")
        salvage_key = denial["body"].get("salvageIdempotencyKey")
        self.assertIsInstance(salvage_key, str)
        self.assertTrue(salvage_key.startswith("mh_salvage_"))

        # Unrelated small call WITHOUT that exact idempotencyKey MUST NOT steal the salvage ticket!
        unrelated = transport.reserve(
            {
                "tenantId": "acme",
                "model": "gpt-5.2-mini",
                "maxOutputTokens": 256,
            }
        )
        self.assertTrue(unrelated["ok"])
        self.assertFalse(unrelated["value"]["downgraded"])
        transport.settle(
            {
                "reservationId": unrelated["value"]["reservationId"],
                "outcome": "COMPLETED",
                "inputTokens": 50,
                "outputTokens": 10,
            }
        )

        # Unrelated small call WITH a different idempotencyKey also MUST NOT steal the salvage ticket!
        wrong_key = transport.reserve(
            {
                "tenantId": "acme",
                "model": "gpt-5.2-mini",
                "maxOutputTokens": 256,
                "idempotencyKey": "not-the-salvage-nonce",
            }
        )
        self.assertTrue(wrong_key["ok"])
        self.assertFalse(wrong_key["value"]["downgraded"])
        transport.settle(
            {
                "reservationId": wrong_key["value"]["reservationId"],
                "outcome": "COMPLETED",
                "inputTokens": 50,
                "outputTokens": 10,
            }
        )

        # Now the genuine salvage retry carrying the exact salvageIdempotencyKey consumes the ticket!
        genuine = transport.reserve(
            {
                "tenantId": "acme",
                "model": "gpt-5.2-mini",
                "maxOutputTokens": 512,
                "idempotencyKey": salvage_key,
            }
        )
        self.assertTrue(genuine["ok"])
        self.assertTrue(genuine["value"]["downgraded"])
        transport.settle(
            {
                "reservationId": genuine["value"]["reservationId"],
                "outcome": "COMPLETED",
                "inputTokens": 100,
                "outputTokens": 40,
            }
        )

        tranche.close()
        summary = json.loads(backend.settles[-1]["receiptSummary"])
        self.assertTrue(summary["salvaged"])

    def test_omitted_usage_charges_est_micro_usd_fractional_tokens_ceil_and_no_cancel_after_step_succeeds(
        self,
    ) -> None:
        backend = FakeLedgerBackend()
        client = MeterHoldClient(transport=backend)

        with client.tranche(
            tenant_id="acme",
            run_id="r-omitted-and-ceil",
            run_hard_cap_micro_usd=200_000,
            tranche_micro_usd=200_000,
        ) as tranche:
            # 1. Omitted usage on LLM step charges reserved est_micro_usd
            omitted = tranche.with_step(
                {"model": "gpt-5.2", "est_micro_usd": 5_000, "max_output_tokens": 200},
                lambda _v: {"output": "no-usage"},
            )
            self.assertEqual(omitted.receipt.actual_micro_usd, 5_000)

            # 2. Explicit zero tokens bills 0
            zero_tok = tranche.with_step(
                {"model": "gpt-5.2", "est_micro_usd": 5_000, "max_output_tokens": 200},
                lambda _v: {"output": "zero-tok", "input_tokens": 0, "output_tokens": 0},
            )
            self.assertEqual(zero_tok.receipt.actual_micro_usd, 0)

            # 3. Explicit actual_micro_usd=0 bills 0
            zero_actual = tranche.with_step(
                {"model": "gpt-5.2", "est_micro_usd": 5_000, "max_output_tokens": 200},
                lambda _v: {"output": "zero-actual", "actual_micro_usd": 0},
            )
            self.assertEqual(zero_actual.receipt.actual_micro_usd, 0)

            # 4. Fractional tokens are ceiled (10.1 -> 11) rather than truncated
            ceil_step = tranche.with_step(
                {"model": "gpt-5.2", "estimated_input_tokens": 10.1, "max_output_tokens": 20.1},
                lambda _v: {"output": "ceil", "input_tokens": 10.1, "output_tokens": 20.1},
            )
            expected_ceil_cost = _quote_from_default_card("gpt-5.2", input_tokens=11, output_tokens=21)
            self.assertEqual(ceil_step.receipt.actual_micro_usd, expected_ceil_cost)

        self.assertEqual(backend.tenant_spent["acme"], 5_000 + expected_ceil_cost)

        # 5. with_step and hold_action NEVER issue CANCELLED when fn() succeeds and settle() fails
        step_backend = FakeLedgerBackend()
        step_client = MeterHoldClient(transport=step_backend)
        step_tranche = step_client.open_tranche(
            tenant_id="acme",
            run_id="r-step-no-cancel",
            run_hard_cap_micro_usd=50_000,
        )
        captured_sub_id = ""

        def _capture_id(v: Any) -> dict[str, Any]:
            nonlocal captured_sub_id
            captured_sub_id = v.reservation_id
            return {"output": "completed", "input_tokens": 100, "output_tokens": 50}

        with self.assertRaises(MeterHoldDeniedError) as step_unk:
            step_tranche.with_step(
                {"model": "unlisted-model-v1", "est_micro_usd": 5_000, "max_output_tokens": 100},
                _capture_id,
            )
        self.assertEqual(step_unk.exception.code, "UNKNOWN_MODEL")
        # Sub-lease was NOT cancelled (still open -> close() raises TRANCHE_BUSY!)
        with self.assertRaises(MeterHoldDeniedError) as busy_after_step:
            step_tranche.close()
        self.assertEqual(busy_after_step.exception.code, "TRANCHE_BUSY")
        # Retry explicit settle and close cleanly
        MeterHoldClient(transport=step_tranche.as_transport()).settle(
            reservation_id=captured_sub_id,
            outcome="COMPLETED",
            actual_micro_usd=4_200,
        )
        self.assertEqual(step_tranche.close()[0].actual_micro_usd, 4_200)

        # 6. hold_action: fn() succeeds, opportunistic checkpoint settle fails with 400 VALIDATION_ERROR -> NEVER sends CANCELLED!
        action_backend = FakeLedgerBackend()
        action_settles: list[dict[str, Any]] = []
        fail_first = True

        class FailFirstActionSettle:
            def reserve(self, body: dict[str, Any]) -> dict[str, Any]:
                return action_backend.reserve(body)

            def settle(self, body: dict[str, Any]) -> dict[str, Any]:
                nonlocal fail_first
                action_settles.append(dict(body))
                if fail_first:
                    fail_first = False
                    return {"ok": False, "code": "VALIDATION_ERROR", "status": 400, "body": {"error": "VALIDATION_ERROR"}}
                return action_backend.settle(body)

        act_tranche = MeterHoldClient(transport=FailFirstActionSettle()).open_tranche(
            tenant_id="acme",
            run_id="r-act-no-cancel",
            run_hard_cap_micro_usd=50_000,
            tranche_micro_usd=20_000,
            max_unflushed_micro_usd=5_000,
        )
        with self.assertRaises(MeterHoldDeniedError) as act_err:
            act_tranche.hold_action(
                {"action": "exa.search", "est_micro_usd": 8_000, "actual_micro_usd": 7_000},
                lambda: "paid",
            )
        self.assertEqual(act_err.exception.code, "VALIDATION_ERROR")
        self.assertEqual([s["outcome"] for s in action_settles], ["COMPLETED"])
        self.assertEqual(act_tranche.close()[0].actual_micro_usd, 7_000)


class TestAsyncRunTranche(unittest.IsolatedAsyncioTestCase):
    async def test_async_gather_single_flight_reserve_concurrent_io_and_as_async_transport(self) -> None:
        backend = FakeLedgerBackend()
        async_client = AsyncMeterHoldClient(async_transport=backend.async_transport())
        worker_count = 6
        io_barrier = asyncio.Barrier(worker_count)

        async with async_client.atranche(
            tenant_id="acme",
            run_id="r-async-gather",
            run_hard_cap_micro_usd=500_000,
            cost_category="COGS",
        ) as atranche:
            self.assertIsInstance(atranche, AsyncRunTranche)

            async def _task(idx: int) -> str:
                async def _llm(_view: Any) -> dict[str, Any]:
                    # Proves asyncio.Lock is released while awaiting user LLM execution!
                    await io_barrier.wait()
                    return {"output": f"async-{idx}", "input_tokens": 400, "output_tokens": 100}

                res = await atranche.with_step(
                    {"model": "gemini-3-flash", "estimated_input_tokens": 400, "max_output_tokens": 200},
                    _llm,
                )
                return str(res.output)

            results = await asyncio.gather(*(_task(i) for i in range(worker_count)))

            # Also verify ahold_action, acap, checkpoint, and as_async_transport()
            act = await atranche.ahold_action(
                {"action": "firecrawl.scrape", "est_micro_usd": 3_000, "actual_micro_usd": 2_500},
                lambda: "scraped",
            )
            self.assertEqual(act.value, "scraped")

            async with atranche.acap(model="gpt-5.2-mini", estimated_input_tokens=200, max_output_tokens=100) as view:
                view.record_usage(input_tokens=200, output_tokens=50)

            sub_client = AsyncMeterHoldClient(async_transport=atranche.as_async_transport())
            via_transport = await sub_client.with_cap(
                {"tenant_id": "acme", "model": "gpt-5.2-mini", "estimated_input_tokens": 100, "max_output_tokens": 50},
                lambda _v: {"output": "via-transport", "input_tokens": 100, "output_tokens": 25},
            )
            self.assertEqual(via_transport.output, "via-transport")
            await atranche.checkpoint()

        self.assertEqual(results, [f"async-{i}" for i in range(worker_count)])
        self.assertEqual(len(backend.reserves), 1)
        # 1 settle from explicit checkpoint() (since all steps had settled, closing had 0 remaining open blocks — or
        # let's check: checkpoint() settled the open block; let's verify total spent matches all 9 steps!)
        expected_total = (
            worker_count * _quote_from_default_card("gemini-3-flash", input_tokens=400, output_tokens=100)
            + 2_500
            + _quote_from_default_card("gpt-5.2-mini", input_tokens=200, output_tokens=50)
            + _quote_from_default_card("gpt-5.2-mini", input_tokens=100, output_tokens=25)
        )
        self.assertEqual(backend.tenant_spent["acme"], expected_total)

    async def test_opportunistic_checkpoints_ignore_transient_unavailable_while_explicit_barriers_stay_strict(
        self,
    ) -> None:
        # 1. Synchronous RunTranche
        now_s = [1_766_361_600.0]
        fail_settles: set[int] = {1, 2, 3, 4}
        base_backend = FakeLedgerBackend()
        settle_attempt = 0

        class TransientSettleTransport:
            def reserve(self, body: dict[str, Any]) -> dict[str, Any]:
                return base_backend.reserve(body)

            def settle(self, body: dict[str, Any]) -> dict[str, Any]:
                nonlocal settle_attempt
                settle_attempt += 1
                if settle_attempt in fail_settles:
                    return {
                        "ok": False,
                        "code": "UNAVAILABLE",
                        "status": 503,
                        "body": {"error": "UNAVAILABLE", "transient": True},
                    }
                return base_backend.settle(body)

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

        transport = TransientSettleTransport()
        sync_client = MeterHoldClient(transport=transport)
        tranche = sync_client.open_tranche(
            tenant_id="acme",
            run_id="r-sync-opp-503",
            run_hard_cap_micro_usd=100_000,
            tranche_micro_usd=40_000,
            max_unflushed_micro_usd=20_000,
            lease_ttl_seconds=100,
            clock=lambda: now_s[0],
        )

        # Step 1 burns 25_000 >= 20_000 -> opportunistic flush fails (attempt 1), output preserved!
        r1 = tranche.with_step(
            {"model": "gpt-5.2-mini", "est_micro_usd": 25_000, "max_output_tokens": 100},
            lambda _v: {"output": "sync-step-1", "actual_micro_usd": 25_000},
        )
        self.assertEqual(r1.output, "sync-step-1")
        self.assertEqual(settle_attempt, 1)

        # Advance past 60% of 100s TTL -> pre-step age flush fails (attempt 2) & post-step flush fails (attempt 3), output preserved!
        now_s[0] += 61.0
        r2 = tranche.with_step(
            {"model": "gpt-5.2-mini", "est_micro_usd": 5_000, "max_output_tokens": 100},
            lambda _v: {"output": "sync-step-2", "actual_micro_usd": 5_000},
        )
        self.assertEqual(r2.output, "sync-step-2")
        self.assertEqual(settle_attempt, 3)

        # Explicit checkpoint() MUST propagate MeterHoldUnavailableError (attempt 4)
        with self.assertRaises(MeterHoldUnavailableError):
            tranche.checkpoint()
        self.assertEqual(settle_attempt, 4)

        # Explicit close() succeeds once backend recovers (attempt 5)
        receipts = tranche.close()
        self.assertEqual(len(receipts), 1)
        self.assertEqual(receipts[0].actual_micro_usd, 30_000)

        # 2. Asynchronous AsyncRunTranche
        settle_attempt = 0
        fail_settles = {1, 2}
        async_client = AsyncMeterHoldClient(async_transport=transport.async_transport())
        atranche = await async_client.aopen_tranche(
            tenant_id="acme",
            run_id="r-async-opp-503",
            run_hard_cap_micro_usd=100_000,
            tranche_micro_usd=40_000,
            max_unflushed_micro_usd=20_000,
        )
        ar1 = await atranche.with_step(
            {"model": "gpt-5.2-mini", "est_micro_usd": 25_000, "max_output_tokens": 100},
            lambda _v: {"output": "async-step-1", "actual_micro_usd": 25_000},
        )
        self.assertEqual(ar1.output, "async-step-1")
        with self.assertRaises(MeterHoldUnavailableError):
            await atranche.acheckpoint()
        areceipts = await atranche.aclose()
        self.assertEqual(len(areceipts), 1)
        self.assertEqual(areceipts[0].actual_micro_usd, 25_000)

    async def test_async_aclose_during_in_flight_step_raises_tranche_busy_and_no_cancel_after_success(
        self,
    ) -> None:
        backend = FakeLedgerBackend()
        async_client = AsyncMeterHoldClient(async_transport=backend.async_transport())
        atranche = await async_client.aopen_tranche(
            tenant_id="acme",
            run_id="r-busy-async",
            run_hard_cap_micro_usd=50_000,
            tranche_micro_usd=50_000,
            max_unflushed_micro_usd=50_000,
        )

        entered = asyncio.Event()
        release = asyncio.Event()

        async def _slow_step(_view: Any) -> dict[str, Any]:
            entered.set()
            await release.wait()
            return {"output": "async-real-work", "actual_micro_usd": 6_400}

        task = asyncio.create_task(
            atranche.with_step(
                {"model": "gpt-5.2", "est_micro_usd": 10_000, "max_output_tokens": 200},
                _slow_step,
            )
        )
        await entered.wait()

        with self.assertRaises(MeterHoldDeniedError) as busy_ctx:
            await atranche.aclose()
        self.assertEqual(busy_ctx.exception.code, "TRANCHE_BUSY")
        self.assertEqual(busy_ctx.exception.status, 409)
        self.assertEqual(busy_ctx.exception.body.get("inFlightSteps"), 1)
        self.assertEqual(len(backend.settles), 0)

        release.set()
        step_res = await task
        self.assertEqual(step_res.output, "async-real-work")

        receipts = await atranche.aclose()
        self.assertEqual(len(receipts), 1)
        self.assertEqual(receipts[0].actual_micro_usd, 6_400)
        self.assertEqual(backend.tenant_spent["acme"], 6_400)

        # Async with_step does not cancel when settle throws UNKNOWN_MODEL
        unk_backend = FakeLedgerBackend()
        unk_tranche = await AsyncMeterHoldClient(async_transport=unk_backend.async_transport()).aopen_tranche(
            tenant_id="acme",
            run_id="r-async-no-cancel",
            run_hard_cap_micro_usd=50_000,
        )
        captured_id = ""

        async def _fn_unk(v: Any) -> dict[str, Any]:
            nonlocal captured_id
            captured_id = v.reservation_id
            return {"output": "done", "input_tokens": 100, "output_tokens": 20}

        with self.assertRaises(MeterHoldDeniedError) as unk_ctx:
            await unk_tranche.with_step(
                {"model": "unlisted-async-model", "est_micro_usd": 5_000, "max_output_tokens": 100},
                _fn_unk,
            )
        self.assertEqual(unk_ctx.exception.code, "UNKNOWN_MODEL")
        with self.assertRaises(MeterHoldDeniedError) as still_busy:
            await unk_tranche.aclose()
        self.assertEqual(still_busy.exception.code, "TRANCHE_BUSY")
        await AsyncMeterHoldClient(async_transport=unk_tranche.as_async_transport()).settle(
            reservation_id=captured_id,
            outcome="COMPLETED",
            actual_micro_usd=3_100,
        )
        self.assertEqual((await unk_tranche.aclose())[0].actual_micro_usd, 3_100)

    async def test_tranche_shadow_parity_sync_and_async(self) -> None:
        fp = hash_step("crm.search", {"q": "acme"})

        # Sync RunTranche against THROTTLED tenant under global shadow_mode=True
        sync_backend = FakeLedgerBackend(
            hard_cap_micro_usd=50_000,
            tenant_status="THROTTLED",
            shadow_mode=True,
        )
        sync_client = MeterHoldClient(transport=sync_backend)
        with sync_client.tranche(
            tenant_id="pilot",
            run_id="run-py-shadow-sync",
            run_hard_cap_micro_usd=20_000,
            tranche_micro_usd=10_000,
            max_unflushed_micro_usd=100_000,
            max_refills=1,
        ) as tranche:
            for idx in (1, 2):
                res = tranche.with_step(
                    {
                        "model": "gpt-5.2",
                        "est_micro_usd": 8_000,
                        "max_output_tokens": 200,
                        "step_fingerprint": fp,
                        "on_loop_or_run_cap": "salvage-final-answer",
                    },
                    lambda view, i=idx: (
                        self.assertEqual(view.approved_model, "gpt-5.2")
                        or self.assertFalse(view.downgraded)
                        or self.assertFalse(view.is_salvage_turn)
                        or {"output": f"s-{i}", "actual_micro_usd": 8_000}
                    ),
                )
                self.assertEqual(res.output, f"s-{idx}")

            # 3rd identical fingerprint + over run_hard_cap + over max_refills
            res3 = tranche.with_step(
                {
                    "model": "gpt-5.2",
                    "est_micro_usd": 12_000,
                    "max_output_tokens": 200,
                    "step_fingerprint": fp,
                    "on_loop_or_run_cap": "salvage-final-answer",
                },
                lambda view: (
                    self.assertEqual(view.approved_model, "gpt-5.2")
                    or self.assertFalse(view.is_salvage_turn)
                    or {"output": "s-3", "actual_micro_usd": 12_000}
                ),
            )
            self.assertEqual(res3.output, "s-3")

            act = tranche.hold_action(
                {"action": "exa.search", "est_micro_usd": 15_000, "actual_micro_usd": 10_000},
                lambda: "action-ok",
            )
            self.assertEqual(act.value, "action-ok")

        self.assertEqual(sync_backend.tenant_spent["pilot"], 38_000)
        raw_summary = str(sync_backend.settles[-1]["receiptSummary"])
        self.assertLessEqual(len(raw_summary.encode("utf-8")), 1_024)
        summary = json.loads(raw_summary)
        self.assertEqual(summary["kind"], "meterhold.tranche.v1")
        self.assertEqual(summary["stepsCompleted"], 4)
        self.assertEqual(summary["downgradedSteps"], 0)
        self.assertFalse(summary["salvaged"])
        self.assertTrue(summary["shadowMode"])
        self.assertEqual(summary["shadowWouldDowngradeSteps"], 2)
        self.assertEqual(summary["shadowWouldDenySteps"], 2)

        # Async AsyncRunTranche against per-tenant SHADOW status
        async_backend = FakeLedgerBackend(
            hard_cap_micro_usd=20_000,
            tenant_status="SHADOW",
        )
        async_client = AsyncMeterHoldClient(async_transport=async_backend.async_transport())
        async with async_client.atranche(
            tenant_id="pilot-async",
            run_id="run-py-shadow-async",
            run_hard_cap_micro_usd=10_000,
            tranche_micro_usd=10_000,
            max_unflushed_micro_usd=100_000,
            max_refills=0,
        ) as atranche:
            for _ in range(3):
                await atranche.with_step(
                    {
                        "model": "gpt-5.2",
                        "est_micro_usd": 8_000,
                        "max_output_tokens": 200,
                        "step_fingerprint": fp,
                    },
                    lambda _v: {"output": "ok", "actual_micro_usd": 8_000},
                )
        async_summary = json.loads(str(async_backend.settles[-1]["receiptSummary"]))
        self.assertTrue(async_summary["shadowMode"])
        self.assertGreaterEqual(async_summary["shadowWouldDenySteps"], 1)


if __name__ == "__main__":
    unittest.main()
