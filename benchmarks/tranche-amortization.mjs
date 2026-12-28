import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { startDevServer } from "../packages/cli/dist/index.js";
import { MeterHoldClient, hashStep, withCap } from "../packages/sdk/dist/index.js";

const TOTAL_STEPS = 30;
const HARD_CAP_MICRO_USD = 50_000_000; // $50.00 tenant cap
const RUN_HARD_CAP_MICRO_USD = 5_000_000; // $5.00 workflow run cap
const TRANCHE_BLOCK_MICRO_USD = 600_000; // $0.60 block lease
const PER_STEP_TENANT = "bench-per-step-tenant";
const TRANCHE_TENANT = "bench-tranche-tenant";

function parseCliMode(argv) {
  const markdown = argv.includes("--markdown");
  const json = argv.includes("--json");
  if (markdown && json) {
    process.stderr.write("Cannot combine --markdown and --json\n");
    process.exit(1);
  }
  return markdown ? "markdown" : "json";
}

function formatUsd(microUsd) {
  return `$${(microUsd / 1_000_000).toFixed(6)}`;
}

function buildWorkflowSteps() {
  const templates = [
    {
      role: "planner",
      model: "claude-sonnet-4-5",
      estimatedInputTokens: 12_000,
      maxOutputTokens: 2_000,
      actual: { inputTokens: 10_000, outputTokens: 1_200, cacheReadTokens: 4_000 },
    },
    {
      role: "retriever",
      model: "gpt-5.2-mini",
      estimatedInputTokens: 8_000,
      maxOutputTokens: 1_000,
      actual: { inputTokens: 7_500, outputTokens: 600, cacheReadTokens: 2_000 },
    },
    {
      role: "synthesizer",
      model: "gpt-5.2",
      estimatedInputTokens: 16_000,
      maxOutputTokens: 2_500,
      actual: { inputTokens: 14_000, outputTokens: 1_500, cacheReadTokens: 6_000 },
    },
  ];

  return Array.from({ length: TOTAL_STEPS }, (_, idx) => {
    const tpl = templates[idx % templates.length];
    return {
      stepIndex: idx + 1,
      ...tpl,
      stepFingerprint: hashStep({ toolName: tpl.role, argsHash: `step_${idx + 1}` }),
    };
  });
}

function createCountingFetch() {
  const counts = { reserve: 0, settle: 0, total: 0 };
  const fetchImpl = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith("/v1/reserve")) counts.reserve += 1;
    if (url.endsWith("/v1/settle")) counts.settle += 1;
    counts.total += 1;
    return fetch(input, init);
  };
  return { counts, fetchImpl };
}

const mode = parseCliMode(process.argv.slice(2));
const steps = buildWorkflowSteps();

const server = await startDevServer({
  port: 0,
  defaultHardCapMicroUsd: HARD_CAP_MICRO_USD,
  tenantCaps: {},
});

let perStepMetrics;
let trancheMetrics;

try {
  const endpoint = `http://127.0.0.1:${server.port}`;

  // 1) Direct per-step withCap (30 reserves + 30 settles = 60 HTTP round-trips)
  const perStepHttp = createCountingFetch();
  const perStepClient = new MeterHoldClient({
    endpoint,
    fetchImpl: perStepHttp.fetchImpl,
  });
  const perStepStart = performance.now();
  for (const step of steps) {
    await withCap(
      perStepClient,
      {
        tenantId: PER_STEP_TENANT,
        runId: "workflow-direct-30",
        runHardCapMicroUsd: RUN_HARD_CAP_MICRO_USD,
        model: step.model,
        estimatedInputTokens: step.estimatedInputTokens,
        maxOutputTokens: step.maxOutputTokens,
        stepFingerprint: step.stepFingerprint,
        costCategory: "COGS",
      },
      async () => ({
        output: `step-${step.stepIndex}`,
        ...step.actual,
      }),
    );
  }
  const perStepElapsedMs = Number((performance.now() - perStepStart).toFixed(2));
  const perStepStatusRes = await fetch(`${endpoint}/v1/tenants/${PER_STEP_TENANT}/status`);
  assert.equal(perStepStatusRes.status, 200);
  const perStepStatus = await perStepStatusRes.json();

  perStepMetrics = {
    steps: TOTAL_STEPS,
    httpCalls: perStepHttp.counts,
    spentMicroUsd: perStepStatus.spentMicroUsd,
    reservedMicroUsd: perStepStatus.reservedMicroUsd,
    elapsedMs: perStepElapsedMs,
  };

  // 2) RunTranche block lease amortization across the identical 30-step multi-model workflow
  const trancheHttp = createCountingFetch();
  const trancheClient = new MeterHoldClient({
    endpoint,
    fetchImpl: trancheHttp.fetchImpl,
  });
  const trancheStart = performance.now();
  const tranche = await trancheClient.openTranche({
    tenantId: TRANCHE_TENANT,
    runId: "workflow-tranche-30",
    runHardCapMicroUsd: RUN_HARD_CAP_MICRO_USD,
    trancheMicroUsd: TRANCHE_BLOCK_MICRO_USD,
    costCategory: "COGS",
  });
  for (const step of steps) {
    await tranche.withStep(
      {
        model: step.model,
        estimatedInputTokens: step.estimatedInputTokens,
        maxOutputTokens: step.maxOutputTokens,
        stepFingerprint: step.stepFingerprint,
      },
      async () => ({
        output: `step-${step.stepIndex}`,
        ...step.actual,
      }),
    );
  }
  await tranche.close();
  const trancheElapsedMs = Number((performance.now() - trancheStart).toFixed(2));
  const trancheStatusRes = await fetch(`${endpoint}/v1/tenants/${TRANCHE_TENANT}/status`);
  assert.equal(trancheStatusRes.status, 200);
  const trancheStatus = await trancheStatusRes.json();

  trancheMetrics = {
    steps: TOTAL_STEPS,
    httpCalls: trancheHttp.counts,
    spentMicroUsd: trancheStatus.spentMicroUsd,
    reservedMicroUsd: trancheStatus.reservedMicroUsd,
    elapsedMs: trancheElapsedMs,
  };
} finally {
  await server.close();
}

const httpCallReductionPct = Number(
  (((perStepMetrics.httpCalls.total - trancheMetrics.httpCalls.total) /
    perStepMetrics.httpCalls.total) *
    100).toFixed(2),
);

assert.equal(perStepMetrics.httpCalls.total, 60);
assert.equal(perStepMetrics.httpCalls.reserve, 30);
assert.equal(perStepMetrics.httpCalls.settle, 30);
assert.ok(
  trancheMetrics.httpCalls.total <= 12,
  `expected <= 12 tranche HTTP calls, got ${trancheMetrics.httpCalls.total}`,
);
assert.ok(
  httpCallReductionPct >= 80,
  `expected >= 80% HTTP call reduction, got ${httpCallReductionPct}%`,
);
assert.ok(perStepMetrics.spentMicroUsd > 0);
assert.equal(trancheMetrics.spentMicroUsd, perStepMetrics.spentMicroUsd);
assert.equal(perStepMetrics.reservedMicroUsd, 0);
assert.equal(trancheMetrics.reservedMicroUsd, 0);

const payload = {
  benchmark: "tranche-amortization",
  workflowSteps: TOTAL_STEPS,
  models: ["claude-sonnet-4-5", "gpt-5.2-mini", "gpt-5.2"],
  directPerStepWithCap: perStepMetrics,
  amortizedRunTranche: trancheMetrics,
  httpCallReductionPct,
  exactMicroUsdParity: trancheMetrics.spentMicroUsd === perStepMetrics.spentMicroUsd,
  note: "Identical 30-step multi-model agent workflow executed against a local MeterHold HTTP gate per-step vs. via RunTranche block leases.",
};

if (mode === "markdown") {
  const lines = [
    `### 30-Step Multi-Model Agent Workflow Benchmark (\`withCap\` vs. \`RunTranche\`)`,
    "",
    "| Execution Mode | Agent Steps | `/v1/reserve` Calls | `/v1/settle` Calls | Total Gate HTTP Calls | Call Reduction | Settled Spend (`/status`) | Leaked Reserved |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| Direct Per-Step \`withCap\` | ${perStepMetrics.steps} | ${perStepMetrics.httpCalls.reserve} | ${perStepMetrics.httpCalls.settle} | ${perStepMetrics.httpCalls.total} | 0.00% | ${formatUsd(perStepMetrics.spentMicroUsd)} (\`${perStepMetrics.spentMicroUsd}\` µUSD) | \`${perStepMetrics.reservedMicroUsd}\` µUSD |`,
    `| **Amortized \`RunTranche\`** | ${trancheMetrics.steps} | **${trancheMetrics.httpCalls.reserve}** | **${trancheMetrics.httpCalls.settle}** | **${trancheMetrics.httpCalls.total}** | **-${httpCallReductionPct.toFixed(2)}%** | **${formatUsd(trancheMetrics.spentMicroUsd)} (\`${trancheMetrics.spentMicroUsd}\` µUSD)** | **\`${trancheMetrics.reservedMicroUsd}\` µUSD** |`,
  ];
  console.log(lines.join("\n"));
} else {
  console.log(JSON.stringify(payload, null, 2));
}
