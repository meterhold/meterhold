import { InMemoryBudgetRepository, estimateMicroUsd, type RateCardEntry } from "@meterhold/core";

const flagship: RateCardEntry = {
  inputMicroUsdPer1M: 10_000_000,
  outputMicroUsdPer1M: 10_000_000,
  cacheReadMicroUsdPer1M: 1_000_000,
  cacheWriteMicroUsdPer1M: 12_500_000,
  reasoningMicroUsdPer1M: 10_000_000,
  fallbackModel: "demo-fast",
};

const fast: RateCardEntry = {
  inputMicroUsdPer1M: 100_000,
  outputMicroUsdPer1M: 100_000,
  cacheReadMicroUsdPer1M: 10_000,
  cacheWriteMicroUsdPer1M: 125_000,
  reasoningMicroUsdPer1M: 100_000,
};

const rateCard = {
  "demo-flagship": flagship,
  "demo-fast": fast,
};

export interface DemoTotals {
  unguardedMicroUsd: number;
  protectedMicroUsd: number;
  text: string;
}

export async function runDemo(): Promise<DemoTotals> {
  const unguarded = unguardedSnowball();
  const protectedSpend = await protectedRescue();
  const text = [
    "\u001b[31mUnguarded Agent\u001b[0m          \u001b[32mmeterhold Protected\u001b[0m",
    "25-turn crm.upsert snowball     turns 1-2 pass, turn 3 LOOP_DETECTED",
    "user gets timeout/500            salvage isSalvageTurn tools stripped",
    `Unguarded total: ${usd(unguarded)}`,
    `Protected total: ${usd(protectedSpend)}`,
  ].join("\n");
  return { unguardedMicroUsd: unguarded, protectedMicroUsd: protectedSpend, text };
}

function unguardedSnowball(): number {
  let total = 0;
  for (let turn = 1; turn <= 25; turn += 1) {
    total += estimateMicroUsd(
      { input: 20_000 * turn, output: 1_000, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      flagship,
    );
  }
  return total;
}

async function protectedRescue(): Promise<number> {
  const repo = new InMemoryBudgetRepository({
    defaultHardCapMicroUsd: 5_000_000,
    rateCard,
    ids: { newReservationId: () => "res_demo" },
  });
  const fingerprint = "a".repeat(16);
  let spent = 0;
  for (let turn = 1; turn <= 2; turn += 1) {
    const reserved = await repo.reserve({
      tenantId: "acme",
      model: "demo-flagship",
      estimatedInputTokens: 1_400,
      maxOutputTokens: 100,
      runId: "demo-run",
      runHardCapMicroUsd: 5_000_000,
      stepFingerprint: fingerprint,
      idempotencyKey: `turn-${turn}`,
    });
    if (!reserved.ok) throw new Error("protected turn failed to reserve");
    const settled = await repo.settle({
      reservationId: reserved.reservationId,
      inputTokens: 1_400,
      outputTokens: 100,
      outcome: "COMPLETED",
    });
    if (!settled.ok) throw new Error("protected turn failed to settle");
    spent += settled.receipt.actualMicroUsd;
  }
  const loop = await repo.reserve({
    tenantId: "acme",
    model: "demo-flagship",
    estimatedInputTokens: 1_400,
    maxOutputTokens: 100,
    runId: "demo-run",
    runHardCapMicroUsd: 5_000_000,
    stepFingerprint: fingerprint,
    idempotencyKey: "turn-3",
  });
  if (loop.ok || loop.error !== "LOOP_DETECTED") throw new Error("expected LOOP_DETECTED");
  const salvage = await repo.reserve({
    tenantId: "acme",
    model: "demo-fast",
    estimatedInputTokens: 1_000,
    maxOutputTokens: 512,
    idempotencyKey: "salvage",
  });
  if (!salvage.ok) throw new Error("salvage reserve failed");
  const settled = await repo.settle({
    reservationId: salvage.reservationId,
    inputTokens: 1_000,
    outputTokens: 512,
    outcome: "COMPLETED",
  });
  if (!settled.ok) throw new Error("salvage settle failed");
  spent += settled.receipt.actualMicroUsd;
  return spent;
}

function usd(micro: number): string {
  return `$${(micro / 1_000_000).toFixed(4)}`;
}
