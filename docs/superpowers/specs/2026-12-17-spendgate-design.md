# `spendgate` v0.2 — Engineering Design Document

**Date:** 2026-12-17
**Author:** Composite Logic LLC (Joshua Karr)
**License:** MIT (OSS Core)
**Repository:** `github.com/masterkarr/spendgate`
**Status:** v0.2 engineering source of truth (product narrative lives in `README.md`)

---

## 1. Intent & Why Now

`spendgate` is an MIT-licensed, in-VPC **credit-card pre-authorization for AI calls**: a synchronous hold against an internal monthly budget counter, plus a smart circuit breaker for runaway agent loops. It is not a proxy and it is not a charge against the model provider.

The caller does three steps:

1. **Reserve** (`POST /v1/reserve`) — place a hold for the estimated micro-USD cost (authorization hold).
2. **Call the provider directly** — prompts, completions, and provider keys never touch spendgate.
3. **Settle** (`POST /v1/settle`) — capture actual usage, or cancel for a zero capture. An uncaptured hold voids itself after 15 minutes (lease expiry), the way an auth hold expires.

The hold is against an **internal integer budget counter** in the customer's own AWS account. It is not a financial authorization, card hold, or invoice against OpenAI, Anthropic, Bedrock, or Gemini.

- **Who it serves:** VPs of Engineering, Staff Platform/DevOps Engineers, and FinOps owners at 10–150 person AWS B2B SaaS teams spending $2,000–$50,000/month on AI APIs.
- **Why they need it:** Deterministic protection against runaway agent loops *before* the LLM call, without sending prompts or API keys through a third-party SaaS proxy and without operating a stateful Postgres + Redis gateway.
- **Why now:** Palo Alto Networks acquired Portkey (May 2026, shifting to enterprise Prisma AIRS pricing) and Mintlify moved Helicone into maintenance mode (March 2026), creating an open wedge for a zero-idle-cost AWS Terraform sidecar paired with a $199–$399/month managed control plane if the Day-21 validation passes.

### Events

| Signal | When it fires | What it does not do |
| :--- | :--- | :--- |
| `BudgetBreached` | Monthly `CAP#{YYYY-MM}` deny only, cooldown-gated (`BREACH_ALERT_COOLDOWN_SECONDS`, default 300). Source `compositelogic.spendgate`. | Does not fire for loop or per-run denies. |
| `BudgetThresholdReached` | Utilization first crosses `softWarnPct` (default 80%) of the monthly cap. | Does not repeat on every later reserve in that period. |
| `429 LOOP_DETECTED` | Synchronous HTTP deny from the loop rule. | Does **not** emit a monthly EventBridge alert and does **not** touch `lastBreachAlertEpoch`. The SDK salvage path handles it. |
| `429 RUN_BUDGET_EXCEEDED` | Synchronous HTTP deny from the per-run sub-cap. | Does **not** emit a monthly EventBridge alert and does **not** touch `lastBreachAlertEpoch`. |

`LOOP_DETECTED` and `RUN_BUDGET_EXCEEDED` are request failures, not tenant-wide incidents. Treating them as `BudgetBreached` would page FinOps on a single stuck agent.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals (v0.2 OSS)

1. **Synchronous pre-flight hard caps** (`POST /v1/reserve`): atomically reserve estimated micro-USD against a tenant monthly cap (`YYYY-MM` UTC) before an LLM request executes.
2. **Two-tier cap:** monthly tenant cap plus an optional per-run sub-cap (`runId` + `runHardCapMicroUsd`) that cannot be escalated after the first write.
3. **Deterministic fallback and cooldown kill-switch:** downgrade to `fallbackModel` when the primary estimate would breach the monthly cap (if the fallback fits), or deny with `429 BUDGET_EXCEEDED` and emit one cooldown-gated `BudgetBreached`.
4. **80% soft-warn:** emit `BudgetThresholdReached` once per period when monthly utilization crosses `softWarnPct` (default 80).
5. **Exact-second 15-minute lease expiry:** reclaim orphaned `OPEN` reservations via sparse `GSI1` without DynamoDB `Scan` and without waiting for TTL.
6. **Idempotent settlement** (`POST /v1/settle`): reconcile reserved vs actual micro-USD, including zero-spend cancellation, and append an immutable ledger row keyed by `res.period` so `SUM(ledger.actualMicroUsd) == CAP.spentMicroUsd` holds across UTC month boundaries.
7. **Stripe-ready `SettlementReceipt`** (no Stripe call in OSS): `{ reservationId, tenantId, period, requestedModel, approvedModel, actualMicroUsd, settledAt }`.
8. **Self-healing loop rescue:** optional client-side `stepFingerprint` detects `IDENTICAL_RETRY` and `PING_PONG` with one consistent `GetItem` and no extra write; `429 LOOP_DETECTED`; SDK `onLoopOrRunCap: "salvage-final-answer"` is single-shot and still charges the monthly cap.
9. **Thin TypeScript SDK** (`@spendgate/sdk`): zero runtime dependencies, `withCap`, `AsyncDisposable` lease, `wrapStream`, `hashStep`, availability policy, and `@spendgate/sdk/ai` structural Vercel AI SDK middleware.
10. **CLI:** `init`, `dev`, `demo`, `status`, `audit` (AWS FinOps only).
11. **Terraform module:** DynamoDB on-demand, ARM64 Node.js 22 Lambda, selectable `http_api` or `function_url` ingress, EventBridge, 14-day logs, least-privilege IAM with no `dynamodb:Scan`.
12. **Benchmark harness and CI:** lint, typecheck, test, build, `terraform fmt -check`, `terraform validate`.

### Non-Goals

- Hosted multi-tenant dashboard, Cognito login UI, dynamic budget CRUD API, Slack/PagerDuty OAuth, and turnkey CSV export (Pro boundary).
- **Prepaid wallets** (`POST /v1/topup`) and **Stripe Billing Meters** — deferred to Pro, post-Day-21. The receipt shape is stable so a forwarder needs no migration. Stripe `meter_events.identifier = reservationId`.
- C# / .NET SDK in the Day-1 scaffold. HTTP JSON stays language-neutral.
- Inline proxying of prompts or SSE token streams.
- **`spendgate audit --mcp`** local token-tax / IDE-config scanner — cut permanently.
- **`--owasp` report generator** — cut. OWASP LLM10 and MITRE ATLAS AML.T0034 are README framing only. 60-second velocity buckets wait for v0.3.
- Dedicated run-level EventBridge event. Run breach and loop detection are synchronous `429`s only.

### Anti-Goals

- Postgres, Redis, VPC NAT Gateways, or KMS CMKs, or any resource that creates more than about $1/month idle fixed AWS spend.
- Logging, storing, or transmitting raw prompts, completions, tool arguments, or upstream LLM API keys. Fingerprints are client-side hashes only.
- Floating-point currency math in domain calculations or DynamoDB amounts.
- Any DynamoDB `Scan` in runtime, CLI, IAM, or tests.
- Double-decrementing `reservedMicroUsd` when expiry reclamation races a late settlement.
- Key-delimiter injection (`#` inside caller-supplied identifiers).
- Non-constant-time comparison of shared secrets.
- A second salvage turn, or a salvage reservation that bypasses the monthly cap.

---

## 3. Architectural Constraints

1. **Hexagonal core.** `@spendgate/core` holds domain types, BigInt micro-USD math, Zod schemas, the rate card, fallback policy, the reserve/settle state machine, the pure loop detector, deterministic hashing, and ports. ESLint `no-restricted-imports` bans `@aws-sdk/*`, `node:http`, `node:https`, `undici`, and global `fetch`. `node:crypto` is allowed only for deterministic SHA-256 of `reservationId` and `requestFingerprint`. `timingSafeEqual` lives in the Lambda handler, not in core.
2. **Integer micro-USD.** `1 USD = 1_000_000 microUsd` (`$500 = 500_000_000`). Each token dimension is ceiled independently:

   ```ts
   Number(((BigInt(tokens) * BigInt(rateMicroUsdPer1M)) + 999_999n) / 1_000_000n)
   ```

   The five dimensions are `input`, `output`, `cacheRead`, `cacheWrite`, and `reasoning`. Zod token fields are `.int().nonnegative().max(100_000_000)`.
3. **Runtime.** Lambda is `nodejs22.x` on `arm64`, bundled with esbuild (`platform: node`, `format: esm`, `target: node22`, sourcemaps). esbuild has **no** `arch` option; ARM64 is set only on `aws_lambda_function.architectures`. Dev machines may run a newer Node.
4. **Package manager.** pnpm workspaces (`pnpm-workspace.yaml`). `@spendgate/sdk` ships `"dependencies": {}` and consumes `@spendgate/core` only through `import type` under `verbatimModuleSyntax`.
5. **Fail-closed validation.** Unknown models without `estMicroUsd` return `400 UNKNOWN_MODEL`. Frozen tenants return `429 TENANT_FROZEN`. Salvage uses a normal monthly reservation and fails closed when the monthly cap is exhausted or frozen.
6. **Identifiers.** `IdentifierSchema` matches `/^[a-zA-Z0-9_.:-]{1,128}$/`. `stepFingerprint` matches `/^[a-fA-F0-9]{16,64}$/`. Decoded request bodies must satisfy `Buffer.byteLength(decoded, "utf8") <= 16_384`.
7. **Shared-key auth.** SHA-256 both the configured key and the presented key, then `crypto.timingSafeEqual` the digests (equal length, no early length leak).
8. **Transport-agnostic routing.** Dispatch on `requestContext.http.method` + `rawPath`. Ignore `routeKey` (it is `$default` on Function URLs). Honor `isBase64Encoded`.

---

## 4. Approaches Considered & Selected

### Lease-expiry reclamation

| Approach | Mechanism | Decision |
| :--- | :--- | :---: |
| **A. Sparse GSI + lazy reclaim on contention** | Project `OPEN` leases onto `GSI1` (`TENANT#{tenant}#{period}#OPEN` / `expiresAtEpoch`). Query and reclaim only when a reserve contends with the cap. Per expired item, a 2-op transaction. Track `reclaimedCount` and `racedCount`. | **Selected** |
| **B. Streams TTL reaper** | Second Lambda on TTL `REMOVE`. | Rejected — release can lag up to 48h |
| **C. Live sum of OPEN rows** | Sum leases on every reserve. | Rejected — breaks the 100-item transaction limit |

`racedCount` increments when a reclaim transaction loses `ConditionalCheckFailed` because a sibling already released that lease. Retry the reserve once when `(reclaimedCount + racedCount) > 0`, so a sibling that won every reclaim does not produce a false `429`.

### In-process driver

Adapters live in the public package `@spendgate/aws` (`DynamoBudgetRepository`, `EventBridgeBus`, key builders, `createSpendGate()`). `@spendgate/lambda-api` is a private HTTP shell over that package. Default ingress is `http_api`; `function_url` is the $0.00/million opt-in.

---

## 5. Detailed System Design

### 5.1 Monorepo

```text
spendgate/
├── .github/workflows/ci.yml
├── benchmarks/
│   ├── README.md
│   └── compare-overhead.mjs
├── docs/superpowers/
│   ├── plans/2026-12-17-spendgate.md
│   └── specs/2026-12-17-spendgate-design.md
├── infra/terraform/
│   ├── versions.tf
│   ├── variables.tf
│   ├── dynamodb.tf
│   ├── lambda.tf
│   ├── api_gateway.tf
│   ├── function_url.tf
│   ├── eventbridge.tf
│   ├── iam.tf
│   └── outputs.tf
├── packages/
│   ├── core/          # @spendgate/core — pure domain, zero AWS/HTTP
│   ├── aws/           # @spendgate/aws — DynamoDB + EventBridge only
│   ├── lambda-api/    # @spendgate/lambda-api — private handler + esbuild
│   ├── sdk/           # @spendgate/sdk — dependencies: {}, exports "." and "./ai"
│   └── cli/           # spendgate — init | dev | demo | status | audit
├── eslint.config.mjs
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── vitest.config.ts
├── package.json
├── LICENSE
└── README.md
```

| Package | Runtime dependencies | Notes |
| :--- | :--- | :--- |
| `@spendgate/core` | `zod` only | `node:crypto` for SHA-256 hashing. No AWS, no HTTP. |
| `@spendgate/aws` | `@spendgate/core`, DynamoDB document client, EventBridge client | Only production holder of those AWS clients. |
| `@spendgate/lambda-api` | `@spendgate/aws`, `@spendgate/core` | `handler.ts`, `router.ts`, `build.mjs`. Not published. |
| `@spendgate/sdk` | **none** (`dependencies: {}`) | `@spendgate/core` is a type-only devDependency. `./ai` has no runtime import of the `ai` package. |
| `spendgate` CLI | `@spendgate/core` plus AWS clients used only by `audit` | `dev` and `demo` use `InMemoryBudgetRepository` and need no AWS credentials. |

`tsconfig.base.json`: `strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `module` / `moduleResolution` `NodeNext`, `target` `ES2023`.

### 5.2 Single-table DynamoDB

- **Keys:** `PK` (S), `SK` (S)
- **Sparse `GSI1`:** `GSI1PK` (S), `GSI1SK` (N), `projection_type = INCLUDE`, `non_key_attributes = ["reservationId", "tenantId", "period", "estMicroUsd", "status", "runId"]`
- **TTL attribute:** `ttl` (N, epoch seconds)
- Billing: `PAY_PER_REQUEST`. Point-in-time recovery on. SSE with the AWS-owned key (no CMK).

| Entity | `PK` | `SK` | Attributes |
| :--- | :--- | :--- | :--- |
| **Tenant cap** | `TENANT#{tenantId}` | `CAP#{YYYY-MM}` | `tenantId`, `period`, `hardCapMicroUsd`, `spentMicroUsd`, `reservedMicroUsd`, `fallbackModel?`, `status` (`ACTIVE \| THROTTLED \| FROZEN`), `softWarnPct` (default 80), `lastBreachAlertEpoch?`, `lastWarnAlertEpoch?`, `updatedAt` |
| **Reservation** | `RES#{reservationId}` | `META` | `reservationId`, `tenantId`, `period`, `requestedModel`, `approvedModel`, `estMicroUsd`, `requestFingerprint`, `runId?`, `actualMicroUsd?`, `status` (`OPEN \| SETTLED \| CANCELLED \| EXPIRED`), `expiresAtEpoch` (`now + 900`), `ttl`, `createdAt`, `settledAt?`, and **only while `OPEN`**: `GSI1PK = TENANT#{tenantId}#{period}#OPEN`, `GSI1SK = expiresAtEpoch` |
| **Run counter** | `TENANT#{tenantId}#RUN#{runId}` | `META` | `hardCapMicroUsd` (locked with `if_not_exists`), `spentMicroUsd`, `reservedMicroUsd`, `recentFingerprints` (string array, length ≤ 6), `lastEstInputTokens?`, `ttl = now + 86400` |
| **Ledger entry** | `TENANT#{tenantId}#LEDGER#{res.period}` | `TX#{settledAtIso}#{reservationId}` | `reservationId`, `tenantId`, `period`, `requestedModel`, `approvedModel`, `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `estMicroUsd`, `actualMicroUsd`, `outcome` (`COMPLETED \| CANCELLED`), `createdAt` |

`reservationId` is `res_` plus the hex SHA-256 of `` `${tenantId}:${idempotencyKey}` `` when `idempotencyKey` is present. **The period is not part of the hash**, so a timeout retry that crosses UTC midnight hits the same item. When `idempotencyKey` is absent, the id is `res_` plus a random id from `IdGeneratorPort` (not from the hashing helper).

`requestFingerprint` is the hex SHA-256 of the **raw** reserve inputs, taken before any fallback downgrade. Canonical fields: `tenantId`, `model`, `maxOutputTokens`, `estimatedInputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`, `estMicroUsd` (only if the client sent it), `runId`, `runHardCapMicroUsd`, `stepFingerprint`, `maxIdenticalStepRepeats`. Period, `approvedModel`, and the post-downgrade estimate are excluded. An idempotent retry of a downgraded reservation therefore returns `200`, not `409`.

**TTL vs lease.** Logical expiry is `expiresAtEpoch = now + 900`. DynamoDB `ttl` on an `OPEN` row is `max(expiresAtEpoch + 3600, endOfBillingMonthEpoch + 3600)`. After settle or expiry, `ttl` tightens to `now + 604800`. Run items use `ttl = now + 86400` and are not ledgered.

**Period-scoped GSI.** `GSI1PK` includes `YYYY-MM`, so a January reclaim cannot decrement December `reservedMicroUsd`.

**Static caps.** `DEFAULT_HARD_CAP_MICRO_USD` and optional `TENANT_CAPS_JSON` seed `CAP#{YYYY-MM}` with `if_not_exists` on first reserve of the month (zero extra reads). `seedCap == 0` and no existing row → `404 TENANT_CAP_NOT_FOUND`. `THROTTLED` skips the primary fast path and forces fallback evaluation. `FROZEN` denies every model.

**Ledger invariant.** The ledger `Put` is inside the same settlement transaction that adds `:actual` to `CAP#{res.period}.spentMicroUsd`. The partition key uses `res.period`, not the wall-clock day. Idempotency is the reservation status condition (`OPEN` or `EXPIRED`), so a retry cannot double-write even though `settledAtIso` changes. `CANCELLED` writes `actualMicroUsd = 0`. A pure expiry reclaim writes **no** ledger row and does **not** increment `spent`. OSS Lambda IAM grants `GetItem`, `PutItem`, `UpdateItem`, and `TransactWriteItems` on the table ARN, plus `Query` on `.../index/GSI1` only. No base-table `Query`. No `Scan`.

### 5.3 HTTP contract and flows

Routing uses payload format 2.0 fields `requestContext.http.method` and `rawPath`. `routeKey` is ignored. If `isBase64Encoded` is true, base64-decode before JSON parse. Enforce the 16 KB cap on the **decoded** byte length. When the body is not base64 and `Content-Length` already exceeds 16 KB, return `413` without parsing.

`GET /health` → `200 { "ok": true, "service": "spendgate", "version": "0.2.0" }`.

#### Zod schemas

```ts
const IdentifierSchema = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const StepFingerprintSchema = z.string().regex(/^[a-fA-F0-9]{16,64}$/);
const TokenCountSchema = z.number().int().nonnegative().max(100_000_000);

const ReserveRequest = z.object({
  tenantId: IdentifierSchema,
  model: IdentifierSchema,
  maxOutputTokens: TokenCountSchema.optional(),
  maxTokens: TokenCountSchema.optional(), // alias of maxOutputTokens
  estimatedInputTokens: TokenCountSchema.optional().default(0),
  cacheReadTokens: TokenCountSchema.optional().default(0),
  cacheWriteTokens: TokenCountSchema.optional().default(0),
  reasoningTokens: TokenCountSchema.optional().default(0),
  estMicroUsd: z.number().int().nonnegative().optional(),
  idempotencyKey: IdentifierSchema.optional(),
  runId: IdentifierSchema.optional(),
  runHardCapMicroUsd: z.number().int().nonnegative().optional(),
  stepFingerprint: StepFingerprintSchema.optional(),
  maxIdenticalStepRepeats: z.number().int().min(2).max(10).optional().default(3),
}).superRefine((val, ctx) => {
  // runId and runHardCapMicroUsd: both or neither.
  // A configured defaultRunHardCapMicroUsd may fill runHardCapMicroUsd before parse.
  // stepFingerprint requires runId.
  // one of maxOutputTokens | maxTokens is required after alias resolution.
});

const SettleRequest = z.object({
  reservationId: IdentifierSchema,
  inputTokens: TokenCountSchema.optional().default(0),
  outputTokens: TokenCountSchema.optional().default(0),
  cacheReadTokens: TokenCountSchema.optional().default(0),
  cacheWriteTokens: TokenCountSchema.optional().default(0),
  reasoningTokens: TokenCountSchema.optional().default(0),
  actualMicroUsd: z.number().int().nonnegative().optional(),
  outcome: z.enum(["COMPLETED", "CANCELLED"]).optional().default("COMPLETED"),
});

const RateCardEntry = z.object({
  inputMicroUsdPer1M: z.number().int().nonnegative(),
  outputMicroUsdPer1M: z.number().int().nonnegative(),
  cacheReadMicroUsdPer1M: z.number().int().nonnegative(),
  cacheWriteMicroUsdPer1M: z.number().int().nonnegative(),
  reasoningMicroUsdPer1M: z.number().int().nonnegative(),
  fallbackModel: IdentifierSchema.optional(),
});

const SettlementReceipt = z.object({
  reservationId: IdentifierSchema,
  tenantId: IdentifierSchema,
  period: z.string().regex(/^\d{4}-\d{2}$/),
  requestedModel: IdentifierSchema,
  approvedModel: IdentifierSchema,
  actualMicroUsd: z.number().int().nonnegative(),
  settledAt: z.string().datetime(),
});
```

#### Rate-card token dimensions

Prices are integer micro-USD per 1,000,000 tokens. Defaults are list-price-shaped December 2026 flagship / fast pairs (override with `RATE_CARD_JSON`). `cacheRead` is 10% of input, `cacheWrite` is 125% of input, `reasoning` equals the output rate. An unknown model without `estMicroUsd` is `400 UNKNOWN_MODEL`. Azure OpenAI and open-weight ids are covered by adding entries to `spendgate.config.json` / `RATE_CARD_JSON`, not by a hidden alias table.

| Model | Input | Output | cacheRead | cacheWrite | reasoning | Fallback |
| :--- | ---: | ---: | ---: | ---: | ---: | :--- |
| `gpt-5.2` | 2_500_000 | 10_000_000 | 250_000 | 3_125_000 | 10_000_000 | `gpt-5.2-mini` |
| `gpt-5.2-mini` | 150_000 | 600_000 | 15_000 | 187_500 | 600_000 | |
| `claude-opus-4-5` | 15_000_000 | 75_000_000 | 1_500_000 | 18_750_000 | 75_000_000 | `claude-sonnet-4-5` |
| `claude-sonnet-4-5` | 3_000_000 | 15_000_000 | 300_000 | 3_750_000 | 15_000_000 | `claude-haiku-4-5` |
| `claude-haiku-4-5` | 1_000_000 | 5_000_000 | 100_000 | 1_250_000 | 5_000_000 | |
| `amazon.nova-pro` | 800_000 | 3_200_000 | 80_000 | 1_000_000 | 3_200_000 | `amazon.nova-lite` |
| `amazon.nova-lite` | 60_000 | 240_000 | 6_000 | 75_000 | 240_000 | |
| `anthropic.claude-sonnet-4-5` | 3_000_000 | 15_000_000 | 300_000 | 3_750_000 | 15_000_000 | `anthropic.claude-haiku-4-5` |
| `anthropic.claude-haiku-4-5` | 1_000_000 | 5_000_000 | 100_000 | 1_250_000 | 5_000_000 | |
| `gemini-3-pro` | 1_250_000 | 10_000_000 | 125_000 | 1_562_500 | 10_000_000 | `gemini-3-flash` |
| `gemini-3-flash` | 150_000 | 600_000 | 15_000 | 187_500 | 600_000 | |

#### Flow 1 — `POST /v1/reserve`

1. Validate the body. Resolve `maxTokens` → `maxOutputTokens`. Apply `defaultRunHardCapMicroUsd` only when `runId` is set and the cap field was omitted, then enforce both-or-neither. Compute `requestFingerprint` from raw inputs. Compute `primaryEstMicroUsd` from the five-dimension ceiling sum, or from explicit `estMicroUsd`. Unknown model and no override → `400 UNKNOWN_MODEL`.
2. **Loop pre-check (only when `stepFingerprint` is present).** Requires `runId`. Issue exactly one strongly consistent `GetItem` of `TENANT#{tenantId}#RUN#{runId}`. Evaluate the pure rule `evaluateLoop(recentFingerprints, stepFingerprint, maxIdenticalStepRepeats)`:
   - `IDENTICAL_RETRY` when the incoming fingerprint equals each of the last `maxIdenticalStepRepeats - 1` entries (default 3: `[A, A]` already stored, incoming `A`).
   - `PING_PONG` when the last four stored fingerprints are `[X, Y, X, Y]`, `X !== Y`, and the incoming fingerprint is `X`.
   - On a hit → `429 LOOP_DETECTED` with `{ error, pattern, tenantId, runId, suggestedRescueModel }`. No write. No `lastBreachAlertEpoch` update.
   - On a miss, remember `nextWindow = [...recent, fingerprint].slice(-6)` and `lastEstInputTokens`. That window is written by the reserve transaction below (zero extra writes). Omitted `stepFingerprint` performs none of this: no loop `GetItem`, no fingerprint attributes.
3. **Fast-path `TransactWriteItems`**, fixed order so `CancellationReasons` indexes stay stable:
   - `[0]` Update `CAP#{period}`: status is missing or `ACTIVE`; `(spent + reserved + est) <= hardCap` (seed with `if_not_exists` when `seedCap > 0`). `THROTTLED` and `FROZEN` fail this condition.
   - `[1]` Put `RES#{id}` with `attribute_not_exists(PK)`, storing raw `requestFingerprint`, `runId`, GSI1 keys, and `estMicroUsd` of the **approved** estimate.
   - `[2]` Update `RUN` only when `runId` is present: condition and `SET` both use `if_not_exists(hardCapMicroUsd, :runCap)` so a later higher cap is ignored; `(spent + reserved + est) <= locked cap`; optionally `SET recentFingerprints = :boundedWindow`.
4. **On `TransactionCanceledException`, precedence is:**
   1. `reasons[1] == ConditionalCheckFailed` → strongly consistent `GetItem` of the reservation. `OPEN` and fingerprint match → `200` with `idempotent: true` (including downgraded rows). Mismatch or terminal status → `409 IDEMPOTENCY_CONFLICT`. This precedes the cap check so a retry of a committed downgrade is never a false `429`.
   2. `reasons[0] == ConditionalCheckFailed` → lazy GSI1 reclaim (limit 25, per-item 2-op transaction). Each success increments `reclaimedCount`. Each `ConditionalCheckFailed` increments `racedCount` (sibling won or stale GSI projection). After the CAP+RES reclaim commits, best-effort `UpdateItem` on the RUN item (`reservedMicroUsd >= :est`) and swallow `ConditionalCheckFailed`. If `(reclaimedCount + racedCount) > 0`, retry step 3 **once**. Otherwise evaluate fallback, then deny.
   3. `reasons[2] == ConditionalCheckFailed` and `[0]` did not fail → `429 RUN_BUDGET_EXCEEDED`. Do not touch `lastBreachAlertEpoch`. Do not emit `BudgetBreached`. When `[0]` and `[2]` both fail, `[0]` wins.
   4. `TransactionConflict`, `ThrottlingError`, or `ProvisionedThroughputExceeded` → bounded jittered retry. `ValidationError` → `500 INTERNAL`.
5. **Fallback.** Consistent `GetItem` of the cap. Missing and `seedCap == 0` → `404 TENANT_CAP_NOT_FOUND`. `FROZEN` → `429 TENANT_FROZEN` with no `BudgetBreached`. Resolve `fallbackModel` from the cap, the static seed, then the rate card. When a fallback exists and (`status == THROTTLED` or `fallbackEst < primaryEst`) and the fallback fits, transact again allowing `ACTIVE` or `THROTTLED`, with `approvedModel = fallbackModel` and `estMicroUsd = fallbackEst`. The stored fingerprint remains the raw pre-downgrade fingerprint. Response `200` includes `downgraded: true`.
6. **Deny.** `429 BUDGET_EXCEEDED` plus a conditional cooldown update of `lastBreachAlertEpoch`. Only the winner of the 300s window emits `BudgetBreached`. Bus errors are logged and never block the `429`.
7. **Soft-warn.** After a non-idempotent commit, if `(spent + reserved) * 100 >= hardCap * softWarnPct` and `lastWarnAlertEpoch` is absent, set it and emit `BudgetThresholdReached` once. The DynamoDB adapter may skip that extra `UpdateItem` inside one process: permanently after `ALL_OLD` shows `lastWarnAlertEpoch`, otherwise while a local headroom estimate stays above the warn line. Refresh is 60 seconds below 60% utilization and 10 seconds from 60% until the line. A reserve that would cross the line probes immediately. The cache never authorizes spend. A cold start probes again.

```mermaid
flowchart TD
  reserve["POST /v1/reserve"] --> loop{"stepFingerprint present"}
  loop -->|no| send["TransactWriteItems 0 CAP, 1 RES, 2 RUN"]
  loop -->|yes| getrun["1 consistent GetItem RUN"]
  getrun --> detect{"pure loop rule"}
  detect -->|IDENTICAL_RETRY or PING_PONG| loopDeny["429 LOOP_DETECTED no tenant alert"]
  detect -->|clean| send
  send -->|committed| ok200["200 reservation"]
  send -->|canceled| reasons{"CancellationReasons"}
  reasons -->|1 failed| dup["GetItem RES consistent"]
  dup -->|OPEN and fingerprint match| idem["200 idempotent"]
  dup -->|mismatch or terminal| conflict["409 IDEMPOTENCY_CONFLICT"]
  reasons -->|0 failed| reclaim["Lazy GSI1 reclaim"]
  reclaim --> retry{"reclaimed plus raced gt 0"}
  retry -->|yes| send
  retry -->|no| fallback{"fallback fits"}
  fallback -->|yes| downgrade["200 downgraded"]
  fallback -->|no| deny["429 BUDGET_EXCEEDED plus cooldown BudgetBreached"]
  reasons -->|2 failed only| runDeny["429 RUN_BUDGET_EXCEEDED no tenant alert"]
  reasons -->|conflict or throttle| jitter["bounded jittered retry"]
```

#### Flow 2 — `POST /v1/settle`

1. Consistent `GetItem` `RES#{id}`. Missing → `404 RESERVATION_NOT_FOUND`.
2. `SETTLED` or `CANCELLED` → `200` idempotent receipt, no second ledger write.
3. `outcome: CANCELLED` forces `actualMicroUsd = 0`. Otherwise use explicit `actualMicroUsd` or the five-dimension ceiling on `approvedModel`.
4. **`OPEN`.** One transaction:
   - Update RES `OPEN → SETTLED|CANCELLED`, set `actualMicroUsd` and `settledAt`, remove GSI keys. Condition `#status = :open`.
   - Update `CAP#{res.period}`: `reserved -= est`, `spent += actual`, condition `reserved >= est`.
   - Put ledger at `TENANT#{tenantId}#LEDGER#{res.period}` / `TX#{settledAtIso}#{reservationId}`.
   - If `runId` is set, update RUN: condition `attribute_exists(PK) AND reservedMicroUsd >= :est`, then `reserved -= est` and `spent += actual`. If that item is the only conditional failure (RUN TTL already gone), retry the transaction **without** the RUN item. CAP + RES + ledger still commit.
5. **`EXPIRED` (late settle).** Reclaim already released `:est` on the cap. The cap update is `spent += actual` only (no second subtract). The RUN update, when `runId` is set, is `spent += actual` with condition `attribute_exists(PK)` only — do **not** require `reserved >= est` and do **not** subtract `:est` again. Swallow a RUN `ConditionalCheckFailed` (TTL elapsed) and retry without the RUN item. Still write the ledger. A pure reclaim that never settles writes nothing to the ledger.
6. A conditional failure caused by a concurrent settle/reclaim re-reads the reservation once and follows step 2 or 5.

The response includes `status`, `idempotent`, and `receipt` (`SettlementReceipt`).

#### Flow 3 — status

`GET /v1/tenants/{tenantId}/status?period=YYYY-MM` is one `GetItem` on the cap. Response: `{ tenantId, period, hardCapMicroUsd, spentMicroUsd, reservedMicroUsd, remainingMicroUsd, status, fallbackModel }`. Missing cap → `404 TENANT_CAP_NOT_FOUND`.

#### HTTP error codes

| Status | `error` | When |
| ---: | :--- | :--- |
| 400 | `UNKNOWN_MODEL` | Model is not on the rate card and `estMicroUsd` was omitted. |
| 400 | `VALIDATION_ERROR` | Zod failure, including identifier regex, token max, both-or-neither `runId`, fingerprint regex. |
| 401 | `UNAUTHORIZED` | Shared key missing or not equal (constant-time digest compare). |
| 404 | `TENANT_CAP_NOT_FOUND` | No cap and no positive seed. |
| 404 | `RESERVATION_NOT_FOUND` | Settle/status reservation id is unknown. |
| 409 | `IDEMPOTENCY_CONFLICT` | Same idempotency key, fingerprint mismatch or terminal reservation. |
| 413 | `PAYLOAD_TOO_LARGE` | Decoded body longer than 16,384 bytes. |
| 429 | `BUDGET_EXCEEDED` | Monthly cap cannot hold primary or fallback. May emit `BudgetBreached`. |
| 429 | `RUN_BUDGET_EXCEEDED` | Per-run sub-cap. No tenant alert. |
| 429 | `LOOP_DETECTED` | Identical-retry or ping-pong. No tenant alert. |
| 429 | `TENANT_FROZEN` | Cap status is `FROZEN`. No `BudgetBreached`. |
| 500 | `INTERNAL` | `ValidationError` from DynamoDB or an unexpected fault. |

### 5.4 `@spendgate/sdk`

`SpendGateClient` uses global `fetch` (injectable in tests), default timeout 3000 ms, optional headers, optional shared key header `x-spendgate-key`.

**Availability.** `onUnavailable` is `"fail-closed"` (default), `"fail-open"`, or `{ fallbackModel }`. It applies to transport failures and timeouts, not to a deliberate `429`. `fail-open` invokes the user function on the requested model without a reservation. `{ fallbackModel }` invokes it on that model and calls `onDegraded`. The server stays fail-closed either way.

**Lease.** `ReservationLease` implements `AsyncDisposable`. A private `#settlement` flag (`open | pending | done`) and a memoized `#inflight` promise guard `settle`, `cancel`, stream completion, stream abort, and `[Symbol.asyncDispose]`. The flag flips to `pending` synchronously before the first `await`. A second caller awaits the same promise. `asyncDispose` is best-effort and never throws. `settle` then dispose performs one HTTP settle.

**`withCap`.** Reserve, run `fn`, settle `COMPLETED` with returned token usage, or `CANCELLED` if `fn` throws (best-effort, original error preserved).

**`onLoopOrRunCap`.** `"throw"` (default) or `"salvage-final-answer"`. Salvage runs only for `429 LOOP_DETECTED` and `429 RUN_BUDGET_EXCEEDED`:

- Set `#salvageUsed` synchronously before the salvage reserve. The salvage path never reads `onLoopOrRunCap` again.
- One reserve: `maxOutputTokens = min(maxTokens, 512)`, `model = suggestedRescueModel ?? fallbackModel ?? requestedModel`, **`runId` omitted**, no `stepFingerprint`.
- The callback receives `{ isSalvageTurn: true, disableTools: true, downgraded: true }`.
- That reserve is an ordinary monthly cap hold. `BUDGET_EXCEEDED` or `TENANT_FROZEN` throws; there is no second salvage.

**`hashStep({ toolName, canonicalArgs, errorCode })`** returns a SHA-256 hex digest. Extra fields such as prompts are ignored. The digest is what crosses the network, not the arguments.

**`estimateTokensFromText`** returns `Math.ceil(utf8ByteLength / 3.5)`.

**`wrapStream`** routes a normal end to `finalize(COMPLETED)` and a throw, `break`, `AbortSignal`, or `ReadableStream.cancel` to `finalize(CANCELLED)`, through the same guard.

**`@spendgate/sdk/ai`.** `spendgateMiddleware` returns a structural `{ wrapGenerate, wrapStream }` compatible with Vercel AI SDK `LanguageModelV1` / `V2` middleware. It reads `params.providerOptions.spendgate` (`tenantId`, `model`, `runId`, `runHardCapMicroUsd`, `stepFingerprint`, `onLoopOrRunCap`, token hints). The module graph does not import `ai`.

### 5.5 CLI

`node:util` `parseArgs`. Unknown subcommands and unknown flags exit non-zero and print usage.

| Command | Behavior |
| :--- | :--- |
| `spendgate init [--dir .]` | Writes schema-valid `spendgate.config.json` (rate card + cap presets) and `spendgate.auto.tfvars.json`. |
| `spendgate dev [--port 8787]` | `node:http` over `InMemoryBudgetRepository`. No AWS credentials. |
| `spendgate demo` | Deterministic ANSI split screen on the in-memory repo. Unguarded column snowballs (about $18+). Protected column trips `LOOP_DETECTED` and salvages near **$0.03**. Exit 0. No network. |
| `spendgate status --tenant <id> [--period YYYY-MM] [--endpoint <url> \| --table <name>]` | HTTP `GET` or a direct cap `GetItem`. |
| `spendgate audit [--region us-east-1] [--json]` | Read-only AWS FinOps: WAFv2 WebACLs (redundant fixed cost), NAT gateways, NAT without an S3 or DynamoDB **gateway** endpoint, CloudWatch log groups with no retention. |

`audit` has no `--mcp` flag and no `--owasp` flag. Passing either is an unknown option and a non-zero exit.

### 5.6 Terraform

Provider `hashicorp/aws` `>= 5.0, < 7.0`. Terraform `>= 1.7`.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `aws_region` | `us-east-1` | Provider region. |
| `environment` | `dev` | Name suffix. |
| `default_hard_cap_usd` | `500` | Seed cap when a tenant has no static override. |
| `ingress_type` | `http_api` | `http_api` or `function_url`. |
| `api_auth_mode` | `AWS_IAM` | `AWS_IAM` or `NONE`. |
| `shared_key_secret_arn` | `null` | Secrets Manager ARN. The Lambda reads the key at cold start. The value is not an environment variable and is not written to Terraform state. |
| `control_plane_event_bus_arn` | `null` | Day-1 Pro seam. Null disables the extra `events:PutEvents` grant. |
| `alert_webhook_sns_arn` | `null` | Optional target for the breach rule. |

`function_url.tf` (only when `ingress_type = function_url`) sets `authorization_type` from `api_auth_mode` and grants **both** `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction` (`invoked_via_function_url = true`). `api_gateway.tf` is created only for `http_api`.

Lambda: `architectures = ["arm64"]`, `runtime = nodejs22.x`, 14-day log retention. The zip contains `index.mjs` only, so `NODE_OPTIONS=--enable-source-maps` is not set.

IAM on the function role, and nothing broader:

- `dynamodb:GetItem`, `dynamodb:PutItem`, `dynamodb:UpdateItem`, `dynamodb:TransactWriteItems` on the table ARN
- `dynamodb:Query` on `${table}/index/GSI1` only
- `events:PutEvents` on the spendgate bus, plus the control-plane bus only when `control_plane_event_bus_arn` is set
- `logs:CreateLogStream` and `logs:PutLogEvents` on the function log group

EventBridge: custom bus, rule for `BudgetBreached`, rule for `BudgetThresholdReached`, both `source = compositelogic.spendgate`.

### 5.7 Correctness rules (locked)

1. **Idempotency material** is `` `${tenantId}:${idempotencyKey}` `` with period excluded. Compare `requestFingerprint`, never post-downgrade `estMicroUsd`.
2. **Ceiling math** uses the BigInt formula above. Token counts above `100_000_000` never reach the estimator through HTTP.
3. **`EXPIRED` late settle** adds `:actual` to an active RUN (`attribute_exists` only) and does not subtract `:est` again. A missing RUN is swallowed.
4. **`runHardCapMicroUsd`** is written with `if_not_exists` in both the condition and the `SET`. Zod requires both `runId` and the cap, or neither.
5. **Router** uses `requestContext.http.method` and `rawPath`, decodes base64, and enforces decoded `Buffer.byteLength <= 16384`.
6. **SDK** `dependencies` is exactly `{}`. Core types cross the boundary as `import type` only.
7. **esbuild** omits `arch`. Function URL mode includes both invoke permissions.
8. **`OPEN` settle** moves `reserved → spent` on the RUN item (`attribute_exists` AND `reserved >= est`) so a $1.50 run of three $0.50 holds that each settle at $0.10 does not false-trip.
9. **Loop detection** adds zero reads and zero writes when `stepFingerprint` is omitted, and exactly one consistent `GetItem` plus a window update inside the existing reserve transaction when it is present.
10. **Salvage** is single-shot, omits `runId`, caps output tokens at `min(maxTokens, 512)`, and is a normal monthly reservation.

---

## 6. What is left to the builder

Pricing numbers in the table above are the committed defaults in `packages/core/src/domain/rate-card.ts`. They stay overridable through `RATE_CARD_JSON` and `spendgate.config.json`. The implementation plan in `docs/superpowers/plans/2026-12-17-spendgate.md` is the phase order. Tests named in that plan are the acceptance checks for each rule in this spec.

Do not add an MCP audit, an OWASP report generator, wallet top-ups, or a Stripe HTTP client in v0.2.

---

## 7. Changelog

### v0.2 (2026-12-17)

- Ledger partition key is `TENANT#{tenantId}#LEDGER#{res.period}` so monthly totals match `CAP.spent` across UTC boundaries.
- Reservation ids from `idempotencyKey` exclude period; raw `requestFingerprint` makes downgraded retries return `200`.
- BigInt five-dimension ceiling and a `100_000_000` token bound.
- Per-run sub-cap, loop window, `429 LOOP_DETECTED`, `429 RUN_BUDGET_EXCEEDED`, and single-shot SDK salvage.
- `BudgetThresholdReached` at 80%. `BudgetBreached` stays monthly-only and cooldown-gated.
- `@spendgate/aws` extracted from the Lambda package. SDK runtime dependencies removed. `@spendgate/sdk/ai` added.
- `spendgate dev` and `spendgate demo`. Audit gains NAT gateway-endpoint and log-retention checks and explicitly excludes `--mcp` and `--owasp`.
- Ingress `function_url` with both Lambda permissions. `control_plane_event_bus_arn` Pro seam.
- `OPEN` settle reconciles RUN reserved/spent. `EXPIRED` settle adds RUN spend without subtracting the estimate again.
- Transport-agnostic router, 16 KB decoded cap, identifier regex, `timingSafeEqual`.
- README (Phase 6) carries the product narrative, OWASP LLM10, and MITRE ATLAS AML.T0034. Wallets and Stripe meters stay deferred.

### v0.1 (2026-12-17)

- Initial design: monthly cap, sparse-GSI reclaim, settle/cancel, SDK `withCap`, CLI `init | audit | status`, HTTP API Terraform module. Ledger keys were daily (`LEDGER#{YYYY-MM-DD}`). That key is superseded by v0.2.
