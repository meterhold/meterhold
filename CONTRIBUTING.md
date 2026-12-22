# Contributing to MeterHold

Thank you for contributing to **MeterHold**! This monorepo houses the TypeScript control plane (`@meterhold/core`, `@meterhold/aws`, `@meterhold/sdk`, `meterhold` CLI, `lambda-api`), the zero-dependency Python 3.11+ SDK (`packages/python`), Terraform IaC (`infra/terraform`), and shared cross-language specifications (`spec/`, `openapi.yaml`).

---

## Prerequisites

- **Node.js** `>= 22` and **pnpm** `9+` (`npm i -g pnpm`)
- **Python** `>= 3.11` (no `pytest` or virtualenvs required—all Python unit tests run on stdlib `unittest`)
- **Terraform** `>= 1.7` (optional, for `infra/terraform` validation)

## Local Development & Verification Gate

Run these checks before opening a Pull Request:

```bash
pnpm install

# 1. Cross-language spec, Terraform, docs & llms.txt sync gates
node scripts/sync-rate-cards.mjs --check
node scripts/check-terraform-sync.mjs
node scripts/check-docs.mjs
node scripts/gen-llms-txt.mjs --check

# 2. TypeScript workspace lint, typecheck, build & tests
pnpm run lint
pnpm run typecheck
pnpm run build
pnpm run test

# 3. Python 3.11+ stdlib test suite (zero ResourceWarnings allowed)
PYTHONPATH=packages/python/src python -W error::ResourceWarning -m unittest discover -s packages/python/tests -v

# 4. Live end-to-end polyglot contract harness (meterhold dev <-> TS & Python)
pnpm run test:polyglot
```

On Windows PowerShell, set `$env:PYTHONPATH = "packages/python/src"` before invoking `python`.

---

## Architectural Guardrails (Enforced in CI)

1. **`@meterhold/core` stays 100% pure domain TypeScript:** Zero imports from `@aws-sdk/*`, `node:http`, or `fetch` (`packages/core/test/guardrail.eslint.test.ts`).
2. **`@meterhold/sdk` stays zero-dependency & edge-isolate safe:** `"dependencies": {}`, zero `node:*` imports (enforced by ESLint), and zero `@meterhold/core` references in compiled `packages/sdk/dist/*.{js,d.ts}` (`packages/sdk/test/no-aws-dep.test.ts`). Always run `pnpm --filter @meterhold/sdk build` before testing `no-aws-dep.test.ts`.
3. **`packages/python` stays zero mandatory dependencies:** `dependencies = []` in `packages/python/pyproject.toml`, PEP 561 `py.typed` bundled in the wheel, and optional extras restricted to `async` (`httpx`) and `aws` (`botocore`) (verified inside `.github/workflows/ci.yml`).
4. **Zero `dynamodb:Scan`:** Never introduce `ScanCommand` or `dynamodb:Scan` in code, tests, CLI, or Terraform IAM policies.
5. **Single-sourced rate cards & SigV4 vectors:** Edit `spec/default-rate-card.json` and run `node scripts/sync-rate-cards.mjs`—never hand-edit generated rate-card files. Keep `spec/sigv4-vectors.json` passing in both `@meterhold/aws` and `packages/python`.
6. **Documentation & `llms.txt` freshness:** Whenever updating `README.md`, `docs/guides/*`, `infra/terraform/variables.tf`, or `packages/core/src/domain/schemas.ts`, run `pnpm run gen:llms` and `node scripts/check-docs.mjs` in the same PR.

## Pull Request Guidelines

- Write failing unit tests first (TDD) for every bug fix or behavior change.
- Update `docs/` and ADRs ([docs/adr/](./docs/adr/)) in the same PR when changing wire contracts, DynamoDB keys, IAM policies, or SDK guarantees.
- Keep commits focused and descriptive (`feat(...)`, `fix(...)`, `docs(...)`).
