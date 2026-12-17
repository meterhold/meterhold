# spendgate v0.2 — TDD Execution Plan

**Date:** 2026-12-17
**Spec:** `docs/superpowers/specs/2026-12-17-spendgate-design.md` (v0.2, engineering source of truth)
**Branch:** `feat/spendgate-v0.2`
**Package manager:** pnpm (`pnpm-workspace.yaml`). One-time `npm i -g pnpm` on this host (corepack is not bundled with Node 26). Lambda runtime stays `nodejs22.x`.

Each phase compiles, lints, and tests on its own. Write the tests named below with the implementation. Do not start a phase until the previous phase's verification command exits 0.

Shell is PowerShell: chain with `;`, not `&&`.

---

## Phase 1 — Workspace scaffold, tooling, and guardrails

### Files

- Root `package.json` (`private`, `packageManager: pnpm@9`, workspace scripts)
- `pnpm-workspace.yaml` (`packages/*`)
- `.npmrc`
- `tsconfig.base.json` — `strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax: true`, `module` / `moduleResolution`: `NodeNext`, `target`: `ES2023`
- `vitest.config.ts`
- `eslint.config.mjs` — flat config; `no-restricted-imports` scoped to `packages/core/**` (ban `@aws-sdk/*`, `node:http`, `node:https`, `undici`, and global `fetch`; allow `node:crypto`) and `packages/sdk/**` (ban `@aws-sdk/*`)
- `.github/workflows/ci.yml` — `pnpm/action-setup`, Node 22, `pnpm install --frozen-lockfile`, lint, typecheck, test, build, `terraform fmt -check`, `terraform validate`
- Package stubs (`package.json`, `tsconfig.json`, `src/index.ts`, `test/smoke.test.ts`) for `@spendgate/core`, `@spendgate/aws`, `@spendgate/lambda-api`, `@spendgate/sdk`, and `spendgate`
- `packages/sdk/package.json` — `"dependencies": {}`, `@spendgate/core` type-only in `devDependencies`, `exports` for `.` and `./ai`
- Confirm `LICENSE` stays MIT

### Tests

- `packages/core/test/guardrail.eslint.test.ts` — ESLint reports errors for a core fixture that imports `@aws-sdk/client-dynamodb`, `node:http`, and uses global `fetch`. A `node:crypto` import is clean.
- `packages/*/test/smoke.test.ts` — each package loads.

### Verify

```powershell
npm i -g pnpm
pnpm install
pnpm -r typecheck
pnpm -r lint
pnpm -r test
```

---

## Phase 2 — `@spendgate/core`

Pure domain. No AWS and no HTTP.

### Files

- `packages/core/src/domain/types.ts`
- `packages/core/src/domain/schemas.ts`
- `packages/core/src/domain/rate-card.ts` — December 2026 defaults from the spec table; `RATE_CARD_JSON` parser
- `packages/core/src/domain/estimator.ts` — per-dimension BigInt ceiling
- `packages/core/src/domain/fingerprint.ts` — `reservationId` from `` `${tenantId}:${idempotencyKey}` `` (period excluded); raw `requestFingerprint`
- `packages/core/src/domain/loop-detector.ts` — `IDENTICAL_RETRY` / `PING_PONG`; window cap 6
- `packages/core/src/domain/state-machine.ts` — reserve pass/deny/downgrade, reclaim retry rule, settle `OPEN` vs `EXPIRED`, cancel forces 0, RUN coupling, cooldown + soft-warn claims
- `packages/core/src/ports/budget-repo.ts`
- `packages/core/src/ports/event-bus.ts`
- `packages/core/src/ports/clock.ts`
- `packages/core/src/ports/id-generator.ts`
- `packages/core/src/memory/in-memory-budget-repo.ts`
- `packages/core/src/index.ts`

### Tests

- `estimator.test.ts` — per-term ceiling; `100_000_000` tokens times a high rate matches a BigInt reference while the raw product is not a safe Number
- `schemas.test.ts` — identifier and `stepFingerprint` regex; token `> 100_000_000` rejected; `runId` / `runHardCapMicroUsd` both-or-neither; `maxIdenticalStepRepeats` range 2..10; `maxTokens` alias; defaults
- `fingerprint.test.ts` — stable raw-input hash; `reservationId` excludes period; downgrade fields are not in the hash
- `loop-detector.test.ts` — `A,A,A` → `IDENTICAL_RETRY` on turn 3; `A,B,A,B,A` → `PING_PONG`; sub-threshold clean; window bounded to 6; omitted fingerprint is a no-op
- `rate-card.test.ts` — spec prices, 10% / 125% / output-rate relationships, JSON override
- `state-machine.test.ts` — reserve pass/deny/downgrade, settle `OPEN` vs `EXPIRED`, cancel forces 0, terminal idempotency, cap-wins over run, `(reclaimed + raced) > 0`
- `in-memory-repo.race.test.ts` — concurrent cap boundary never over-commits; reclaim + late settle never double-decrements; `$1.50` run false-trip regression; run-cap escalation ignored; loop window update; idempotency dedup including downgraded retry `200`

### Verify

```powershell
pnpm --filter @spendgate/core lint
pnpm --filter @spendgate/core typecheck
pnpm --filter @spendgate/core test
```

---

## Phase 3 — `@spendgate/aws` and `@spendgate/lambda-api`

### Files

- `packages/aws/src/keys.ts`
- `packages/aws/src/cancellation-reasons.ts`
- `packages/aws/src/dynamo-budget-repo.ts`
- `packages/aws/src/eventbridge-bus.ts`
- `packages/aws/src/index.ts` — includes `createSpendGate()`
- `packages/lambda-api/src/router.ts` — `requestContext.http.method` + `rawPath`, base64, decoded `Buffer.byteLength <= 16_384`, content-length short-circuit
- `packages/lambda-api/src/handler.ts` — shared-key SHA-256 + `timingSafeEqual`, maps domain results to HTTP
- `packages/lambda-api/src/index.ts`
- `packages/lambda-api/src/build.mjs` — esbuild `platform: "node"`, `format: "esm"`, `target: "node22"`, sourcemaps, **no `arch`**

### Tests

- `cancellation-reasons.test.ts` — `[0]+[2]` cap wins; `[1]+[0]` dup wins; `TransactionConflict` retries; `ValidationError` is internal
- `dynamo-reserve.test.ts` — aws-sdk-client-mock: fingerprint match `200`, mismatch `409`, terminal `409`, downgraded retry `200`, run breach `429` with no alert, cap breach reclaim + retry + fallback + `429`
- `dynamo-loop.test.ts` — omitted `stepFingerprint` adds 0 `GetItem` and 0 extra writes; provided adds exactly 1 consistent `GetItem` and a bounded window `SET` on the reserve transaction; `LOOP_DETECTED` does not write and does not alert
- `dynamo-reclaim.test.ts` — `(reclaimed + raced) > 0` retries; stale GSI entry counts as raced; best-effort RUN decrement; GSI key is period-scoped
- `dynamo-settle.test.ts` — `OPEN` reserved→spent plus RUN coupling; `EXPIRED` does not re-subtract on CAP and adds RUN `spent` via `attribute_exists` only; RUN TTL miss is swallowed; ledger PK uses `res.period` across a month boundary; re-settle is idempotent; `SettlementReceipt` shape
- `handler.test.ts` — routes by method + `rawPath` while `routeKey` is `$default`; base64 then `> 16_384` → `413`; multi-byte UTF-8 uses byte length; bad or missing key → `401`; unknown model `400`; frozen `429`; one `BudgetBreached` per 300s; one `BudgetThresholdReached` at 80%

### Verify

```powershell
pnpm --filter @spendgate/aws lint
pnpm --filter @spendgate/aws typecheck
pnpm --filter @spendgate/aws test
pnpm --filter @spendgate/lambda-api lint
pnpm --filter @spendgate/lambda-api typecheck
pnpm --filter @spendgate/lambda-api test
node packages/lambda-api/src/build.mjs
```

---

## Phase 4 — `@spendgate/sdk` and `@spendgate/sdk/ai`

### Files

- `packages/sdk/src/errors.ts`
- `packages/sdk/src/client.ts`
- `packages/sdk/src/lease.ts`
- `packages/sdk/src/with-cap.ts`
- `packages/sdk/src/wrap-stream.ts`
- `packages/sdk/src/tokens.ts`
- `packages/sdk/src/hash-step.ts`
- `packages/sdk/src/salvage.ts`
- `packages/sdk/src/index.ts`
- `packages/sdk/src/ai/middleware.ts`
- `packages/sdk/src/ai/index.ts`

### Packaging

- `dependencies` is exactly `{}`
- `@spendgate/core` stays a type-only devDependency (`import type`, `verbatimModuleSyntax`)
- `./ai` has zero runtime dependency on the `ai` package (structural middleware types)

### Tests

- `lease.test.ts` — settle then dispose is one call; dispose without settle is one `CANCELLED`; double settle is idempotent; settle not awaited then scope exit does not double-fire
- `wrap-stream.test.ts` — normal end settles once; mid-stream throw, `break`, `ReadableStream.cancel`, and `AbortSignal` each cancel once
- `salvage.test.ts` — a salvage turn cannot start a second salvage; salvage omits `runId` and caps `maxOutputTokens` at `min(maxTokens, 512)`; monthly-cap exhaustion and `FROZEN` throw with no further retry
- `availability.test.ts` — timeout fail-closed throws; fail-open proceeds; `{ fallbackModel }` downgrades; `onDegraded` runs
- `hash-step.test.ts` — deterministic hex; prompt / extra fields do not change the digest and do not appear in it
- `ai-middleware.test.ts` — structural `wrapGenerate` / `wrapStream`; reads `providerOptions.spendgate`; source does not import `ai`
- `tokens.test.ts` — `ceil(utf8Bytes / 3.5)`
- `no-aws-dep.test.ts` — `dependencies` is `{}`

### Verify

```powershell
pnpm --filter @spendgate/sdk lint
pnpm --filter @spendgate/sdk typecheck
pnpm --filter @spendgate/sdk test
```

---

## Phase 5 — `spendgate` CLI

### Files

- `packages/cli/src/index.ts` — `node:util` `parseArgs`, subcommands `init | dev | demo | status | audit`
- `packages/cli/src/commands/init.ts`
- `packages/cli/src/commands/dev.ts`
- `packages/cli/src/commands/demo.ts`
- `packages/cli/src/commands/status.ts`
- `packages/cli/src/commands/audit.ts`
- `packages/cli/package.json` `bin` entry

### Tests

- `dev.test.ts` — ephemeral `node:http` port, `InMemoryBudgetRepository`; reserve `200`, over-cap `429`, fallback downgrade, `LOOP_DETECTED`; process needs no AWS credentials
- `demo.test.ts` — deterministic dual-column output; protected total near `$0.03`; unguarded total snowballs past `$18`; exit 0
- `init.test.ts` — `spendgate.config.json` and `spendgate.auto.tfvars.json` match their schemas
- `audit.test.ts` — mocked AWS: log group with no retention, NAT without S3/DynamoDB gateway endpoints, redundant WAFv2, `--json`. No `--mcp` or `--owasp` flag exists (unknown option → non-zero)
- `args.test.ts` — unknown subcommand → non-zero exit and usage text

### Verify

```powershell
pnpm --filter spendgate lint
pnpm --filter spendgate typecheck
pnpm --filter spendgate test
```

---

## Phase 6 — Terraform, benchmarks, and README

### Files

- `infra/terraform/versions.tf`
- `infra/terraform/variables.tf` — includes `ingress_type` and `control_plane_event_bus_arn`
- `infra/terraform/dynamodb.tf` — `PAY_PER_REQUEST`, PITR, AWS-owned SSE, TTL, sparse GSI1 whose non-key attributes include `runId`
- `infra/terraform/lambda.tf` — `architectures = ["arm64"]`, `nodejs22.x`, 14-day logs
- `infra/terraform/api_gateway.tf` — only when `ingress_type = http_api`
- `infra/terraform/function_url.tf` — both `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction`
- `infra/terraform/eventbridge.tf` — bus plus `BudgetBreached` and `BudgetThresholdReached` rules
- `infra/terraform/iam.tf` — least privilege, no `dynamodb:Scan`, no base-table `Query`
- `infra/terraform/outputs.tf`
- `benchmarks/compare-overhead.mjs`
- `benchmarks/README.md`
- Rewrite `README.md` as the product narrative: credit-card hold vs capture vs 15-minute void (internal counter, not a provider charge); 3-step reserve → direct call → settle; mermaid sequence diagram; model / cloud / framework tables; who it is for and not for; Events block; trust boundary (no prompts, keys, or completions; no Scan; no Postgres/Redis/KMS CMK); OWASP LLM10 Unbounded Consumption and MITRE ATLAS AML.T0034; v0.2 quickstart (`await using`, `onLoopOrRunCap: "salvage-final-answer"`, cache/reasoning tokens, `wrapLanguageModel`); HTTP contract quick reference; benchmark-hedged latency; OSS vs $199–$399 Pro; pnpm commands

### Tests / checks

- `terraform validate` for `-var="ingress_type=http_api"` and `-var="ingress_type=function_url"`
- IAM policy documents contain no `dynamodb:Scan`
- `node benchmarks/compare-overhead.mjs` prints payload and latency overhead and exits 0

### Verify

```powershell
terraform -chdir=infra/terraform init -backend=false
terraform -chdir=infra/terraform fmt -check
terraform -chdir=infra/terraform validate -var="ingress_type=http_api"
terraform -chdir=infra/terraform validate -var="ingress_type=function_url"
node benchmarks/compare-overhead.mjs
```

If `validate` cannot take `-var` on this Terraform version, write a temporary tfvars file per mode and pass `-var-file`. Do not commit secrets. `*.tfvars` stays gitignored; `*.tfvars.example` may be committed.

---

## Final gate

```powershell
pnpm -r lint
pnpm -r typecheck
pnpm -r test
pnpm -r build
```

Plus the Phase 6 Terraform checks. All must exit 0 before the branch is called done.

---

## Explicit cuts (do not implement)

- `audit --mcp`
- `--owasp` generator
- `POST /v1/topup` and any Stripe HTTP client
- Velocity-bucket denial-of-wallet code (README mention only)
- Hosted dashboard, CSV export, Slack OAuth, .NET SDK
