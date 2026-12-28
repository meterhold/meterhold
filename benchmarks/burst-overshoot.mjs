import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { startDevServer } from "../packages/cli/dist/index.js";
import { MeterHoldClient, MeterHoldDeniedError } from "../packages/sdk/dist/index.js";

const CONCURRENT_REQUESTS = 20;
const STEP_MICRO_USD = 1_000_000; // $1.00 per concurrent request
const HARD_CAP_MICRO_USD = 5_000_000; // $5.00 hard tenant cap
const TENANT_ID = "bench-burst-tenant";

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
  return `$${(microUsd / 1_000_000).toFixed(2)}`;
}

async function runNaiveAsyncCounterBurst() {
  let postHocSpentMicroUsd = 0;
  let admitted = 0;
  let denied = 0;
  const start = performance.now();

  await Promise.all(
    Array.from({ length: CONCURRENT_REQUESTS }, async () => {
      // Standard post-hoc spend check: read current spend asynchronously before provider call
      const observedSpend = await Promise.resolve(postHocSpentMicroUsd);
      if (observedSpend + STEP_MICRO_USD > HARD_CAP_MICRO_USD) {
        denied += 1;
        return;
      }
      // Simulated async LLM/tool provider round-trip while all sibling requests are in flight
      await new Promise((resolve) => setTimeout(resolve, 10));
      admitted += 1;
      postHocSpentMicroUsd += STEP_MICRO_USD;
    }),
  );

  const elapsedMs = Number((performance.now() - start).toFixed(2));
  const overshootMicroUsd = Math.max(0, postHocSpentMicroUsd - HARD_CAP_MICRO_USD);
  return {
    admitted,
    denied,
    spentMicroUsd: postHocSpentMicroUsd,
    overshootMicroUsd,
    elapsedMs,
  };
}

async function runMeterHoldPreAuthBurst() {
  const server = await startDevServer({
    port: 0,
    defaultHardCapMicroUsd: HARD_CAP_MICRO_USD,
    tenantCaps: {},
  });

  try {
    const endpoint = `http://127.0.0.1:${server.port}`;
    const client = new MeterHoldClient({ endpoint });
    let admitted = 0;
    let denied = 0;
    const start = performance.now();

    await Promise.all(
      Array.from({ length: CONCURRENT_REQUESTS }, async (_, index) => {
        try {
          const outcome = await client.holdAction(
            {
              tenantId: TENANT_ID,
              runId: `burst-run-${index}`,
              action: "paid_inference_step",
              estMicroUsd: STEP_MICRO_USD,
              actualMicroUsd: STEP_MICRO_USD,
              costCategory: "COGS",
            },
            async () => {
              await new Promise((resolve) => setTimeout(resolve, 10));
              return "completed";
            },
          );
          if (outcome.decision === "HELD") {
            admitted += 1;
          }
        } catch (error) {
          if (
            error instanceof MeterHoldDeniedError &&
            error.status === 429 &&
            error.code === "BUDGET_EXCEEDED"
          ) {
            denied += 1;
            return;
          }
          throw error;
        }
      }),
    );

    const elapsedMs = Number((performance.now() - start).toFixed(2));
    const statusRes = await fetch(`${endpoint}/v1/tenants/${TENANT_ID}/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    const overshootMicroUsd = Math.max(0, statusBody.spentMicroUsd - HARD_CAP_MICRO_USD);

    return {
      admitted,
      denied,
      spentMicroUsd: statusBody.spentMicroUsd,
      reservedMicroUsd: statusBody.reservedMicroUsd,
      remainingMicroUsd: statusBody.remainingMicroUsd,
      preventedMicroUsd: statusBody.preventedMicroUsd ?? 0,
      overshootMicroUsd,
      elapsedMs,
    };
  } finally {
    await server.close();
  }
}

const mode = parseCliMode(process.argv.slice(2));
const naive = await runNaiveAsyncCounterBurst();
const meterhold = await runMeterHoldPreAuthBurst();

assert.equal(naive.admitted, CONCURRENT_REQUESTS);
assert.equal(naive.overshootMicroUsd, 15_000_000);
assert.equal(meterhold.admitted, 5);
assert.equal(meterhold.denied, 15);
assert.equal(meterhold.spentMicroUsd, HARD_CAP_MICRO_USD);
assert.equal(meterhold.reservedMicroUsd, 0);
assert.equal(meterhold.remainingMicroUsd, 0);
assert.equal(meterhold.overshootMicroUsd, 0);

const payload = {
  benchmark: "burst-overshoot",
  scenario: {
    concurrentRequests: CONCURRENT_REQUESTS,
    requestMicroUsd: STEP_MICRO_USD,
    hardCapMicroUsd: HARD_CAP_MICRO_USD,
  },
  naivePostHocCounter: naive,
  meterholdAtomicPreAuth: meterhold,
  note: "Reproducible 20-way concurrent reserve/settle race against a $5.00 cap over local HTTP. Production AWS path enforces the same invariant via single-partition DynamoDB conditional TransactWriteItems.",
};

if (mode === "markdown") {
  const lines = [
    "### Concurrent Burst Overshoot Benchmark (`20 x $1.00` against `$5.00` Hard Cap)",
    "",
    "| Enforcement Mechanism | Concurrent Requests | Hard Cap | Admitted | Denied (`429`) | Settled Spend | Cap Overshoot |",
    "| :--- | ---: | ---: | ---: | ---: | ---: | ---: |",
    `| Baseline Naive Async Check-Then-Act | ${CONCURRENT_REQUESTS} | ${formatUsd(HARD_CAP_MICRO_USD)} | ${naive.admitted} | ${naive.denied} | ${formatUsd(naive.spentMicroUsd)} | **+${formatUsd(naive.overshootMicroUsd)} (+300%)** |`,
    `| **MeterHold Atomic Pre-Authorization** | ${CONCURRENT_REQUESTS} | ${formatUsd(HARD_CAP_MICRO_USD)} | **${meterhold.admitted}** | **${meterhold.denied}** | **${formatUsd(meterhold.spentMicroUsd)}** | **${formatUsd(meterhold.overshootMicroUsd)} (0 micro-USD)** |`,
  ];
  console.log(lines.join("\n"));
} else {
  console.log(JSON.stringify(payload, null, 2));
}
