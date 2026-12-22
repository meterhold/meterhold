# ADR-0001: In-VPC Two-Phase DynamoDB Ledger, Zero Prompt Custody & Reconciling GAAP Semantics

- **Status:** Accepted
- **Date:** 2026-12-21
- **Owner:** Joshua Karr (Composite Logic LLC)
- **Related Specs:** [2026-12-21-meterhold-v0.4.0-core-hardening-and-replay-design.md](../specs/2026-12-21-meterhold-v0.4.0-core-hardening-and-replay-design.md)

---

## Context

B2B SaaS engineering teams running multi-tenant LLM and agentic workloads on AWS face direct gross-margin erosion from runaway retry loops, unpriced long-context prompts (`>200K` tokens), and multi-agent fan-out. Existing mitigation options force unacceptable trade-offs:

1. **AWS Native Budgets & CloudWatch Alarms** operate asynchronously at the AWS account or IAM-role boundary rather than synchronously per SaaS end-customer (`tenantId`), `runId`, or hierarchical `rootRunId`.
2. **Inline Prompt Proxies (e.g., central proxy clusters backed by Postgres + Redis)** terminate every prompt, token stream, and provider API key inside a middleman cluster—adding single-point-of-failure latency on token streaming, expanding secret/PII custody blast radius, and incurring fixed monthly database/NAT infrastructure costs even at idle.

MeterHold needs to enforce hard pre-execution budget holds, automatic flagship-to-fast model tier-down, paid-tool deduplication, and 3-turn loop salvage **inside the customer's own AWS account** with near-zero idle cost and audit-grade financial ledger integrity.

## Decision

1. **Zero Prompt & Key Custody (Sidecar Pre-Authorization Pattern):**
   - MeterHold never proxies prompts, completion streams, raw tool payloads, or model-provider API keys.
   - Applications call `POST /v1/reserve` before invoking OpenAI, Anthropic, Amazon Bedrock, Gemini, or paid tool APIs directly, then call `POST /v1/settle` to capture actual usage (or `CANCELLED` to void at `0`).
   - All monetary values are represented exclusively as **integer micro-USD** (`1 USD = 1_000_000` micro-USD) using exact ceiling division, eliminating IEEE-754 floating-point drift.

2. **Single-Table On-Demand DynamoDB Ledger (`TransactWriteItems`, Zero `Scan`):**
   - Enforce monthly tenant caps (`CAP#{YYYY-MM}`), optional per-run caps (`RUN#{runId}`), and optional hierarchical workflow caps (`RUN#{rootRunId}`) atomically in one conditional DynamoDB write with **zero `dynamodb:Scan`** in code or IAM policy.
   - Single-source default model pricing in `spec/default-rate-card.json` and compile deterministic TypeScript/Python artifacts at build time (`scripts/sync-rate-cards.mjs`), evaluating `>200K` long-context tier cliffs against **total** prompt context (`inputTokens + cacheReadTokens + cacheWriteTokens`) across both input (`2.0x`) and output (`1.5x`) multipliers.
   - When a tenant enters `THROTTLED` status (or when remaining headroom cannot fit a flagship hold), automatically admit terminal fast-tier fallback models and bounded `kind: "action"` holds rather than failing active user workflows with hard `429` cutoffs.

3. **100% Reconciling GAAP `costCategory` & Late-Settlement Accounting:**
   - Reservations accept an optional `costCategory` (`"COGS" | "R_AND_D" | "EVAL"`). Calls omitting `costCategory` increment `unclassifiedSpentMicroUsd` so `cogsSpentMicroUsd + rndSpentMicroUsd + evalSpentMicroUsd + unclassifiedSpentMicroUsd === spentMicroUsd` always reconciles to 100% on `/v1/tenants/{tenantId}/status`.
   - Reservation leases support configurable `leaseTtlSeconds` (`60..900` seconds, default `900s`) mapped cleanly without colliding with paid-action idempotency dedupe windows (`1..3600s`).
   - If a slow reasoning call or long SSE stream settles *after* `GSI1` has already reclaimed an expired lease, `settleTransact` transitions the reservation to settled with `settledAfterExpiry: true` and increments `spentMicroUsd` **without** double-subtracting `reservedMicroUsd`—preventing both silent spend loss and negative reserved-balance corruption.

4. **IAM-First Ingress & Opt-In W3C `baggage` Trust Boundary:**
   - Default Terraform deployments enforce `AWS_IAM` authentication (`createSigV4Fetch` with mandatory `x-amz-content-sha256` body digests, or in-process transport) and `TRUST_BAGGAGE_HEADERS=false`.
   - Post-auth `resolveReserveBaggage` never hydrates `tenantId` from headers (preventing ingress header spoofing), always rejects body-vs-header mismatches with `400 VALIDATION_ERROR`, and hydrates omitted `rootRunId` / `maxRootRunMicroUsd` only when `TRUST_BAGGAGE_HEADERS=true` is explicitly enabled behind a trusted internal mesh.

5. **Zero-Network Constant-Memory `npx meterhold replay` Diagnostic Wedge:**
   - Provide an offline streaming CLI (`node:readline` over Normalized, LiteLLM, and AWS Bedrock JSONL/CSV exports with immediate reservation/ledger eviction and bounded `10,000`-row run-window pruning) so prospective adopters and FinOps leaders can quantify historical gross-margin erosion in constant RAM without network egress.

## Alternatives Considered

- **Inline Reverse Proxy Over LLM Endpoints:** Rejected due to SSE streaming latency, provider API uniformity maintenance burden, and enterprise security resistance to third-party/centralized prompt and API-key custody.
- **Redis + Postgres Counter Store:** Rejected because always-on cluster + VPC NAT costs (`$75–$250+/mo` floor) contradict MeterHold's `~$0/mo` idle serverless posture, whereas on-demand DynamoDB + ARM64 Node.js 22 Lambda achieves `~19.0 ms` p50 in-region signed reserves with zero idle compute cost.
- **Implicit W3C `baggage` Tenant Hydration:** Rejected because OpenTelemetry middleware frequently forwards ingress `baggage` headers verbatim; allowing `meterhold-tenant` header hydration without explicit JSON body binding would create a cross-tenant billing-attribution spoofing vector.

## Consequences

- **Positive:** Prompts and secrets remain strictly between the caller and the model provider; concurrent bursts cannot overshoot monthly or run budgets (`0` micro-USD overshoot verified under 20-way parallel reserve contention); late settlements and unclassified calls reconcile cleanly for CFO/Stripe Billing downstream outboxes (`enable_ledger_stream`).
- **Trade-off:** Callers must execute a lightweight pre-flight reserve and post-call settle (amortizable to sub-millisecond in-memory sub-leases via `RunTranche` in [ADR-0002](./0002-polyglot-monorepo-python-sdk-and-checkpointed-run-tranche.md)).
