# `spendgate`

**In-VPC, zero-Postgres/Redis pre-flight token & dollar hard-cap sidecar for AI APIs on AWS.**

Stop runaway agent loops *before* OpenAI, Anthropic, AWS Bedrock, or Gemini burn your monthly budget—with **zero proxy hops on streaming payloads**, **no Postgres/Redis cluster to babysit**, and **~$0.00/mo idle AWS spend**.

> Built by [Composite Logic LLC](https://www.compositelogic.com) · MIT License

---

## Why `spendgate` Exists

Most AI cost tools fall into two traps:
1. **Post-hoc dashboards** that email you *after* a recursive agent loop burns $5,000.
2. **Heavy stateful gateways** (like self-hosted LiteLLM) that force you to run Postgres + Redis just to enforce budgets—plus maintain extra attack surface and supply-chain exposure.

`spendgate` is a tiny, deterministic **atomic reservation sidecar** deployed inside your own AWS account via Terraform:
- **Synchronous pre-flight enforcement:** Reserves estimated cost *before* the LLM call fires using DynamoDB conditional updates (`spent + reserved + est <= hardCap`).
- **Auto-expiring leases:** Orphaned reservations expire after 15 minutes so crashed workers never freeze your tenant budget.
- **Zero prompt exfiltration:** Only `{ tenantId, model, maxTokens }` ever hits `spendgate`. Your prompts, completions, and API keys stay 100% inside your application VPC.
- **Event-driven kill switches:** Budget breaches emit `BudgetBreached` onto EventBridge for instant Slack, PagerDuty, or automated key-freeze webhooks.

---

## How It Works

```text
Your App / Agent (TS / .NET)
        │  1. POST /v1/reserve { tenantId, model, maxTokens }
        ▼
ARM64 Lambda (Node 22)  ──►  DynamoDB Single-Table (Atomic Conditional Update)
        ├── [PASS]  Returns { reservationId, approvedModel }
        ├── [DENY]  HTTP 429 + EventBridge BudgetBreached -> Slack / PagerDuty
        ▼
(Call OpenAI / Anthropic / Bedrock / Gemini directly — zero proxy latency!)
        ▼
        2. POST /v1/settle { reservationId, inputTokens, outputTokens }
        └── Reconciles reservation against actual spend + writes immutable ledger entry
```

---

## Quick Start (Deploy in < 3 Minutes)

### Prerequisites
- Node.js `>= 22`
- Terraform `>= 1.7`
- AWS CLI configured for your target account

### 1. Build & Test Locally
```bash
npm install
npm run test
npm run build
```

### 2. Deploy Into Your AWS Account
```bash
cd infra/terraform
terraform init
terraform apply -var="environment=prod" -var="default_hard_cap_usd=500"
```

### 3. Wrap Your LLM Call (`@spendgate/sdk`)
```ts
import { SpendGateClient } from "@spendgate/sdk";

const gate = new SpendGateClient({ endpoint: process.env.SPENDGATE_ENDPOINT! });

const result = await gate.withCap(
  { tenantId: "acme-corp", model: "claude-sonnet-4-5", maxTokens: 4096 },
  async ({ approvedModel }) => {
    const res = await callYourLlm(approvedModel, prompt);
    return {
      output: res.text,
      inputTokens: res.usage.input_tokens,
      outputTokens: res.usage.output_tokens,
    };
  },
);
```

---

## Architecture Highlights
- **Integer micro-USD math (`1 USD = 1,000,000 microUsd`)**: Zero floating-point drift across millions of token settlements.
- **Zero-Scan DynamoDB**: Strict single-table access patterns (`TENANT#{id}`, `RES#{id}`, `LEDGER#{date}`).
- **Hexagonal `packages/core`**: Domain logic, Zod schemas, and fallback policy resolution have zero AWS SDK dependencies and run cleanly in unit tests or CI.

---

## OSS vs. SpendGate Cloud (Waitlist)
| Feature | OSS (`spendgate` MIT) | Pro ($199/mo Early Access) |
| :--- | :---: | :---: |
| Single-account Terraform module | Included | Included |
| Atomic DynamoDB reserve/settle | Included | Included |
| Static local rate-card JSON | Included | Auto-synced daily across OpenAI, Anthropic, Bedrock, Gemini |
| Tenant / project budgets | Unlimited (self-managed) | Managed dashboard (up to 25 tenants; unlimited on Scale) |
| Slack / PagerDuty kill-switches | DIY EventBridge rule | Turnkey 1-click routing + finance CSV chargebacks |

Interested in the managed control plane? [Join the early-access waitlist →](https://www.compositelogic.com/#contact)

---

## License
MIT © [Composite Logic LLC](https://www.compositelogic.com) — Sandy, Utah
