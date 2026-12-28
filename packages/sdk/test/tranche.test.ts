import { describe, expect, it } from "vitest";
import {
  InMemoryBudgetRepository,
  capMapKey,
  ceilMicroUsd,
  periodOf,
  runMapKey,
} from "@meterhold/core";
import { meterholdMiddleware } from "../src/ai/index.js";
import {
  DEFAULT_RATE_CARD,
  MeterHoldClient,
  MeterHoldDeniedError,
  MeterHoldUnavailableError,
  hashStep,
  lookupSdkRate,
  mergeSdkRateCards,
  type MeterHoldTransport,
  type ReserveBody,
  type ReserveResponse,
  type SettlementReceipt,
  type TrancheSummaryV1,
} from "../src/index.js";

interface TransportHistory {
  reserves: ReserveBody[];
  settles: Record<string, unknown>[];
}

function createRepoHarness(options?: {
  now?: () => Date;
  defaultHardCapMicroUsd?: number;
  enforcementMode?: "enforce" | "shadow";
  tenantCaps?: Record<string, { hardCapMicroUsd: number; fallbackModel?: string }>;
  failSettleAttempt?: number;
}) {
  const nowFn = options?.now ?? (() => new Date("2026-12-22T00:00:00.000Z"));
  const repo = new InMemoryBudgetRepository({
    clock: { now: nowFn },
    defaultHardCapMicroUsd: options?.defaultHardCapMicroUsd ?? 5_000_000,
    ...(options?.enforcementMode === undefined ? {} : { enforcementMode: options.enforcementMode }),
    ...(options?.tenantCaps === undefined ? {} : { tenantCaps: options.tenantCaps }),
  });
  const history: TransportHistory = { reserves: [], settles: [] };
  let settleAttempt = 0;

  const transport: MeterHoldTransport = {
    async reserve(body) {
      history.reserves.push(structuredClone(body));
      const result = await repo.reserve(body);
      if (!result.ok) {
        return {
          ok: false,
          code: result.error,
          status: result.httpStatus,
          body: result.body,
        };
      }
      const value: ReserveResponse = {
        reservationId: result.reservationId,
        tenantId: result.tenantId,
        period: result.period,
        requestedModel: result.requestedModel,
        approvedModel: result.approvedModel,
        estMicroUsd: result.estMicroUsd,
        downgraded: result.downgraded,
        ...(result.tenantStatus === undefined ? {} : { tenantStatus: result.tenantStatus }),
        ...(result.shadowMode === undefined ? {} : { shadowMode: result.shadowMode }),
        ...(result.shadowDecision === undefined ? {} : { shadowDecision: result.shadowDecision }),
        ...(result.shadowReason === undefined ? {} : { shadowReason: result.shadowReason }),
        ...(result.suggestedModel === undefined ? {} : { suggestedModel: result.suggestedModel }),
        expiresAt: result.expiresAt,
        idempotent: result.idempotent,
      };
      return { ok: true, value };
    },
    async settle(body) {
      settleAttempt += 1;
      history.settles.push(structuredClone(body));
      if (options?.failSettleAttempt !== undefined && settleAttempt === options.failSettleAttempt) {
        return {
          ok: false,
          code: "UNAVAILABLE",
          status: 503,
          body: { error: "UNAVAILABLE", transient: true },
        };
      }
      const result = await repo.settle(body);
      if (!result.ok) {
        return {
          ok: false,
          code: result.error,
          status: result.httpStatus,
          body: result.body,
        };
      }
      return { ok: true, value: result.receipt };
    },
  };

  const client = new MeterHoldClient({ transport });
  return { repo, client, transport, history };
}

describe("RunTranche", () => {
  describe("Group 1: heterogeneous LLM + holdAction + >200K cached turn in 1 reserve + 1 settle", () => {
    it("collapses 5 heterogeneous steps into 1 block reserve and 1 settle with meterhold.tranche.v1 receiptSummary", async () => {
      const { repo, client, history } = createRepoHarness();
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-5step",
        runHardCapMicroUsd: 600_000,
        rootRunId: "root-5step",
        maxRootRunMicroUsd: 1_000_000,
        costCategory: "COGS",
      });

      // Step 1: gpt-5.2
      const s1 = await tranche.withStep(
        {
          model: "gpt-5.2",
          estimatedInputTokens: 2_000,
          maxOutputTokens: 400,
        },
        async (view) => {
          expect(view.approvedModel).toBe("gpt-5.2");
          expect(view.downgraded).toBe(false);
          return { output: "plan", inputTokens: 1_500, outputTokens: 300 };
        },
      );
      expect(s1.output).toBe("plan");

      // Step 2: regional Bedrock prefix stripping (us.anthropic.claude-sonnet-4-5)
      const s2 = await tranche.withStep(
        {
          model: "us.anthropic.claude-sonnet-4-5",
          estimatedInputTokens: 1_500,
          maxOutputTokens: 300,
        },
        async (view) => {
          expect(view.approvedModel).toBe("us.anthropic.claude-sonnet-4-5");
          return { output: "draft", inputTokens: 1_000, outputTokens: 200 };
        },
      );
      expect(s2.output).toBe("draft");

      // Step 3: deterministic tool action hold (verify failed action releases hold with 0 charge first)
      await expect(
        tranche.holdAction(
          { action: "exa.search", estMicroUsd: 50_000, retryableOnThrow: true },
          async () => {
            throw new Error("transient tool failure");
          },
        ),
      ).rejects.toThrow("transient tool failure");

      const s3 = await tranche.holdAction(
        {
          action: "exa.search",
          estMicroUsd: 8_000,
          actualMicroUsd: 5_000,
        },
        async () => ({ hits: 3 }),
      );
      expect(s3.decision).toBe("HELD");
      expect(s3.value).toEqual({ hits: 3 });
      expect(s3.chargedMicroUsd).toBe(5_000);

      // Step 4: >200K cached long-context turn on gemini-3-pro
      // Context input = 5_000 + 200_000 + 4_000 = 209_000 > 200_000 => 2.0x input/cache, 1.5x output/reasoning
      const s4 = await tranche.withStep(
        {
          model: "gemini-3-pro",
          estimatedInputTokens: 6_000,
          cacheReadTokens: 200_000,
          cacheWriteTokens: 4_000,
          maxOutputTokens: 600,
          reasoningTokens: 200,
        },
        async () => ({
          output: "long-synthesis",
          inputTokens: 5_000,
          cacheReadTokens: 200_000,
          cacheWriteTokens: 4_000,
          outputTokens: 500,
          reasoningTokens: 100,
        }),
      );
      expect(s4.output).toBe("long-synthesis");

      // Step 5: gemini-3-flash
      const s5 = await tranche.withStep(
        {
          model: "gemini-3-flash",
          estimatedInputTokens: 5_000,
          maxOutputTokens: 1_000,
        },
        async () => ({ output: "verify", inputTokens: 4_000, outputTokens: 500 }),
      );
      expect(s5.output).toBe("verify");

      const receipts = await tranche.close();
      expect(receipts).toHaveLength(1);
      expect(history.reserves).toHaveLength(1);
      expect(history.settles).toHaveLength(1);

      expect(history.reserves[0]).toMatchObject({
        tenantId: "acme",
        kind: "action",
        actionName: "meterhold.tranche",
        estMicroUsd: 250_000,
        maxOutputTokens: 0,
        runId: "run-5step",
        runHardCapMicroUsd: 600_000,
        rootRunId: "root-5step",
        maxRootRunMicroUsd: 1_000_000,
        costCategory: "COGS",
        leaseTtlSeconds: 300,
      });

      const gpt52 = DEFAULT_RATE_CARD["gpt-5.2"]!;
      const sonnet = DEFAULT_RATE_CARD["claude-sonnet-4-5"]!;
      const geminiPro = DEFAULT_RATE_CARD["gemini-3-pro"]!;
      const flash = DEFAULT_RATE_CARD["gemini-3-flash"]!;

      const expectedS1 =
        ceilMicroUsd(1_500, gpt52.inputMicroUsdPer1M) +
        ceilMicroUsd(300, gpt52.outputMicroUsdPer1M);
      const expectedS2 =
        ceilMicroUsd(1_000, sonnet.inputMicroUsdPer1M) +
        ceilMicroUsd(200, sonnet.outputMicroUsdPer1M);
      const expectedS3 = 5_000;
      const expectedS4 =
        ceilMicroUsd(5_000, geminiPro.inputMicroUsdPer1M * 2) +
        ceilMicroUsd(200_000, geminiPro.cacheReadMicroUsdPer1M * 2) +
        ceilMicroUsd(4_000, geminiPro.cacheWriteMicroUsdPer1M * 2) +
        ceilMicroUsd(500, Math.ceil(geminiPro.outputMicroUsdPer1M * 1.5)) +
        ceilMicroUsd(100, Math.ceil(geminiPro.reasoningMicroUsdPer1M * 1.5));
      const expectedS5 =
        ceilMicroUsd(4_000, flash.inputMicroUsdPer1M) +
        ceilMicroUsd(500, flash.outputMicroUsdPer1M);
      const expectedTotal = expectedS1 + expectedS2 + expectedS3 + expectedS4 + expectedS5;

      expect(receipts[0]?.actualMicroUsd).toBe(expectedTotal);

      const rawSummary = history.settles[0]?.receiptSummary;
      expect(typeof rawSummary).toBe("string");
      expect(new TextEncoder().encode(String(rawSummary)).byteLength).toBeLessThanOrEqual(4_096);

      const summary = JSON.parse(String(rawSummary)) as TrancheSummaryV1;
      expect(summary).toEqual({
        kind: "meterhold.tranche.v1",
        stepsCompleted: 5,
        downgradedSteps: 0,
        salvaged: false,
        models: {
          "gpt-5.2": { calls: 1, inputTokens: 1_500, outputTokens: 300, microUsd: expectedS1 },
          "us.anthropic.claude-sonnet-4-5": {
            calls: 1,
            inputTokens: 1_000,
            outputTokens: 200,
            microUsd: expectedS2,
          },
          "action:exa.search": { calls: 1, inputTokens: 0, outputTokens: 0, microUsd: expectedS3 },
          "gemini-3-pro": {
            calls: 1,
            inputTokens: 5_000,
            outputTokens: 500,
            microUsd: expectedS4,
          },
          "gemini-3-flash": { calls: 1, inputTokens: 4_000, outputTokens: 500, microUsd: expectedS5 },
        },
      });

      const db = repo.debugState();
      const cap = db.caps.get(capMapKey("acme", "2026-12"));
      expect(cap?.reservedMicroUsd).toBe(0);
      expect(cap?.spentMicroUsd).toBe(expectedTotal);
      expect(cap?.cogsSpentMicroUsd).toBe(expectedTotal);
      expect(db.runs.get(runMapKey("acme", "run-5step"))?.reservedMicroUsd).toBe(0);
      expect(db.runs.get(runMapKey("acme", "run-5step"))?.spentMicroUsd).toBe(expectedTotal);
      expect(db.runs.get(runMapKey("acme", "root-5step"))?.reservedMicroUsd).toBe(0);
      expect(db.runs.get(runMapKey("acme", "root-5step"))?.spentMicroUsd).toBe(expectedTotal);
    });

    it("fails closed with 400 UNKNOWN_MODEL without hitting the backend and merges client/tranche rateCards safely", async () => {
      const { transport } = createRepoHarness();
      let backendCalls = 0;
      const client = new MeterHoldClient({
        rateCard: {
          "custom-client-model": {
            inputMicroUsdPer1M: 1_000_000,
            outputMicroUsdPer1M: 2_000_000,
            cacheReadMicroUsdPer1M: 0,
            cacheWriteMicroUsdPer1M: 0,
            reasoningMicroUsdPer1M: 0,
          },
        },
        transport: {
          async reserve(body) {
            backendCalls += 1;
            return transport.reserve(body);
          },
          async settle(body) {
            backendCalls += 1;
            return transport.settle(body);
          },
        },
      });

      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-unknown",
        runHardCapMicroUsd: 100_000,
        rateCard: {
          "custom-client-model": {
            inputMicroUsdPer1M: 500_000,
            outputMicroUsdPer1M: 1_000_000,
            cacheReadMicroUsdPer1M: 0,
            cacheWriteMicroUsdPer1M: 0,
            reasoningMicroUsdPer1M: 0,
          },
        },
      });

      let unknownError: unknown;
      try {
        await tranche.withStep({ model: "missing-model-v9", maxOutputTokens: 100 }, async () => ({
          output: "never",
        }));
      } catch (err) {
        unknownError = err;
      }
      expect(unknownError).toBeInstanceOf(MeterHoldDeniedError);
      expect(unknownError).toMatchObject({
        name: "MeterHoldDeniedError",
        code: "UNKNOWN_MODEL",
        status: 400,
        body: { error: "UNKNOWN_MODEL", model: "missing-model-v9" },
      });

      await expect(
        tranche.withStep({ model: "toString", maxOutputTokens: 100 }, async () => ({
          output: "never",
        })),
      ).rejects.toMatchObject({
        code: "UNKNOWN_MODEL",
        status: 400,
      });

      expect(backendCalls).toBe(0);

      // Tranche rateCard overrides client rateCard
      await tranche.withStep(
        { model: "custom-client-model", estimatedInputTokens: 1_000, maxOutputTokens: 1_000 },
        async () => ({ output: "ok", inputTokens: 1_000, outputTokens: 1_000 }),
      );
      const receipts = await tranche.close();
      expect(receipts[0]?.actualMicroUsd).toBe(1_500);
    });

    it("bounds final-block receiptSummary JSON within 4,096 UTF-8 bytes even with 150 distinct dynamic models", async () => {
      const { client, history } = createRepoHarness();
      const dynamicCard: Record<
        string,
        {
          inputMicroUsdPer1M: number;
          outputMicroUsdPer1M: number;
          cacheReadMicroUsdPer1M: number;
          cacheWriteMicroUsdPer1M: number;
          reasoningMicroUsdPer1M: number;
        }
      > = {};
      for (let i = 0; i < 150; i += 1) {
        dynamicCard[`custom.tenant.department.workflow.specialist-model-variant-${i}`] = {
          inputMicroUsdPer1M: 100_000,
          outputMicroUsdPer1M: 100_000,
          cacheReadMicroUsdPer1M: 0,
          cacheWriteMicroUsdPer1M: 0,
          reasoningMicroUsdPer1M: 0,
        };
      }

      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-4kb-bound",
        runHardCapMicroUsd: 500_000,
        trancheMicroUsd: 500_000,
        maxUnflushedMicroUsd: 500_000,
        rateCard: dynamicCard,
      });

      for (let i = 0; i < 150; i += 1) {
        await tranche.withStep(
          {
            model: `custom.tenant.department.workflow.specialist-model-variant-${i}`,
            estimatedInputTokens: 100,
            maxOutputTokens: 100,
          },
          async () => ({ output: i, inputTokens: 100, outputTokens: 100 }),
        );
      }

      await tranche.close();
      expect(history.settles).toHaveLength(1);
      const rawSummary = String(history.settles[0]?.receiptSummary);
      expect(new TextEncoder().encode(rawSummary).byteLength).toBeLessThanOrEqual(4_096);
      const parsed = JSON.parse(rawSummary) as TrancheSummaryV1;
      expect(parsed.kind).toBe("meterhold.tranche.v1");
      expect(parsed.stepsCompleted).toBe(150);
      const totalCallsInSummary = Object.values(parsed.models).reduce((s, m) => s + m.calls, 0);
      expect(totalCallsInSummary).toBe(150);
    });
  });

  describe("Group 2: Promise.all single-flight refill serialization + 429 BUDGET_EXCEEDED block-shrink", () => {
    it("serializes refills across concurrent Promise.all steps without deadlocking parallel user callbacks", async () => {
      const { client, history } = createRepoHarness();
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-concurrent",
        runHardCapMicroUsd: 300_000,
        trancheMicroUsd: 100_000,
        maxUnflushedMicroUsd: 500_000,
      });

      // All 4 callbacks must overlap concurrently before any resolves, proving fn(view) runs outside the mutex.
      let entered = 0;
      let releaseAll!: () => void;
      const allEntered = new Promise<void>((resolve) => {
        releaseAll = resolve;
      });

      // Each step estimates 40_000 microUsd:
      // Steps 1 & 2 fit in Block #1 (100_000); Steps 3 & 4 share single-flight refill Block #2 (100_000).
      const results = await Promise.all(
        [1, 2, 3, 4].map((idx) =>
          tranche.withStep(
            {
              model: "gpt-5.2",
              estMicroUsd: 40_000,
              maxOutputTokens: 1_000,
            },
            async () => {
              entered += 1;
              if (entered === 4) releaseAll();
              await allEntered;
              return { output: `step-${idx}`, actualMicroUsd: 25_000 };
            },
          ),
        ),
      );

      expect(results.map((r) => r.output)).toEqual(["step-1", "step-2", "step-3", "step-4"]);
      // Exactly 2 block reservations (not 4!), proving single-flight refill deduplication
      expect(history.reserves).toHaveLength(2);

      const receipts = await tranche.close();
      expect(receipts.reduce((sum, r) => sum + r.actualMicroUsd, 0)).toBe(100_000);
    });

    it("shrinks block reservation once on 429 BUDGET_EXCEEDED when remaining tenant headroom fits the step", async () => {
      const { client, history } = createRepoHarness({
        tenantCaps: {
          acme: { hardCapMicroUsd: 80_000 },
        },
      });

      // Default trancheMicroUsd is min(250_000, 500_000) = 250_000, but tenant only has 80_000 monthly cap!
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-shrink",
        runHardCapMicroUsd: 500_000,
      });

      // Step needs 30_000 <= 80_000 => initial 250_000 reserve gets 429, shrinks once to 80_000 and succeeds!
      const ok = await tranche.withStep(
        {
          model: "gpt-5.2",
          estMicroUsd: 30_000,
          maxOutputTokens: 1_000,
        },
        async () => ({ output: "shrunk-ok", actualMicroUsd: 25_000 }),
      );
      expect(ok.output).toBe("shrunk-ok");
      expect(history.reserves).toHaveLength(2);
      expect(history.reserves[0]?.estMicroUsd).toBe(250_000);
      expect(history.reserves[1]?.estMicroUsd).toBe(80_000);

      // If another step asks for 70_000 (needs 15_000 delta beyond remaining 55_000 in open block, while tenant remaining is 0), rethrows 429 without retry!
      const reservesBeforeFail = history.reserves.length;
      await expect(
        tranche.withStep(
          {
            model: "gpt-5.2",
            estMicroUsd: 70_000,
            maxOutputTokens: 1_000,
          },
          async () => ({ output: "nope" }),
        ),
      ).rejects.toMatchObject({
        name: "MeterHoldDeniedError",
        code: "BUDGET_EXCEEDED",
        status: 429,
      });
      expect(history.reserves).toHaveLength(reservesBeforeFail + 1);

      const receipts = await tranche.close();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.actualMicroUsd).toBe(25_000);
    });
  });

  describe("Group 3: THROTTLED local downgrade, age-checkpoint maxRefills exemption, and 6-step loop + salvage across checkpoints", () => {
    it("downgrades LLM steps locally under THROTTLED and tight run headroom while letting terminal models and holdAction proceed", async () => {
      const now = new Date("2026-12-22T00:00:00.000Z");
      const { repo, client, history } = createRepoHarness({
        now: () => now,
        defaultHardCapMicroUsd: 5_000_000,
      });

      // Pre-seed tenant cap in THROTTLED state
      const period = periodOf(now);
      repo.debugState().caps.set(capMapKey("acme", period), {
        tenantId: "acme",
        period,
        hardCapMicroUsd: 5_000_000,
        spentMicroUsd: 0,
        reservedMicroUsd: 0,
        headroomMicroUsd: 5_000_000,
        status: "THROTTLED",
        softWarnPct: 80,
        updatedAt: now.toISOString(),
      });

      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-throttled",
        runHardCapMicroUsd: 200_000,
        trancheMicroUsd: 200_000,
      });

      // Flagship gpt-5.2 => downgraded locally to gpt-5.2-mini on very first step!
      await tranche.withStep(
        { model: "gpt-5.2", estimatedInputTokens: 2_000, maxOutputTokens: 1_000 },
        async (view) => {
          expect(view.approvedModel).toBe("gpt-5.2-mini");
          expect(view.downgraded).toBe(true);
          return { output: "downgraded-1", inputTokens: 1_000, outputTokens: 500 };
        },
      );

      // Terminal fast model gpt-5.2-mini => proceeds normally without downgrade
      await tranche.withStep(
        { model: "gpt-5.2-mini", estimatedInputTokens: 1_000, maxOutputTokens: 500 },
        async (view) => {
          expect(view.approvedModel).toBe("gpt-5.2-mini");
          expect(view.downgraded).toBe(false);
          return { output: "terminal-ok", inputTokens: 1_000, outputTokens: 500 };
        },
      );

      // holdAction => proceeds normally under THROTTLED
      const actionRes = await tranche.holdAction(
        { action: "crm.lookup", estMicroUsd: 4_000 },
        async () => "found",
      );
      expect(actionRes.value).toBe("found");

      await tranche.close();
      expect(history.reserves).toHaveLength(1);
      const summary = JSON.parse(String(history.settles[0]?.receiptSummary)) as TrancheSummaryV1;
      expect(summary.stepsCompleted).toBe(3);
      expect(summary.downgradedSteps).toBe(1);

      // Now test tight-headroom local downgrade on an ACTIVE tenant
      const activeHarness = createRepoHarness();
      const tightTranche = await activeHarness.client.openTranche({
        tenantId: "acme",
        runId: "run-tight",
        runHardCapMicroUsd: 10_000,
        trancheMicroUsd: 10_000,
      });

      // Primary gpt-5.2 needs (2_000 * 2.5 + 2_000 * 10) = 25_000 > 10_000,
      // while fallback gpt-5.2-mini needs (2_000 * 0.15 + 2_000 * 0.6) = 1_500 <= 10_000!
      await tightTranche.withStep(
        { model: "gpt-5.2", estimatedInputTokens: 2_000, maxOutputTokens: 2_000 },
        async (view) => {
          expect(view.approvedModel).toBe("gpt-5.2-mini");
          expect(view.downgraded).toBe(true);
          return { output: "tight-downgraded", actualMicroUsd: 9_800 };
        },
      );

      // Now remaining run headroom is 200: even gpt-5.2-mini (1_500) cannot fit => fails locally with 0 extra reserves!
      const reservesBefore = activeHarness.history.reserves.length;
      await expect(
        tightTranche.withStep(
          { model: "gpt-5.2", estimatedInputTokens: 2_000, maxOutputTokens: 2_000 },
          async () => ({ output: "unreachable" }),
        ),
      ).rejects.toMatchObject({
        code: "RUN_BUDGET_EXCEEDED",
        status: 429,
      });
      expect(activeHarness.history.reserves).toHaveLength(reservesBefore);
      await tightTranche.close();
    });

    it("exempts age-triggered checkpoint replacements from maxRefills while enforcing MAX_REFILLS_EXCEEDED on net-new spend refills", async () => {
      let nowMs = Date.parse("2026-12-22T00:00:00.000Z");
      const { client, history } = createRepoHarness({
        now: () => new Date(nowMs),
      });

      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-age-refills",
        runHardCapMicroUsd: 500_000,
        trancheMicroUsd: 50_000,
        maxUnflushedMicroUsd: 45_000,
        maxRefills: 1,
        leaseTtlSeconds: 300,
        clock: () => nowMs,
      });

      // Block #1 opened at t=0
      await tranche.withStep(
        { model: "gpt-5.2-mini", estMicroUsd: 5_000, maxOutputTokens: 100 },
        async () => ({ output: "t0", actualMicroUsd: 5_000 }),
      );
      expect(history.reserves).toHaveLength(1);
      expect(history.settles).toHaveLength(0);

      // Advance past 60% of 300s (180_000ms) => Block #1 settles early (refunding 45_000) and grants 1 age credit
      nowMs += 185_000;
      await tranche.withStep(
        { model: "gpt-5.2-mini", estMicroUsd: 5_000, maxOutputTokens: 100 },
        async () => ({ output: "t1", actualMicroUsd: 5_000 }),
      );
      expect(history.settles).toHaveLength(1);
      expect(history.reserves).toHaveLength(2); // Replacement Block #2 used age credit (refillsUsed still 0)

      // Advance past another 185_000ms => Block #2 settles early and grants 1 age credit
      nowMs += 185_000;
      await tranche.withStep(
        { model: "gpt-5.2-mini", estMicroUsd: 5_000, maxOutputTokens: 100 },
        async () => ({ output: "t2", actualMicroUsd: 5_000 }),
      );
      expect(history.settles).toHaveLength(2);
      expect(history.reserves).toHaveLength(3); // Replacement Block #3 used age credit (refillsUsed still 0)

      // Now WITHOUT advancing clock (no age credit), spend enough to need net-new spend refill #1 (allowed, maxRefills=1)
      await tranche.withStep(
        { model: "gpt-5.2", estMicroUsd: 60_000, maxOutputTokens: 100 },
        async () => ({ output: "spend-1", actualMicroUsd: 60_000 }),
      );
      expect(history.reserves).toHaveLength(4); // refillsUsed = 1

      // Next net-new spend refill exceeds maxRefills=1 => 429 RUN_BUDGET_EXCEEDED (MAX_REFILLS_EXCEEDED)
      await expect(
        tranche.withStep(
          { model: "gpt-5.2", estMicroUsd: 60_000, maxOutputTokens: 100 },
          async () => ({ output: "spend-2", actualMicroUsd: 60_000 }),
        ),
      ).rejects.toMatchObject({
        name: "MeterHoldDeniedError",
        code: "RUN_BUDGET_EXCEEDED",
        status: 429,
        body: { error: "RUN_BUDGET_EXCEEDED", reason: "MAX_REFILLS_EXCEEDED" },
      });

      await tranche.close();
    });

    it("preserves the 6-step loop window across checkpoints and executes single-shot salvage-final-answer once", async () => {
      const { client, history } = createRepoHarness();
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-loop-salvage",
        runHardCapMicroUsd: 500_000,
        trancheMicroUsd: 100_000,
        maxUnflushedMicroUsd: 40_000,
      });

      const fpA = hashStep({ toolName: "search", canonicalArgs: { q: "alpha" } });
      const fpB = hashStep({ toolName: "search", canonicalArgs: { q: "beta" } });

      // Steps 1 & 2: A, B -> triggers burn checkpoint (25_000 + 25_000 = 50_000 >= 40_000)
      await tranche.withStep(
        { model: "gpt-5.2", estMicroUsd: 25_000, maxOutputTokens: 1_000, stepFingerprint: fpA },
        async () => ({ output: "a1", actualMicroUsd: 25_000 }),
      );
      await tranche.withStep(
        { model: "gpt-5.2", estMicroUsd: 25_000, maxOutputTokens: 1_000, stepFingerprint: fpB },
        async () => ({ output: "b1", actualMicroUsd: 25_000 }),
      );
      expect(history.settles).toHaveLength(1); // Mid-run burn checkpoint fired!

      // Steps 3 & 4: A, B across checkpoint + explicit checkpoint()
      await tranche.withStep(
        { model: "gpt-5.2", estMicroUsd: 15_000, maxOutputTokens: 1_000, stepFingerprint: fpA },
        async () => ({ output: "a2", actualMicroUsd: 15_000 }),
      );
      await tranche.checkpoint();
      expect(history.settles).toHaveLength(2);

      await tranche.withStep(
        { model: "gpt-5.2", estMicroUsd: 15_000, maxOutputTokens: 1_000, stepFingerprint: fpB },
        async () => ({ output: "b2", actualMicroUsd: 15_000 }),
      );

      // Step 5: A => A,B,A,B,A PING_PONG detected across 2 checkpoints! Triggers single-shot salvage!
      const salvaged = await tranche.withStep(
        {
          model: "gpt-5.2",
          estimatedInputTokens: 1_000,
          maxOutputTokens: 4_000,
          stepFingerprint: fpA,
          onLoopOrRunCap: "salvage-final-answer",
        },
        async (view) => {
          expect(view.isSalvageTurn).toBe(true);
          expect(view.disableTools).toBe(true);
          expect(view.approvedModel).toBe("gpt-5.2-mini");
          expect(view.downgraded).toBe(true);
          return { output: "salvaged-answer", inputTokens: 1_000, outputTokens: 120 };
        },
      );
      expect(salvaged.output).toBe("salvaged-answer");

      // Attempting another looping step on the same tranche must NOT salvage a second time
      await expect(
        tranche.withStep(
          {
            model: "gpt-5.2",
            estimatedInputTokens: 1_000,
            maxOutputTokens: 1_000,
            stepFingerprint: fpA,
            onLoopOrRunCap: "salvage-final-answer",
          },
          async () => ({ output: "never-second-salvage" }),
        ),
      ).rejects.toMatchObject({
        name: "MeterHoldDeniedError",
        code: "LOOP_DETECTED",
        status: 429,
        body: { pattern: "PING_PONG" },
      });

      // Also verify IDENTICAL_RETRY on a second tranche
      const identTranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-identical",
        runHardCapMicroUsd: 200_000,
      });
      for (let i = 0; i < 2; i += 1) {
        await identTranche.withStep(
          { model: "gpt-5.2-mini", estimatedInputTokens: 100, maxOutputTokens: 100, stepFingerprint: fpA },
          async () => ({ output: `ok-${i}`, inputTokens: 100, outputTokens: 50 }),
        );
      }
      await expect(
        identTranche.withStep(
          { model: "gpt-5.2-mini", estimatedInputTokens: 100, maxOutputTokens: 100, stepFingerprint: fpA },
          async () => ({ output: "fail-3rd" }),
        ),
      ).rejects.toMatchObject({
        code: "LOOP_DETECTED",
        status: 429,
        body: { pattern: "IDENTICAL_RETRY" },
      });
      await identTranche.close();

      await tranche.close();
      const finalSettle = history.settles[history.settles.length - 1];
      const summary = JSON.parse(String(finalSettle?.receiptSummary)) as TrancheSummaryV1;
      expect(summary.salvaged).toBe(true);
      expect(summary.stepsCompleted).toBe(5);
      expect(summary.downgradedSteps).toBe(1);
      expect(summary.models["gpt-5.2-mini"]?.calls).toBe(1);
    });

    it("triggers single-shot salvage-final-answer on RUN_BUDGET_EXCEEDED without a wasted reserve trip", async () => {
      const { client, history } = createRepoHarness();
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-cap-salvage",
        runHardCapMicroUsd: 5_300,
        trancheMicroUsd: 10_000,
      });

      await tranche.withStep(
        { model: "gpt-5.2-mini", estMicroUsd: 4_500, maxOutputTokens: 100 },
        async () => ({ output: "first", actualMicroUsd: 4_500 }),
      );
      expect(history.reserves).toHaveLength(1);

      // Remaining run headroom = 800:
      // Primary gpt-5.2 (4096 out) = 43_460 > 800; fallback gpt-5.2-mini (4096 out) = 2_608 > 800;
      // Salvage gpt-5.2-mini (512 out, 1000 in) = 150 + 308 = 458 <= 800!
      const salvaged = await tranche.withStep(
        {
          model: "gpt-5.2",
          estimatedInputTokens: 1_000,
          maxOutputTokens: 4_096,
          onLoopOrRunCap: "salvage-final-answer",
        },
        async (view) => {
          expect(view.isSalvageTurn).toBe(true);
          expect(view.disableTools).toBe(true);
          expect(view.approvedModel).toBe("gpt-5.2-mini");
          return { output: "run-cap-salvaged", inputTokens: 1_000, outputTokens: 200 };
        },
      );
      expect(salvaged.output).toBe("run-cap-salvaged");
      // Still only 1 backend reserve call!
      expect(history.reserves).toHaveLength(1);

      // Second RUN_BUDGET_EXCEEDED on same tranche throws without salvaging twice
      await expect(
        tranche.withStep(
          {
            model: "gpt-5.2",
            estimatedInputTokens: 1_000,
            maxOutputTokens: 4_096,
            onLoopOrRunCap: "salvage-final-answer",
          },
          async () => ({ output: "nope" }),
        ),
      ).rejects.toMatchObject({
        code: "RUN_BUDGET_EXCEEDED",
        status: 429,
      });

      const receipts = await tranche.close();
      expect(receipts).toHaveLength(1);
      const summary = JSON.parse(String(history.settles[0]?.receiptSummary)) as TrancheSummaryV1;
      expect(summary.salvaged).toBe(true);
      expect(summary.downgradedSteps).toBe(1);
    });
  });

  describe("Group 4: resilient close() retry, final-block overage, and asTransport() AI middleware", () => {
    it("retries only unsettled blocks after a transient close() failure and allocates step overage onto the final block", async () => {
      // Fail the 2nd /v1/settle attempt (which is Block #2 during the first close() call)
      const { repo, client, history } = createRepoHarness({
        failSettleAttempt: 2,
      });

      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-retry-overage",
        runHardCapMicroUsd: 300_000,
        trancheMicroUsd: 100_000,
        maxUnflushedMicroUsd: 500_000, // Keep both blocks open until close()
      });

      // Open 2 concurrent blocks (each 100_000 reserved => total reserved = 200_000)
      // Actuals = 110_000 + 125_000 = 235_000 => 35_000 overage beyond total reserved 200_000!
      let barrierRelease!: () => void;
      let count = 0;
      const barrier = new Promise<void>((resolve) => {
        barrierRelease = resolve;
      });

      await Promise.all([
        tranche.withStep(
          { model: "gpt-5.2", estMicroUsd: 70_000, maxOutputTokens: 1_000 },
          async () => {
            count += 1;
            if (count === 2) barrierRelease();
            await barrier;
            return { output: "b1", actualMicroUsd: 110_000 };
          },
        ),
        tranche.withStep(
          { model: "gpt-5.2", estMicroUsd: 70_000, maxOutputTokens: 1_000 },
          async () => {
            count += 1;
            if (count === 2) barrierRelease();
            await barrier;
            return { output: "b2", actualMicroUsd: 125_000 };
          },
        ),
      ]);

      expect(history.reserves).toHaveLength(2);
      const block1Id = repo.debugState().reservations.keys().next().value;

      // First close() settles Block #1 (100_000) then hits transient 503 on Block #2
      await expect(tranche.close()).rejects.toBeInstanceOf(MeterHoldUnavailableError);
      expect(history.settles).toHaveLength(2);
      expect(history.settles[0]?.reservationId).toBe(block1Id);
      expect(history.settles[0]?.actualMicroUsd).toBe(100_000);

      // Retry close() => settles ONLY Block #2 with 100_000 + 35_000 overage = 135_000 + receiptSummary!
      const receipts: SettlementReceipt[] = await tranche.close();
      expect(history.settles).toHaveLength(3);
      expect(history.settles[2]?.reservationId).not.toBe(block1Id);
      expect(history.settles[2]?.actualMicroUsd).toBe(135_000);
      expect(typeof history.settles[2]?.receiptSummary).toBe("string");

      expect(receipts).toHaveLength(2);
      expect(receipts.reduce((sum, r) => sum + r.actualMicroUsd, 0)).toBe(235_000);

      const cap = repo.debugState().caps.get(capMapKey("acme", "2026-12"));
      expect(cap?.reservedMicroUsd).toBe(0);
      expect(cap?.spentMicroUsd).toBe(235_000);
    });

    it("powers meterholdMiddleware(new MeterHoldClient({ transport: tranche.asTransport() })) for wrapGenerate and wrapStream", async () => {
      const { repo, client, history } = createRepoHarness();

      let totalActual = 0;
      {
        await using tranche = await client.openTranche({
          tenantId: "acme",
          runId: "run-ai-middleware",
          runHardCapMicroUsd: 250_000,
        });

        const trancheClient = new MeterHoldClient({ transport: tranche.asTransport() });
        const middleware = meterholdMiddleware(trancheClient, {
          model: "gpt-5.2",
          maxOutputTokens: 1_000,
        });

        const genResult = await middleware.wrapGenerate?.({
          doGenerate: async () => ({
            text: "generated-ok",
            usage: { inputTokens: 800, outputTokens: 200 },
          }),
          params: {
            providerOptions: {
              meterhold: {
                tenantId: "acme",
                model: "gpt-5.2",
                estimatedInputTokens: 1_000,
                maxOutputTokens: 1_000,
              },
            },
          },
        });
        expect(genResult).toEqual({
          text: "generated-ok",
          usage: { inputTokens: 800, outputTokens: 200 },
        });

        const streamResult = await middleware.wrapStream?.({
          doStream: async () => ({
            stream: new ReadableStream({
              start(controller) {
                controller.enqueue({ type: "text-delta", delta: "hello " });
                controller.enqueue({ type: "text-delta", delta: "world" });
                controller.enqueue({
                  type: "finish",
                  usage: { inputTokens: 600, outputTokens: 150 },
                });
                controller.close();
              },
            }),
          }),
          params: {
            providerOptions: {
              meterhold: {
                tenantId: "acme",
                model: "gpt-5.2-mini",
                estimatedInputTokens: 700,
                maxOutputTokens: 500,
              },
            },
          },
        });

        const reader = (streamResult as { stream: ReadableStream<unknown> }).stream.getReader();
        const chunks: unknown[] = [];
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          chunks.push(next.value);
        }
        expect(chunks).toHaveLength(3);

        const gpt52 = DEFAULT_RATE_CARD["gpt-5.2"]!;
        const mini = DEFAULT_RATE_CARD["gpt-5.2-mini"]!;
        totalActual =
          ceilMicroUsd(800, gpt52.inputMicroUsdPer1M) +
          ceilMicroUsd(200, gpt52.outputMicroUsdPer1M) +
          ceilMicroUsd(600, mini.inputMicroUsdPer1M) +
          ceilMicroUsd(150, mini.outputMicroUsdPer1M);
      }

      // AsyncDisposable closed the tranche: 1 backend reserve + 1 backend settle!
      expect(history.reserves).toHaveLength(1);
      expect(history.settles).toHaveLength(1);
      expect(history.settles[0]?.actualMicroUsd).toBe(totalActual);

      const summary = JSON.parse(String(history.settles[0]?.receiptSummary)) as TrancheSummaryV1;
      expect(summary).toMatchObject({
        kind: "meterhold.tranche.v1",
        stepsCompleted: 2,
        downgradedSteps: 0,
        salvaged: false,
      });
      expect(summary.models["gpt-5.2"]?.calls).toBe(1);
      expect(summary.models["gpt-5.2-mini"]?.calls).toBe(1);
      expect(repo.debugState().caps.get(capMapKey("acme", "2026-12"))?.spentMicroUsd).toBe(
        totalActual,
      );
    });

    it("redirects single-shot salvage turns through meterholdMiddleware over tranche.asTransport()", async () => {
      const { client, history } = createRepoHarness();
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-ai-salvage",
        runHardCapMicroUsd: 200_000,
      });

      const seenSalvageParams: Array<{ tools: unknown; maxOutputTokens: number | undefined }> = [];
      const middleware = meterholdMiddleware(
        new MeterHoldClient({ transport: tranche.asTransport() }),
        {
          model: "gpt-5.2",
          maxOutputTokens: 2_048,
          onLoopOrRunCap: "salvage-final-answer",
        },
        {
          models: {
            "gpt-5.2-mini": {
              async doGenerate({ params }) {
                seenSalvageParams.push({
                  tools: params.tools,
                  maxOutputTokens: params.maxOutputTokens,
                });
                return {
                  text: "salvaged-via-middleware",
                  usage: { inputTokens: 400, outputTokens: 80 },
                };
              },
              async doStream() {
                throw new Error("unexpected stream");
              },
            },
          },
        },
      );

      const fpRepeat = hashStep({ toolName: "sql.query", canonicalArgs: { sql: "SELECT 1" } });
      for (let i = 0; i < 2; i += 1) {
        await middleware.wrapGenerate?.({
          doGenerate: async () => ({
            text: `attempt-${i}`,
            usage: { inputTokens: 300, outputTokens: 100 },
          }),
          params: {
            tools: [{ name: "sql.query" }],
            maxOutputTokens: 2_048,
            providerOptions: {
              meterhold: {
                tenantId: "acme",
                model: "gpt-5.2",
                estimatedInputTokens: 300,
                maxOutputTokens: 2_048,
                stepFingerprint: fpRepeat,
              },
            },
          },
        });
      }

      // 3rd identical fingerprint triggers LOOP_DETECTED -> single-shot salvage redirected to gpt-5.2-mini without tools!
      const rescued = await middleware.wrapGenerate?.({
        doGenerate: async () => {
          throw new Error("flagship model should not execute on salvage turn");
        },
        params: {
          tools: [{ name: "sql.query" }],
          maxOutputTokens: 2_048,
          providerOptions: {
            meterhold: {
              tenantId: "acme",
              model: "gpt-5.2",
              estimatedInputTokens: 400,
              maxOutputTokens: 2_048,
              stepFingerprint: fpRepeat,
              onLoopOrRunCap: "salvage-final-answer",
            },
          },
        },
      });
      expect(rescued).toEqual({
        text: "salvaged-via-middleware",
        usage: { inputTokens: 400, outputTokens: 80 },
      });
      expect(seenSalvageParams).toEqual([{ tools: undefined, maxOutputTokens: 512 }]);

      // 4th identical fingerprint must NOT salvage a second time
      await expect(
        middleware.wrapGenerate?.({
          doGenerate: async () => ({ text: "unreachable" }),
          params: {
            tools: [{ name: "sql.query" }],
            maxOutputTokens: 2_048,
            providerOptions: {
              meterhold: {
                tenantId: "acme",
                model: "gpt-5.2",
                estimatedInputTokens: 400,
                maxOutputTokens: 2_048,
                stepFingerprint: fpRepeat,
                onLoopOrRunCap: "salvage-final-answer",
              },
            },
          },
        }),
      ).rejects.toMatchObject({
        code: "LOOP_DETECTED",
        status: 429,
      });

      await tranche.close();
      expect(history.reserves).toHaveLength(1);
      expect(history.settles).toHaveLength(1);
      const summary = JSON.parse(String(history.settles[0]?.receiptSummary)) as TrancheSummaryV1;
      expect(summary.salvaged).toBe(true);
      expect(summary.stepsCompleted).toBe(3);
      expect(summary.downgradedSteps).toBe(1);
    });

    it("redirects RUN_BUDGET_EXCEEDED salvage over tranche.asTransport() when fallbackModel comes from DEFAULT_RATE_CARD or TrancheConfig", async () => {
      const { client, history } = createRepoHarness();
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-transport-runcap-salvage",
        runHardCapMicroUsd: 5_300,
        trancheMicroUsd: 10_000,
      });

      const seenSalvageParams: Array<{ tools: unknown; maxOutputTokens: number | undefined }> = [];
      const middleware = meterholdMiddleware(
        new MeterHoldClient({ transport: tranche.asTransport() }),
        {
          model: "gpt-5.2",
          maxOutputTokens: 4_096,
          onLoopOrRunCap: "salvage-final-answer",
        },
        {
          models: {
            "gpt-5.2-mini": {
              async doGenerate({ params }) {
                seenSalvageParams.push({
                  tools: params.tools,
                  maxOutputTokens: params.maxOutputTokens,
                });
                return {
                  text: "transport-runcap-salvaged",
                  usage: { inputTokens: 1_000, outputTokens: 150 },
                };
              },
              async doStream() {
                throw new Error("unexpected stream");
              },
            },
          },
        },
      );

      // Spend 4_500 so 800 run headroom remains (< 2_608 fallback at 4096 out, >= 458 salvage at 512 out)
      await tranche.withStep(
        { model: "gpt-5.2-mini", estMicroUsd: 4_500, maxOutputTokens: 100 },
        async () => ({ output: "seed", actualMicroUsd: 4_500 }),
      );

      // Notice NO fallbackModel on request — fallback comes purely from DEFAULT_RATE_CARD["gpt-5.2"]!
      const rescued = await middleware.wrapGenerate?.({
        doGenerate: async () => {
          throw new Error("flagship gpt-5.2 must not run on RUN_BUDGET_EXCEEDED salvage");
        },
        params: {
          tools: [{ name: "web.search" }],
          maxOutputTokens: 4_096,
          providerOptions: {
            meterhold: {
              tenantId: "acme",
              model: "gpt-5.2",
              estimatedInputTokens: 1_000,
              maxOutputTokens: 4_096,
              onLoopOrRunCap: "salvage-final-answer",
            },
          },
        },
      });
      expect(rescued).toEqual({
        text: "transport-runcap-salvaged",
        usage: { inputTokens: 1_000, outputTokens: 150 },
      });
      expect(seenSalvageParams).toEqual([{ tools: undefined, maxOutputTokens: 512 }]);

      // Second RUN_BUDGET_EXCEEDED over asTransport() must NOT salvage again
      await expect(
        middleware.wrapGenerate?.({
          doGenerate: async () => ({ text: "unreachable" }),
          params: {
            tools: [{ name: "web.search" }],
            maxOutputTokens: 4_096,
            providerOptions: {
              meterhold: {
                tenantId: "acme",
                model: "gpt-5.2",
                estimatedInputTokens: 1_000,
                maxOutputTokens: 4_096,
                onLoopOrRunCap: "salvage-final-answer",
              },
            },
          },
        }),
      ).rejects.toMatchObject({
        code: "RUN_BUDGET_EXCEEDED",
        status: 429,
      });

      await tranche.close();
      expect(history.reserves).toHaveLength(1);
      const summary = JSON.parse(String(history.settles[0]?.receiptSummary)) as TrancheSummaryV1;
      expect(summary.salvaged).toBe(true);
      expect(summary.stepsCompleted).toBe(2);
      expect(summary.downgradedSteps).toBe(1);

      // Also verify when fallbackModel comes from TrancheConfig (e.g. "gemini-3-flash") rather than DEFAULT_RATE_CARD or request.fallbackModel
      const cfgHarness = createRepoHarness();
      const cfgTranche = await cfgHarness.client.openTranche({
        tenantId: "acme",
        runId: "run-transport-cfg-fallback-salvage",
        runHardCapMicroUsd: 5_300,
        trancheMicroUsd: 10_000,
        fallbackModel: "gemini-3-flash",
      });
      await cfgTranche.withStep(
        { model: "gemini-3-flash", estMicroUsd: 4_500, maxOutputTokens: 100 },
        async () => ({ output: "seed", actualMicroUsd: 4_500 }),
      );
      let flashSalvageCalls = 0;
      const cfgMw = meterholdMiddleware(
        new MeterHoldClient({ transport: cfgTranche.asTransport() }),
        { model: "gpt-5.2", maxOutputTokens: 4_096, onLoopOrRunCap: "salvage-final-answer" },
        {
          models: {
            "gemini-3-flash": {
              async doGenerate() {
                flashSalvageCalls += 1;
                return { text: "flash-salvaged", usage: { inputTokens: 1_000, outputTokens: 100 } };
              },
              async doStream() {
                throw new Error("unexpected");
              },
            },
          },
        },
      );
      const flashRes = await cfgMw.wrapGenerate?.({
        doGenerate: async () => {
          throw new Error("flagship must not execute");
        },
        params: {
          maxOutputTokens: 4_096,
          providerOptions: {
            meterhold: {
              tenantId: "acme",
              model: "gpt-5.2",
              estimatedInputTokens: 1_000,
              maxOutputTokens: 4_096,
              onLoopOrRunCap: "salvage-final-answer",
            },
          },
        },
      });
      expect(flashRes).toMatchObject({ text: "flash-salvaged" });
      expect(flashSalvageCalls).toBe(1);
      await cfgTranche.close();
    });

    it("triggers single-shot salvage when #ensureOpenBlockCapacity throws MAX_REFILLS_EXCEEDED in withStep and asTransport()", async () => {
      // Part A: withStep when open block has enough room for 512-token salvage without refilling
      const { client, history } = createRepoHarness();
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-maxrefills-salvage",
        runHardCapMicroUsd: 100_000,
        trancheMicroUsd: 10_000,
        maxUnflushedMicroUsd: 20_000,
        maxRefills: 0,
      });

      // Spend 8_000 of 10_000 Block #1 => 2_000 open capacity left, 0 refills remaining
      await tranche.withStep(
        { model: "gpt-5.2-mini", estMicroUsd: 8_000, maxOutputTokens: 100 },
        async () => ({ output: "step1", actualMicroUsd: 8_000 }),
      );

      // Primary gpt-5.2 (4096 out) = 43_460 fits runHardCap (92_000 left) so it hits #ensureOpenBlockCapacity -> MAX_REFILLS_EXCEEDED;
      // Salvage gpt-5.2-mini (512 out, 1000 in) = 458 <= 2_000 open block capacity (0 refills needed)!
      const rescued = await tranche.withStep(
        {
          model: "gpt-5.2",
          estimatedInputTokens: 1_000,
          maxOutputTokens: 4_096,
          onLoopOrRunCap: "salvage-final-answer",
        },
        async (view) => {
          expect(view.isSalvageTurn).toBe(true);
          expect(view.disableTools).toBe(true);
          expect(view.approvedModel).toBe("gpt-5.2-mini");
          return { output: "rescued-from-max-refills", inputTokens: 1_000, outputTokens: 100 };
        },
      );
      expect(rescued.output).toBe("rescued-from-max-refills");
      expect(history.reserves).toHaveLength(1);
      await tranche.close();

      // Part B: same MAX_REFILLS_EXCEEDED path over asTransport() + meterholdMiddleware
      const transportHarness = createRepoHarness();
      const transportTranche = await transportHarness.client.openTranche({
        tenantId: "acme",
        runId: "run-maxrefills-transport-salvage",
        runHardCapMicroUsd: 100_000,
        trancheMicroUsd: 10_000,
        maxUnflushedMicroUsd: 20_000,
        maxRefills: 0,
      });
      await transportTranche.withStep(
        { model: "gpt-5.2-mini", estMicroUsd: 8_000, maxOutputTokens: 100 },
        async () => ({ output: "seed", actualMicroUsd: 8_000 }),
      );

      let miniSalvageCalls = 0;
      const mw = meterholdMiddleware(
        new MeterHoldClient({ transport: transportTranche.asTransport() }),
        { model: "gpt-5.2", maxOutputTokens: 4_096, onLoopOrRunCap: "salvage-final-answer" },
        {
          models: {
            "gpt-5.2-mini": {
              async doGenerate() {
                miniSalvageCalls += 1;
                return { text: "mw-maxrefills-rescued", usage: { inputTokens: 500, outputTokens: 50 } };
              },
              async doStream() {
                throw new Error("unexpected");
              },
            },
          },
        },
      );

      const mwRes = await mw.wrapGenerate?.({
        doGenerate: async () => {
          throw new Error("flagship must not execute");
        },
        params: {
          maxOutputTokens: 4_096,
          providerOptions: {
            meterhold: {
              tenantId: "acme",
              model: "gpt-5.2",
              estimatedInputTokens: 500,
              maxOutputTokens: 4_096,
              onLoopOrRunCap: "salvage-final-answer",
            },
          },
        },
      });
      expect(mwRes).toMatchObject({ text: "mw-maxrefills-rescued" });
      expect(miniSalvageCalls).toBe(1);

      // Must block a second salvage turn even though 512-token mini still fits in the remaining ~1_895 open block balance!
      await expect(
        mw.wrapGenerate?.({
          doGenerate: async () => ({ text: "should-not-run" }),
          params: {
            maxOutputTokens: 4_096,
            providerOptions: {
              meterhold: {
                tenantId: "acme",
                model: "gpt-5.2",
                estimatedInputTokens: 500,
                maxOutputTokens: 4_096,
                onLoopOrRunCap: "salvage-final-answer",
              },
            },
          },
        }),
      ).rejects.toMatchObject({
        code: "RUN_BUDGET_EXCEEDED",
        status: 429,
        body: { reason: "MAX_REFILLS_EXCEEDED" },
      });
      expect(miniSalvageCalls).toBe(1);

      await transportTranche.close();
      const transportSummary = JSON.parse(
        String(transportHarness.history.settles[0]?.receiptSummary),
      ) as TrancheSummaryV1;
      expect(transportSummary.salvaged).toBe(true);
      expect(transportSummary.downgradedSteps).toBe(1);

      // Part C: if open block does NOT have enough room for salvage and maxRefills=0 is reached, salvage must NOT exceed maxRefills
      const exhaustedHarness = createRepoHarness();
      const exhaustedTranche = await exhaustedHarness.client.openTranche({
        tenantId: "acme",
        runId: "run-maxrefills-no-salvage-over-cap",
        runHardCapMicroUsd: 100_000,
        trancheMicroUsd: 10_000,
        maxUnflushedMicroUsd: 20_000,
        maxRefills: 0,
      });
      await exhaustedTranche.withStep(
        { model: "gpt-5.2-mini", estMicroUsd: 9_900, maxOutputTokens: 100 },
        async () => ({ output: "almost-full", actualMicroUsd: 9_900 }),
      );
      // Only 100 microUsd left in Block #1 (< 458 needed for 512-token salvage) and maxRefills=0 => rethrows MAX_REFILLS_EXCEEDED with 0 extra reserves!
      await expect(
        exhaustedTranche.withStep(
          {
            model: "gpt-5.2",
            estimatedInputTokens: 1_000,
            maxOutputTokens: 4_096,
            onLoopOrRunCap: "salvage-final-answer",
          },
          async () => ({ output: "unreachable" }),
        ),
      ).rejects.toMatchObject({
        code: "RUN_BUDGET_EXCEEDED",
        status: 429,
        body: { reason: "MAX_REFILLS_EXCEEDED" },
      });
      expect(exhaustedHarness.history.reserves).toHaveLength(1);
      await exhaustedTranche.close();
    });

    it("triggers salvage on backend 429 RUN_BUDGET_EXCEEDED (shared rootRunId exhaustion) and clamps unscoped salvage block to neededDelta", async () => {
      const { repo, client, history } = createRepoHarness();

      // Sibling run on the same rootRunId consumes 11_800 of 12_000 root cap directly in backend repo
      const siblingRes = await repo.reserve({
        tenantId: "acme",
        kind: "action",
        actionName: "sibling.work",
        estMicroUsd: 11_800,
        maxOutputTokens: 0,
        runId: "sibling-run",
        runHardCapMicroUsd: 20_000,
        rootRunId: "shared-root",
        maxRootRunMicroUsd: 12_000,
      });
      expect(siblingRes.ok).toBe(true);

      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "child-run",
        runHardCapMicroUsd: 100_000,
        trancheMicroUsd: 50_000,
        rootRunId: "shared-root",
        maxRootRunMicroUsd: 12_000,
      });

      // Local tranche thinks 12_000 root headroom exists, tries to reserve 12_000 -> backend returns 429 RUN_BUDGET_EXCEEDED;
      // Salvage gpt-5.2-mini (1000 in, 512 out) = 150 + 308 = 458 => unscoped salvage block MUST clamp to 458 (not 50_000)!
      const salvaged = await tranche.withStep(
        {
          model: "gpt-5.2",
          estimatedInputTokens: 1_000,
          maxOutputTokens: 1_000,
          onLoopOrRunCap: "salvage-final-answer",
        },
        async (view) => {
          expect(view.isSalvageTurn).toBe(true);
          expect(view.approvedModel).toBe("gpt-5.2-mini");
          return { output: "root-cap-salvaged", inputTokens: 1_000, outputTokens: 100 };
        },
      );
      expect(salvaged.output).toBe("root-cap-salvaged");
      expect(history.reserves).toHaveLength(2);
      expect(history.reserves[1]?.estMicroUsd).toBe(458);
      expect(history.reserves[1]?.runId).toBeUndefined();
      expect(history.reserves[1]?.rootRunId).toBeUndefined();

      await tranche.close();
      const summary = JSON.parse(String(history.settles[0]?.receiptSummary)) as TrancheSummaryV1;
      expect(summary.salvaged).toBe(true);
      expect(summary.downgradedSteps).toBe(1);
    });

    it("isolates unspent headroom on an unscoped salvage block so subsequent normal steps cannot bypass exhausted shared rootRunId caps", async () => {
      const { repo, client, history } = createRepoHarness();

      // Sibling run consumes 11_950 of 12_000 shared root cap -> only 50 microUsd left on backend shared-root!
      const siblingRes = await repo.reserve({
        tenantId: "acme",
        kind: "action",
        actionName: "sibling.work",
        estMicroUsd: 11_950,
        maxOutputTokens: 0,
        runId: "sibling-run",
        runHardCapMicroUsd: 20_000,
        rootRunId: "shared-root-isolation",
        maxRootRunMicroUsd: 12_000,
      });
      expect(siblingRes.ok).toBe(true);

      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "child-run-isolation",
        runHardCapMicroUsd: 100_000,
        trancheMicroUsd: 50_000,
        maxUnflushedMicroUsd: 50_000,
        rootRunId: "shared-root-isolation",
        maxRootRunMicroUsd: 12_000,
      });

      // Salvage reserves unscoped block of 458 microUsd, then settles for 210 microUsd (leaving 248 unallocated on the unscoped block)
      const salvaged = await tranche.withStep(
        {
          model: "gpt-5.2",
          estimatedInputTokens: 1_000,
          maxOutputTokens: 1_000,
          onLoopOrRunCap: "salvage-final-answer",
        },
        async (view) => {
          expect(view.isSalvageTurn).toBe(true);
          expect(view.approvedModel).toBe("gpt-5.2-mini");
          return { output: "salvage-210", inputTokens: 1_000, outputTokens: 100 };
        },
      );
      expect(salvaged.output).toBe("salvage-210");
      expect(history.reserves).toHaveLength(2);
      expect(history.reserves[1]?.estMicroUsd).toBe(458);
      expect(history.reserves[1]?.runId).toBeUndefined();

      // Subsequent small normal withStep (est = 100 <= 248 leftover on unscoped block, > 50 left on shared-root)
      // MUST NOT use the unscoped salvage block locally; it must hit /v1/reserve and fail with 429 RUN_BUDGET_EXCEEDED!
      await expect(
        tranche.withStep(
          { model: "gpt-5.2-mini", estMicroUsd: 100, maxOutputTokens: 100 },
          async () => ({ output: "must-not-bypass-withStep" }),
        ),
      ).rejects.toMatchObject({
        code: "RUN_BUDGET_EXCEEDED",
        status: 429,
      });
      expect(history.reserves).toHaveLength(3);
      expect(history.reserves[2]?.rootRunId).toBe("shared-root-isolation");

      // Subsequent small holdAction (est = 100 <= 248 leftover) MUST ALSO hit /v1/reserve and fail with 429 RUN_BUDGET_EXCEEDED!
      await expect(
        tranche.holdAction({ action: "paid.search", estMicroUsd: 100 }, async () => "must-not-bypass-action"),
      ).rejects.toMatchObject({
        code: "RUN_BUDGET_EXCEEDED",
        status: 429,
      });
      expect(history.reserves).toHaveLength(4);
      expect(history.reserves[3]?.rootRunId).toBe("shared-root-isolation");

      // Subsequent small asTransport() request (est = 100 <= 248 leftover) MUST ALSO hit /v1/reserve and fail with 429 RUN_BUDGET_EXCEEDED!
      const transportClient = new MeterHoldClient({ transport: tranche.asTransport() });
      await expect(
        transportClient.withCap(
          { tenantId: "acme", model: "gpt-5.2-mini", estMicroUsd: 100, maxOutputTokens: 100 },
          async () => ({ output: "must-not-bypass-transport" }),
        ),
      ).rejects.toMatchObject({
        code: "RUN_BUDGET_EXCEEDED",
        status: 429,
      });
      expect(history.reserves).toHaveLength(5);
      expect(history.reserves[4]?.rootRunId).toBe("shared-root-isolation");

      // close() reconciles the unscoped salvage block for exact 210 microUsd actuals
      const receipts = await tranche.close();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.actualMicroUsd).toBe(210);
      expect(history.settles).toHaveLength(1);
      expect(history.settles[0]?.actualMicroUsd).toBe(210);
      const summary = JSON.parse(String(history.settles[0]?.receiptSummary)) as TrancheSummaryV1;
      expect(summary).toEqual({
        kind: "meterhold.tranche.v1",
        stepsCompleted: 1,
        downgradedSteps: 1,
        salvaged: true,
        models: {
          "gpt-5.2-mini": { calls: 1, inputTokens: 1_000, outputTokens: 100, microUsd: 210 },
        },
      });
    });

    it("reserves at least 1 microUsd unscoped and reconciles actual spend when salvageEstMicroUsd === 0", async () => {
      // Sub-case A: shared rootRunId backend 429 RUN_BUDGET_EXCEEDED with maxOutputTokens: 0 and omitted estimatedInputTokens
      const { repo, client, history } = createRepoHarness();
      const sibling = await repo.reserve({
        tenantId: "acme",
        kind: "action",
        actionName: "sibling.work",
        estMicroUsd: 11_950,
        maxOutputTokens: 0,
        runId: "sibling-zero-est",
        runHardCapMicroUsd: 20_000,
        rootRunId: "shared-root-zero-est",
        maxRootRunMicroUsd: 12_000,
      });
      expect(sibling.ok).toBe(true);

      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "child-zero-est",
        runHardCapMicroUsd: 100_000,
        trancheMicroUsd: 50_000,
        maxUnflushedMicroUsd: 50_000,
        rootRunId: "shared-root-zero-est",
        maxRootRunMicroUsd: 12_000,
      });

      // Primary passes explicit estMicroUsd=25_000, maxOutputTokens=0, no estimatedInputTokens => salvageEstMicroUsd on gpt-5.2-mini is 0!
      const salvaged = await tranche.withStep(
        {
          model: "gpt-5.2",
          estMicroUsd: 25_000,
          maxOutputTokens: 0,
          onLoopOrRunCap: "salvage-final-answer",
        },
        async (view) => {
          expect(view.isSalvageTurn).toBe(true);
          expect(view.approvedModel).toBe("gpt-5.2-mini");
          return { output: "zero-est-salvaged", inputTokens: 1_000, outputTokens: 100 };
        },
      );
      expect(salvaged.output).toBe("zero-est-salvaged");
      // Must reserve 1 microUsd unscoped on /v1/reserve instead of skipping /v1/reserve!
      expect(history.reserves).toHaveLength(2);
      expect(history.reserves[1]?.estMicroUsd).toBe(1);
      expect(history.reserves[1]?.runId).toBeUndefined();
      expect(history.reserves[1]?.rootRunId).toBeUndefined();

      const receipts = await tranche.close();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.actualMicroUsd).toBe(210);
      expect(history.settles).toHaveLength(1);
      expect(history.settles[0]?.actualMicroUsd).toBe(210);
      const summary = JSON.parse(String(history.settles[0]?.receiptSummary)) as TrancheSummaryV1;
      expect(summary.salvaged).toBe(true);
      expect(summary.stepsCompleted).toBe(1);
      expect(summary.downgradedSteps).toBe(1);

      // Sub-case B: exhausted open scoped block (0 headroom left) + maxRefills: 0 must NOT bypass maxRefills when salvageEstMicroUsd === 0
      const capHarness = createRepoHarness();
      const capTranche = await capHarness.client.openTranche({
        tenantId: "acme",
        runId: "run-zero-est-maxrefills",
        runHardCapMicroUsd: 5_000,
        trancheMicroUsd: 5_000,
        maxUnflushedMicroUsd: 10_000,
        maxRefills: 0,
      });
      await capTranche.withStep(
        { model: "gpt-5.2-mini", estMicroUsd: 5_000, maxOutputTokens: 100 },
        async () => ({ output: "exhaust", actualMicroUsd: 5_000 }),
      );
      await expect(
        capTranche.withStep(
          {
            model: "gpt-5.2",
            estMicroUsd: 25_000,
            maxOutputTokens: 0,
            onLoopOrRunCap: "salvage-final-answer",
          },
          async () => ({ output: "must-not-bypass-maxrefills" }),
        ),
      ).rejects.toMatchObject({
        code: "RUN_BUDGET_EXCEEDED",
        status: 429,
      });
      await capTranche.close();
    });

    it("keeps sub-lease open and retryable when settlement throws UNKNOWN_MODEL", async () => {
      const { repo, client, history } = createRepoHarness();
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-settle-unknown-retryable",
        runHardCapMicroUsd: 10_000,
        trancheMicroUsd: 10_000,
        maxUnflushedMicroUsd: 10_000,
      });

      const transportClient = new MeterHoldClient({ transport: tranche.asTransport() });
      const reserved = await transportClient.reserve({
        tenantId: "acme",
        model: "unlisted-custom-v1",
        estMicroUsd: 8_000,
        maxOutputTokens: 100,
      });

      // Token-only settle on an unlisted model throws 400 UNKNOWN_MODEL without releasing the sub-lease.
      await expect(
        transportClient.settle({
          reservationId: reserved.reservationId,
          outcome: "COMPLETED",
          inputTokens: 100,
          outputTokens: 50,
        }),
      ).rejects.toMatchObject({
        code: "UNKNOWN_MODEL",
        status: 400,
      });

      // Sub-lease stays open: close() rejects TRANCHE_BUSY without settling the block!
      await expect(tranche.close()).rejects.toMatchObject({
        code: "TRANCHE_BUSY",
        status: 409,
        body: { error: "TRANCHE_BUSY", inFlightSteps: 1 },
      });
      expect(history.settles).toHaveLength(0);

      // Retrying settle with explicit actualMicroUsd succeeds and records spend on close().
      const subReceipt = await transportClient.settle({
        reservationId: reserved.reservationId,
        outcome: "COMPLETED",
        actualMicroUsd: 6_000,
      });
      expect(subReceipt.actualMicroUsd).toBe(6_000);

      const receipts = await tranche.close();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.actualMicroUsd).toBe(6_000);
      const summary = JSON.parse(String(history.settles[0]?.receiptSummary)) as TrancheSummaryV1;
      expect(summary.stepsCompleted).toBe(1);
      expect(repo.debugState().caps.get(capMapKey("acme", "2026-12"))?.spentMicroUsd).toBe(6_000);
    });

    it("rejects close() with 409 TRANCHE_BUSY while a step is in-flight, then settles real spend once the step finishes", async () => {
      const { repo, client, history } = createRepoHarness();
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-busy-close",
        runHardCapMicroUsd: 50_000,
        trancheMicroUsd: 50_000,
        maxUnflushedMicroUsd: 50_000,
      });

      let stepEntered!: () => void;
      const entered = new Promise<void>((resolve) => {
        stepEntered = resolve;
      });
      let releaseStep!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseStep = resolve;
      });

      const stepPromise = tranche.withStep(
        { model: "gpt-5.2", estMicroUsd: 10_000, maxOutputTokens: 200 },
        async () => {
          stepEntered();
          await gate;
          return { output: "real-work", actualMicroUsd: 7_500 };
        },
      );

      await entered;

      // Calling close() mid-flight MUST fail with 409 TRANCHE_BUSY without posting /v1/settle or marking closing.
      await expect(tranche.close()).rejects.toMatchObject({
        name: "MeterHoldDeniedError",
        code: "TRANCHE_BUSY",
        status: 409,
        body: {
          error: "TRANCHE_BUSY",
          tenantId: "acme",
          runId: "run-busy-close",
          inFlightSteps: 1,
        },
      });
      expect(history.settles).toHaveLength(0);

      // Once the in-flight step completes and settles locally, close() settles the real spend onto the backend.
      releaseStep();
      const stepResult = await stepPromise;
      expect(stepResult.output).toBe("real-work");

      const receipts = await tranche.close();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.actualMicroUsd).toBe(7_500);
      expect(history.settles).toHaveLength(1);
      expect(repo.debugState().caps.get(capMapKey("acme", "2026-12"))?.spentMicroUsd).toBe(7_500);

      // Settling an unknown sub-reservation after close() rejects with 409 TRANCHE_CLOSED.
      const transportClient = new MeterHoldClient({ transport: tranche.asTransport() });
      await expect(
        transportClient.settle({
          reservationId: "tranche_sub_999",
          outcome: "COMPLETED",
          actualMicroUsd: 100,
        }),
      ).rejects.toMatchObject({
        code: "TRANCHE_CLOSED",
        status: 409,
        body: { error: "TRANCHE_CLOSED", reservationId: "tranche_sub_999" },
      });
    });

    it("correlates transport salvage tickets by unique nonce so unrelated <=512-token calls cannot steal a queued salvage ticket", async () => {
      const { client, history } = createRepoHarness();
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-salvage-nonce",
        runHardCapMicroUsd: 200_000,
        trancheMicroUsd: 100_000,
      });

      const transport = tranche.asTransport();
      const transportClient = new MeterHoldClient({ transport });
      const fpRepeat = hashStep({ toolName: "search", canonicalArgs: { q: "loop" } });

      // Seed 2 identical fingerprints so the 3rd triggers LOOP_DETECTED.
      for (let i = 0; i < 2; i += 1) {
        await transportClient.withCap(
          {
            tenantId: "acme",
            model: "gpt-5.2",
            estimatedInputTokens: 200,
            maxOutputTokens: 1_000,
            stepFingerprint: fpRepeat,
          },
          async () => ({ output: `step-${i}`, inputTokens: 200, outputTokens: 50 }),
        );
      }

      // Queue a pending transport salvage ticket directly via transport.reserve (simulating openGovernedLease step 1).
      const denied = await transport.reserve({
        tenantId: "acme",
        model: "gpt-5.2",
        estimatedInputTokens: 200,
        maxOutputTokens: 1_000,
        stepFingerprint: fpRepeat,
        onLoopOrRunCap: "salvage-final-answer",
      } as ReserveBody);
      expect(denied.ok).toBe(false);
      if (denied.ok) throw new Error("expected LOOP_DETECTED denial");
      expect(denied.code).toBe("LOOP_DETECTED");
      expect(typeof denied.body.salvageIdempotencyKey).toBe("string");
      const salvageKey = String(denied.body.salvageIdempotencyKey);
      expect(salvageKey.startsWith("mh_salvage_")).toBe(true);
      expect(salvageKey.length).toBeLessThanOrEqual(128);

      // An unrelated call matching the old heuristic shape ({ model: "gpt-5.2-mini", maxOutputTokens: 256 }, no matching idempotencyKey)
      // MUST NOT steal the queued salvage ticket!
      const unrelated = await transportClient.withCap(
        {
          tenantId: "acme",
          model: "gpt-5.2-mini",
          estimatedInputTokens: 100,
          maxOutputTokens: 256,
        },
        async (view) => {
          expect(view.isSalvageTurn).toBe(false);
          expect(view.downgraded).toBe(false);
          expect(view.approvedModel).toBe("gpt-5.2-mini");
          return { output: "unrelated-ok", inputTokens: 100, outputTokens: 40 };
        },
      );
      expect(unrelated.output).toBe("unrelated-ok");

      // Now the real salvage retry carrying the exact salvageIdempotencyKey consumes the ticket cleanly!
      const salvageRes = await transport.reserve({
        tenantId: "acme",
        model: "gpt-5.2-mini",
        estimatedInputTokens: 200,
        maxOutputTokens: 512,
        idempotencyKey: salvageKey,
      });
      expect(salvageRes.ok).toBe(true);
      if (!salvageRes.ok) throw new Error("expected salvage reserve to succeed");
      expect(salvageRes.value.approvedModel).toBe("gpt-5.2-mini");
      expect(salvageRes.value.downgraded).toBe(true);

      const salvageSettle = await transport.settle({
        reservationId: salvageRes.value.reservationId,
        outcome: "COMPLETED",
        inputTokens: 200,
        outputTokens: 60,
      });
      expect(salvageSettle.ok).toBe(true);

      await tranche.close();
      const summary = JSON.parse(String(history.settles[0]?.receiptSummary)) as TrancheSummaryV1;
      expect(summary.salvaged).toBe(true);
      expect(summary.stepsCompleted).toBe(4);
      expect(summary.downgradedSteps).toBe(1);
    });

    it("never cancels a completed callback when settle(COMPLETED) fails in withStep or holdAction", async () => {
      // 1. withStep: fn() succeeds on unlisted model, settle(COMPLETED) throws UNKNOWN_MODEL => lease.cancel() MUST NOT run!
      const { client } = createRepoHarness();
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-no-cancel-after-fn",
        runHardCapMicroUsd: 50_000,
        trancheMicroUsd: 50_000,
      });

      let cancelCalls = 0;
      let capturedReservationId = "";
      await expect(
        tranche.withStep(
          { model: "unlisted-no-cancel-v1", estMicroUsd: 5_000, maxOutputTokens: 100 },
          async (view) => {
            capturedReservationId = view.reservationId;
            const origCancel = view.lease.cancel.bind(view.lease);
            view.lease.cancel = () => {
              cancelCalls += 1;
              return origCancel();
            };
            return { output: "completed-llm", inputTokens: 100, outputTokens: 50 };
          },
        ),
      ).rejects.toMatchObject({
        code: "UNKNOWN_MODEL",
        status: 400,
      });
      expect(cancelCalls).toBe(0);

      // Sub-lease is still open (was NOT cancelled to $0) so explicit retry with actualMicroUsd records real spend!
      await expect(tranche.close()).rejects.toMatchObject({ code: "TRANCHE_BUSY", status: 409 });
      const transportClient = new MeterHoldClient({ transport: tranche.asTransport() });
      await transportClient.settle({
        reservationId: capturedReservationId,
        outcome: "COMPLETED",
        actualMicroUsd: 4_200,
      });
      const receipts = await tranche.close();
      expect(receipts[0]?.actualMicroUsd).toBe(4_200);

      // 2. holdAction: fn() succeeds, opportunistic checkpoint settle fails with non-unavailable 400 => MUST NOT issue CANCELLED!
      const { repo } = createRepoHarness();
      const actionSettles: Record<string, unknown>[] = [];
      let failFirstSettle = true;
      const customClient = new MeterHoldClient({
        transport: {
          async reserve(body) {
            const res = await repo.reserve(body);
            if (!res.ok) return { ok: false, code: res.error, status: res.httpStatus, body: res.body };
            return {
              ok: true,
              value: {
                reservationId: res.reservationId,
                tenantId: res.tenantId,
                period: res.period,
                requestedModel: res.requestedModel,
                approvedModel: res.approvedModel,
                estMicroUsd: res.estMicroUsd,
                downgraded: res.downgraded,
                ...(res.tenantStatus === undefined ? {} : { tenantStatus: res.tenantStatus }),
                expiresAt: res.expiresAt,
                idempotent: res.idempotent,
              },
            };
          },
          async settle(body) {
            actionSettles.push(structuredClone(body));
            if (failFirstSettle) {
              failFirstSettle = false;
              return { ok: false, code: "VALIDATION_ERROR", status: 400, body: { error: "VALIDATION_ERROR" } };
            }
            const res = await repo.settle(body);
            if (!res.ok) return { ok: false, code: res.error, status: res.httpStatus, body: res.body };
            return { ok: true, value: res.receipt };
          },
        },
      });
      const actionTranche = await customClient.openTranche({
        tenantId: "acme",
        runId: "run-action-no-cancel",
        runHardCapMicroUsd: 50_000,
        trancheMicroUsd: 20_000,
        maxUnflushedMicroUsd: 5_000,
      });
      await expect(
        actionTranche.holdAction({ action: "exa.search", estMicroUsd: 8_000, actualMicroUsd: 7_000 }, async () => "paid"),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR", status: 400 });
      // Only the COMPLETED checkpoint settle was attempted — NEVER a CANCELLED settle!
      expect(actionSettles).toHaveLength(1);
      expect(actionSettles[0]?.outcome).toBe("COMPLETED");
      const actionReceipts = await actionTranche.close();
      expect(actionReceipts[0]?.actualMicroUsd).toBe(7_000);
    });

    it("charges reserved estMicroUsd when a completed LLM step omits all usage fields, while explicit zero tokens or actualMicroUsd bills 0", async () => {
      const { client, history } = createRepoHarness();
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-omitted-usage",
        runHardCapMicroUsd: 100_000,
        trancheMicroUsd: 100_000,
      });

      // Step 1: omitted usage => charges reserved estMicroUsd (5_000)
      const omitted = await tranche.withStep(
        { model: "gpt-5.2", estMicroUsd: 5_000, maxOutputTokens: 200 },
        async () => ({ output: "ok" }),
      );
      expect(omitted.output).toBe("ok");
      expect(omitted.receipt.actualMicroUsd).toBe(5_000);

      // Step 2: explicit zero tokens => bills 0
      const zeroTokens = await tranche.withStep(
        { model: "gpt-5.2", estMicroUsd: 5_000, maxOutputTokens: 200 },
        async () => ({ output: "ok", inputTokens: 0, outputTokens: 0 }),
      );
      expect(zeroTokens.receipt.actualMicroUsd).toBe(0);

      // Step 3: explicit actualMicroUsd: 0 => bills 0
      const zeroActual = await tranche.withStep(
        { model: "gpt-5.2", estMicroUsd: 5_000, maxOutputTokens: 200 },
        async () => ({ output: "ok", actualMicroUsd: 0 }),
      );
      expect(zeroActual.receipt.actualMicroUsd).toBe(0);

      const receipts = await tranche.close();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.actualMicroUsd).toBe(5_000);
      const summary = JSON.parse(String(history.settles[0]?.receiptSummary)) as TrancheSummaryV1;
      expect(summary.stepsCompleted).toBe(3);
      expect(summary.models["gpt-5.2"]?.microUsd).toBe(5_000);
    });

    it("preserves completed step outputs when opportunistic mid-run checkpoints hit transient MeterHoldUnavailableError while keeping explicit checkpoint() and close() strict", async () => {
      let nowMs = Date.parse("2026-12-22T00:00:00.000Z");
      // Fail settle attempts 1 (opportunistic >=50% burn flush), 2 (opportunistic >=60% age flush), and 3 (explicit checkpoint())
      const { repo } = createRepoHarness({ now: () => new Date(nowMs) });
      const history: TransportHistory = { reserves: [], settles: [] };
      let settleAttempt = 0;
      const failAttempts = new Set([1, 2, 3]);

      const transport: MeterHoldTransport = {
        async reserve(body) {
          history.reserves.push(structuredClone(body));
          const result = await repo.reserve(body);
          if (!result.ok) {
            return { ok: false, code: result.error, status: result.httpStatus, body: result.body };
          }
          return {
            ok: true,
            value: {
              reservationId: result.reservationId,
              tenantId: result.tenantId,
              period: result.period,
              requestedModel: result.requestedModel,
              approvedModel: result.approvedModel,
              estMicroUsd: result.estMicroUsd,
              downgraded: result.downgraded,
              ...(result.tenantStatus === undefined ? {} : { tenantStatus: result.tenantStatus }),
              expiresAt: result.expiresAt,
              idempotent: result.idempotent,
            },
          };
        },
        async settle(body) {
          settleAttempt += 1;
          history.settles.push(structuredClone(body));
          if (failAttempts.has(settleAttempt)) {
            return {
              ok: false,
              code: "UNAVAILABLE",
              status: 503,
              body: { error: "UNAVAILABLE", transient: true },
            };
          }
          const result = await repo.settle(body);
          if (!result.ok) {
            return { ok: false, code: result.error, status: result.httpStatus, body: result.body };
          }
          return { ok: true, value: result.receipt };
        },
      };

      const client = new MeterHoldClient({ transport });
      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "run-opportunistic-503",
        runHardCapMicroUsd: 100_000,
        trancheMicroUsd: 40_000,
        maxUnflushedMicroUsd: 20_000,
        leaseTtlSeconds: 100,
        clock: () => nowMs,
      });

      // Step 1 burns 25_000 >= 20_000 maxUnflushedMicroUsd -> triggers opportunistic flush (settleAttempt 1 -> 503).
      // Must NOT discard completed LLM output!
      const s1 = await tranche.withStep(
        { model: "gpt-5.2-mini", estMicroUsd: 25_000, maxOutputTokens: 100 },
        async () => ({ output: "step-1-preserved", actualMicroUsd: 25_000 }),
      );
      expect(s1.output).toBe("step-1-preserved");
      expect(settleAttempt).toBe(1);

      // Advance clock past 60% of 100s TTL (61s) so Step 2 pre-step age check triggers opportunistic flush (settleAttempt 2 -> 503)
      // AND Step 2 post-step settle triggers explicit check if still failing? Note: settleAttempt 3 is reserved for explicit checkpoint(),
      // so add attempt 3 to fail post-step of Step 2 and attempt 4 to fail explicit checkpoint()!
      failAttempts.add(4);
      nowMs += 61_000;
      const s2 = await tranche.withStep(
        { model: "gpt-5.2-mini", estMicroUsd: 5_000, maxOutputTokens: 100 },
        async () => ({ output: "step-2-preserved", actualMicroUsd: 5_000 }),
      );
      expect(s2.output).toBe("step-2-preserved");
      expect(settleAttempt).toBe(3);

      // Explicit checkpoint() MUST remain strict and propagate MeterHoldUnavailableError (settleAttempt 4 -> 503)
      await expect(tranche.checkpoint()).rejects.toBeInstanceOf(MeterHoldUnavailableError);
      expect(settleAttempt).toBe(4);

      // Retry explicit close() when service recovers (settleAttempt 5 -> 200 OK) reconciles full 30_000 spend!
      const receipts = await tranche.close();
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.actualMicroUsd).toBe(30_000);
    });

    it("validates rootRunId and maxRootRunMicroUsd invariants and Math.ceils fractional micro-USD config caps", async () => {
      const { client, history } = createRepoHarness();

      for (const badConfig of [
        { tenantId: "acme", runId: "r1", runHardCapMicroUsd: 50_000, rootRunId: "", maxRootRunMicroUsd: 100_000 },
        { tenantId: "acme", runId: "r1", runHardCapMicroUsd: 50_000, rootRunId: "root-1", maxRootRunMicroUsd: 0 },
        { tenantId: "acme", runId: "r1", runHardCapMicroUsd: 50_000, rootRunId: "root-1", maxRootRunMicroUsd: -10 },
        { tenantId: "acme", runId: "r1", runHardCapMicroUsd: 50_000, rootRunId: "root-1", maxRootRunMicroUsd: Number.NaN },
        {
          tenantId: "acme",
          runId: "r1",
          runHardCapMicroUsd: 50_000,
          rootRunId: "root-1",
          maxRootRunMicroUsd: Number.POSITIVE_INFINITY,
        },
      ]) {
        await expect(client.openTranche(badConfig)).rejects.toMatchObject({
          code: "VALIDATION_ERROR",
          status: 400,
        });
      }

      const tranche = await client.openTranche({
        tenantId: "acme",
        runId: "r-fractional",
        runHardCapMicroUsd: 10_000.2,
        trancheMicroUsd: 5_000.1,
        maxUnflushedMicroUsd: 2_500.4,
        rootRunId: "root-fractional",
        maxRootRunMicroUsd: 15_000.6,
      });
      await tranche.holdAction({ action: "exa.search", estMicroUsd: 1_000 }, async () => "ok");
      expect(history.reserves).toHaveLength(1);
      expect(history.reserves[0]?.estMicroUsd).toBe(5_001);
      expect(history.reserves[0]?.runHardCapMicroUsd).toBe(10_001);
      expect(history.reserves[0]?.maxRootRunMicroUsd).toBe(15_001);
      await tranche.close();
    });

    it("lookupSdkRate matches Bedrock versioned and dated snapshot model IDs and respects custom overrides", () => {
      const expectedModels = [
        "gpt-4o",
        "gpt-4o-mini",
        "gpt-4.1",
        "gpt-4.1-mini",
        "o3-mini",
        "o4-mini",
        "claude-3-7-sonnet",
        "anthropic.claude-3-7-sonnet",
        "gemini-2.5-pro",
        "gemini-2.5-flash",
        "gpt-4o-2024-11-20",
        "gpt-4.1-2025-04-14",
        "claude-sonnet-4-5-20250929",
        "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
        "eu.anthropic.claude-3-7-sonnet-20250219-v1:0",
        "us.amazon.nova-pro-v1:0",
      ];
      for (const model of expectedModels) {
        expect(lookupSdkRate(DEFAULT_RATE_CARD, model), `expected SDK rate entry for ${model}`).toBeDefined();
      }

      expect(lookupSdkRate(DEFAULT_RATE_CARD, "gpt-4o-2024-11-20")).toBe(DEFAULT_RATE_CARD["gpt-4o"]);
      expect(lookupSdkRate(DEFAULT_RATE_CARD, "gpt-4.1-2025-04-14")).toBe(DEFAULT_RATE_CARD["gpt-4.1"]);
      expect(lookupSdkRate(DEFAULT_RATE_CARD, "claude-sonnet-4-5-20250929")).toBe(
        DEFAULT_RATE_CARD["claude-sonnet-4-5"],
      );
      expect(lookupSdkRate(DEFAULT_RATE_CARD, "us.anthropic.claude-sonnet-4-5-20250929-v1:0")).toBe(
        DEFAULT_RATE_CARD["anthropic.claude-sonnet-4-5"],
      );
      expect(lookupSdkRate(DEFAULT_RATE_CARD, "eu.anthropic.claude-3-7-sonnet-20250219-v1:0")).toBe(
        DEFAULT_RATE_CARD["anthropic.claude-3-7-sonnet"],
      );
      expect(lookupSdkRate(DEFAULT_RATE_CARD, "us.amazon.nova-pro-v1:0")).toBe(
        DEFAULT_RATE_CARD["amazon.nova-pro"],
      );

      const baseSonnet = DEFAULT_RATE_CARD["claude-sonnet-4-5"]!;
      const customDated = { ...baseSonnet, inputMicroUsdPer1M: 9_999_999 };
      const customVersioned = { ...baseSonnet, inputMicroUsdPer1M: 7_777_777 };
      const merged = mergeSdkRateCards({
        "claude-sonnet-4-5-20250929": customDated,
        "anthropic.claude-sonnet-4-5-20250929-v1:0": customVersioned,
      });
      expect(lookupSdkRate(merged, "claude-sonnet-4-5-20250929")).toEqual(customDated);
      expect(lookupSdkRate(merged, "us.anthropic.claude-sonnet-4-5-20250929-v1:0")).toEqual(
        customVersioned,
      );
      expect(lookupSdkRate(merged, "eu.anthropic.claude-sonnet-4-5-20250929-v2:0")).toEqual(
        DEFAULT_RATE_CARD["anthropic.claude-sonnet-4-5"],
      );
      expect(lookupSdkRate(merged, "us.unknown.model-20260101-v1:0")).toBeUndefined();
      expect(lookupSdkRate(merged, "constructor")).toBeUndefined();
      expect(lookupSdkRate(merged, "__proto__")).toBeUndefined();
      expect(lookupSdkRate(merged, "prototype")).toBeUndefined();
      expect(lookupSdkRate(merged, "us.constructor-20260101-v1:0")).toBeUndefined();
    });

    it("mirrors server shadowMode: true locally — does not throw LOOP_DETECTED, RUN_BUDGET_EXCEEDED, or maxRefills, does not downgrade THROTTLED models, and records shadowWouldDenySteps/shadowWouldDowngradeSteps in tranche receiptSummary", async () => {
      const { repo, client, history } = createRepoHarness({
        enforcementMode: "shadow",
        defaultHardCapMicroUsd: 50_000,
      });
      // Seed tenant as THROTTLED under global shadow mode to prove THROTTLED model tier-down is also observed-only
      repo.debugState().caps.set(capMapKey("pilot", "2026-12"), {
        tenantId: "pilot",
        period: "2026-12",
        hardCapMicroUsd: 50_000,
        spentMicroUsd: 0,
        reservedMicroUsd: 0,
        headroomMicroUsd: 50_000,
        status: "THROTTLED",
        softWarnPct: 80,
        updatedAt: "2026-12-22T00:00:00.000Z",
      });

      const tranche = await client.openTranche({
        tenantId: "pilot",
        runId: "run-shadow-parity",
        runHardCapMicroUsd: 20_000,
        trancheMicroUsd: 10_000,
        maxUnflushedMicroUsd: 100_000,
        maxRefills: 1,
      });

      const fp = hashStep({ toolName: "crm.search", canonicalArgs: { q: "acme" } });

      // Steps 1 & 2: THROTTLED tenant with fallback gpt-5.2-mini available -> under shadow mode, MUST NOT downgrade!
      for (let i = 1; i <= 2; i += 1) {
        const step = await tranche.withStep(
          {
            model: "gpt-5.2",
            estMicroUsd: 8_000,
            maxOutputTokens: 200,
            stepFingerprint: fp,
            onLoopOrRunCap: "salvage-final-answer",
          },
          async (view) => {
            expect(view.approvedModel).toBe("gpt-5.2");
            expect(view.downgraded).toBe(false);
            expect(view.isSalvageTurn).toBe(false);
            expect(view.disableTools).toBe(false);
            return { output: `ok-${i}`, actualMicroUsd: 8_000 };
          },
        );
        expect(step.output).toBe(`ok-${i}`);
      }

      // Step 3: 3rd identical fingerprint AND total spend (24_000 > 20_000 runHardCapMicroUsd) AND refill #2 (> maxRefills=1)
      // Under shadow mode, MUST NOT throw LOOP_DETECTED or RUN_BUDGET_EXCEEDED or rewrite into salvage!
      const step3 = await tranche.withStep(
        {
          model: "gpt-5.2",
          estMicroUsd: 12_000,
          maxOutputTokens: 200,
          stepFingerprint: fp,
          onLoopOrRunCap: "salvage-final-answer",
        },
        async (view) => {
          expect(view.approvedModel).toBe("gpt-5.2");
          expect(view.downgraded).toBe(false);
          expect(view.isSalvageTurn).toBe(false);
          return { output: "ok-3", actualMicroUsd: 12_000 };
        },
      );
      expect(step3.output).toBe("ok-3");

      // Step 4: distinct fingerprint past runHardCapMicroUsd & maxRefills -> would deny on run cap, still admitted!
      const step4 = await tranche.holdAction(
        {
          action: "exa.search",
          estMicroUsd: 15_000,
          actualMicroUsd: 10_000,
        },
        async () => "action-ok",
      );
      expect(step4.value).toBe("action-ok");

      const receipts = await tranche.close();
      const totalSettled = receipts.reduce((sum, r) => sum + r.actualMicroUsd, 0);
      expect(totalSettled).toBe(38_000);

      const finalSettle = history.settles[history.settles.length - 1];
      const rawSummary = String(finalSettle?.receiptSummary ?? "");
      expect(new TextEncoder().encode(rawSummary).byteLength).toBeLessThanOrEqual(1_024);
      const summary = JSON.parse(rawSummary) as TrancheSummaryV1;
      expect(summary).toMatchObject({
        kind: "meterhold.tranche.v1",
        stepsCompleted: 4,
        downgradedSteps: 0,
        salvaged: false,
        shadowMode: true,
        shadowWouldDowngradeSteps: 2,
        shadowWouldDenySteps: 2,
      });
    });
  });
});
