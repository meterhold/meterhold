# meterhold

**Zero-dependency Python 3.11+ SDK for in-account LLM gross-margin protection, per-tenant credit holds, and agent cost circuit breakers.**

Enforce atomic integer micro-USD holds (`1 USD = 1_000_000` micro-USD), automatic flagship-to-fast model tier-down, 3-turn loop salvage, and sub-millisecond `RunTranche` sub-leasing inside your own AWS account—with **zero mandatory runtime dependencies**, **zero prompt/API-key custody**, and `py.typed` annotations for `mypy --strict`.

## Installation

```bash
pip install meterhold

# Optional extras:
pip install "meterhold[async]"       # httpx-backed AsyncMeterHoldClient & AsyncRunTranche
pip install "meterhold[aws]"         # botocore fallback for AWS SSO / IMDSv2 / EKS IRSA
pip install "meterhold[aws,async]"   # both extras
```

> **AWS Lambda & ECS Fargate** need **zero extras**: `meterhold` ships a stdlib `KeepAliveHttpPool` (`http.client` with OpenSSL 3.x stale-socket retry), pure-Python SigV4 signer (`x-amz-content-sha256`), and SSRF-hardened ECS container credential discovery.

## 1-Line Multi-Tenant Provider Wrappers (OpenAI, Anthropic, Bedrock)

Wrap shared SDK clients once without mutating them, and isolate concurrent requests/tasks cleanly with `meterhold_context` (`contextvars`):

```python
from meterhold import (
    MeterHoldClient,
    meterhold_context,
    wrap_anthropic,
    wrap_bedrock,
    wrap_openai,
)

gate = MeterHoldClient("https://abc123.lambda-url.us-east-1.on.aws", sigv4=True)
oai = wrap_openai(openai_client, gate)
anth = wrap_anthropic(anthropic_client, gate)
bedrock = wrap_bedrock(bedrock_runtime_client, gate)

with meterhold_context(
    tenant_id="acme-corp",
    run_id="ticket-42",
    run_hard_cap_micro_usd=1_500_000,
    cost_category="COGS",
    on_loop_or_run_cap="salvage-final-answer",
):
    # OpenAI chat.completions, responses, beta.chat.completions.parse, and .stream()
    with oai.chat.completions.stream(
        model="gpt-5.2",
        messages=[{"role": "user", "content": "Summarize Q4 margin drivers"}],
    ) as stream:
        for chunk in stream.text_deltas:
            ...

    # Anthropic messages.create and messages.stream() (including .get_final_text() / .until_done())
    msg = anth.messages.create(
        model="claude-sonnet-4-5",
        max_tokens=1024,
        messages=[{"role": "user", "content": "Review renewal terms"}],
    )

    # AWS Bedrock Runtime converse and converse_stream
    conv = bedrock.converse(
        modelId="anthropic.claude-sonnet-4-5",
        messages=[{"role": "user", "content": [{"text": "Verify policy"}]}],
    )
```

- **Streaming accuracy:** Automatically merges OpenAI `stream_options={"include_usage": True}` and split Anthropic `message_start` + `message_delta` usage, intercepts `.get_final_message()` / `.get_final_text()` / `.get_final_completion()` / `.get_final_response()` / `.until_done()`, and settles partial output tokens if a caller disconnects mid-stream (`GeneratorExit` / `.close()`).
- **Multimodal safe:** Caps inline base64 images/PDFs at `1,600` estimated tokens per media block in `O(1)` without blowing up pre-flight estimates.

## Sub-Millisecond `RunTranche` Sub-Leasing

Amortize multi-step agent loops (10–20 LLM & paid-tool calls) into 1–2 checkpointed DynamoDB block holds with local `~0.005 ms` sub-leasing, automatic `THROTTLED` fast-tier downgrade, 6-step loop salvage, and a `meterhold.tranche.v1` JSON `receiptSummary` persisted onto DynamoDB `LEDGER` rows:

```python
with gate.tranche(
    tenant_id="acme-corp",
    run_id="agent-run-42",
    run_hard_cap_micro_usd=1_000_000,
    tranche_micro_usd=250_000,
    cost_category="COGS",
) as tranche:
    tranche_oai = wrap_openai(openai_client, tranche)
    res = tranche_oai.responses.create(model="gpt-5.2", input="Audit usage trends")
    tranche.hold_action({"action": "exa.search", "est_micro_usd": 10_000}, run_exa_search)
```

Async applications (`FastAPI`, `LangGraph`, `asyncio`) use `AsyncMeterHoldClient`, `async with gate.atranche(...)`, `wrap_async_openai`, and `wrap_async_anthropic`.

## FastAPI / Starlette Pure-ASGI Middleware, LangGraph Step Guard & OpenTelemetry

Drop into FastAPI, Starlette, LangGraph, or OpenTelemetry stacks with **zero extra dependencies** (`dependencies = []`):

```python
from meterhold import (
    MeterHoldAsgiMiddleware,
    guard_agent_step,
    record_reserve_attributes,
    record_settlement_attributes,
)

# 1) Pure-ASGI 3.0 middleware (isolates concurrent requests via ContextVar; HTTP 400 on spoofed baggage)
app.add_middleware(
    MeterHoldAsgiMiddleware,
    extract_tenant=lambda scope: get_authenticated_tenant(scope),
    parse_baggage=True,
)

# 2) Signature-preserving LangGraph / agent node decorator (works with RunTranche or MeterHoldClient)
@guard_agent_step(gate, model="claude-sonnet-4-5", on_loop_or_run_cap="salvage-final-answer")
async def researcher_node(state: AgentState) -> dict:
    ...
```

> Record canonical `meterhold.*` span attributes (`meterhold.approved_model`, `meterhold.actual_micro_usd`, `meterhold.shadow_decision`, etc.) with `record_reserve_attributes(span, reserve_res)` and `record_settlement_attributes(span, receipt)` on any duck-typed OTel span.

## Low-Level Context-Managed Lease

```python
with MeterHoldClient("https://abc123.lambda-url.us-east-1.on.aws", sigv4=True) as gate:
    with gate.cap(tenant_id="acme", model="gpt-5.2", max_output_tokens=512) as view:
        # Execute LLM call with view.approved_model; exiting without settle() voids to $0
        view.settle(input_tokens=180, output_tokens=94)
```

## Documentation

- [Python SDK & FastAPI / LangGraph Guide](https://github.com/meterhold/meterhold/blob/main/docs/guides/python-sdk.md)
- [`RunTranche` Sub-Leasing & DynamoDB Streams Guide](https://github.com/meterhold/meterhold/blob/main/docs/guides/run-tranche-and-streams.md)
- [Troubleshooting & Failure Modes](https://github.com/meterhold/meterhold/blob/main/docs/guides/troubleshooting.md)
- [Security Review & IAM Least-Privilege Guide](https://github.com/meterhold/meterhold/blob/main/docs/SECURITY_REVIEW.md)
- [OpenAPI 3.1 Specification](https://github.com/meterhold/meterhold/blob/main/openapi.yaml)
- [Changelog](https://github.com/meterhold/meterhold/blob/main/CHANGELOG.md)

## License and trademarks

The source code in this package is released under the [MIT License](https://github.com/meterhold/meterhold/blob/main/LICENSE) and is provided **"AS IS", WITHOUT WARRANTY OF ANY KIND**.

© 2026 Composite Logic LLC. MeterHold™ is a trademark of Composite Logic LLC. The MIT License covers the software source code only. See [TRADEMARK.md](https://github.com/meterhold/meterhold/blob/main/TRADEMARK.md).
