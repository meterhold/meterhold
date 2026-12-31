import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startDevServer } from "../packages/cli/dist/commands/dev.js";
import { MeterHoldClient, MeterHoldDeniedError } from "../packages/sdk/dist/index.js";
import {
  AsyncLocalContextProvider,
  withMeterHoldContext,
  withRequestContext,
} from "../packages/sdk/dist/node/index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pythonSrcDir = path.join(repoRoot, "packages", "python", "src");
const pythonBin =
  process.env.PYTHON_BIN || (process.platform === "win32" ? "python" : "python3");
const dotnetHarnessProject = path.join(
  repoRoot,
  "packages",
  "dotnet",
  "tests",
  "MeterHold.PolyglotHarness",
  "MeterHold.PolyglotHarness.csproj",
);

function resolveDotnetBinary() {
  if (process.env.DOTNET_BIN) return process.env.DOTNET_BIN;
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const localDotnet = path.join(process.env.LOCALAPPDATA, "Microsoft", "dotnet", "dotnet.exe");
    if (existsSync(localDotnet)) return localDotnet;
  }
  const probe = spawnSync("dotnet", ["--list-sdks"], { stdio: "pipe", encoding: "utf8" });
  if (probe.status === 0 && probe.stdout.trim().length > 0) return "dotnet";
  return null;
}

const TENANT_ID = "polyglot-tenant";

const PYTHON_HARNESS = String.raw`
from __future__ import annotations

import json
import os
from types import SimpleNamespace

from meterhold import (
    KeepAliveHttpPool,
    MeterHoldClient,
    MeterHoldDeniedError,
    format_meterhold_baggage,
    meterhold_context,
    wrap_anthropic,
    wrap_openai,
)

endpoint = os.environ["METERHOLD_ENDPOINT"]
tenant_id = os.environ["METERHOLD_TENANT"]


class FakeStream:
    def __init__(self, items):
        self._items = list(items)
        self.closed = False

    def __iter__(self):
        yield from self._items

    def close(self):
        self.closed = True


class FakeAnthropicStreamManager:
    def __init__(self, texts):
        self._texts = list(texts)
        self.current_message_snapshot = SimpleNamespace(
            usage=SimpleNamespace(
                input_tokens=320,
                cache_read_input_tokens=80,
                cache_creation_input_tokens=40,
                output_tokens=1,
            )
        )
        self.closed = False

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.closed = True

    @property
    def text_stream(self):
        yield from self._texts

    def get_final_message(self):
        return SimpleNamespace(
            usage=SimpleNamespace(
                input_tokens=320,
                output_tokens=90,
                cache_read_input_tokens=80,
                cache_creation_input_tokens=40,
            )
        )


class FakeOpenAI:
    def __init__(self):
        self.calls = []
        parent = self

        class _ChatCompletions:
            def create(
                self,
                *,
                model,
                messages,
                max_tokens=None,
                stream=False,
                stream_options=None,
            ):
                parent.calls.append(
                    {
                        "model": model,
                        "stream": stream,
                        "stream_options": stream_options,
                    }
                )
                assert stream is True
                assert stream_options == {"include_usage": True}, f"missing stream_options: {stream_options}"
                chunks = [
                    SimpleNamespace(
                        choices=[SimpleNamespace(delta=SimpleNamespace(content="First partial chunk of text. "))],
                        usage=None,
                    ),
                    SimpleNamespace(
                        choices=[SimpleNamespace(delta=SimpleNamespace(content="Second partial chunk of text."))],
                        usage=None,
                    ),
                    SimpleNamespace(
                        choices=[],
                        usage=SimpleNamespace(
                            prompt_tokens=400,
                            completion_tokens=100,
                            prompt_tokens_details=SimpleNamespace(cached_tokens=100),
                            completion_tokens_details=SimpleNamespace(reasoning_tokens=20),
                        ),
                    ),
                ]
                return FakeStream(chunks)

        self.chat = SimpleNamespace(completions=_ChatCompletions())


class FakeAnthropic:
    def __init__(self):
        self.calls = []
        parent = self

        class _Messages:
            def create(self, *, model, messages, max_tokens=1024, stream=False):
                parent.calls.append({"op": "create", "model": model, "stream": stream})
                assert stream is True
                return FakeStream(
                    [
                        SimpleNamespace(
                            type="message_start",
                            message=SimpleNamespace(
                                usage=SimpleNamespace(
                                    input_tokens=500,
                                    cache_read_input_tokens=200,
                                    cache_creation_input_tokens=40,
                                    output_tokens=1,
                                )
                            ),
                        ),
                        SimpleNamespace(
                            type="content_block_delta",
                            delta=SimpleNamespace(type="text_delta", text="Merged "),
                        ),
                        SimpleNamespace(
                            type="content_block_delta",
                            delta=SimpleNamespace(type="text_delta", text="stream usage"),
                        ),
                        SimpleNamespace(
                            type="message_delta",
                            usage=SimpleNamespace(output_tokens=80),
                        ),
                        SimpleNamespace(type="message_stop"),
                    ]
                )

            def stream(self, *, model, messages, max_tokens=1024):
                parent.calls.append({"op": "stream", "model": model})
                return FakeAnthropicStreamManager(
                    [
                        "Partial streamed response before caller aborts early. ",
                        "Unread trailing text that is never consumed.",
                    ]
                )

        self.messages = _Messages()


with MeterHoldClient(endpoint) as gate:
    assert isinstance(gate._pool, KeepAliveHttpPool), "expected KeepAliveHttpPool transport"

    # 1. Keep-alive reserve/settle across GAAP buckets + status(...)
    res_cogs = gate.reserve(
        tenant_id=tenant_id,
        model="gpt-5.2",
        estimated_input_tokens=1_200,
        max_output_tokens=500,
        cost_category="COGS",
    )
    with gate.open_lease(res_cogs) as lease:
        receipt_cogs = lease.settle(input_tokens=1_000, output_tokens=400)
    assert receipt_cogs.cost_category == "COGS"
    assert receipt_cogs.actual_micro_usd > 0

    for category, model_id in (
        ("R_AND_D", "gpt-5.2-mini"),
        ("EVAL", "claude-haiku-4-5"),
        (None, "gpt-5.2-mini"),
    ):
        req = {
            "tenant_id": tenant_id,
            "model": model_id,
            "estimated_input_tokens": 800,
            "max_output_tokens": 200,
        }
        if category is not None:
            req["cost_category"] = category
        reserved = gate.reserve(req)
        with gate.open_lease(reserved) as lease:
            lease.settle(input_tokens=600, output_tokens=150)

    mid_status = gate.status(tenant_id)
    assert mid_status.tenant_id == tenant_id
    assert mid_status.reserved_micro_usd == 0
    assert (mid_status.cogs_spent_micro_usd or 0) > 0
    assert (mid_status.rnd_spent_micro_usd or 0) > 0
    assert (mid_status.eval_spent_micro_usd or 0) > 0
    assert (mid_status.unclassified_spent_micro_usd or 0) > 0

    # 2. W3C baggage cross-service root-run cap enforcement (max_root_run_micro_usd=50_000)
    baggage_hdr = format_meterhold_baggage(
        tenant_id=tenant_id,
        root_run_id="root-wf-polyglot",
        max_root_run_micro_usd=50_000,
    )
    child_ok = gate.reserve(
        tenant_id=tenant_id,
        kind="action",
        action_name="exa.search",
        est_micro_usd=35_000,
        max_output_tokens=0,
        run_id="baggage-child-1",
        run_hard_cap_micro_usd=100_000,
        cost_category="COGS",
        headers={"baggage": baggage_hdr},
    )
    gate.settle(
        reservation_id=child_ok.reservation_id,
        actual_micro_usd=35_000,
        outcome="COMPLETED",
    )

    root_denied_code = None
    root_denied_scope = None
    try:
        gate.reserve(
            tenant_id=tenant_id,
            kind="action",
            action_name="exa.search",
            est_micro_usd=25_000,
            max_output_tokens=0,
            run_id="baggage-child-2",
            run_hard_cap_micro_usd=100_000,
            cost_category="COGS",
            headers={"baggage": baggage_hdr},
        )
    except MeterHoldDeniedError as err:
        assert err.status == 429, f"expected 429, got {err.status}"
        root_denied_code = err.code
        root_denied_scope = err.body.get("scope")
        assert err.body.get("rootRunId") == "root-wf-polyglot"

    assert root_denied_code == "RUN_BUDGET_EXCEEDED"
    assert root_denied_scope == "root_run"

    # 3. Cross 80% softWarnPct (4_000_000 of 5_000_000) -> THROTTLED -> Python RunTranche local downgrade + receiptSummary
    push_action = gate.hold_action(
        {
            "tenant_id": tenant_id,
            "run_id": "py-soft-warn-cross",
            "action": "corpus.embed_batch",
            "est_micro_usd": 4_000_000,
            "actual_micro_usd": 4_000_000,
            "cost_category": "COGS",
        },
        lambda: "embedded",
    )
    assert push_action.decision == "HELD"
    throttled_status = gate.status(tenant_id)
    assert throttled_status.status == "THROTTLED", f"expected THROTTLED, got {throttled_status.status}"

    approved_models = []
    with gate.tranche(
        tenant_id=tenant_id,
        run_id="py-tranche-throttled",
        run_hard_cap_micro_usd=300_000,
        tranche_micro_usd=150_000,
        cost_category="COGS",
    ) as py_tranche:
        s1 = py_tranche.with_step(
            {"model": "gpt-5.2", "estimated_input_tokens": 2_000, "max_output_tokens": 1_000},
            lambda view: (
                approved_models.append((view.approved_model, view.downgraded)),
                {"output": "step-1", "input_tokens": 1_500, "output_tokens": 600},
            )[1],
        )
        assert s1.output == "step-1"

        s2 = py_tranche.with_step(
            {"model": "claude-sonnet-4-5", "estimated_input_tokens": 1_500, "max_output_tokens": 800},
            lambda view: (
                approved_models.append((view.approved_model, view.downgraded)),
                {"output": "step-2", "input_tokens": 1_200, "output_tokens": 500},
            )[1],
        )
        assert s2.output == "step-2"

        act = py_tranche.hold_action(
            {"action": "crm.lookup", "est_micro_usd": 5_000, "actual_micro_usd": 4_000},
            lambda: "acct-42",
        )
        assert act.value == "acct-42"

    assert approved_models == [
        ("gpt-5.2-mini", True),
        ("claude-haiku-4-5", True),
    ], f"unexpected approved_models: {approved_models}"

    # 4. wrap_openai & wrap_anthropic with meterhold_context, full streaming usage merge, and mid-stream early abort
    raw_oai = FakeOpenAI()
    wrapped_oai = wrap_openai(raw_oai, gate)

    before_oai_full = gate.status(tenant_id).spent_micro_usd
    with meterhold_context(
        tenant_id=tenant_id,
        cost_category="COGS",
        run_id="py-openai-full",
        run_hard_cap_micro_usd=200_000,
    ):
        oai_text = []
        for chunk in wrapped_oai.chat.completions.create(
            model="gpt-5.2-mini",
            messages=[{"role": "user", "content": "Summarize tenant gross margin"}],
            max_tokens=256,
            stream=True,
        ):
            if chunk.choices:
                oai_text.append(chunk.choices[0].delta.content or "")
    after_oai_full = gate.status(tenant_id)
    oai_full_delta = after_oai_full.spent_micro_usd - before_oai_full
    assert oai_full_delta > 0
    assert after_oai_full.reserved_micro_usd == 0

    before_oai_abort = after_oai_full.spent_micro_usd
    with meterhold_context(
        tenant_id=tenant_id,
        cost_category="COGS",
        run_id="py-openai-abort",
        run_hard_cap_micro_usd=200_000,
    ):
        with wrapped_oai.chat.completions.create(
            model="gpt-5.2-mini",
            messages=[{"role": "user", "content": "Draft a report then abort early"}],
            max_tokens=256,
            stream=True,
        ) as oai_stream:
            for chunk in oai_stream:
                if chunk.choices and chunk.choices[0].delta.content:
                    break
    after_oai_abort = gate.status(tenant_id)
    oai_abort_delta = after_oai_abort.spent_micro_usd - before_oai_abort
    assert 0 < oai_abort_delta < oai_full_delta, (
        f"expected partial abort spend (0 < {oai_abort_delta} < {oai_full_delta})"
    )
    assert after_oai_abort.reserved_micro_usd == 0

    raw_anth = FakeAnthropic()
    wrapped_anth = wrap_anthropic(raw_anth, gate)

    before_anth_full = after_oai_abort.spent_micro_usd
    with meterhold_context(
        tenant_id=tenant_id,
        cost_category="COGS",
        run_id="py-anthropic-full",
        run_hard_cap_micro_usd=200_000,
    ):
        anth_events = list(
            wrapped_anth.messages.create(
                model="claude-haiku-4-5",
                max_tokens=256,
                messages=[{"role": "user", "content": "Merge message_start and message_delta"}],
                stream=True,
            )
        )
        assert len(anth_events) == 5
    after_anth_full = gate.status(tenant_id)
    anth_full_delta = after_anth_full.spent_micro_usd - before_anth_full
    # claude-haiku-4-5: in=1$/1M, out=5$/1M, cache_read=0.10$/1M, cache_write=1.25$/1M
    # 500*1 + 80*5 + 200*0.10 + 40*1.25 = 500 + 400 + 20 + 50 = 970 micro-USD
    assert anth_full_delta == 970, f"expected merged Anthropic stream spend 970, got {anth_full_delta}"
    assert after_anth_full.reserved_micro_usd == 0

    before_anth_abort = after_anth_full.spent_micro_usd
    with meterhold_context(
        tenant_id=tenant_id,
        cost_category="COGS",
        run_id="py-anthropic-abort",
        run_hard_cap_micro_usd=200_000,
    ):
        with wrapped_anth.messages.stream(
            model="claude-haiku-4-5",
            max_tokens=256,
            messages=[{"role": "user", "content": "Stream and abort after first text chunk"}],
        ) as anth_stream:
            for _txt in anth_stream.text_stream:
                break
    after_anth_abort = gate.status(tenant_id)
    anth_abort_delta = after_anth_abort.spent_micro_usd - before_anth_abort
    assert anth_abort_delta > 0
    assert after_anth_abort.reserved_micro_usd == 0

    print(
        json.dumps(
            {
                "ok": True,
                "approvedModels": approved_models,
                "oaiFullDelta": oai_full_delta,
                "oaiAbortDelta": oai_abort_delta,
                "anthFullDelta": anth_full_delta,
                "anthAbortDelta": anth_abort_delta,
                "finalSpentMicroUsd": after_anth_abort.spent_micro_usd,
            }
        )
    )
`;

const PYTHON_SHADOW_AND_ASGI_HARNESS = String.raw`
from __future__ import annotations

import asyncio
import json
import os

from meterhold import (
    MeterHoldAsgiMiddleware,
    MeterHoldClient,
    MeterHoldDeniedError,
    get_current_lease_view,
    get_typed_meterhold_context,
    guard_agent_step,
)

shadow_endpoint = os.environ["METERHOLD_SHADOW_ENDPOINT"]
enforce_endpoint = os.environ["METERHOLD_ENFORCE_ENDPOINT"]
shadow_tenant = os.environ["METERHOLD_SHADOW_TENANT"]
asgi_tenant = os.environ["METERHOLD_ASGI_TENANT"]
loop_fp = "b" * 16

with MeterHoldClient(shadow_endpoint) as shadow_gate:
    # 1. Direct over-cap reserve in Shadow Mode admits 200 with WOULD_DENY / BUDGET_EXCEEDED
    over = shadow_gate.reserve(
        tenant_id=shadow_tenant,
        kind="action",
        action_name="exa.deep_search",
        est_micro_usd=80_000,
        max_output_tokens=0,
        cost_category="COGS",
    )
    assert over.shadow_mode is True, f"expected shadow_mode=True, got {over.shadow_mode}"
    assert over.shadow_decision == "WOULD_DENY", f"expected WOULD_DENY, got {over.shadow_decision}"
    assert over.shadow_reason == "BUDGET_EXCEEDED", f"expected BUDGET_EXCEEDED, got {over.shadow_reason}"
    shadow_gate.settle(
        reservation_id=over.reservation_id,
        actual_micro_usd=80_000,
        outcome="COMPLETED",
    )

    # 2. Python RunTranche in Shadow Mode runs past 3-turn loop & run_hard_cap without 429 or downgrade
    py_shadow_models = []
    with shadow_gate.tranche(
        tenant_id=shadow_tenant,
        run_id="py-shadow-tranche-1",
        run_hard_cap_micro_usd=20_000,
        tranche_micro_usd=100_000,
        cost_category="COGS",
    ) as shadow_tranche:
        for idx in range(4):
            res = shadow_tranche.with_step(
                {
                    "model": "gpt-5.2",
                    "estimated_input_tokens": 2_000,
                    "max_output_tokens": 1_000,
                    "step_fingerprint": loop_fp,
                },
                lambda view, i=idx: (
                    py_shadow_models.append((view.approved_model, view.downgraded)),
                    {"output": f"py-shadow-{i}", "input_tokens": 1_200, "output_tokens": 500},
                )[1],
            )
            assert res.output == f"py-shadow-{idx}"

    assert py_shadow_models == [("gpt-5.2", False)] * 4, f"unexpected shadow models: {py_shadow_models}"

    st = shadow_gate.status(shadow_tenant)
    assert st.status == "ACTIVE", f"shadow soft-warn must not mutate ACTIVE status, got {st.status}"
    assert st.remaining_micro_usd < 0
    assert (st.would_block_micro_usd or 0) >= 80_000
    assert (st.shadow_denied_count or 0) >= 1


# 3. Pure-ASGI MeterHoldAsgiMiddleware + @guard_agent_step parity against live enforce server
async def run_asgi_checks() -> dict[str, object]:
    with MeterHoldClient(enforce_endpoint) as enforce_gate:
        @guard_agent_step(
            enforce_gate,
            step_name="asgi_chat_node",
            model="gpt-5.2-mini",
            estimated_input_tokens=300,
            max_output_tokens=128,
        )
        def chat_step() -> dict[str, int]:
            view = get_current_lease_view()
            assert view is not None
            view.record_usage(input_tokens=250, output_tokens=80)
            return {"ok": 1}

        async def inner_app(scope, receive, send):
            ctx = get_typed_meterhold_context()
            if scope.get("path") == "/public":
                # Unauthenticated pass-through must bind zero tenant_id
                assert ctx.tenant_id is None, f"expected None tenant_id, got {ctx.tenant_id}"
                denied_code = None
                try:
                    chat_step()
                except MeterHoldDeniedError as err:
                    denied_code = err.code
                body = json.dumps({"tenant": ctx.tenant_id, "denied": denied_code}).encode("utf-8")
            else:
                # Authenticated route omits tenant_id; hydrates tenant_id + cost_category + baggage root_run_id
                chat_step()
                st_after = enforce_gate.status(asgi_tenant)
                body = json.dumps(
                    {
                        "tenant": ctx.tenant_id,
                        "rootRunId": ctx.root_run_id,
                        "maxRootRunMicroUsd": ctx.max_root_run_micro_usd,
                        "actualMicroUsd": st_after.cogs_spent_micro_usd or 0,
                    }
                ).encode("utf-8")
            await send(
                {
                    "type": "http.response.start",
                    "status": 200,
                    "headers": [(b"content-type", b"application/json")],
                }
            )
            await send({"type": "http.response.body", "body": body, "more_body": False})

        def extract_tenant(scope):
            for k, v in scope.get("headers") or ():
                if k.lower() == b"x-tenant-id":
                    return v.decode("utf-8").strip() or None
            return None

        mw = MeterHoldAsgiMiddleware(inner_app, extract_tenant=extract_tenant, cost_category="COGS")

        async def invoke(path: str, headers: list[tuple[bytes, bytes]]) -> tuple[int, dict[str, object]]:
            captured: list[dict[str, object]] = []

            async def receive():
                return {"type": "http.request", "body": b"", "more_body": False}

            async def send(msg):
                captured.append(dict(msg))

            await mw({"type": "http", "method": "POST", "path": path, "headers": headers}, receive, send)
            start_msg = next(m for m in captured if m["type"] == "http.response.start")
            body_bytes = b"".join(m.get("body", b"") for m in captured if m["type"] == "http.response.body")
            return int(start_msg["status"]), json.loads(body_bytes.decode("utf-8"))

        # A. Authenticated request + matching W3C baggage hydrates context & settles COGS spend
        ok_status, ok_body = await invoke(
            "/chat",
            [
                (b"x-tenant-id", asgi_tenant.encode("utf-8")),
                (
                    b"baggage",
                    f"meterhold-tenant={asgi_tenant}, meterhold-root-run=wf-asgi-1, meterhold-root-cap=250000".encode(
                        "utf-8"
                    ),
                ),
            ],
        )
        assert ok_status == 200, f"expected 200, got {ok_status}: {ok_body}"
        assert ok_body["tenant"] == asgi_tenant
        assert ok_body["rootRunId"] == "wf-asgi-1"
        assert ok_body["maxRootRunMicroUsd"] == 250_000
        assert int(ok_body["actualMicroUsd"]) > 0

        # B. Conflicting baggage meterhold-tenant short-circuits with HTTP 400 VALIDATION_ERROR
        bad_status, bad_body = await invoke(
            "/chat",
            [
                (b"x-tenant-id", asgi_tenant.encode("utf-8")),
                (b"baggage", b"meterhold-tenant=spoofed-other-tenant"),
            ],
        )
        assert bad_status == 400, f"expected 400 on baggage conflict, got {bad_status}"
        assert bad_body["error"] == "VALIDATION_ERROR"

        # C. Unauthenticated request passes through with zero context bound (never hydrating from baggage)
        pub_status, pub_body = await invoke(
            "/public",
            [(b"baggage", b"meterhold-tenant=spoofed-from-baggage")],
        )
        assert pub_status == 200
        assert pub_body["tenant"] is None
        assert pub_body["denied"] == "VALIDATION_ERROR"

        asgi_st = enforce_gate.status(asgi_tenant)
        assert (asgi_st.cogs_spent_micro_usd or 0) == int(ok_body["actualMicroUsd"])
        return {"asgiActualMicroUsd": ok_body["actualMicroUsd"]}


asgi_summary = asyncio.run(run_asgi_checks())
print(json.dumps({"ok": True, **asgi_summary}))
`;

function runPythonAsync(bin, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(Buffer.from(chunk)));
    child.stderr.on("data", (chunk) => stderrChunks.push(Buffer.from(chunk)));
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        status: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

async function main() {
  const server = await startDevServer({
    port: 0,
    trustBaggageHeaders: true,
    defaultHardCapMicroUsd: 5_000_000,
    softWarnPct: 80,
    autoThrottleOnSoftWarn: true,
  });

  try {
    const endpoint = `http://127.0.0.1:${server.port}`;

    // 1. Verify /health reports v0.6.0 and run TypeScript RunTranche (@meterhold/sdk)
    const healthRes = await fetch(`${endpoint}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.deepEqual(healthBody, {
      ok: true,
      service: "meterhold",
      version: "0.6.0",
    });

    const tsClient = new MeterHoldClient({ endpoint });
    const tsTranche = await tsClient.openTranche({
      tenantId: TENANT_ID,
      runId: "ts-tranche-1",
      runHardCapMicroUsd: 400_000,
      trancheMicroUsd: 200_000,
      costCategory: "COGS",
    });

    const tsStep1 = await tsTranche.withStep(
      {
        model: "gpt-5.2",
        estimatedInputTokens: 2_000,
        maxOutputTokens: 1_000,
      },
      async (view) => {
        assert.equal(view.approvedModel, "gpt-5.2");
        assert.equal(view.downgraded, false);
        return { output: "ts-step-1", inputTokens: 1_500, outputTokens: 500 };
      },
    );
    assert.equal(tsStep1.output, "ts-step-1");

    const tsStep2 = await tsTranche.withStep(
      {
        model: "claude-sonnet-4-5",
        estimatedInputTokens: 1_500,
        maxOutputTokens: 800,
      },
      async (view) => {
        assert.equal(view.approvedModel, "claude-sonnet-4-5");
        assert.equal(view.downgraded, false);
        return { output: "ts-step-2", inputTokens: 1_000, outputTokens: 400 };
      },
    );
    assert.equal(tsStep2.output, "ts-step-2");

    const tsAction = await tsTranche.holdAction(
      {
        action: "exa.search",
        estMicroUsd: 15_000,
        actualMicroUsd: 12_000,
      },
      async () => ({ hits: 3 }),
    );
    assert.deepEqual(tsAction.value, { hits: 3 });

    const tsReceipts = await tsTranche.close();
    assert.equal(tsReceipts.length, 1);

    const ledgerAfterTs = server.repo
      .debugState()
      .ledger.filter((row) => row.tenantId === TENANT_ID && row.receiptSummary !== undefined);
    assert.equal(ledgerAfterTs.length, 1);
    assert.equal(ledgerAfterTs[0].costCategory, "COGS");
    const tsSummary = JSON.parse(ledgerAfterTs[0].receiptSummary);
    assert.equal(tsSummary.kind, "meterhold.tranche.v1");
    assert.equal(tsSummary.stepsCompleted, 3);
    assert.equal(tsSummary.downgradedSteps, 0);
    assert.equal(tsSummary.salvaged, false);
    assert.equal(tsSummary.models["gpt-5.2"]?.calls, 1);
    assert.equal(tsSummary.models["claude-sonnet-4-5"]?.calls, 1);
    assert.equal(tsSummary.models["action:exa.search"]?.calls, 1);

    // 2. Execute Python SDK polyglot suite against the same live meterhold dev server
    const existingPythonPath = process.env.PYTHONPATH;
    const pythonPath = existingPythonPath
      ? `${pythonSrcDir}${path.delimiter}${existingPythonPath}`
      : pythonSrcDir;

    const pyResult = await runPythonAsync(pythonBin, ["-c", PYTHON_HARNESS], {
      cwd: repoRoot,
      env: {
        ...process.env,
        PYTHONPATH: pythonPath,
        METERHOLD_ENDPOINT: endpoint,
        METERHOLD_TENANT: TENANT_ID,
      },
    });

    if (pyResult.status !== 0) {
      throw new Error(
        `Python polyglot harness failed (exit ${pyResult.status}):\nSTDOUT:\n${pyResult.stdout}\nSTDERR:\n${pyResult.stderr}`,
      );
    }

    const pySummary = JSON.parse(pyResult.stdout.trim());
    assert.equal(pySummary.ok, true);

    // Verify Python RunTranche also persisted a meterhold.tranche.v1 receiptSummary to InMemoryBudgetRepository
    const trancheLedgerRows = server.repo
      .debugState()
      .ledger.filter((row) => row.tenantId === TENANT_ID && row.receiptSummary !== undefined);
    assert.equal(trancheLedgerRows.length, 2);
    const pyTrancheSummary = JSON.parse(trancheLedgerRows[1].receiptSummary);
    assert.equal(pyTrancheSummary.kind, "meterhold.tranche.v1");
    assert.equal(pyTrancheSummary.stepsCompleted, 3);
    assert.equal(pyTrancheSummary.downgradedSteps, 2);
    assert.equal(pyTrancheSummary.salvaged, false);
    assert.equal(pyTrancheSummary.models["gpt-5.2-mini"]?.calls, 1);
    assert.equal(pyTrancheSummary.models["claude-haiku-4-5"]?.calls, 1);
    assert.equal(pyTrancheSummary.models["action:crm.lookup"]?.calls, 1);

    // 3. 100% GAAP Reconciliation Check via GET /v1/tenants/{tenantId}/status
    const statusRes = await fetch(`${endpoint}/v1/tenants/${encodeURIComponent(TENANT_ID)}/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();

    assert.equal(statusBody.tenantId, TENANT_ID);
    assert.equal(statusBody.status, "THROTTLED");
    assert.equal(statusBody.reservedMicroUsd, 0);
    assert.ok((statusBody.cogsSpentMicroUsd ?? 0) > 0);
    assert.ok((statusBody.rndSpentMicroUsd ?? 0) > 0);
    assert.ok((statusBody.evalSpentMicroUsd ?? 0) > 0);
    assert.ok((statusBody.unclassifiedSpentMicroUsd ?? 0) > 0);

    const bucketSum =
      (statusBody.cogsSpentMicroUsd ?? 0) +
      (statusBody.rndSpentMicroUsd ?? 0) +
      (statusBody.evalSpentMicroUsd ?? 0) +
      (statusBody.unclassifiedSpentMicroUsd ?? 0);

    assert.equal(
      bucketSum,
      statusBody.spentMicroUsd,
      `GAAP bucket sum (${bucketSum}) !== spentMicroUsd (${statusBody.spentMicroUsd})`,
    );

    const ledgerSum = server.repo
      .debugState()
      .ledger.filter((row) => row.tenantId === TENANT_ID && row.outcome === "COMPLETED")
      .reduce((acc, row) => acc + row.actualMicroUsd, 0);
    assert.equal(
      ledgerSum,
      statusBody.spentMicroUsd,
      `Ledger sum (${ledgerSum}) !== spentMicroUsd (${statusBody.spentMicroUsd})`,
    );

    // 4. Node @meterhold/sdk/node AsyncLocalStorage middleware & cross-tenant isolation parity
    const nodeTenant = "ctx-node-tenant";
    const isolatedProvider = new AsyncLocalContextProvider();
    const contextualTsClient = new MeterHoldClient({
      endpoint,
      contextProvider: isolatedProvider,
    });
    const fetchHandler = withRequestContext(
      {
        contextProvider: isolatedProvider,
        costCategory: "COGS",
        extractTenant: (req) => req.headers.get("x-tenant-id"),
      },
      async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/public") {
          let code = "";
          try {
            await contextualTsClient.withCap(
              { model: "gpt-5.2-mini", maxTokens: 64 },
              async () => ({ output: "unreachable", inputTokens: 1, outputTokens: 1 }),
            );
          } catch (err) {
            assert.ok(err instanceof MeterHoldDeniedError);
            code = err.code;
          }
          return new Response(JSON.stringify({ denied: code }), { status: 200 });
        }
        const capRes = await contextualTsClient.withCap(
          { model: "gpt-5.2-mini", estimatedInputTokens: 300, maxTokens: 128 },
          async () => ({ output: "node-ctx-ok", inputTokens: 250, outputTokens: 80 }),
        );
        return new Response(
          JSON.stringify({
            output: capRes.output,
            actualMicroUsd: capRes.receipt.actualMicroUsd,
          }),
          { status: 200 },
        );
      },
    );

    const okNodeRes = await fetchHandler(
      new Request("http://meterhold.local/chat", {
        method: "POST",
        headers: {
          "x-tenant-id": nodeTenant,
          baggage: `meterhold-tenant=${nodeTenant}, meterhold-root-run=wf-node-1, meterhold-root-cap=250000`,
        },
      }),
    );
    assert.equal(okNodeRes.status, 200);
    const okNodeBody = await okNodeRes.json();
    assert.equal(okNodeBody.output, "node-ctx-ok");
    assert.ok(okNodeBody.actualMicroUsd > 0);

    const conflictNodeRes = await fetchHandler(
      new Request("http://meterhold.local/chat", {
        method: "POST",
        headers: {
          "x-tenant-id": nodeTenant,
          baggage: "meterhold-tenant=evil-other-tenant",
        },
      }),
    );
    assert.equal(conflictNodeRes.status, 400);
    assert.equal((await conflictNodeRes.json()).error, "VALIDATION_ERROR");

    const publicNodeRes = await fetchHandler(
      new Request("http://meterhold.local/public", {
        method: "POST",
        headers: {
          baggage: "meterhold-tenant=spoofed-baggage-tenant",
        },
      }),
    );
    assert.equal(publicNodeRes.status, 200);
    assert.equal((await publicNodeRes.json()).denied, "VALIDATION_ERROR");

    await assert.rejects(
      () =>
        withMeterHoldContext({ tenantId: nodeTenant }, async () => {
          const defaultClient = new MeterHoldClient({ endpoint });
          return defaultClient.reserve({
            tenantId: "mismatched-tenant",
            model: "gpt-5.2-mini",
            maxOutputTokens: 64,
          });
        }),
      (err) => err instanceof MeterHoldDeniedError && err.status === 400 && err.code === "VALIDATION_ERROR",
    );

    let dotnetVerified = false;
    // 5. Live Shadow Mode server: direct reserves, paid-action dedupe preservation, and TS + Python RunTranche shadow parity
    const shadowServer = await startDevServer({
      port: 0,
      enforcementMode: "shadow",
      defaultHardCapMicroUsd: 50_000,
      softWarnPct: 80,
      autoThrottleOnSoftWarn: true,
    });
    try {
      const shadowEndpoint = `http://127.0.0.1:${shadowServer.port}`;
      const shadowClient = new MeterHoldClient({ endpoint: shadowEndpoint });
      const tsShadowTenant = "shadow-ts-tenant";
      const pyShadowTenant = "shadow-py-tenant";
      const dotnetShadowTenant = "shadow-dotnet-tenant";

      // Direct over-cap action reserve in TS + paid-action dedupe preservation
      const firstAction = await shadowClient.reserve({
        tenantId: tsShadowTenant,
        kind: "action",
        actionName: "stripe.charge_preview",
        actionId: "act-dedupe-1",
        args: { invoiceId: "inv_42" },
        estMicroUsd: 80_000,
        maxOutputTokens: 0,
        costCategory: "COGS",
        idempotency: { mode: "run" },
        runId: "ts-shadow-dedupe-run",
        runHardCapMicroUsd: 200_000,
      });
      assert.equal(firstAction.shadowMode, true);
      assert.equal(firstAction.shadowDecision, "WOULD_DENY");
      assert.equal(firstAction.shadowReason, "BUDGET_EXCEEDED");
      await shadowClient.settle({
        reservationId: firstAction.reservationId,
        actualMicroUsd: 80_000,
        outcome: "COMPLETED",
      });

      const dedupedReplay = await shadowClient.reserve({
        tenantId: tsShadowTenant,
        kind: "action",
        actionName: "stripe.charge_preview",
        actionId: "act-dedupe-1",
        args: { invoiceId: "inv_42" },
        estMicroUsd: 80_000,
        maxOutputTokens: 0,
        costCategory: "COGS",
        idempotency: { mode: "run" },
        runId: "ts-shadow-dedupe-run",
        runHardCapMicroUsd: 200_000,
      });
      assert.equal(dedupedReplay.decision, "DEDUPED_REPLAY");

      // TS RunTranche in Shadow Mode runs past 3-turn loop & runHardCapMicroUsd without 429 or downgrade
      const tsShadowTranche = await shadowClient.openTranche({
        tenantId: tsShadowTenant,
        runId: "ts-shadow-tranche-1",
        runHardCapMicroUsd: 20_000,
        trancheMicroUsd: 100_000,
        costCategory: "COGS",
      });
      const tsLoopFp = "a".repeat(16);
      for (let i = 0; i < 4; i += 1) {
        const stepOut = await tsShadowTranche.withStep(
          {
            model: "gpt-5.2",
            estimatedInputTokens: 2_000,
            maxOutputTokens: 1_000,
            stepFingerprint: tsLoopFp,
          },
          async (view) => {
            assert.equal(view.approvedModel, "gpt-5.2");
            assert.equal(view.downgraded, false);
            return { output: `ts-shadow-${i}`, inputTokens: 1_200, outputTokens: 500 };
          },
        );
        assert.equal(stepOut.output, `ts-shadow-${i}`);
      }
      await tsShadowTranche.close();

      // Run Python Shadow Mode + Pure-ASGI MeterHoldAsgiMiddleware suite
      const pyShadowRes = await runPythonAsync(pythonBin, ["-c", PYTHON_SHADOW_AND_ASGI_HARNESS], {
        cwd: repoRoot,
        env: {
          ...process.env,
          PYTHONPATH: pythonPath,
          METERHOLD_SHADOW_ENDPOINT: shadowEndpoint,
          METERHOLD_ENFORCE_ENDPOINT: endpoint,
          METERHOLD_SHADOW_TENANT: pyShadowTenant,
          METERHOLD_ASGI_TENANT: "ctx-py-tenant",
        },
      });
      if (pyShadowRes.status !== 0) {
        throw new Error(
          `Python shadow/ASGI harness failed (exit ${pyShadowRes.status}):\nSTDOUT:\n${pyShadowRes.stdout}\nSTDERR:\n${pyShadowRes.stderr}`,
        );
      }
      assert.equal(JSON.parse(pyShadowRes.stdout.trim()).ok, true);

      // Run .NET 8/10 SDK live polyglot harness (enforce + shadow + Extensions.AI streaming + anti-spoofing context)
      const dotnetBin = resolveDotnetBinary();
      const verifiedShadowTenants = [tsShadowTenant, pyShadowTenant];
      if (dotnetBin !== null) {
        const dotnetRes = await runPythonAsync(
          dotnetBin,
          ["run", "--project", dotnetHarnessProject, "-c", "Release"],
          {
            cwd: repoRoot,
            env: {
              ...process.env,
              METERHOLD_ENDPOINT: endpoint,
              METERHOLD_TENANT: TENANT_ID,
              METERHOLD_SHADOW_ENDPOINT: shadowEndpoint,
              METERHOLD_SHADOW_TENANT: dotnetShadowTenant,
              METERHOLD_CTX_TENANT: "ctx-dotnet-tenant",
            },
          },
        );
        if (dotnetRes.status !== 0) {
          throw new Error(
            `.NET polyglot harness failed (exit ${dotnetRes.status}):\nSTDOUT:\n${dotnetRes.stdout}\nSTDERR:\n${dotnetRes.stderr}`,
          );
        }
        const dotnetLines = dotnetRes.stdout.trim().split(/\r?\n/);
        const dotnetSummary = JSON.parse(dotnetLines[dotnetLines.length - 1]);
        assert.equal(dotnetSummary.ok, true);
        dotnetVerified = true;
        verifiedShadowTenants.push(dotnetShadowTenant);

        // Verify .NET RunTranche persisted the 3rd meterhold.tranche.v1 receiptSummary and GAAP conservation still holds
        const allTrancheRows = server.repo
          .debugState()
          .ledger.filter((row) => row.tenantId === TENANT_ID && row.receiptSummary !== undefined);
        assert.equal(allTrancheRows.length, 3);
        const dotnetTrancheSummary = JSON.parse(allTrancheRows[2].receiptSummary);
        assert.equal(dotnetTrancheSummary.kind, "meterhold.tranche.v1");
        assert.equal(dotnetTrancheSummary.stepsCompleted, 3);
        assert.equal(dotnetTrancheSummary.downgradedSteps, 2);
        assert.equal(dotnetTrancheSummary.salvaged, false);
        assert.equal(dotnetTrancheSummary.models["gpt-5.2-mini"]?.calls, 1);
        assert.equal(dotnetTrancheSummary.models["claude-haiku-4-5"]?.calls, 1);
        assert.equal(dotnetTrancheSummary.models["action:crm.lookup"]?.calls, 1);

        const finalStatusRes = await fetch(`${endpoint}/v1/tenants/${encodeURIComponent(TENANT_ID)}/status`);
        assert.equal(finalStatusRes.status, 200);
        const finalStatus = await finalStatusRes.json();
        assert.equal(finalStatus.reservedMicroUsd, 0);
        const finalBuckets =
          (finalStatus.cogsSpentMicroUsd ?? 0) +
          (finalStatus.rndSpentMicroUsd ?? 0) +
          (finalStatus.evalSpentMicroUsd ?? 0) +
          (finalStatus.unclassifiedSpentMicroUsd ?? 0);
        assert.equal(finalBuckets, finalStatus.spentMicroUsd);
        const finalLedgerSum = server.repo
          .debugState()
          .ledger.filter((row) => row.tenantId === TENANT_ID && row.outcome === "COMPLETED")
          .reduce((acc, row) => acc + row.actualMicroUsd, 0);
        assert.equal(finalLedgerSum, finalStatus.spentMicroUsd);
      } else if (process.env.REQUIRE_DOTNET === "1") {
        throw new Error("REQUIRE_DOTNET=1 but no .NET SDK was found on PATH");
      }

      // Verify integer conservation & meterhold.tranche.v1 shadow telemetry across TS, Python, and .NET shadow tenants
      for (const shadowTenant of verifiedShadowTenants) {
        const shStatusRes = await fetch(
          `${shadowEndpoint}/v1/tenants/${encodeURIComponent(shadowTenant)}/status`,
        );
        assert.equal(shStatusRes.status, 200);
        const shStatus = await shStatusRes.json();
        assert.equal(shStatus.status, "ACTIVE");
        assert.equal(shStatus.reservedMicroUsd, 0);
        assert.ok(shStatus.remainingMicroUsd < 0);
        assert.equal(
          shStatus.spentMicroUsd + shStatus.reservedMicroUsd + shStatus.remainingMicroUsd,
          shStatus.hardCapMicroUsd,
        );
        assert.ok((shStatus.wouldBlockMicroUsd ?? 0) >= 80_000);
        assert.ok((shStatus.shadowDeniedCount ?? 0) >= 1);

        const shLedgerRows = shadowServer.repo
          .debugState()
          .ledger.filter((r) => r.tenantId === shadowTenant && r.receiptSummary !== undefined);
        assert.equal(shLedgerRows.length, 1);
        const shTrancheSummary = JSON.parse(shLedgerRows[0].receiptSummary);
        assert.equal(shTrancheSummary.kind, "meterhold.tranche.v1");
        assert.equal(shTrancheSummary.stepsCompleted, 4);
        assert.equal(shTrancheSummary.downgradedSteps, 0);
        assert.equal(shTrancheSummary.shadowMode, true);
        assert.ok((shTrancheSummary.shadowWouldDenySteps ?? 0) >= 2);
      }
    } finally {
      await shadowServer.close();
    }

    console.log(
      `polyglot contract ok: spent=${statusBody.spentMicroUsd} micro-USD (COGS=${statusBody.cogsSpentMicroUsd}, R_AND_D=${statusBody.rndSpentMicroUsd}, EVAL=${statusBody.evalSpentMicroUsd}, unclassified=${statusBody.unclassifiedSpentMicroUsd}), reserved=${statusBody.reservedMicroUsd}, trancheReceipts=${trancheLedgerRows.length}, shadowAndContext=verified, dotnet=${dotnetVerified ? "verified" : "skipped"}`,
    );
  } finally {
    await server.close();
  }
}

await main();
