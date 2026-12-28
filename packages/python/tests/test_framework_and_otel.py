"""Unit tests for frozen MeterHoldContext, MeterHoldAsgiMiddleware, guard_agent_step, and OTel helpers."""

from __future__ import annotations

import asyncio
from dataclasses import FrozenInstanceError
import inspect
import json
from pathlib import Path
import unittest
from typing import Any

from meterhold import (
    AsyncMeterHoldClient,
    MeterHoldAsgiMiddleware,
    MeterHoldClient,
    MeterHoldContext,
    MeterHoldDeniedError,
    format_meterhold_baggage,
    get_meterhold_context,
    get_typed_meterhold_context,
    guard_agent_step,
    hash_step,
    meterhold_context,
    record_reserve_attributes,
    record_settlement_attributes,
)
import meterhold.integrations.agents as agents_mod
from meterhold.integrations.agents import (
    _AsyncStepGateAdapter,
    _SyncStepGateAdapter,
    get_current_lease_view,
)
import meterhold.integrations.fastapi as fastapi_mod
try:
    from test_tranche import FakeLedgerBackend
except ImportError:
    from tests.test_tranche import FakeLedgerBackend


class TestFrameworkAndOtel(unittest.IsolatedAsyncioTestCase):
    async def test_asgi_middleware_isolation_passthrough_and_baggage_conflict(self) -> None:
        fastapi_src = Path(fastapi_mod.__file__).read_text(encoding="utf-8")
        self.assertNotIn("import fastapi", fastapi_src)
        self.assertNotIn("from fastapi", fastapi_src)
        self.assertNotIn("import starlette", fastapi_src)
        self.assertNotIn("from starlette", fastapi_src)

        async def echo_app(scope: dict[str, Any], receive: Any, send: Any) -> None:
            if scope["type"] == "lifespan":
                await send({"type": "lifespan.startup.complete"})
                return
            await asyncio.sleep(0.005)
            ctx_map = dict(get_meterhold_context())
            typed_ctx = get_typed_meterhold_context()
            if scope["type"] == "websocket":
                await send({"type": "websocket.accept"})
                await send(
                    {
                        "type": "websocket.send",
                        "text": json.dumps({"tenant": typed_ctx.tenant_id, "ctx": ctx_map}),
                    }
                )
                return
            payload = json.dumps(
                {
                    "tenant_id": typed_ctx.tenant_id,
                    "root_run_id": typed_ctx.root_run_id,
                    "max_root_run_micro_usd": typed_ctx.max_root_run_micro_usd,
                    "raw": ctx_map,
                }
            ).encode("utf-8")
            await send(
                {
                    "type": "http.response.start",
                    "status": 200,
                    "headers": [(b"content-type", b"application/json")],
                }
            )
            await send({"type": "http.response.body", "body": payload, "more_body": False})

        def extract_tenant(scope: Any) -> str | None:
            for key, val in scope.get("headers", []):
                if bytes(key).lower() == b"x-auth-tenant":
                    return bytes(val).decode("utf-8")
            return None

        middleware = MeterHoldAsgiMiddleware(
            echo_app,
            extract_tenant=extract_tenant,
            cost_category="COGS",
        )
        self.assertFalse(hasattr(middleware, "__dict__"), "MeterHoldAsgiMiddleware must define __slots__")

        async def invoke_http(headers: list[tuple[bytes, bytes]]) -> tuple[int, dict[str, Any]]:
            sent: list[dict[str, Any]] = []

            async def receive() -> dict[str, Any]:
                return {"type": "http.request", "body": b"", "more_body": False}

            async def send(msg: dict[str, Any]) -> None:
                sent.append(msg)

            await middleware({"type": "http", "method": "POST", "path": "/chat", "headers": headers}, receive, send)
            start = next(m for m in sent if m["type"] == "http.response.start")
            body = b"".join(m.get("body", b"") for m in sent if m["type"] == "http.response.body")
            return int(start["status"]), json.loads(body.decode("utf-8"))

        # 1. Lifespan scopes pass straight through
        lifespan_msgs: list[dict[str, Any]] = []
        await middleware({"type": "lifespan"}, lambda: asyncio.sleep(0), lambda m: _append_async(lifespan_msgs, m))
        self.assertEqual(lifespan_msgs, [{"type": "lifespan.startup.complete"}])

        # 2. Unauthenticated or whitespace tenant passes through WITHOUT hydrating spoofed baggage
        spoof_baggage = format_meterhold_baggage(
            tenant_id="spoofed",
            root_run_id="root-spoof",
            max_root_run_micro_usd=999_999,
        ).encode("utf-8")
        status_none, body_none = await invoke_http([(b"baggage", spoof_baggage)])
        self.assertEqual(status_none, 200)
        self.assertEqual(body_none, {"tenant_id": None, "root_run_id": None, "max_root_run_micro_usd": None, "raw": {}})

        status_blank, body_blank = await invoke_http([(b"x-auth-tenant", b"   "), (b"baggage", spoof_baggage)])
        self.assertEqual(status_blank, 200)
        self.assertEqual(body_blank["raw"], {})

        # 3. Concurrent requests stay strictly isolated with their own tenant + baggage rootRun
        async def run_for_tenant(idx: int) -> tuple[int, dict[str, Any]]:
            tid = f"tenant-{idx}"
            bag = format_meterhold_baggage(
                tenant_id=tid,
                root_run_id=f"root-{idx}",
                max_root_run_micro_usd=10_000 * (idx + 1),
            ).encode("utf-8")
            return await invoke_http([(b"x-auth-tenant", tid.encode("utf-8")), (b"baggage", bag)])

        concurrent = await asyncio.gather(*(run_for_tenant(i) for i in range(8)))
        for idx, (st, payload) in enumerate(concurrent):
            self.assertEqual(st, 200)
            self.assertEqual(payload["tenant_id"], f"tenant-{idx}")
            self.assertEqual(payload["root_run_id"], f"root-{idx}")
            self.assertEqual(payload["max_root_run_micro_usd"], 10_000 * (idx + 1))
            self.assertEqual(payload["raw"]["cost_category"], "COGS")

        self.assertEqual(dict(get_meterhold_context()), {})

        # 4. Conflicting meterhold-tenant or malformed meterhold-* baggage short-circuits HTTP 400
        bad_status, bad_body = await invoke_http(
            [
                (b"x-auth-tenant", b"acme"),
                (b"baggage", b"meterhold-tenant=other,meterhold-root-run=r1,meterhold-root-cap=50000"),
            ]
        )
        self.assertEqual(bad_status, 400)
        self.assertEqual(bad_body["error"], "VALIDATION_ERROR")

        malformed_status, malformed_body = await invoke_http(
            [
                (b"x-auth-tenant", b"acme"),
                (b"baggage", b"meterhold-tenant=%ZZ"),
            ]
        )
        self.assertEqual(malformed_status, 400)
        self.assertEqual(malformed_body["error"], "VALIDATION_ERROR")

        # 5. WebSocket scope closes cleanly before self.app runs on baggage mismatch
        ws_sent: list[dict[str, Any]] = []
        await middleware(
            {
                "type": "websocket",
                "headers": [
                    (b"x-auth-tenant", b"acme"),
                    (b"baggage", b"meterhold-tenant=intruder"),
                ],
            },
            lambda: asyncio.sleep(0),
            lambda m: _append_async(ws_sent, m),
        )
        self.assertEqual(len(ws_sent), 1)
        self.assertEqual(ws_sent[0]["type"], "websocket.close")

    async def test_guard_agent_step_preserves_signature_and_adapts_tranche_and_client_sync_and_async(self) -> None:
        agents_src = Path(agents_mod.__file__).read_text(encoding="utf-8")
        self.assertNotIn("import langgraph", agents_src)
        self.assertNotIn("from langgraph", agents_src)
        self.assertTrue(inspect.isclass(_SyncStepGateAdapter))
        self.assertTrue(inspect.isclass(_AsyncStepGateAdapter))

        # Frozen MeterHoldContext + slotted _MeterHoldContextManager + MappingProxyType backward compatibility
        cm = meterhold_context(tenant_id="acme", run_id="run-ctx", cost_category="COGS")
        self.assertFalse(hasattr(cm, "__dict__"), "_MeterHoldContextManager must define __slots__")
        with cm as raw_ctx:
            with self.assertRaises(TypeError):
                raw_ctx["tenant_id"] = "mutated"  # type: ignore[index]
            typed = get_typed_meterhold_context()
            self.assertIsInstance(typed, MeterHoldContext)
            self.assertEqual(typed.tenant_id, "acme")
            self.assertEqual(typed.run_id, "run-ctx")
            self.assertEqual(typed.cost_category, "COGS")
            with self.assertRaises(FrozenInstanceError):
                typed.tenant_id = "mutated"  # type: ignore[misc]

        # 1. Sync RunTranche + signature preservation + deterministic step_fingerprint + salvage-final-answer
        sync_backend = FakeLedgerBackend()
        sync_client = MeterHoldClient(transport=sync_backend)
        seen_views: list[tuple[str, bool, bool]] = []

        with sync_client.tranche(
            tenant_id="acme",
            run_id="run-lg-sync",
            run_hard_cap_micro_usd=200_000,
        ) as tranche:

            def research_node(state: dict[str, Any], *, max_results: int = 3) -> dict[str, Any]:
                """Execute governed research turn."""
                view = get_current_lease_view()
                assert view is not None
                seen_views.append((view.approved_model, view.is_salvage_turn, view.disable_tools))
                return {
                    "answer": f"{view.approved_model}:{max_results}",
                    "usage": {"input_tokens": 200, "output_tokens": 50},
                }

            orig_sig = inspect.signature(research_node)
            orig_annotations = dict(research_node.__annotations__)
            wrapped_sync = guard_agent_step(
                tranche,
                step_name="research_node",
                model="gpt-5.2",
                on_loop_or_run_cap="salvage-final-answer",
                state_to_args=lambda state, *, max_results=3: {"query_id": state["query_id"], "k": max_results},
            )(research_node)

            self.assertEqual(inspect.signature(wrapped_sync), orig_sig)
            self.assertEqual(inspect.signature(wrapped_sync, follow_wrapped=False), orig_sig)
            self.assertEqual(wrapped_sync.__name__, "research_node")
            self.assertEqual(wrapped_sync.__doc__, "Execute governed research turn.")
            self.assertEqual(wrapped_sync.__annotations__, orig_annotations)

            # 3 identical query_id steps -> 3rd triggers local tranche loop detection and runs salvage-final-answer!
            r1 = wrapped_sync({"query_id": "q-1", "secret_prompt": "TOP_SECRET_1"}, max_results=5)
            r2 = wrapped_sync({"query_id": "q-1", "secret_prompt": "TOP_SECRET_2"}, max_results=5)
            r3 = wrapped_sync({"query_id": "q-1", "secret_prompt": "TOP_SECRET_3"}, max_results=5)
            self.assertEqual(r1["answer"], "gpt-5.2:5")
            self.assertEqual(r2["answer"], "gpt-5.2:5")
            self.assertEqual(r3["answer"], "gpt-5.2-mini:5")
            self.assertEqual(
                seen_views,
                [
                    ("gpt-5.2", False, False),
                    ("gpt-5.2", False, False),
                    ("gpt-5.2-mini", True, True),
                ],
            )
            self.assertIsNone(get_current_lease_view())

        # 2. Direct sync MeterHoldClient + default prompt-safe step_fingerprint (ignores raw state content)
        direct_backend = FakeLedgerBackend()
        direct_client = MeterHoldClient(transport=direct_backend)

        @guard_agent_step(
            direct_client,
            model="gpt-5.2",
            run_hard_cap_micro_usd=100_000,
        )
        def summarize_node(state: dict[str, Any]) -> dict[str, Any]:
            return {"summary": "done", "usage": {"input_tokens": 100, "output_tokens": 25}}

        with meterhold_context(tenant_id="acme", run_id="run-direct-sync", cost_category="COGS"):
            out = summarize_node({"messages": ["raw-user-secret-do-not-hash"]})
            self.assertEqual(out["summary"], "done")

        self.assertEqual(len(direct_backend.reserves), 1)
        self.assertEqual(
            direct_backend.reserves[0]["stepFingerprint"],
            hash_step("summarize_node", None),
        )
        self.assertEqual(direct_backend.reserves[0]["tenantId"], "acme")
        self.assertEqual(direct_backend.reserves[0]["costCategory"], "COGS")

        # Cross-tenant conflict fails closed with 400 VALIDATION_ERROR
        @guard_agent_step(direct_client, tenant_id="acme", model="gpt-5.2")
        def pinned_node(state: dict[str, Any]) -> dict[str, Any]:
            return state

        with meterhold_context(tenant_id="other-tenant"):
            with self.assertRaises(MeterHoldDeniedError) as conflict_ctx:
                pinned_node({})
            self.assertEqual(conflict_ctx.exception.code, "VALIDATION_ERROR")
            self.assertEqual(conflict_ctx.exception.status, 400)

        # 3. Async AsyncRunTranche & AsyncMeterHoldClient
        async_backend = FakeLedgerBackend()
        async_client = AsyncMeterHoldClient(async_transport=async_backend.async_transport())

        async def async_tool_node(state: dict[str, Any], limit: int = 10) -> dict[str, Any]:
            """Async governed node."""
            return {"items": limit, "usage": {"input_tokens": 80, "output_tokens": 20}}

        orig_async_sig = inspect.signature(async_tool_node)

        async with async_client.atranche(
            tenant_id="acme",
            run_id="run-lg-async",
            run_hard_cap_micro_usd=100_000,
        ) as atranche:
            wrapped_async_tranche = guard_agent_step(atranche, model="gpt-5.2-mini")(async_tool_node)
            self.assertEqual(inspect.signature(wrapped_async_tranche), orig_async_sig)
            res_at = await wrapped_async_tranche({"prompt": "secret"}, 4)
            self.assertEqual(res_at["items"], 4)

        self.assertEqual(len(async_backend.reserves), 1)
        self.assertEqual(len(async_backend.settles), 1)
        self.assertGreater(async_backend.settles[0]["actualMicroUsd"], 0)

        wrapped_async_client = guard_agent_step(
            async_client,
            model="gpt-5.2-mini",
            run_hard_cap_micro_usd=50_000,
        )(async_tool_node)
        self.assertEqual(inspect.signature(wrapped_async_client), orig_async_sig)
        async with meterhold_context(tenant_id="acme", run_id="run-client-async"):
            res_ac = await wrapped_async_client({"prompt": "secret"}, 7)
            self.assertEqual(res_ac["items"], 7)

        # 4. kind="action" defaults actualMicroUsd to estMicroUsd on settlement and honors explicit actual_micro_usd overrides (sync & async)
        action_sync_backend = FakeLedgerBackend()
        action_sync_client = MeterHoldClient(transport=action_sync_backend)

        @guard_agent_step(
            action_sync_client,
            step_name="exa.search",
            kind="action",
            est_micro_usd=6_500,
            run_hard_cap_micro_usd=50_000,
        )
        def search_action(query: str) -> dict[str, Any]:
            return {"results": [query]}

        @guard_agent_step(
            action_sync_client,
            step_name="firecrawl.scrape",
            kind="action",
            est_micro_usd=9_000,
            run_hard_cap_micro_usd=50_000,
        )
        def scrape_action_with_override(url: str) -> dict[str, Any]:
            return {"url": url, "actual_micro_usd": 4_200}

        with meterhold_context(tenant_id="acme", run_id="run-action-sync"):
            self.assertEqual(search_action("pricing"), {"results": ["pricing"]})
            self.assertEqual(
                scrape_action_with_override("https://example.com"),
                {"url": "https://example.com", "actual_micro_usd": 4_200},
            )

        self.assertEqual(len(action_sync_backend.settles), 2)
        self.assertEqual(action_sync_backend.settles[0]["outcome"], "COMPLETED")
        self.assertEqual(action_sync_backend.settles[0]["actualMicroUsd"], 6_500)
        self.assertEqual(action_sync_backend.settles[1]["outcome"], "COMPLETED")
        self.assertEqual(action_sync_backend.settles[1]["actualMicroUsd"], 4_200)

        action_async_backend = FakeLedgerBackend()
        action_async_client = AsyncMeterHoldClient(
            async_transport=action_async_backend.async_transport()
        )

        @guard_agent_step(
            action_async_client,
            step_name="stripe.lookup",
            kind="action",
            est_micro_usd=3_750,
            run_hard_cap_micro_usd=50_000,
        )
        async def async_action_default(customer_id: str) -> dict[str, Any]:
            return {"customer_id": customer_id}

        @guard_agent_step(
            action_async_client,
            step_name="stripe.metered",
            kind="action",
            est_micro_usd=8_000,
            run_hard_cap_micro_usd=50_000,
        )
        async def async_action_recorded(customer_id: str) -> dict[str, Any]:
            view = get_current_lease_view()
            assert view is not None
            view.record_usage(actual_micro_usd=1_900)
            return {"customer_id": customer_id}

        async with meterhold_context(tenant_id="acme", run_id="run-action-async"):
            self.assertEqual(await async_action_default("cus_1"), {"customer_id": "cus_1"})
            self.assertEqual(await async_action_recorded("cus_2"), {"customer_id": "cus_2"})

        self.assertEqual(len(action_async_backend.settles), 2)
        self.assertEqual(action_async_backend.settles[0]["outcome"], "COMPLETED")
        self.assertEqual(action_async_backend.settles[0]["actualMicroUsd"], 3_750)
        self.assertEqual(action_async_backend.settles[1]["outcome"], "COMPLETED")
        self.assertEqual(action_async_backend.settles[1]["actualMicroUsd"], 1_900)

    def test_otel_record_reserve_and_settlement_attributes(self) -> None:
        batch_attrs: dict[str, Any] = {}

        class BatchSpan:
            def set_attributes(self, attrs: dict[str, Any]) -> None:
                batch_attrs.update(attrs)

        shadow_reserve = {
            "reservationId": "res_sh_py",
            "tenantId": "pilot",
            "period": "2026-12",
            "requestedModel": "gpt-5.2",
            "approvedModel": "gpt-5.2",
            "estMicroUsd": 42_000,
            "downgraded": False,
            "tenantStatus": "SHADOW",
            "shadowMode": True,
            "shadowDecision": "WOULD_DENY",
            "shadowReason": "BUDGET_EXCEEDED",
            "suggestedModel": "gpt-5.2-mini",
            "expiresAt": "2026-12-27T01:00:00.000Z",
            "idempotent": False,
        }
        record_reserve_attributes(BatchSpan(), shadow_reserve, cost_category="COGS")
        self.assertEqual(
            batch_attrs,
            {
                "meterhold.reservation_id": "res_sh_py",
                "meterhold.tenant_id": "pilot",
                "meterhold.requested_model": "gpt-5.2",
                "meterhold.approved_model": "gpt-5.2",
                "meterhold.downgraded": False,
                "meterhold.est_micro_usd": 42_000,
                "meterhold.cost_category": "COGS",
                "meterhold.shadow_mode": True,
                "meterhold.shadow_decision": "WOULD_DENY",
                "meterhold.shadow_reason": "BUDGET_EXCEEDED",
                "meterhold.suggested_model": "gpt-5.2-mini",
            },
        )

        single_attrs: dict[str, Any] = {}

        class SingleAttrSpan:
            def set_attribute(self, key: str, value: Any) -> None:
                single_attrs[key] = value

        receipt = {
            "reservationId": "res_sh_py",
            "tenantId": "pilot",
            "period": "2026-12",
            "requestedModel": "gpt-5.2",
            "approvedModel": "gpt-5.2",
            "actualMicroUsd": 15_500,
            "preventedMicroUsd": 9_000,
            "costCategory": "COGS",
            "settledAfterExpiry": True,
            "settledAt": "2026-12-27T00:05:00.000Z",
        }
        record_settlement_attributes(SingleAttrSpan(), receipt)
        self.assertEqual(
            single_attrs,
            {
                "meterhold.reservation_id": "res_sh_py",
                "meterhold.tenant_id": "pilot",
                "meterhold.requested_model": "gpt-5.2",
                "meterhold.approved_model": "gpt-5.2",
                "meterhold.actual_micro_usd": 15_500,
                "meterhold.prevented_micro_usd": 9_000,
                "meterhold.cost_category": "COGS",
                "meterhold.settled_after_expiry": True,
            },
        )

        # Safe no-op on None
        record_reserve_attributes(None, shadow_reserve)
        record_settlement_attributes(None, receipt)


async def _append_async(target: list[dict[str, Any]], msg: dict[str, Any]) -> None:
    target.append(msg)


if __name__ == "__main__":
    unittest.main()
