# MeterHold Runnable Examples

Every example below runs locally in seconds against `npx meterhold dev` with **zero AWS account and zero LLM API keys required**.

## Start the Local Dev Server

In terminal 1 (from the repo root):

```bash
pnpm run build
node packages/cli/dist/index.js dev --port 8787 --trust-baggage
```

## Examples

| Example | Language | What It Demonstrates | Run Command |
| :--- | :--- | :--- | :--- |
| [python-tranche-demo.py](./python-tranche-demo.py) | Python 3.11+ | `meterhold_context`, `RunTranche`, `with_step`, `hold_action`, and reconciling `gate.status()` | `PYTHONPATH=packages/python/src python examples/python-tranche-demo.py` |
| [typescript-tranche-demo.mjs](./typescript-tranche-demo.mjs) | Node.js 22+ | `gate.openTranche()`, `withStep` + `salvage-final-answer`, `holdAction`, and `GET /v1/tenants/{id}/status` | `node examples/typescript-tranche-demo.mjs` |
| [dotnet-tranche-demo](./dotnet-tranche-demo/Program.cs) | .NET 8 / .NET 10 | `gate.OpenTranche()`, `WithStepAsync` + `StepHasher`, `HoldActionAsync`, `AsTransport()` bridging, and `GetStatusAsync()` | `dotnet run --project examples/dotnet-tranche-demo` |
| [stripe-stream-consumer.mjs](./stripe-stream-consumer.mjs) | Node.js 22+ | Parsing a DynamoDB Streams `LEDGER` `INSERT` event (`meterhold.tranche.v1` `receiptSummary`) and filtering out `R_AND_D`/`EVAL` before Stripe Billing Meters | `node examples/stripe-stream-consumer.mjs` |
