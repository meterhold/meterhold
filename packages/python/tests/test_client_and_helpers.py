"""Tests for packaging, helpers (baggage, hash_step, tokens), leases, and sync/async clients."""

from __future__ import annotations

import asyncio
import json
import sys
import threading
import tomllib
import types
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, AsyncIterator, Callable, Iterator
from unittest.mock import patch

import meterhold
from meterhold import (
    DEFAULT_RATE_CARD,
    MEDIA_BLOCK_ESTIMATED_TOKENS,
    RATE_CARD_AS_OF,
    AsyncMeterHoldClient,
    AsyncReservationLease,
    AwsCredentials,
    MeterHoldClient,
    MeterHoldConfigError,
    MeterHoldDeniedError,
    MeterHoldError,
    MeterHoldUnavailableError,
    ReservationLease,
    estimate_tokens,
    estimate_tokens_from_text,
    format_meterhold_baggage,
    hash_step,
    is_loop_or_run_cap,
    parse_meterhold_baggage,
    salvage_reserve_body,
    wrap_async_iterator,
    wrap_iterator,
)
from meterhold.types import normalize_usage_dict

REPO_ROOT = Path(__file__).resolve().parents[3]
PY_PACKAGE_ROOT = REPO_ROOT / "packages" / "python"


def _reserve_payload(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "reservationId": "res_01",
        "tenantId": "acme",
        "period": "2026-12",
        "requestedModel": "gpt-5.2",
        "approvedModel": "gpt-5.2",
        "estMicroUsd": 3840,
        "downgraded": False,
        "expiresAt": "2026-12-21T15:19:05.000Z",
        "idempotent": False,
    }
    base.update(overrides)
    return base


def _receipt_payload(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "reservationId": "res_01",
        "tenantId": "acme",
        "period": "2026-12",
        "requestedModel": "gpt-5.2",
        "approvedModel": "gpt-5.2",
        "actualMicroUsd": 1200,
        "settledAt": "2026-12-21T15:04:06.000Z",
    }
    base.update(overrides)
    return base


class TestPackagingAndRateCard(unittest.TestCase):
    def test_pyproject_metadata_and_pep561_marker(self) -> None:
        pyproject = tomllib.loads((PY_PACKAGE_ROOT / "pyproject.toml").read_text(encoding="utf-8"))
        self.assertEqual(pyproject["build-system"]["build-backend"], "setuptools.build_meta")
        project = pyproject["project"]
        self.assertEqual(project["name"], "meterhold")
        self.assertEqual(project["version"], "0.5.1")
        self.assertEqual(project["license"], "MIT")
        self.assertEqual(project["requires-python"], ">=3.11")
        self.assertEqual(project["dependencies"], [])
        self.assertEqual(project["optional-dependencies"]["async"], ["httpx>=0.27,<1.0"])
        self.assertEqual(project["optional-dependencies"]["aws"], ["botocore>=1.34,<2.0"])
        self.assertTrue((PY_PACKAGE_ROOT / "src" / "meterhold" / "py.typed").is_file())
        self.assertTrue((PY_PACKAGE_ROOT / "LICENSE").is_file())
        self.assertTrue((PY_PACKAGE_ROOT / "README.md").is_file())
        self.assertEqual(meterhold.__version__, "0.5.1")
        urls = project["urls"]
        self.assertEqual(urls["Homepage"], "https://github.com/meterhold/meterhold")
        self.assertEqual(urls["Repository"], "https://github.com/meterhold/meterhold")
        self.assertTrue(urls["Issues"].startswith("https://github.com/meterhold/meterhold"))
        py_readme = (PY_PACKAGE_ROOT / "README.md").read_text(encoding="utf-8")
        self.assertNotIn("../../TRADEMARK.md", py_readme)
        self.assertIn("https://github.com/meterhold/meterhold/blob/main/TRADEMARK.md", py_readme)

    def test_generated_default_rate_card_matches_spec(self) -> None:
        spec = json.loads((REPO_ROOT / "spec" / "default-rate-card.json").read_text(encoding="utf-8"))
        self.assertEqual(RATE_CARD_AS_OF, spec["asOf"])
        self.assertEqual(DEFAULT_RATE_CARD, spec["models"])


class TestHelpers(unittest.TestCase):
    def test_baggage_round_trip_and_malformed_member_safety(self) -> None:
        header = format_meterhold_baggage(
            tenant_id="acme",
            root_run_id="root-1",
            max_root_run_micro_usd=50_000,
        )
        self.assertEqual(
            header,
            "meterhold-tenant=acme,meterhold-root-run=root-1,meterhold-root-cap=50000",
        )
        parsed = parse_meterhold_baggage(header)
        self.assertEqual(
            parsed,
            {
                "tenant_id": "acme",
                "root_run_id": "root-1",
                "max_root_run_micro_usd": 50_000,
            },
        )
        # Supports unpacking directly back into format_meterhold_baggage
        self.assertEqual(format_meterhold_baggage(**parsed), header)

        noisy = (
            "otel-trace=1;sampled=true, meterhold-tenant=acme;prop=1, "
            "meterhold-root-run=r1=sub;ttl=60, meterhold-root-cap=25000;u=micro, bad-key=%ZZ"
        )
        self.assertEqual(
            parse_meterhold_baggage(noisy),
            {
                "tenant_id": "acme",
                "root_run_id": "r1=sub",
                "max_root_run_micro_usd": 25_000,
            },
        )
        self.assertEqual(parse_meterhold_baggage("meterhold-tenant=%ZZ, meterhold-root-cap=-5"), {})
        self.assertEqual(parse_meterhold_baggage(None), {})

    def test_baggage_raises_attribute_error_for_unknown_attributes_while_allowing_known_optional_fields(
        self,
    ) -> None:
        parsed = parse_meterhold_baggage("meterhold-tenant=acme")
        self.assertEqual(parsed.tenant_id, "acme")
        self.assertEqual(parsed.tenantId, "acme")
        self.assertIsNone(parsed.root_run_id)
        self.assertIsNone(parsed.rootRunId)
        self.assertIsNone(parsed.max_root_run_micro_usd)
        self.assertIsNone(parsed.maxRootRunMicroUsd)
        with self.assertRaises(AttributeError):
            _ = parsed.nonexistent_field

    def test_hash_step_cross_language_jcs_parity(self) -> None:
        # Exact reference SHA-256 digests verified against @meterhold/sdk/src/hash-step.ts
        self.assertEqual(
            hash_step("crm.upsert", canonical_args={"id": 1}, error_code="E"),
            "01ffbac5f563d3c6c7b1067e59bafffc2ce069f250b28ae30eebdcba666d37f6",
        )
        self.assertEqual(
            hash_step(
                "crm.upsert",
                canonical_args={"a": {"c": [2, {"y": 0, "z": 1}], "d": True}, "b": 1},
                error_code="E",
            ),
            "7e186c24772ca484296bd6e4c78df67987d558d6aa0166aa8962dc83baa320d2",
        )
        self.assertEqual(
            hash_step(
                "crm.upsert",
                canonical_args={"b": 1.0, "a": {"d": True, "c": [2, {"z": 1, "y": -0.0}]}},
                error_code="E",
            ),
            "7e186c24772ca484296bd6e4c78df67987d558d6aa0166aa8962dc83baa320d2",
        )
        self.assertEqual(
            hash_step("web.search"),
            "4064965b79fadc68810acd58b6de6dfb7cb2997028120f4c953270bbb30152a5",
        )
        # Dict form ignores prompt fields
        self.assertEqual(
            hash_step(
                {
                    "tool_name": "crm.upsert",
                    "canonical_args": {"id": 1},
                    "error_code": "E",
                    "prompt": "secret-do-not-hash",
                }
            ),
            "01ffbac5f563d3c6c7b1067e59bafffc2ce069f250b28ae30eebdcba666d37f6",
        )

    def test_multimodal_safe_token_estimation(self) -> None:
        self.assertEqual(MEDIA_BLOCK_ESTIMATED_TOKENS, 1600)
        self.assertEqual(estimate_tokens_from_text(""), 0)
        self.assertEqual(estimate_tokens_from_text("hello world"), 4)  # ceil(11 / 3.5) == 4
        self.assertEqual(estimate_tokens_from_text("café — €100"), 5)  # 16 UTF-8 bytes -> ceil(16 / 3.5) == 5

        huge_b64 = "data:image/png;base64," + ("A" * 1_000_000)
        self.assertEqual(estimate_tokens(huge_b64), 1600)
        self.assertEqual(estimate_tokens(f"hello world {huge_b64}"), 4 + 1600)
        self.assertEqual(estimate_tokens(b"\x89PNG\r\n" * 50_000), 1600)
        self.assertEqual(estimate_tokens(bytearray(b"raw-audio" * 10_000)), 1600)

        openai_messages = [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "hello world"},
                    {"type": "image_url", "image_url": {"url": huge_b64}},
                    {"type": "input_audio", "input_audio": {"data": "A" * 500_000, "format": "wav"}},
                ],
            }
        ]
        self.assertEqual(estimate_tokens(openai_messages), 4 + 1600 + 1600)

        anthropic_and_bedrock = (
            {"type": "image", "source": {"type": "base64", "media_type": "image/jpeg", "data": "A" * 200_000}},
            {"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": "B" * 200_000}},
            {"image": {"format": "png", "source": {"bytes": b"123456"}}},
            {"document": {"format": "pdf", "name": "spec", "source": {"bytes": b"abcdef"}}},
        )
        self.assertEqual(estimate_tokens(anthropic_and_bedrock), 4 * 1600)

    def test_estimate_tokens_caps_uppercase_inline_base64_past_1024_bytes(self) -> None:
        prompt = ("x" * 2048) + " DATA:image/png;BASE64," + ("A" * 100_000)
        estimated = estimate_tokens(prompt)
        self.assertLess(estimated, 3_000)
        self.assertEqual(
            estimated,
            estimate_tokens_from_text(("x" * 2048) + " ") + MEDIA_BLOCK_ESTIMATED_TOKENS,
        )

    def test_error_hierarchy_and_is_loop_or_run_cap(self) -> None:
        loop_err = MeterHoldDeniedError("LOOP_DETECTED", 429, {"pattern": "IDENTICAL_RETRY"})
        run_err = MeterHoldDeniedError("RUN_BUDGET_EXCEEDED", 429, {})
        budget_err = MeterHoldDeniedError("BUDGET_EXCEEDED", 429, {})
        unavail_err = MeterHoldUnavailableError("TIMEOUT", 0, {})
        cfg_err = MeterHoldConfigError("missing config")

        self.assertIsInstance(loop_err, MeterHoldError)
        self.assertIsInstance(unavail_err, MeterHoldError)
        self.assertIsInstance(cfg_err, MeterHoldError)
        self.assertTrue(is_loop_or_run_cap(loop_err))
        self.assertTrue(is_loop_or_run_cap(run_err))
        self.assertFalse(is_loop_or_run_cap(budget_err))
        self.assertFalse(is_loop_or_run_cap(unavail_err))


class TestLeasesAndIteratorWrappers(unittest.TestCase):
    def test_sync_reservation_lease_context_manager_and_idempotency(self) -> None:
        calls: list[dict[str, Any]] = []

        def post_settle(body: dict[str, Any]) -> dict[str, Any]:
            calls.append(body)
            return _receipt_payload()

        # Settled inside with-block -> settles once, exit does not cancel
        with ReservationLease("res_1", "gpt-5.2", False, post_settle, tenant_status="THROTTLED") as lease:
            self.assertEqual(lease.tenant_status, "THROTTLED")
            lease.settle(input_tokens=12, output_tokens=34)
            lease.settle(input_tokens=99, output_tokens=99)  # second call ignored
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0]["outcome"], "COMPLETED")
        self.assertEqual(calls[0]["inputTokens"], 12)
        self.assertEqual(calls[0]["outputTokens"], 34)

        # Unsettled exit -> cancels once
        calls.clear()
        with ReservationLease("res_2", "gpt-5.2", False, post_settle):
            pass
        self.assertEqual(calls, [{"reservationId": "res_2", "outcome": "CANCELLED"}])

    def test_wrap_iterator_default_and_settle_partial_on_abort(self) -> None:
        actions: list[dict[str, Any]] = []

        def make_lease() -> ReservationLease:
            return ReservationLease(
                "res_stream",
                "gpt-5.2",
                False,
                lambda body: (actions.append(body), _receipt_payload())[1],
            )

        # 1. Normal completion merges extracted usage and falls back to char estimate
        actions.clear()
        chunks = [
            {"usage": {"input_tokens": 100, "cache_read_tokens": 25}},
            {"delta": "12345"},
            {"delta": "6789"},
        ]
        collected = list(
            wrap_iterator(
                make_lease(),
                chunks,
                usage_extractor=lambda c: c.get("usage"),
                estimate_chunk_output_chars=lambda c: len(c.get("delta", "")),
            )
        )
        self.assertEqual(len(collected), 3)
        self.assertEqual(len(actions), 1)
        self.assertEqual(actions[0]["outcome"], "COMPLETED")
        self.assertEqual(actions[0]["inputTokens"], 100)
        self.assertEqual(actions[0]["cacheReadTokens"], 25)
        self.assertEqual(actions[0]["outputTokens"], 3)  # ceil(9 / 4)

        # 2. Default settle_partial_on_abort=True settles partial COMPLETED on early consumer close after >= 1 chunk
        actions.clear()
        it = wrap_iterator(make_lease(), iter(["abcd", "efgh"]), estimated_input_tokens=10.1)  # type: ignore[arg-type]
        self.assertEqual(next(it), "abcd")
        it.close()  # type: ignore[attr-defined]
        self.assertEqual(
            actions,
            [{"reservationId": "res_stream", "outcome": "COMPLETED", "inputTokens": 11, "outputTokens": 1}],
        )

        # 2b. Explicit settle_partial_on_abort=False cancels on early consumer close
        actions.clear()
        it_cancel = wrap_iterator(make_lease(), iter(["abcd", "efgh"]), settle_partial_on_abort=False)
        self.assertEqual(next(it_cancel), "abcd")
        it_cancel.close()  # type: ignore[attr-defined]
        self.assertEqual(actions, [{"reservationId": "res_stream", "outcome": "CANCELLED"}])

        # 3. Default settle_partial_on_abort=True BEFORE any chunk yielded -> CANCELLED
        actions.clear()

        def fail_immediately() -> Iterator[str]:
            raise RuntimeError("upstream 502")
            yield "unreachable"

        with self.assertRaises(RuntimeError):
            list(
                wrap_iterator(
                    make_lease(),
                    fail_immediately(),
                    estimated_input_tokens=250,
                )
            )
        self.assertEqual(actions, [{"reservationId": "res_stream", "outcome": "CANCELLED"}])

        # 4. settle_partial_on_abort=True AFTER >= 1 chunk yielded -> COMPLETED with partial usage
        actions.clear()
        it2 = wrap_iterator(
            make_lease(),
            iter(["12345", "67890"]),
            estimated_input_tokens=180,
        )
        self.assertEqual(next(it2), "12345")
        it2.close()  # type: ignore[attr-defined]
        self.assertEqual(len(actions), 1)
        self.assertEqual(actions[0]["outcome"], "COMPLETED")
        self.assertEqual(actions[0]["inputTokens"], 180)
        self.assertEqual(actions[0]["outputTokens"], 2)  # ceil(5 / 4)

    def test_normalize_usage_ceils_floats_drops_negatives_and_lease_retries_after_unavailable(self) -> None:
        self.assertEqual(
            normalize_usage_dict(
                {
                    "input_tokens": 10.1,
                    "output_tokens": -5,
                    "cache_read_tokens": -0.2,
                    "cache_write_tokens": 0.0,
                    "reasoning_tokens": 3.01,
                    "actual_micro_usd": 99.2,
                }
            ),
            {
                "inputTokens": 11,
                "cacheWriteTokens": 0,
                "reasoningTokens": 4,
                "actualMicroUsd": 100,
            },
        )

        # Transient MeterHoldUnavailableError keeps ReservationLease open so callers can retry settle()
        attempts = 0

        def flaky_settle(body: dict[str, Any]) -> dict[str, Any]:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise MeterHoldUnavailableError("UNAVAILABLE", 503, {"error": "UNAVAILABLE"})
            return _receipt_payload(actualMicroUsd=int(body.get("actualMicroUsd", 1200)))

        lease = ReservationLease("res_flaky", "gpt-5.2", False, flaky_settle)
        with self.assertRaises(MeterHoldUnavailableError):
            lease.settle(actual_micro_usd=4200)
        self.assertFalse(lease.is_settled)

        receipt = lease.settle(actual_micro_usd=4200)
        self.assertEqual(receipt.actual_micro_usd, 4200)
        self.assertTrue(lease.is_settled)
        self.assertEqual(attempts, 2)
        # Subsequent settle returns cached receipt without hitting backend again
        self.assertEqual(lease.settle(actual_micro_usd=9999).actual_micro_usd, 4200)
        self.assertEqual(attempts, 2)

        # salvage_reserve_body honors error.body["salvageIdempotencyKey"] when present
        nonce_err = MeterHoldDeniedError(
            "LOOP_DETECTED",
            429,
            {
                "error": "LOOP_DETECTED",
                "suggestedRescueModel": "gpt-5.2-mini",
                "salvageIdempotencyKey": "mh_salvage_1_run-x",
            },
        )
        salvage_body = salvage_reserve_body(
            {"tenant_id": "acme", "model": "gpt-5.2", "max_output_tokens": 1024, "idempotency_key": "orig"},
            nonce_err,
        )
        self.assertEqual(salvage_body["idempotencyKey"], "mh_salvage_1_run-x")


class TestSyncMeterHoldClient(unittest.TestCase):
    def _start_api_server(
        self,
        router: Callable[[str, str, dict[str, str], dict[str, Any] | None], tuple[int, Any]],
    ) -> str:
        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def _handle(self, method: str) -> None:
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length) if length > 0 else b""
                parsed = json.loads(raw.decode("utf-8")) if raw else None
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                status, payload = router(method, self.path, hdrs, parsed)
                encoded = payload.encode("utf-8") if isinstance(payload, str) else json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                self.send_header("Connection", "keep-alive")
                self.end_headers()
                self.wfile.write(encoded)
                self.wfile.flush()

            def do_GET(self) -> None:  # noqa: N802
                self._handle("GET")

            def do_POST(self) -> None:  # noqa: N802
                self._handle("POST")

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        server.daemon_threads = True
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()

        def _cleanup() -> None:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

        self.addCleanup(_cleanup)
        return f"http://127.0.0.1:{server.server_address[1]}"

    def test_status_reserve_settle_snake_case_to_camel_case_and_sigv4(self) -> None:
        recorded: list[tuple[str, str, dict[str, str], dict[str, Any] | None]] = []

        def router(
            method: str,
            path: str,
            headers: dict[str, str],
            body: dict[str, Any] | None,
        ) -> tuple[int, Any]:
            recorded.append((method, path, headers, body))
            if method == "GET":
                return 200, {
                    "tenantId": "acme",
                    "period": "2026-12",
                    "hardCapMicroUsd": 500_000,
                    "spentMicroUsd": 12_000,
                    "reservedMicroUsd": 0,
                    "remainingMicroUsd": 488_000,
                    "status": "ACTIVE",
                }
            if path == "/v1/reserve":
                return 200, _reserve_payload(tenantStatus="THROTTLED")
            return 200, {"status": "SETTLED", "idempotent": False, "receipt": _receipt_payload(costCategory="COGS")}

        base_url = self._start_api_server(router)
        creds = AwsCredentials("AKIA_TEST", "SECRET_TEST", "STS_TEST")

        with MeterHoldClient(
            base_url,
            api_key="mh-secret",
            sigv4=True,
            region="us-east-1",
            credentials=creds,
        ) as client:
            st = client.status("acme", period="2026-12")
            self.assertEqual(st["remainingMicroUsd"], 488_000)
            self.assertEqual(st.remaining_micro_usd, 488_000)

            res = client.reserve(
                {
                    "tenant_id": "acme",
                    "model": "gpt-5.2",
                    "max_output_tokens": 256,
                    "estimated_input_tokens": 128,
                    "cost_category": "COGS",
                    "lease_ttl_seconds": 180,
                    "args": {"user_id": 42, "snake_key_preserved": True},
                    "idempotency": {"mode": "step", "step_key": "s1", "lease_ttl_seconds": 60},
                }
            )
            self.assertEqual(res.tenant_status, "THROTTLED")

            rec = client.settle(reservation_id="res_01", input_tokens=120, output_tokens=80)
            self.assertEqual(rec["costCategory"], "COGS")
            self.assertEqual(rec.actual_micro_usd, 1200)

        self.assertEqual(recorded[0][0], "GET")
        self.assertEqual(recorded[0][1], "/v1/tenants/acme/status?period=2026-12")
        self.assertEqual(recorded[0][2]["x-meterhold-key"], "mh-secret")
        self.assertIn("AWS4-HMAC-SHA256", recorded[0][2]["authorization"])

        reserve_wire = recorded[1][3]
        assert reserve_wire is not None
        self.assertEqual(reserve_wire["tenantId"], "acme")
        self.assertEqual(reserve_wire["maxOutputTokens"], 256)
        self.assertEqual(reserve_wire["estimatedInputTokens"], 128)
        self.assertEqual(reserve_wire["costCategory"], "COGS")
        self.assertEqual(reserve_wire["leaseTtlSeconds"], 180)
        # Nested user tool args MUST NOT have their keys mutated to camelCase!
        self.assertEqual(reserve_wire["args"], {"user_id": 42, "snake_key_preserved": True})
        self.assertEqual(
            reserve_wire["idempotency"],
            {"mode": "step", "stepKey": "s1", "leaseTtlSeconds": 60},
        )

    def test_cap_context_manager_with_cap_salvage_and_degradation(self) -> None:
        calls: list[tuple[str, dict[str, Any]]] = []
        responses: list[tuple[int, dict[str, Any]]] = [
            (
                429,
                {
                    "error": "LOOP_DETECTED",
                    "suggestedRescueModel": "gpt-5.2-mini",
                    "requestedMicroUsd": 9500,
                },
            ),
            (
                200,
                _reserve_payload(
                    approvedModel="gpt-5.2-mini",
                    downgraded=True,
                    estMicroUsd=400,
                ),
            ),
            (200, {"status": "SETTLED", "idempotent": False, "receipt": _receipt_payload(approvedModel="gpt-5.2-mini")}),
        ]

        def fake_transport(
            method: str,
            url: str,
            _headers: dict[str, str],
            body: str | None,
        ) -> tuple[int, dict[str, str], bytes]:
            parsed = json.loads(body) if body else {}
            calls.append((url, parsed))
            status, payload = responses.pop(0)
            return status, {"content-type": "application/json"}, json.dumps(payload).encode("utf-8")

        client = MeterHoldClient("https://gate.example", transport=fake_transport)
        result = client.with_cap(
            {
                "tenant_id": "acme",
                "model": "gpt-5.2",
                "max_output_tokens": 4096,
                "reasoning_tokens": 2048,
                "run_id": "run-1",
                "run_hard_cap_micro_usd": 50_000,
                "step_fingerprint": "a" * 64,
                "idempotency_key": "k" * 128,
                "cost_category": "EVAL",
                "lease_ttl_seconds": 120,
                "on_loop_or_run_cap": "salvage-final-answer",
            },
            lambda view: (
                self.assertTrue(view.is_salvage_turn),
                self.assertTrue(view.disable_tools),
                self.assertEqual(view.approved_model, "gpt-5.2-mini"),
                {"output": "rescued-answer", "input_tokens": 50, "output_tokens": 25},
            )[-1],
        )
        self.assertEqual(result.output, "rescued-answer")
        self.assertEqual(result.receipt["approvedModel"], "gpt-5.2-mini")
        self.assertEqual(len(calls), 3)

        salvage_reserve = calls[1][1]
        self.assertEqual(salvage_reserve["model"], "gpt-5.2-mini")
        self.assertEqual(salvage_reserve["maxOutputTokens"], 512)
        self.assertEqual(salvage_reserve["reasoningTokens"], 512)
        self.assertEqual(salvage_reserve["idempotencyKey"], ("k" * 120) + ":salvage")
        self.assertEqual(salvage_reserve["costCategory"], "EVAL")
        self.assertEqual(salvage_reserve["leaseTtlSeconds"], 120)
        self.assertNotIn("runId", salvage_reserve)
        self.assertNotIn("stepFingerprint", salvage_reserve)

        salvage_settle = calls[2][1]
        self.assertTrue(salvage_settle["isSalvageTurn"])
        self.assertEqual(salvage_settle["preSalvageStepEstMicroUsd"], 9500)

        # Verify with client.cap(...) context manager & fallback_model degradation on 503
        degraded_seen: list[str] = []

        def down_transport(
            _m: str,
            _u: str,
            _h: dict[str, str],
            _b: str | None,
        ) -> tuple[int, dict[str, str], bytes]:
            return 503, {"content-type": "application/json"}, b'{"error":"INTERNAL"}'

        degrading_client = MeterHoldClient(
            "https://gate.example",
            transport=down_transport,
            on_unavailable={"fallback_model": "gpt-5.2-mini"},
            on_degraded=lambda err: degraded_seen.append(err.code),
        )
        with degrading_client.cap(tenant_id="acme", model="gpt-5.2", max_output_tokens=128) as view:
            self.assertEqual(view.approved_model, "gpt-5.2-mini")
            self.assertTrue(view.downgraded)
            view.settle(input_tokens=10, output_tokens=5)
        self.assertEqual(degraded_seen, ["INTERNAL"])

        # Verify fail-open keeps requested model and fail-closed re-raises MeterHoldUnavailableError
        fail_open_client = MeterHoldClient("https://gate.example", transport=down_transport, on_unavailable="fail-open")
        open_res = fail_open_client.with_cap(
            {"tenant_id": "acme", "model": "gpt-5.2", "max_output_tokens": 64},
            lambda v: {"output": v.approved_model},
        )
        self.assertEqual(open_res.output, "gpt-5.2")
        self.assertFalse(open_res.receipt["actualMicroUsd"])

        fail_closed_client = MeterHoldClient(
            "https://gate.example",
            transport=down_transport,
            on_unavailable="fail-closed",
        )
        with self.assertRaises(MeterHoldUnavailableError):
            fail_closed_client.with_cap(
                {"tenant_id": "acme", "model": "gpt-5.2", "max_output_tokens": 64},
                lambda _v: {"output": "unreachable"},
            )

        # Verify double-salvage prevention and exception cancellation inside `with client.cap(...)`
        reserve_attempts = 0
        settled_outcomes: list[str] = []

        class ObjectTransport:
            def reserve(self, _body: dict[str, Any]) -> dict[str, Any]:
                nonlocal reserve_attempts
                reserve_attempts += 1
                if reserve_attempts <= 2:
                    return {
                        "ok": False,
                        "code": "LOOP_DETECTED" if reserve_attempts == 1 else "BUDGET_EXCEEDED",
                        "status": 429,
                        "body": {"error": "LOOP_DETECTED" if reserve_attempts == 1 else "BUDGET_EXCEEDED"},
                    }
                return {"ok": True, "value": _reserve_payload()}

            def settle(self, body: dict[str, Any]) -> dict[str, Any]:
                settled_outcomes.append(str(body.get("outcome")))
                return {"ok": True, "value": _receipt_payload(actualMicroUsd=0)}

        obj_client = MeterHoldClient(transport=ObjectTransport())
        with self.assertRaises(MeterHoldDeniedError) as denied_ctx:
            obj_client.with_cap(
                {
                    "tenant_id": "acme",
                    "model": "gpt-5.2",
                    "max_output_tokens": 256,
                    "on_loop_or_run_cap": "salvage-final-answer",
                    "fallback_model": "gpt-5.2-mini",
                },
                lambda _v: {"output": "nope"},
            )
        self.assertEqual(denied_ctx.exception.code, "LOOP_DETECTED")
        self.assertEqual(reserve_attempts, 2)

        with self.assertRaises(RuntimeError):
            with obj_client.cap(tenant_id="acme", model="gpt-5.2", max_output_tokens=64):
                raise RuntimeError("caller exploded")
        self.assertEqual(settled_outcomes, ["CANCELLED"])

    def test_status_and_missing_methods_on_object_transport_raise_config_error(self) -> None:
        class ReserveSettleOnlyTransport:
            def reserve(self, _body: dict[str, Any]) -> dict[str, Any]:
                return {"ok": True, "value": _reserve_payload()}

            def settle(self, _body: dict[str, Any]) -> dict[str, Any]:
                return {"ok": True, "value": _receipt_payload()}

        client = MeterHoldClient(transport=ReserveSettleOnlyTransport())
        with self.assertRaises(MeterHoldConfigError) as status_ctx:
            client.status("acme")
        self.assertIn("status", str(status_ctx.exception))

        empty_client = MeterHoldClient(transport=object())
        with self.assertRaises(MeterHoldConfigError):
            empty_client.reserve(tenant_id="acme", model="gpt-5.2", max_output_tokens=32)
        with self.assertRaises(MeterHoldConfigError):
            empty_client.settle(reservation_id="res_01", output_tokens=10)

    def test_hold_action_held_replay_conflict_and_retryable_failure(self) -> None:
        calls: list[dict[str, Any]] = []
        script: list[tuple[int, dict[str, Any]]] = [
            (200, _reserve_payload(requestedModel="action:exa.search", approvedModel="action:exa.search")),
            (200, {"status": "SETTLED", "idempotent": False, "receipt": _receipt_payload()}),
            (
                200,
                _reserve_payload(
                    decision="DEDUPED_REPLAY",
                    chargedMicroUsd=0,
                    preventedMicroUsd=15_000,
                    cachedReceipt={"id": "cached_1"},
                ),
            ),
            (409, {"error": "IN_FLIGHT_CONFLICT", "retryAfterMs": 750}),
            (200, _reserve_payload()),
            (200, {"status": "CANCELLED", "idempotent": False, "receipt": _receipt_payload(actualMicroUsd=0)}),
        ]

        def transport(
            _m: str,
            _u: str,
            _h: dict[str, str],
            body: str | None,
        ) -> tuple[int, dict[str, str], bytes]:
            calls.append(json.loads(body or "{}"))
            status, payload = script.pop(0)
            return status, {"content-type": "application/json"}, json.dumps(payload).encode("utf-8")

        client = MeterHoldClient("https://gate.example", transport=transport)

        held = client.hold_action(
            {
                "tenant_id": "acme",
                "run_id": "run-1",
                "action": "exa.search",
                "est_micro_usd": 15_000,
                "receipt_summary": "exa ok",
            },
            lambda: "search-results",
        )
        self.assertEqual(held.decision, "HELD")
        self.assertEqual(held.value, "search-results")
        self.assertEqual(held.charged_micro_usd, 15_000)
        self.assertEqual(calls[1]["receiptSummary"], "exa ok")

        replay = client.hold_action(
            {"tenant_id": "acme", "run_id": "run-1", "action": "exa.search", "est_micro_usd": 15_000},
            lambda: self.fail("fn must not execute on DEDUPED_REPLAY"),
        )
        self.assertEqual(replay.decision, "DEDUPED_REPLAY")
        self.assertEqual(replay.charged_micro_usd, 0)
        self.assertEqual(replay.prevented_micro_usd, 15_000)
        self.assertEqual(replay.cached_receipt, {"id": "cached_1"})

        conflict = client.hold_action(
            {"tenant_id": "acme", "run_id": "run-1", "action": "exa.search", "est_micro_usd": 15_000},
            lambda: self.fail("fn must not execute on IN_FLIGHT_CONFLICT"),
        )
        self.assertEqual(conflict.decision, "IN_FLIGHT_CONFLICT")
        self.assertEqual(conflict.retry_after_ms, 750)

        def boom() -> str:
            raise ValueError("tool crashed")

        with self.assertRaises(ValueError):
            client.hold_action(
                {
                    "tenant_id": "acme",
                    "run_id": "run-1",
                    "action": "exa.search",
                    "est_micro_usd": 15_000,
                    "retryable_on_throw": True,
                },
                boom,
            )
        self.assertEqual(calls[-1]["outcome"], "FAILED_RETRYABLE")

    def test_hold_action_and_with_cap_never_cancel_or_degrade_after_callback_succeeds(self) -> None:
        # 1. hold_action retries transient 503 on settle(COMPLETED) once and succeeds without CANCELLED
        outcomes_retry: list[str] = []
        settle_calls_retry = 0

        class RetryOnceTransport:
            def reserve(self, _body: dict[str, Any]) -> dict[str, Any]:
                return {"ok": True, "value": _reserve_payload()}

            def settle(self, body: dict[str, Any]) -> dict[str, Any]:
                nonlocal settle_calls_retry
                settle_calls_retry += 1
                outcomes_retry.append(str(body.get("outcome")))
                if settle_calls_retry == 1:
                    return {"ok": False, "code": "UNAVAILABLE", "status": 503, "body": {"error": "UNAVAILABLE"}}
                return {"ok": True, "value": _receipt_payload(actualMicroUsd=5_000)}

        client_retry = MeterHoldClient(transport=RetryOnceTransport())
        cb_runs = 0

        def _paid_action() -> str:
            nonlocal cb_runs
            cb_runs += 1
            return "charged-once"

        held = client_retry.hold_action(
            {"tenant_id": "acme", "run_id": "r1", "action": "exa.search", "est_micro_usd": 5_000},
            _paid_action,
        )
        self.assertEqual(held.value, "charged-once")
        self.assertEqual(cb_runs, 1)
        self.assertEqual(outcomes_retry, ["COMPLETED", "COMPLETED"])

        # 2. hold_action when both settle(COMPLETED) attempts fail with 503 re-raises and NEVER sends CANCELLED
        outcomes_fail: list[str] = []

        class AlwaysFailSettleTransport:
            def reserve(self, _body: dict[str, Any]) -> dict[str, Any]:
                return {"ok": True, "value": _reserve_payload()}

            def settle(self, body: dict[str, Any]) -> dict[str, Any]:
                outcomes_fail.append(str(body.get("outcome")))
                return {"ok": False, "code": "UNAVAILABLE", "status": 503, "body": {"error": "UNAVAILABLE"}}

        client_fail = MeterHoldClient(transport=AlwaysFailSettleTransport(), on_unavailable="fail-open")
        with self.assertRaises(MeterHoldUnavailableError):
            client_fail.hold_action(
                {"tenant_id": "acme", "run_id": "r1", "action": "exa.search", "est_micro_usd": 5_000},
                lambda: "completed-side-effect",
            )
        self.assertEqual(outcomes_fail, ["COMPLETED", "COMPLETED"])

        # 3. with_cap when fn() succeeds and settle(COMPLETED) raises 503 does NOT cancel and does NOT degrade/re-run fn()
        cap_outcomes: list[str] = []
        cap_fn_calls = 0

        class FailCapSettleTransport:
            def reserve(self, _body: dict[str, Any]) -> dict[str, Any]:
                return {"ok": True, "value": _reserve_payload()}

            def settle(self, body: dict[str, Any]) -> dict[str, Any]:
                cap_outcomes.append(str(body.get("outcome")))
                return {"ok": False, "code": "UNAVAILABLE", "status": 503, "body": {"error": "UNAVAILABLE"}}

        degrading_cap_client = MeterHoldClient(
            transport=FailCapSettleTransport(),
            on_unavailable="fail-open",
        )

        def _cap_fn(_view: Any) -> dict[str, Any]:
            nonlocal cap_fn_calls
            cap_fn_calls += 1
            return {"output": "llm-done", "input_tokens": 20, "output_tokens": 10}

        with self.assertRaises(MeterHoldUnavailableError):
            degrading_cap_client.with_cap(
                {"tenant_id": "acme", "model": "gpt-5.2", "max_output_tokens": 64},
                _cap_fn,
            )
        self.assertEqual(cap_fn_calls, 1)
        self.assertEqual(cap_outcomes, ["COMPLETED"])


class TestAsyncMeterHoldClient(unittest.IsolatedAsyncioTestCase):
    async def test_raises_config_error_mentioning_meterhold_async_extra_when_httpx_missing(self) -> None:
        with patch.dict(sys.modules, {"httpx": None}):
            with self.assertRaises(MeterHoldConfigError) as ctx:
                AsyncMeterHoldClient("https://gate.example")
            self.assertIn('pip install "meterhold[async]"', str(ctx.exception))

    async def test_async_client_lifecycle_acap_ahold_action_and_async_iterator(self) -> None:
        requests: list[tuple[str, str, dict[str, str], dict[str, Any]]] = []

        async def async_transport(
            method: str,
            url: str,
            headers: dict[str, str],
            body: str | None,
        ) -> tuple[int, dict[str, str], bytes]:
            await asyncio.sleep(0)
            parsed = json.loads(body) if body else {}
            requests.append((method, url, headers, parsed))
            if method == "GET":
                return (
                    200,
                    {"content-type": "application/json"},
                    json.dumps(
                        {
                            "tenantId": "acme",
                            "period": "2026-12",
                            "hardCapMicroUsd": 200_000,
                            "spentMicroUsd": 1_000,
                            "reservedMicroUsd": 0,
                            "remainingMicroUsd": 199_000,
                            "status": "ACTIVE",
                        }
                    ).encode("utf-8"),
                )
            if url.endswith("/v1/reserve"):
                return 200, {"content-type": "application/json"}, json.dumps(_reserve_payload()).encode("utf-8")
            return (
                200,
                {"content-type": "application/json"},
                json.dumps({"status": "SETTLED", "idempotent": False, "receipt": _receipt_payload()}).encode("utf-8"),
            )

        creds = AwsCredentials("AKIA_ASYNC", "SECRET_ASYNC")
        async with AsyncMeterHoldClient(
            "https://abc.lambda-url.us-west-2.on.aws",
            sigv4=True,
            credentials=creds,
            async_transport=async_transport,
        ) as gate:
            st = await gate.status("acme")
            self.assertEqual(st.remaining_micro_usd, 199_000)

            async with gate.acap(tenant_id="acme", model="gpt-5.2", max_output_tokens=128) as view:
                self.assertEqual(view.approved_model, "gpt-5.2")
                await view.settle(input_tokens=30, output_tokens=15)

            cap_res = await gate.with_cap(
                {"tenant_id": "acme", "model": "gpt-5.2", "max_output_tokens": 64},
                lambda v: asyncio.sleep(0, result={"output": f"ok:{v.approved_model}", "output_tokens": 8}),
            )
            self.assertEqual(cap_res.output, "ok:gpt-5.2")

            async def run_tool() -> str:
                await asyncio.sleep(0)
                return "paid-tool-done"

            held = await gate.ahold_action(
                {"tenant_id": "acme", "run_id": "r1", "action": "exa.search", "est_micro_usd": 5_000},
                run_tool,
            )
            self.assertEqual(held.decision, "HELD")
            self.assertEqual(held.value, "paid-tool-done")

            # Verify wrap_async_iterator with settle_partial_on_abort=True
            reserved = await gate.reserve(tenant_id="acme", model="gpt-5.2", max_output_tokens=64)
            lease: AsyncReservationLease = gate.open_lease(reserved)

            async def stream_chunks() -> AsyncIterator[str]:
                yield "hello "
                yield "world!"
                raise ConnectionError("stream dropped mid-flight")

            seen_chunks: list[str] = []
            with self.assertRaises(ConnectionError):
                async for part in wrap_async_iterator(
                    lease,
                    stream_chunks(),
                    settle_partial_on_abort=True,
                    estimated_input_tokens=90,
                ):
                    seen_chunks.append(part)
            self.assertEqual(seen_chunks, ["hello ", "world!"])

        # SigV4 lambda target auto-inferred on async transport requests
        self.assertIn("/us-west-2/lambda/aws4_request", requests[0][2]["Authorization"])
        # Final request settled partial stream usage as COMPLETED instead of CANCELLED
        final_settle = requests[-1][3]
        self.assertEqual(final_settle["outcome"], "COMPLETED")
        self.assertEqual(final_settle["inputTokens"], 90)
        self.assertEqual(final_settle["outputTokens"], 3)  # ceil(12 / 4)

    async def test_lazy_httpx_async_client_integration_when_httpx_installed(self) -> None:
        closed = False
        sent: list[tuple[str, str]] = []

        class FakeHttpxResponse:
            def __init__(self, status_code: int, content: bytes) -> None:
                self.status_code = status_code
                self.content = content
                self.headers: dict[str, str] = {"content-type": "application/json"}

        class FakeAsyncClient:
            def __init__(self, **kwargs: Any) -> None:
                self.kwargs = kwargs

            async def request(
                self,
                method: str,
                url: str,
                *,
                headers: dict[str, str] | None = None,
                content: bytes | None = None,
            ) -> FakeHttpxResponse:
                sent.append((method, url))
                return FakeHttpxResponse(200, json.dumps(_reserve_payload()).encode("utf-8"))

            async def aclose(self) -> None:
                nonlocal closed
                closed = True

        fake_httpx = types.ModuleType("httpx")
        fake_httpx.AsyncClient = FakeAsyncClient  # type: ignore[attr-defined]
        fake_httpx.TimeoutException = TimeoutError  # type: ignore[attr-defined]
        fake_httpx.HTTPError = OSError  # type: ignore[attr-defined]

        with patch.dict(sys.modules, {"httpx": fake_httpx}):
            async with AsyncMeterHoldClient("https://gate.example", api_key="k") as client:
                res = await client.reserve(tenant_id="acme", model="gpt-5.2", max_output_tokens=32)
                self.assertEqual(res.reservation_id, "res_01")

        self.assertEqual(sent, [("POST", "https://gate.example/v1/reserve")])
        self.assertTrue(closed)

    async def test_async_lease_single_flight_deduplication(self) -> None:
        settle_calls = 0

        async def post_settle(_body: dict[str, Any]) -> dict[str, Any]:
            nonlocal settle_calls
            settle_calls += 1
            await asyncio.sleep(0.01)
            return _receipt_payload()

        async with AsyncReservationLease("res_concurrent", "gpt-5.2", False, post_settle) as lease:
            r1, r2 = await asyncio.gather(
                lease.settle(output_tokens=10),
                lease.settle(output_tokens=99),
            )
            self.assertEqual(r1["reservationId"], "res_01")
            self.assertEqual(r2["reservationId"], "res_01")
        self.assertEqual(settle_calls, 1)

    async def test_status_and_missing_methods_on_async_object_transport_raise_config_error(self) -> None:
        class AsyncReserveSettleOnlyTransport:
            async def reserve(self, _body: dict[str, Any]) -> dict[str, Any]:
                return {"ok": True, "value": _reserve_payload()}

            async def settle(self, _body: dict[str, Any]) -> dict[str, Any]:
                return {"ok": True, "value": _receipt_payload()}

        client = AsyncMeterHoldClient(async_transport=AsyncReserveSettleOnlyTransport())
        with self.assertRaises(MeterHoldConfigError) as status_ctx:
            await client.status("acme")
        self.assertIn("status", str(status_ctx.exception))

        empty_client = AsyncMeterHoldClient(async_transport=object())
        with self.assertRaises(MeterHoldConfigError):
            await empty_client.reserve(tenant_id="acme", model="gpt-5.2", max_output_tokens=32)
        with self.assertRaises(MeterHoldConfigError):
            await empty_client.settle(reservation_id="res_01", output_tokens=10)

    async def test_wrap_iterator_and_wrap_async_iterator_ignore_nan_inf_bool_and_negative_estimates(self) -> None:
        sync_actions: list[dict[str, Any]] = []

        def make_sync_lease() -> ReservationLease:
            return ReservationLease(
                "res_nan_sync",
                "gpt-5.2",
                False,
                lambda body: (sync_actions.append(body), _receipt_payload())[1],
            )

        # Sync normal completion with NaN / inf / -5 / True char estimates
        weird_chunks = [float("nan"), float("inf"), float("-inf"), -5, True, 8]
        list(
            wrap_iterator(
                make_sync_lease(),
                weird_chunks,
                usage={"input_tokens": 25},
                estimate_chunk_output_chars=lambda c: c,  # type: ignore[arg-type,return-value]
            )
        )
        self.assertEqual(sync_actions[-1]["outcome"], "COMPLETED")
        self.assertEqual(sync_actions[-1]["inputTokens"], 25)
        self.assertEqual(sync_actions[-1]["outputTokens"], 2)

        # Sync partial abort with NaN estimated_input_tokens and NaN char estimate
        sync_actions.clear()
        it = wrap_iterator(
            make_sync_lease(),
            iter([float("nan"), 100]),
            settle_partial_on_abort=True,
            estimated_input_tokens=float("nan"),  # type: ignore[arg-type]
            estimate_chunk_output_chars=lambda c: c,  # type: ignore[arg-type,return-value]
        )
        next(it)
        it.close()  # type: ignore[attr-defined]
        self.assertEqual(sync_actions[-1], {"reservationId": "res_nan_sync", "outcome": "COMPLETED", "outputTokens": 1})

        # Async partial abort with negative / inf / bool estimated_input_tokens and inf char estimate
        for bad_est_in in (-10, float("inf"), True):
            async_actions: list[dict[str, Any]] = []

            async def post_async_settle(body: dict[str, Any]) -> dict[str, Any]:
                async_actions.append(body)
                return _receipt_payload()

            alease = AsyncReservationLease("res_nan_async", "gpt-5.2", False, post_async_settle)

            async def _asrc() -> AsyncIterator[Any]:
                yield float("inf")
                yield 20

            agen = wrap_async_iterator(
                alease,
                _asrc(),
                settle_partial_on_abort=True,
                estimated_input_tokens=bad_est_in,  # type: ignore[arg-type]
                estimate_chunk_output_chars=lambda c: c,  # type: ignore[arg-type,return-value]
            )
            await anext(agen)
            await agen.aclose()  # type: ignore[attr-defined]
            self.assertEqual(
                async_actions[-1],
                {"reservationId": "res_nan_async", "outcome": "COMPLETED", "outputTokens": 1},
            )

    async def test_async_lease_retry_default_partial_stream_and_no_cancel_after_callback_succeeds(self) -> None:
        # 1. AsyncReservationLease remains open and retryable after transient MeterHoldUnavailableError
        attempts = 0

        async def flaky_async_settle(body: dict[str, Any]) -> dict[str, Any]:
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise MeterHoldUnavailableError("UNAVAILABLE", 503, {"error": "UNAVAILABLE"})
            return _receipt_payload(actualMicroUsd=int(body.get("actualMicroUsd", 1200)))

        alease = AsyncReservationLease("res_async_flaky", "gpt-5.2", False, flaky_async_settle)
        with self.assertRaises(MeterHoldUnavailableError):
            await alease.settle(actual_micro_usd=3300)
        self.assertFalse(alease.is_settled)
        rec = await alease.settle(actual_micro_usd=3300)
        self.assertEqual(rec.actual_micro_usd, 3300)
        self.assertTrue(alease.is_settled)
        self.assertEqual(attempts, 2)

        # 2. wrap_async_iterator defaults to settle_partial_on_abort=True (COMPLETED after >=1 chunk, CANCELLED if 0 chunks or False)
        async_actions: list[dict[str, Any]] = []

        async def record_settle(body: dict[str, Any]) -> dict[str, Any]:
            async_actions.append(body)
            return _receipt_payload()

        async def two_chunks() -> AsyncIterator[str]:
            yield "12345"
            yield "67890"

        agen_default = wrap_async_iterator(
            AsyncReservationLease("res_def", "gpt-5.2", False, record_settle),
            two_chunks(),
            estimated_input_tokens=40.2,  # type: ignore[arg-type]
        )
        self.assertEqual(await anext(agen_default), "12345")
        await agen_default.aclose()  # type: ignore[attr-defined]
        self.assertEqual(
            async_actions[-1],
            {"reservationId": "res_def", "outcome": "COMPLETED", "inputTokens": 41, "outputTokens": 2},
        )

        agen_opt_out = wrap_async_iterator(
            AsyncReservationLease("res_optout", "gpt-5.2", False, record_settle),
            two_chunks(),
            settle_partial_on_abort=False,
        )
        self.assertEqual(await anext(agen_opt_out), "12345")
        await agen_opt_out.aclose()  # type: ignore[attr-defined]
        self.assertEqual(async_actions[-1], {"reservationId": "res_optout", "outcome": "CANCELLED"})

        # 3. Async ahold_action retries transient 503 settle once and NEVER sends CANCELLED; with_cap NEVER cancels or re-runs fn()
        ahold_outcomes: list[str] = []

        class AsyncFlakyActionTransport:
            def __init__(self, fail_times: int) -> None:
                self.fail_times = fail_times
                self.calls = 0

            async def reserve(self, _body: dict[str, Any]) -> dict[str, Any]:
                return {"ok": True, "value": _reserve_payload()}

            async def settle(self, body: dict[str, Any]) -> dict[str, Any]:
                self.calls += 1
                ahold_outcomes.append(str(body.get("outcome")))
                if self.calls <= self.fail_times:
                    return {"ok": False, "code": "UNAVAILABLE", "status": 503, "body": {"error": "UNAVAILABLE"}}
                return {"ok": True, "value": _receipt_payload(actualMicroUsd=2_000)}

        async_retry_client = AsyncMeterHoldClient(async_transport=AsyncFlakyActionTransport(fail_times=1))
        held = await async_retry_client.ahold_action(
            {"tenant_id": "acme", "run_id": "r1", "action": "exa.search", "est_micro_usd": 2_000},
            lambda: asyncio.sleep(0, result="async-ok"),
        )
        self.assertEqual(held.value, "async-ok")
        self.assertEqual(ahold_outcomes, ["COMPLETED", "COMPLETED"])

        ahold_outcomes.clear()
        async_fail_client = AsyncMeterHoldClient(
            async_transport=AsyncFlakyActionTransport(fail_times=5),
            on_unavailable="fail-open",
        )
        with self.assertRaises(MeterHoldUnavailableError):
            await async_fail_client.ahold_action(
                {"tenant_id": "acme", "run_id": "r1", "action": "exa.search", "est_micro_usd": 2_000},
                lambda: asyncio.sleep(0, result="async-side-effect"),
            )
        self.assertEqual(ahold_outcomes, ["COMPLETED", "COMPLETED"])

        ahold_outcomes.clear()
        fn_runs = 0

        async def _async_cap_fn(_view: Any) -> dict[str, Any]:
            nonlocal fn_runs
            fn_runs += 1
            return {"output": "async-llm-done", "input_tokens": 10, "output_tokens": 5}

        with self.assertRaises(MeterHoldUnavailableError):
            await async_fail_client.with_cap(
                {"tenant_id": "acme", "model": "gpt-5.2", "max_output_tokens": 64},
                _async_cap_fn,
            )
        self.assertEqual(fn_runs, 1)
        self.assertEqual(ahold_outcomes, ["COMPLETED"])


if __name__ == "__main__":
    unittest.main()
