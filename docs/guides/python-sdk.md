# Python 3.11+ SDK & Provider Wrappers Guide

The `meterhold` PyPI package ships a **100% stdlib core (`dependencies = []`)**, PEP 561 `py.typed` type annotations (`mypy --strict`), a thread-safe keep-alive `http.client` pool with OpenSSL 3.x stale-socket retry, pure-Python AWS SigV4 signing, and non-mutating structural wrappers for OpenAI, Anthropic, and AWS Bedrock Runtime.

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

## 3. Production Recipe: FastAPI Middleware + Shared Client Singletons + Nested `RunTranche`

Never mutate or instantiate a fresh OpenAI/Anthropic client per tenant. Wrap your shared singleton once at startup, bind request-level tenant governance via `meterhold_context` (`ContextVar`), and open a nested `AsyncRunTranche` inside multi-step agent endpoints:

```python
from contextlib import asynccontextmanager
from fastapi import FastAPI, Request
from openai import AsyncOpenAI
from meterhold import (
    AsyncMeterHoldClient,
    meterhold_context,
    wrap_async_openai,
)

gate = AsyncMeterHoldClient(
    endpoint="https://abc123.lambda-url.us-east-1.on.aws",
    sigv4=True,
    on_unavailable="fail-closed",
)
raw_openai = AsyncOpenAI()
oai = wrap_async_openai(raw_openai, gate, default_max_output_tokens=1024)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    try:
        yield
    finally:
        await gate.aclose()


app = FastAPI(lifespan=lifespan)


@app.middleware("http")
async def bind_meterhold_tenant(request: Request, call_next):
    tenant_id = request.headers["x-tenant-id"]
    with meterhold_context(
        tenant_id=tenant_id,
        run_id=request.headers.get("x-request-id"),
        cost_category="COGS",
        on_loop_or_run_cap="salvage-final-answer",
    ):
        return await call_next(request)


@app.post("/chat")
async def simple_chat(prompt: str):
    # Inherits tenant_id, run_id, cost_category, and salvage from meterhold_context
    res = await oai.responses.create(model="gpt-5.2", input=prompt)
    return {"text": res.output_text}


@app.post("/agent")
async def multi_step_agent(prompt: str, request: Request):
    # Inner RunTranche composes cleanly with outer meterhold_context:
    # tenant_id is strictly verified across tiers, while tranche.run_id stays isolated
    async with gate.atranche(
        tenant_id=request.headers["x-tenant-id"],
        run_id=f"agent-{request.headers['x-request-id']}",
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

## 5. Verify Locally in 30 Seconds (Zero AWS Required)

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

Next: see [`RunTranche` Sub-Leasing & Streams](./run-tranche-and-streams.md) or [Troubleshooting & Failure Modes](./troubleshooting.md).
