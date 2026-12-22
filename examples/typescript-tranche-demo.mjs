/**
 * Runnable MeterHold TypeScript/ESM RunTranche demo against `meterhold dev`.
 *
 * Usage:
 *   1. Build workspace: pnpm run build
 *   2. Start local server: node packages/cli/dist/index.js dev --port 8787 --trust-baggage
 *   3. Run: node examples/typescript-tranche-demo.mjs
 */

import { MeterHoldClient, hashStep } from "../packages/sdk/dist/index.js";

const endpoint = process.env.METERHOLD_ENDPOINT ?? "http://127.0.0.1:8787";
const tenantId = "example-ts-tenant";

const gate = new MeterHoldClient({ endpoint });

const tranche = await gate.openTranche({
  tenantId,
  runId: "demo-ts-run-1",
  runHardCapMicroUsd: 1_000_000,
  trancheMicroUsd: 250_000,
  costCategory: "COGS",
});

try {
  const step = await tranche.withStep(
    {
      model: "gpt-5.2",
      estimatedInputTokens: 2_000,
      maxOutputTokens: 1_000,
      stepFingerprint: hashStep({ toolName: "billing.audit", canonicalArgs: { quarter: "2026-Q4" } }),
      onLoopOrRunCap: "salvage-final-answer",
    },
    async ({ approvedModel, isSalvageTurn }) => ({
      output: `Completed on ${approvedModel} (salvage=${String(isSalvageTurn)})`,
      inputTokens: 1_650,
      outputTokens: 290,
    }),
  );
  console.log("Step result:", step.output);

  const action = await tranche.holdAction(
    { action: "exa.search", estMicroUsd: 10_000 },
    async () => ({ hits: 5 }),
  );
  console.log("Action result:", action);
} finally {
  await tranche.close();
}

const statusRes = await fetch(`${endpoint}/v1/tenants/${encodeURIComponent(tenantId)}/status`);
const status = await statusRes.json();
console.log("Reconciled tenant status:", status);
