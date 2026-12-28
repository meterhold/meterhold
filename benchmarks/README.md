# MeterHold Reproducible Benchmarks

All scripts in `benchmarks/` run 100% locally with zero AWS credentials or external network calls. Build the workspace packages first (`pnpm run build`) so `packages/cli/dist` and `packages/sdk/dist` are up to date.

## 1. Concurrent Burst Overshoot (`burst-overshoot.mjs`)

Fires **20 concurrent `$1.00` requests** against a **`$5.00` hard tenant cap**:

- **Baseline Naive Async Check-Then-Act Counter:** reads current spend before the async provider round-trip and increments spend on completion — admitting all `20` requests (`$20.00` settled, **`+$15.00` / `+300%` cap overshoot**).
- **MeterHold Atomic Pre-Authorization Ledger:** reserves worst-case exposure atomically before execution — admitting **exact `5`**, denying **`15` (`429 BUDGET_EXCEEDED`)**, and asserting **`0` micro-USD overshoot** against `/v1/tenants/{id}/status`.

```powershell
pnpm run build
node benchmarks/burst-overshoot.mjs --markdown
node benchmarks/burst-overshoot.mjs --json
```

## 2. 30-Step Agent `RunTranche` Amortization (`tranche-amortization.mjs`)

Spins up an ephemeral localhost `meterhold dev` HTTP server (`startDevServer({ port: 0 })`) and runs an identical **30-step multi-model agent workflow** (`claude-sonnet-4-5`, `gpt-5.2-mini`, `gpt-5.2`) two ways:

- **Direct Per-Step `withCap`:** `60` HTTP calls (`30` `/v1/reserve` + `30` `/v1/settle`).
- **Amortized `RunTranche`:** `<= 12` HTTP calls (`>= 80%` gate call & DynamoDB WCU reduction) with **exact settled micro-USD parity** verified against `/v1/tenants/{id}/status`.

```powershell
pnpm run build
node benchmarks/tranche-amortization.mjs --markdown
node benchmarks/tranche-amortization.mjs --json
```

## 3. Payload & Integer Ceiling-Math Overhead (`compare-overhead.mjs`)

Prints two local numbers without calling AWS:

- JSON byte size for a MeterHold `/v1/reserve` metadata body versus a proxy payload carrying prompt content
- p50 in-process CPU time for five-dimension BigInt ceiling-micro-USD estimation

The deployed reserve path is one single-partition DynamoDB `TransactWriteItems` in your AWS region; measure your deployed `/v1/reserve` endpoint directly before quoting an end-to-end millisecond latency SLO.

```powershell
node benchmarks/compare-overhead.mjs
```
