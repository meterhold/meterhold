# MeterHold Documentation

Everything you need to run **in-account B2B AI gross-margin enforcement, per-tenant credit holds, and agent cost circuit breakers** on AWS DynamoDB—with zero prompt/API-key proxy custody and near-zero idle cost.

## Choose Your 5-Minute Path

| Goal | Time | Start Here |
| :--- | :--- | :--- |
| **Quantify historical margin erosion (zero AWS)** | 60 sec | `npx meterhold@latest replay --sample --html ./margin-autopsy.html` ([CLI Quick Start](../README.md#cli-and-operator-commands)) |
| **Add budget caps to a Python AI app (FastAPI / LangGraph / Bedrock)** | 3 min | [Python SDK, ASGI Middleware & Agent Guards Guide](./guides/python-sdk.md) |
| **Add budget caps to a .NET 8 / .NET 10 AI app (ASP.NET Core / Azure OpenAI / Bedrock)** | 3 min | [.NET 8 & .NET 10 SDK & `Microsoft.Extensions.AI` Guide](./guides/dotnet-sdk.md) |
| **Amortize 10–20 step agent loops into sub-millisecond sub-leases** | 3 min | [`RunTranche` Sub-Leasing & Streams Guide](./guides/run-tranche-and-streams.md) |
| **Deploy with AWS CDK v2 (TypeScript or Python) & Shadow Mode** | 5 min | [AWS CDK v2 Blueprint & Day-1 Shadow Cutover](./guides/aws-cdk-blueprint.md) |
| **Integrate from Go, Rust, Ruby, Java, or raw `curl`** | 3 min | [Raw HTTP & `curl --aws-sigv4` Cookbook](./guides/http-cookbook.md) |
| **Pass InfoSec / SOC2 review & deploy to AWS** | 10 min | [Security Review & IAM Least-Privilege Guide](./SECURITY_REVIEW.md) + [DynamoDB Data Model](./DATA_MODEL.md) |

---

## Which Integration Pattern Should I Pick?

```mermaid
flowchart TD
    Start["How does your workload call LLMs or paid tools?"]
    Start -->|"Python (OpenAI / Anthropic / Bedrock)"| PyMulti{"Multi-step agent loop (>= 4 calls/run)?"}
    PyMulti -->|"No (1–3 calls/request)"| PyWrap["wrap_openai / wrap_anthropic / wrap_bedrock + meterhold_context"]
    PyMulti -->|"Yes (4–50 steps/run)"| PyTranche["gate.tranche(...) / atranche(...) + wrapped clients"]
    Start -->|"TypeScript / Node / Edge"| TsMulti{"Using Vercel AI SDK?"}
    TsMulti -->|"Yes"| Vercel["@meterhold/sdk/ai meterholdMiddleware"]
    TsMulti -->|"No — multi-step agent"| TsTranche["@meterhold/sdk gate.openTranche(...)"]
    TsMulti -->|"No — same AWS account, min latency"| InProc["@meterhold/aws inProcessTransport(repo)"]
    Start -->|".NET 8 / .NET 10 (Azure OpenAI / OpenAI / Bedrock)"| NetMulti{"Multi-step agent loop (>= 4 calls/run)?"}
    NetMulti -->|"No (1–3 calls/request)"| NetChat["MeterHold.Sdk.Extensions.AI AddMeterHold() + UseMeterHold()"]
    NetMulti -->|"Yes (4–50 steps/run)"| NetTranche["gate.OpenTranche(...) + tranche.AsTransport() + UseMeterHold()"]
    Start -->|"Go / Rust / Java / Ruby / other"| RawHttp["POST /v1/reserve + POST /v1/settle (openapi.yaml + SigV4)"]
```

---

## Directory

### User Guides
- [Python 3.11+ SDK, Pure-ASGI FastAPI, `@guard_agent_step` & Provider Wrappers](./guides/python-sdk.md) — Zero-dep `pip install meterhold`, `MeterHoldAsgiMiddleware`, `@guard_agent_step` (LangGraph/Agents), `wrap_openai` / `wrap_anthropic` / `wrap_bedrock`, OTel span helpers, and AWS SigV4 matrix.
- [.NET 8 & .NET 10 LTS SDK, `Microsoft.Extensions.AI` Middleware & ASP.NET Core](./guides/dotnet-sdk.md) — Zero-dep Native AOT `MeterHold.Sdk`, `MeterHoldChatClient` (`DelegatingChatClient`), `AddMeterHold` / `AddKeyedMeterHold` with `ValidateOnStart()`, `MeterHoldContextResolver`, `ActivitySource` + `Meter`, and pure-BCL AWS SigV4.
- [`RunTranche` Sub-Leasing, Salvage & DynamoDB Streams](./guides/run-tranche-and-streams.md) — Sizing blocks, opportunistic vs. strict checkpoints, loop salvage, Shadow Mode parity, and consuming `meterhold.tranche.v1` receipts into Stripe Billing Meters.
- [AWS CDK v2 Blueprint (TypeScript & Python)](./guides/aws-cdk-blueprint.md) — Copy-pasteable `aws-cdk-lib` stacks mirroring `infra/terraform` (zero-`Scan` IAM, sparse `GSI1`, `ENFORCEMENT_MODE`, and opt-in `NOT_BREACHING` CloudWatch ops alarms).
- [Raw HTTP & `curl --aws-sigv4` Cookbook](./guides/http-cookbook.md) — Language-agnostic HTTP requests, responses, error codes, and W3C `baggage` headers (paired with [openapi.yaml](../openapi.yaml)).
- [Troubleshooting & Failure-Mode Truth Table](./guides/troubleshooting.md) — Exact behavior on `503`s, stream disconnects, worker OOMs, late settlements, Shadow Mode, and top error fixes.

### Operations, Security & Data Model
- [Security Review, Threat Model & Least-Privilege IAM](./SECURITY_REVIEW.md) — InfoSec/SOC2 fast-track: zero-prompt custody proof, exact IAM JSON, SSRF & baggage boundaries.
- [Single-Table DynamoDB Data Model & Access Patterns](./DATA_MODEL.md) — Exact `PK`/`SK`/`GSI1` keys, TTLs, and `LEDGER` item schemas (zero `Scan`).
- [Internal Release & Operations Runbook](./RELEASE_RUNBOOK.md) — Lockstep npm + PyPI OIDC Trusted Publishing + NuGet.org + `terraform-aws-meterhold` sync procedure.

### Architecture Decision Records & Specs
- [ADR-0001: In-VPC Two-Phase DynamoDB Ledger & GAAP Semantics](./adr/0001-in-vpc-two-phase-dynamodb-ledger-and-zero-proxy-custody.md)
- [ADR-0002: Polyglot Monorepo Python SDK & Checkpointed `RunTranche`](./adr/0002-polyglot-monorepo-python-sdk-and-checkpointed-run-tranche.md)
- [ADR-0003: Post-`v0.5.1` Roadmap Sequencing & Schema Evolution Boundaries](./adr/0003-post-v0.5.1-roadmap-sequencing-and-schema-boundaries.md)
- [ADR-0004: Zero-Dependency .NET 8 / .NET 10 LTS SDK, Native AOT & `Microsoft.Extensions.AI`](./adr/0004-dotnet-sdk-zero-dep-aot-and-extensions-ai.md)
- [v0.4.0 Core Hardening & Replay Spec](./specs/2026-12-21-meterhold-v0.4.0-core-hardening-and-replay-design.md)
- [v0.5.0 Python SDK & `RunTranche` Spec](./specs/2026-12-21-meterhold-v0.5.0-python-sdk-and-tranche-design.md)
- [v0.5.1 Hardening & Client-Readiness Spec](./specs/2026-12-27-meterhold-v0.5.1-hardening-design.md)
- [v0.6.0 Launch Magnet, Shadow Rollout & Day-1 Client Ops Spec](./specs/2026-12-27-meterhold-v0.6.0-launch-and-shadow-rollout-design.md)

### Runnable Examples & AI-Agent Contracts
- [Runnable Examples](../examples/README.md) — Copy-paste Python, TypeScript, .NET 8/10, and DynamoDB Stream consumer scripts tested against `npx meterhold dev`.
- [OpenAPI 3.1 Contract](../openapi.yaml) · [llms.txt](../llms.txt) · [llms-full.txt](../llms-full.txt) · [CHANGELOG.md](../CHANGELOG.md)
