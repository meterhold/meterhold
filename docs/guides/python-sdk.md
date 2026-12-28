# Python 3.11+ SDK & Provider Wrappers Guide

The `meterhold` PyPI package ships a **100% stdlib core (`dependencies = []`)**, PEP 561 `py.typed` type annotations (`mypy --strict`), a thread-safe keep-alive `http.client` pool with OpenSSL 3.x stale-socket retry, pure-Python AWS SigV4 signing, pure-ASGI 3.0 FastAPI/Starlette middleware (`MeterHoldAsgiMiddleware`), signature-preserving LangGraph/Agents step guards (`@guard_agent_step`), structural OpenTelemetry span helpers, and non-mutating wrappers for OpenAI, Anthropic, and AWS Bedrock Runtime.

## 1. Installation & Extras

```bash
# Base install: 0 third-party dependencies (Lambda, ECS Fargate, sync FastAPI, scripts)
pip install meterhold

# Optional async client (AsyncMeterHoldClient, AsyncRunTranche, wrap_async_*)
pip install "meterhold[async]"

# Optional botocore credential fallback (EC2 IMDSv2, EKS IRSA/Pod Identity, local AWS SSO)
pip install "meterhold[aws]"

# Both extras
pip install "meterhold[aws,async]"
```

## 2. AWS Compute & SigV4 Auth Matrix

When `sigv4=True`, `MeterHoldClient` auto-infers service (`lambda` for `*.lambda-url.<region>.on.aws`, `execute-api` for API Gateway) and region from your endpoint URL, computes mandatory `x-amz-content-sha256` body hashes, and walks a 5-step credential chain:

| Runtime Environment | Credential Source Used | `meterhold[aws]` Needed? | Required Caller IAM Action(s) |
| :--- | :--- | :--- | :--- |
| **AWS Lambda** | `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN` env vars | **No** | `lambda:InvokeFunctionUrl` + `lambda:InvokeFunction` (or `execute-api:Invoke`) |
| **AWS ECS Fargate / ECS EC2** | `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` / allowlisted `FULL_URI` (cached until `Expiration - 60s`) | **No** | Same as above |
| **EC2 (IMDSv2), EKS (IRSA / Pod Identity), Local AWS SSO** | Cached `botocore.session.Session().get_frozen_credentials()` | **Yes** (`pip install "meterhold[aws]"`) | Same as above |
| **Local dev (`meterhold dev`) or shared-key mode** | Pass `api_key="..."` (`sigv4=False`) | **No** | None |

> **Security note:** `AWS_CONTAINER_CREDENTIALS_FULL_URI` enforces a strict SSRF host/scheme allowlist (`169.254.170.2`, `169.254.170.23`, `localhost`, `127.0.0.1`, `[::1]`) and rejects embedded credentials or CRLF headers.

## 3. Production Recipe: Pure-ASGI FastAPI Middleware + Shared Client Singletons + Nested `RunTranche`

Never mutate or instantiate a fresh OpenAI/Anthropic client per tenant. Wrap your shared singleton once at startup, attach zero-dependency `MeterHoldAsgiMiddleware` (`__slots__`, zero `fastapi`/`starlette` imports, unauthenticated pass-through, and automatic HTTP `400` short-circuit on conflicting W3C `baggage` `meterhold-tenant`), and open a nested `AsyncRunTranche` inside multi-step agent endpoints:

```python
from contextlib import asynccontextmanager
from typing import Any, Mapping
from fastapi import FastAPI, Request
from openai import AsyncOpenAI
from meterhold import (
    AsyncMeterHoldClient,
    MeterHoldAsgiMiddleware,
    wrap_async_openai,
)

gate = AsyncMeterHoldClient(
    endpoint="https://abc123.lambda-url.us-east-1.on.aws",
    sigv4=True,
    on_unavailable="fail-closed",
)
raw_openai = AsyncOpenAI()
oai = wrap_async_openai(raw_openai, gate, default_max_output_tokens=1024)


def extract_tenant_from_scope(scope: Mapping[str, Any]) -> str | None:
    for name, value in scope.get("headers") or ():
        if name.lower() == b"x-tenant-id":
            return value.decode("utf-8").strip() or None
    return None  # Public routes (/health, /docs) pass through with zero context bound


@asynccontextmanager
async def lifespan(_app: FastAPI):
    try:
        yield
    finally:
        await gate.aclose()


app = FastAPI(lifespan=lifespan)
app.add_middleware(
    MeterHoldAsgiMiddleware,
    extract_tenant=extract_tenant_from_scope,
    cost_category="COGS",
    parse_baggage=True,  # Hydrates root_run_id / max_root_run_micro_usd; 400s on tenant conflict
)


@app.post("/chat")
async def simple_chat(prompt: str):
    # Inherits frozen MeterHoldContext (tenant_id, cost_category, root_run_id) automatically
    res = await oai.responses.create(model="gpt-5.2", input=prompt)
    return {"text": res.output_text}


@app.post("/agent")
async def multi_step_agent(prompt: str, request: Request):
    # Inner RunTranche composes cleanly with outer MeterHoldAsgiMiddleware context:
    # tenant_id is strictly verified across tiers, while tranche.run_id stays isolated
    async with gate.atranche(
        tenant_id=request.headers["x-tenant-id"],
        run_id=f"agent-{request.headers.get('x-request-id', 'run-1')}",
        run_hard_cap_micro_usd=1_000_000,
        tranche_micro_usd=250_000,
        cost_category="COGS",
    ) as tranche:
        tranche_oai = wrap_async_openai(raw_openai, tranche)
        step1 = await tranche_oai.chat.completions.create(
            model="gpt-5.2",
            messages=[{"role": "user", "content": prompt}],
        )
        return {"answer": step1.choices[0].message.content}
```

### 3-Tier Governance Precedence

Every wrapped provider call resolves governance deterministically from lowest to highest priority:

1. **Tier 0 (Bound `RunTranche`):** Seeds `tenant_id` and `run_id` when wrapping a tranche directly.
2. **Tier 1 (Wrapper Defaults):** Keyword defaults passed to `wrap_openai(..., tenant_id=..., cost_category=...)`.
3. **Tier 2 (`meterhold_context`):** Ambient `ContextVar` values (automatically preserves a bound tranche's `run_id` while enforcing strict `tenant_id` matching across all tiers).
4. **Tier 3 (Per-Call Override):** `meterhold={...}` kwarg on an individual call (stripped before forwarding to OpenAI/Anthropic/Bedrock).

## 4. Supported Provider Surfaces & Streaming Guarantees

| Wrapper | Covered SDK Surfaces | Streaming & Salvage Behavior |
| :--- | :--- | :--- |
| `wrap_openai` / `wrap_async_openai` | `chat.completions.create`, `chat.completions.stream`, `responses.create`, `responses.stream`, `beta.chat.completions.parse`, `beta.chat.completions.stream` | Injects `stream_options={"include_usage": True}` (opt-out via `include_usage=False`), intercepts `.get_final_completion()`, `.get_final_response()`, and `.until_done()`, settles `COMPLETED` immediately so post-return user exceptions never downgrade to `$0`. On salvage, strips `tools`/`tool_choice`/`functions` and caps `max_completion_tokens=512` (or `max_output_tokens=512` on Responses). |
| `wrap_anthropic` / `wrap_async_anthropic` | `messages.create`, `messages.stream` | Merges split `message_start` (input + cache read/write tokens) and `message_delta` (output tokens), intercepts `.get_final_message()`, `.get_final_text()`, and `.until_done()`, settles partial output tokens on mid-stream disconnect. On salvage, strips `tools`/`tool_choice` and caps `max_tokens=512`. |
| `wrap_bedrock` | `converse`, `converse_stream` (sync `boto3`) | Extracts `inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheWriteInputTokens` from response/stream metadata, settles partial text on early stream close, strips `toolConfig` and caps `inferenceConfig.maxTokens=512` on salvage. *(Async callers wrap sync `boto3` via `asyncio.to_thread` or call `AsyncMeterHoldClient.acap`.)* |

- **Multimodal safety:** Base64 data URIs (`data:image/...;base64,...`) and raw binary image/document blocks are estimated at a flat **`1,600` tokens per media block** in `O(1)` without copying multi-megabyte strings, preventing false `>200K` long-context denials.
- **Disconnect policy:** Closing a stream (`break`, `GeneratorExit`, `.close()`) or hitting a mid-stream error after `>= 1` text delta or observed input/cache usage (such as Anthropic `message_start`) settles `COMPLETED` with observed/estimated usage (`estimated_input_tokens + max(1, ceil(output_chars / 4))` when text deltas were emitted). Upstream errors before any chunk or usage metadata settle `CANCELLED` (`0` micro-USD).

## 5. Signature-Preserving Agent Step Guards (`@guard_agent_step`) & OpenTelemetry Spans

`@guard_agent_step` adapts sync/async `MeterHoldClient` and `RunTranche` instances uniformly, preserves `inspect.signature(fn)` 1-for-1 so LangGraph `StateGraph.add_node` type/parameter introspection works without wrapper noise, and auto-derives RFC 8785 `step_fingerprint` hashes from `state_to_args` without hashing raw prompt secrets:

```python
from typing import TypedDict
from meterhold import (
    MeterHoldClient,
    get_current_lease_view,
    guard_agent_step,
    meterhold_context,
    record_reserve_attributes,
    record_settlement_attributes,
)

gate = MeterHoldClient("http://127.0.0.1:8787")


class GraphState(TypedDict):
    query: str
    tool_filter: str
    answer: str


@guard_agent_step(
    gate,
    step_name="research_node",
    model="gpt-5.2",
    max_output_tokens=1024,
    fallback_model="gpt-5.2-mini",
    on_loop_or_run_cap="salvage-final-answer",
    state_to_args=lambda state: {"tool_filter": state["tool_filter"]},
)
def research_node(state: GraphState) -> dict[str, object]:
    view = get_current_lease_view()
    assert view is not None
    # Optional: attach canonical meterhold.* attributes to any OpenTelemetry-compatible span
    record_reserve_attributes(active_otel_span, view.lease.reservation, cost_category="COGS")
    view.record_usage(input_tokens=850, output_tokens=240)
    return {"answer": f"Answered via {view.approved_model}"}


with meterhold_context(tenant_id="acme-local", run_id="graph-run-1", cost_category="COGS"):
    out = research_node({"query": "Q4 margin", "tool_filter": "arr>50k", "answer": ""})
```

`record_reserve_attributes(span, reserve_response)` and `record_settlement_attributes(span, receipt)` duck-type `set_attributes` / `set_attribute` (zero `opentelemetry-api` dependency) and emit canonical `meterhold.*` attributes (`meterhold.tenant_id`, `meterhold.reservation_id`, `meterhold.requested_model`, `meterhold.approved_model`, `meterhold.downgraded`, `meterhold.est_micro_usd`, `meterhold.actual_micro_usd`, `meterhold.prevented_micro_usd`, `meterhold.cost_category`, `meterhold.shadow_mode`, `meterhold.shadow_decision`, `meterhold.shadow_reason`).

## 6. Verify Locally in 30 Seconds (Zero AWS Required)

Start the local in-memory server in terminal 1:

```bash
npx meterhold@latest dev --port 8787 --trust-baggage
```

Run a quick Python check in terminal 2:

```bash
python - <<'PY'
from meterhold import MeterHoldClient, hash_step

with MeterHoldClient("http://127.0.0.1:8787") as gate:
    with gate.cap(
        tenant_id="acme-local",
        model="gpt-5.2",
        max_output_tokens=512,
        estimated_input_tokens=1_200,
        cost_category="COGS",
        step_fingerprint=hash_step({"toolName": "crm.lookup", "canonicalArgs": {"id": 42}}),
    ) as view:
        print("approved_model:", view.approved_model, "est_micro_usd:", view.est_micro_usd)
        receipt = view.settle(input_tokens=1_150, output_tokens=210)
        print("settled actual_micro_usd:", receipt["actualMicroUsd"])

    print("tenant status:", gate.status("acme-local"))
PY
```

Next: see [`RunTranche` Sub-Leasing & Streams](./run-tranche-and-streams.md), [AWS CDK v2 Blueprint](./aws-cdk-blueprint.md), or [Troubleshooting & Failure Modes](./troubleshooting.md).
