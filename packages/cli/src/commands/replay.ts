import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  CostCategorySchema,
  DEFAULT_RATE_CARD,
  STEP_FINGERPRINT_PATTERN,
  applyReserve,
  applySettle,
  capMapKey,
  createMemoryDb,
  epochSeconds,
  estimateMicroUsd,
  lookupRate,
  periodOf,
  runMapKey,
  scaleLongContext,
  sha256Hex,
  totalContextInputTokens,
  type CostCategory,
  type EngineConfig,
  type MemoryDb,
  type RateCard,
  type ReserveRequest,
  type TenantCapSeed,
  type TokenCounts,
} from "@meterhold/core";

const MAX_JSON_ARRAY_BYTES = 64 * 1024 * 1024;
const RUN_PRUNE_INTERVAL = 10_000;
const DEFAULT_UNIT_REVENUE_USD = 99;
const DEFAULT_CAP_USD = 99;
const DEFAULT_SOFT_WARN_PCT = 80;
const UNKNOWN_SKU_DOWNGRADE_RATIO = 0.25;
const UNBOUNDED_RUN_CAP_MICRO_USD = 1_000_000_000_000;

export interface ReplayReport {
  totalRecords: number;
  skippedLines: number;
  outOfOrderTimestamps: number;
  unmappedSpendRecords: number;
  loopObservability: "observed" | "not_observable";
  config: {
    unitRevenueMicroUsd: number;
    capMicroUsd: number;
    softWarnPct: number;
    fallbackModel: string | null;
  };
  baseline: {
    totalMicroUsd: number;
    cogsMicroUsd: number;
    rndMicroUsd: number;
    evalMicroUsd: number;
    unclassifiedMicroUsd: number;
    activeTenantMonths: number;
    negativeMarginTenantMonths: number;
    grossMarginPct: number | null;
  };
  projected: {
    protectedCogsMicroUsd: number;
    recoverableMarginMicroUsd: number;
    grossMarginPct: number | null;
    downgradedCalls: number;
    salvagedLoops: number;
    suppressedRetryCalls: number;
    monthlyCapDenials: number;
  };
  longContextCliffs: {
    calls: number;
    baselineMicroUsd: number;
  };
  loops: {
    observability: "observed" | "not_observable";
    clustersDetected: number;
  };
  topNegativeMarginTenantMonths: Array<{
    tenantId: string;
    period: string;
    revenueMicroUsd: number;
    baselineCogsMicroUsd: number;
    projectedCogsMicroUsd: number;
    baselineMarginPct: number | null;
    projectedMarginPct: number | null;
  }>;
  disclaimer: string;
}

export interface ReplayOptions {
  file: string;
  unitRevenueUsd?: number;
  seatUsd?: number;
  revenueMapPath?: string;
  revenueMap?: string;
  capUsd?: number;
  fallbackModel?: string;
  fallback?: string;
  softWarnPct?: number;
  json?: boolean;
  rateCard?: RateCard;
}

export interface ReplayResult {
  exitCode: number;
  text: string;
  report?: ReplayReport;
  internalDbSizes?: { reservations: number; ledger: number; runs: number };
}

interface NormalizedRecord {
  timestamp: Date;
  tenantId: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  explicitMicroUsd?: number;
  hasTokens: boolean;
  runId?: string;
  runHardCapMicroUsd?: number;
  stepFingerprint?: string;
  costCategory?: CostCategory;
}

interface TenantMonthStats {
  tenantId: string;
  period: string;
  baselineCogsMicroUsd: number;
  projectedCogsMicroUsd: number;
}

const REPLAY_DISCLAIMER =
  "Counterfactual projection modeled from configured rate-card pricing, soft-warn tier-down thresholds, and 3-turn loop salvage assumptions; excludes internal R_AND_D and EVAL spend from customer gross margin. Actual provider billing may vary.";

export async function replay(options: ReplayOptions): Promise<ReplayResult> {
  const rateCard = options.rateCard ?? DEFAULT_RATE_CARD;
  const validated = validateOptions(options, rateCard);
  if (!validated.ok) {
    return { exitCode: 1, text: validated.error };
  }

  let revenueOverrides = new Map<string, number>();
  if (validated.revenueMapFile) {
    const loaded = await loadRevenueMap(validated.revenueMapFile);
    if (!loaded.ok) return { exitCode: 1, text: loaded.error };
    revenueOverrides = loaded.map;
  }

  let fileSize = 0;
  try {
    const st = await stat(options.file);
    if (!st.isFile()) return { exitCode: 1, text: `Replay input is not a file: ${options.file}\n` };
    fileSize = st.size;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, text: `Failed to read replay file ${options.file}: ${msg}\n` };
  }

  const ext = path.extname(options.file).toLowerCase();
  if (ext === ".json" && fileSize > MAX_JSON_ARRAY_BYTES) {
    return {
      exitCode: 1,
      text: `JSON array replay file exceeds 64 MB limit (${fileSize} bytes); stream .jsonl or .csv instead\n`,
    };
  }

  const state = createSimulationState({
    unitRevenueMicroUsd: validated.unitRevenueMicroUsd,
    capMicroUsd: validated.capMicroUsd,
    softWarnPct: validated.softWarnPct,
    fallbackModel: validated.fallbackModel,
    rateCard,
  });

  try {
    if (ext === ".csv") {
      await streamCsvFile(options.file, rateCard, (record) => processRecord(state, record), () => {
        state.skippedLines += 1;
      });
    } else if (ext === ".json") {
      const ok = await processJsonArrayFile(
        options.file,
        rateCard,
        (record) => processRecord(state, record),
        () => {
          state.skippedLines += 1;
        },
      );
      if (!ok.ok) return { exitCode: 1, text: ok.error };
    } else {
      await streamJsonlFile(options.file, rateCard, (record) => processRecord(state, record), () => {
        state.skippedLines += 1;
      });
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, text: `Replay failed: ${msg}\n` };
  }

  if (state.maxSimulatedEpoch > 0) {
    pruneExpiredRuns(state.db, state.salvagedRuns, state.maxSimulatedEpoch);
  }

  const report = buildReport(state, revenueOverrides);
  const text = options.json ? JSON.stringify(report, null, 2) : formatReplayReport(report);

  return {
    exitCode: 0,
    text,
    report,
    internalDbSizes: {
      reservations: state.db.reservations.size,
      ledger: state.db.ledger.length,
      runs: state.db.runs.size,
    },
  };
}

interface ValidatedConfig {
  ok: true;
  unitRevenueMicroUsd: number;
  capMicroUsd: number;
  softWarnPct: number;
  fallbackModel: string | null;
  revenueMapFile?: string;
}

function validateOptions(
  options: ReplayOptions,
  rateCard: RateCard,
): ValidatedConfig | { ok: false; error: string } {
  if (options.unitRevenueUsd !== undefined && options.seatUsd !== undefined) {
    if (!Number.isFinite(options.unitRevenueUsd) || !Number.isFinite(options.seatUsd)) {
      return { ok: false, error: "--unit-revenue-usd and --seat-usd must be finite numbers\n" };
    }
    if (
      Math.round(options.unitRevenueUsd * 1_000_000) !== Math.round(options.seatUsd * 1_000_000)
    ) {
      return {
        ok: false,
        error: "Conflicting --unit-revenue-usd and --seat-usd values; pass only one\n",
      };
    }
  }

  const unitRevenueUsd = options.unitRevenueUsd ?? options.seatUsd ?? DEFAULT_UNIT_REVENUE_USD;
  if (!Number.isFinite(unitRevenueUsd) || unitRevenueUsd < 0) {
    return { ok: false, error: "--unit-revenue-usd must be a finite non-negative number\n" };
  }

  const capUsd = options.capUsd ?? DEFAULT_CAP_USD;
  if (!Number.isFinite(capUsd) || capUsd <= 0) {
    return { ok: false, error: "--cap-usd must be a positive finite number\n" };
  }
  const capMicroUsd = Math.round(capUsd * 1_000_000);
  if (capMicroUsd <= 0) {
    return { ok: false, error: "--cap-usd must be at least 0.000001 USD\n" };
  }

  const softWarnPct = options.softWarnPct ?? DEFAULT_SOFT_WARN_PCT;
  if (!Number.isFinite(softWarnPct) || softWarnPct < 1 || softWarnPct > 99) {
    return { ok: false, error: "--soft-warn-pct must be between 1 and 99\n" };
  }

  const rawFallback = options.fallbackModel ?? options.fallback;
  if (rawFallback !== undefined && rawFallback.trim().length === 0) {
    return { ok: false, error: "--fallback must be a non-empty model identifier\n" };
  }
  const fallbackModel =
    rawFallback !== undefined ? normalizeModelId(rawFallback.trim(), rateCard) : null;
  if (fallbackModel !== null && lookupRate(rateCard, fallbackModel) === undefined) {
    return {
      ok: false,
      error: `Unknown --fallback model "${fallbackModel}"; must match a configured rate-card SKU\n`,
    };
  }

  const revenueMapFile = options.revenueMapPath ?? options.revenueMap;
  return {
    ok: true,
    unitRevenueMicroUsd: Math.round(unitRevenueUsd * 1_000_000),
    capMicroUsd,
    softWarnPct: Math.round(softWarnPct),
    fallbackModel,
    ...(revenueMapFile ? { revenueMapFile } : {}),
  };
}

interface SimulationState {
  db: MemoryDb;
  tenantCaps: Record<string, TenantCapSeed>;
  engineConfig: EngineConfig;
  unitRevenueMicroUsd: number;
  capMicroUsd: number;
  softWarnPct: number;
  fallbackModel: string | null;
  rateCard: RateCard;
  totalRecords: number;
  skippedLines: number;
  outOfOrderTimestamps: number;
  unmappedSpendRecords: number;
  hasObservedRunId: boolean;
  maxPeriodSeen: string;
  maxSimulatedEpoch: number;
  baselineTotalMicroUsd: number;
  baselineCogsMicroUsd: number;
  baselineRndMicroUsd: number;
  baselineEvalMicroUsd: number;
  baselineUnclassifiedMicroUsd: number;
  downgradedCalls: number;
  salvagedLoops: number;
  suppressedRetryCalls: number;
  monthlyCapDenials: number;
  clustersDetected: number;
  cliffCalls: number;
  cliffBaselineMicroUsd: number;
  tenantMonths: Map<string, TenantMonthStats>;
  salvagedRuns: Map<string, number>;
}

function createSimulationState(params: {
  unitRevenueMicroUsd: number;
  capMicroUsd: number;
  softWarnPct: number;
  fallbackModel: string | null;
  rateCard: RateCard;
}): SimulationState {
  let reservationSeq = 0;
  const tenantCaps: Record<string, TenantCapSeed> = Object.create(null) as Record<
    string,
    TenantCapSeed
  >;
  const engineConfig: EngineConfig = {
    defaultHardCapMicroUsd: params.capMicroUsd,
    tenantCaps,
    rateCard: params.rateCard,
    breachAlertCooldownSeconds: 300,
    softWarnPct: params.softWarnPct,
    now: new Date(0),
    newReservationId: () => {
      reservationSeq += 1;
      return `res_replay_${reservationSeq}`;
    },
  };

  return {
    db: createMemoryDb(),
    tenantCaps,
    engineConfig,
    unitRevenueMicroUsd: params.unitRevenueMicroUsd,
    capMicroUsd: params.capMicroUsd,
    softWarnPct: params.softWarnPct,
    fallbackModel: params.fallbackModel,
    rateCard: params.rateCard,
    totalRecords: 0,
    skippedLines: 0,
    outOfOrderTimestamps: 0,
    unmappedSpendRecords: 0,
    hasObservedRunId: false,
    maxPeriodSeen: "",
    maxSimulatedEpoch: 0,
    baselineTotalMicroUsd: 0,
    baselineCogsMicroUsd: 0,
    baselineRndMicroUsd: 0,
    baselineEvalMicroUsd: 0,
    baselineUnclassifiedMicroUsd: 0,
    downgradedCalls: 0,
    salvagedLoops: 0,
    suppressedRetryCalls: 0,
    monthlyCapDenials: 0,
    clustersDetected: 0,
    cliffCalls: 0,
    cliffBaselineMicroUsd: 0,
    tenantMonths: new Map(),
    salvagedRuns: new Map(),
  };
}

function processRecord(state: SimulationState, record: NormalizedRecord): void {
  state.totalRecords += 1;
  state.engineConfig.now = record.timestamp;

  const nowEpoch = epochSeconds(record.timestamp);
  if (nowEpoch > state.maxSimulatedEpoch) {
    state.maxSimulatedEpoch = nowEpoch;
  }

  const period = periodOf(record.timestamp);
  if (state.maxPeriodSeen !== "" && period < state.maxPeriodSeen) {
    state.outOfOrderTimestamps += 1;
  }
  if (period > state.maxPeriodSeen) {
    state.maxPeriodSeen = period;
  }

  if (record.runId !== undefined) {
    state.hasObservedRunId = true;
  }

  if (state.fallbackModel !== null && !Object.hasOwn(state.tenantCaps, record.tenantId)) {
    state.tenantCaps[record.tenantId] = {
      hardCapMicroUsd: state.capMicroUsd,
      fallbackModel: state.fallbackModel,
    };
  }

  const entry = lookupRate(state.rateCard, record.model);
  const tokens: TokenCounts = {
    input: record.inputTokens,
    output: record.outputTokens,
    cacheRead: record.cacheReadTokens,
    cacheWrite: record.cacheWriteTokens,
    reasoning: record.reasoningTokens,
  };
  const totalContext = totalContextInputTokens(tokens);

  let baselineMicroUsd = 0;
  let isUnknownSpendSku = false;
  if (entry !== undefined) {
    if (record.hasTokens || record.explicitMicroUsd === undefined) {
      baselineMicroUsd = estimateMicroUsd(tokens, scaleLongContext(entry, totalContext));
    } else {
      baselineMicroUsd = record.explicitMicroUsd;
    }
    if (
      entry.longContextThresholdTokens !== undefined &&
      totalContext > entry.longContextThresholdTokens
    ) {
      state.cliffCalls += 1;
      state.cliffBaselineMicroUsd += baselineMicroUsd;
    }
  } else {
    isUnknownSpendSku = true;
    state.unmappedSpendRecords += 1;
    baselineMicroUsd = record.explicitMicroUsd ?? 0;
  }

  state.baselineTotalMicroUsd += baselineMicroUsd;
  const isCustomerFacingCogs = record.costCategory === "COGS" || record.costCategory === undefined;
  switch (record.costCategory) {
    case "COGS":
      state.baselineCogsMicroUsd += baselineMicroUsd;
      break;
    case "R_AND_D":
      state.baselineRndMicroUsd += baselineMicroUsd;
      break;
    case "EVAL":
      state.baselineEvalMicroUsd += baselineMicroUsd;
      break;
    default:
      state.baselineUnclassifiedMicroUsd += baselineMicroUsd;
      break;
  }

  const tmKey = capMapKey(record.tenantId, period);
  let tm = state.tenantMonths.get(tmKey);
  if (!tm) {
    tm = {
      tenantId: record.tenantId,
      period,
      baselineCogsMicroUsd: 0,
      projectedCogsMicroUsd: 0,
    };
    state.tenantMonths.set(tmKey, tm);
  }
  if (isCustomerFacingCogs) {
    tm.baselineCogsMicroUsd += baselineMicroUsd;
  }

  // If this run already tripped a loop and completed single-shot salvage, suppress remaining retry turns
  if (record.runId !== undefined) {
    const rKey = runMapKey(record.tenantId, record.runId);
    const salvageExpiry = state.salvagedRuns.get(rKey);
    if (salvageExpiry !== undefined && salvageExpiry > nowEpoch) {
      state.suppressedRetryCalls += 1;
      maybePruneRuns(state, nowEpoch);
      return;
    }
  }

  const settledMicroUsd =
    isUnknownSpendSku || (!record.hasTokens && record.explicitMicroUsd !== undefined)
      ? simulateSpendOnlyActionHold(state, record, period, nowEpoch, baselineMicroUsd)
      : simulateKnownLlmHold(state, record, period, nowEpoch);

  if (isCustomerFacingCogs && settledMicroUsd > 0) {
    tm.projectedCogsMicroUsd += settledMicroUsd;
  }

  maybePruneRuns(state, nowEpoch);
}

function simulateKnownLlmHold(
  state: SimulationState,
  record: NormalizedRecord,
  period: string,
  nowEpoch: number,
): number {
  const runCap = record.runHardCapMicroUsd ?? Math.max(state.capMicroUsd, UNBOUNDED_RUN_CAP_MICRO_USD);
  const reserveReq: ReserveRequest = {
    tenantId: record.tenantId,
    model: record.model,
    maxOutputTokens: record.outputTokens,
    estimatedInputTokens: record.inputTokens,
    cacheReadTokens: record.cacheReadTokens,
    cacheWriteTokens: record.cacheWriteTokens,
    reasoningTokens: record.reasoningTokens,
    maxIdenticalStepRepeats: 3,
    ...(record.runId === undefined ? {} : { runId: record.runId, runHardCapMicroUsd: runCap }),
    ...(record.runId !== undefined && record.stepFingerprint !== undefined
      ? { stepFingerprint: record.stepFingerprint }
      : {}),
    ...(record.costCategory === undefined ? {} : { costCategory: record.costCategory }),
  };

  const reserved = applyReserve(state.db, reserveReq, state.engineConfig);
  if (reserved.ok) {
    if (reserved.downgraded) {
      state.downgradedCalls += 1;
    }
    if (reserved.events.some((ev) => ev.detailType === "BudgetThresholdReached")) {
      markTenantMonthThrottled(state.db, record.tenantId, period);
    }
    const settled = applySettle(
      state.db,
      {
        reservationId: reserved.reservationId,
        inputTokens: record.inputTokens,
        outputTokens: record.outputTokens,
        cacheReadTokens: record.cacheReadTokens,
        cacheWriteTokens: record.cacheWriteTokens,
        reasoningTokens: record.reasoningTokens,
        outcome: "COMPLETED",
      },
      state.engineConfig,
    );
    evictSettled(state.db, reserved.reservationId);
    return settled.ok ? settled.receipt.actualMicroUsd : 0;
  }

  if (reserved.error === "LOOP_DETECTED" && record.runId !== undefined) {
    return handleLoopSalvage(state, record, period, nowEpoch, reserved.body.suggestedRescueModel);
  }

  if (reserved.error === "BUDGET_EXCEEDED" || reserved.error === "TENANT_FROZEN") {
    state.monthlyCapDenials += 1;
  }
  return 0;
}

function simulateSpendOnlyActionHold(
  state: SimulationState,
  record: NormalizedRecord,
  period: string,
  nowEpoch: number,
  baselineMicroUsd: number,
): number {
  const runCap = record.runHardCapMicroUsd ?? Math.max(state.capMicroUsd, UNBOUNDED_RUN_CAP_MICRO_USD);
  const downgradedEst = downgradedSpendOnlyMicroUsd(
    baselineMicroUsd,
    record.model,
    state.fallbackModel,
    state.rateCard,
  );
  const existingCap = state.db.caps.get(capMapKey(record.tenantId, period));
  const headroom = existingCap ? existingCap.headroomMicroUsd : state.capMicroUsd;

  const shouldDowngrade =
    downgradedEst < baselineMicroUsd &&
    (existingCap?.status === "THROTTLED" ||
      (existingCap?.status !== "FROZEN" && baselineMicroUsd > headroom && downgradedEst <= headroom));

  const chosenEst = shouldDowngrade ? downgradedEst : baselineMicroUsd;
  const actionModel = `action:${record.model}`;
  const reserveReq: ReserveRequest = {
    tenantId: record.tenantId,
    kind: "action",
    actionName: record.model,
    model: actionModel,
    maxOutputTokens: 0,
    estimatedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    maxIdenticalStepRepeats: 3,
    estMicroUsd: chosenEst,
    ...(record.runId === undefined ? {} : { runId: record.runId, runHardCapMicroUsd: runCap }),
    ...(record.runId !== undefined && record.stepFingerprint !== undefined
      ? { stepFingerprint: record.stepFingerprint }
      : {}),
    ...(record.costCategory === undefined ? {} : { costCategory: record.costCategory }),
  };

  const reserved = applyReserve(state.db, reserveReq, state.engineConfig);
  if (reserved.ok) {
    if (shouldDowngrade) {
      state.downgradedCalls += 1;
    }
    if (reserved.events.some((ev) => ev.detailType === "BudgetThresholdReached")) {
      markTenantMonthThrottled(state.db, record.tenantId, period);
    }
    const settled = applySettle(
      state.db,
      {
        reservationId: reserved.reservationId,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        actualMicroUsd: chosenEst,
        outcome: "COMPLETED",
      },
      state.engineConfig,
    );
    evictSettled(state.db, reserved.reservationId);
    return settled.ok ? settled.receipt.actualMicroUsd : 0;
  }

  if (reserved.error === "LOOP_DETECTED" && record.runId !== undefined) {
    return handleActionLoopSalvage(state, record, period, nowEpoch, downgradedEst);
  }

  if (reserved.error === "BUDGET_EXCEEDED" || reserved.error === "TENANT_FROZEN") {
    state.monthlyCapDenials += 1;
  }
  return 0;
}

function handleLoopSalvage(
  state: SimulationState,
  record: NormalizedRecord,
  period: string,
  nowEpoch: number,
  suggestedRescue: unknown,
): number {
  const runId = record.runId;
  if (runId === undefined) return 0;
  const rKey = runMapKey(record.tenantId, runId);
  if (state.salvagedRuns.has(rKey)) {
    state.suppressedRetryCalls += 1;
    return 0;
  }

  state.salvagedRuns.set(rKey, nowEpoch + 86_400);
  state.clustersDetected += 1;

  const rescueModel =
    typeof suggestedRescue === "string" && lookupRate(state.rateCard, suggestedRescue)
      ? suggestedRescue
      : state.fallbackModel && lookupRate(state.rateCard, state.fallbackModel)
        ? state.fallbackModel
        : record.model;

  const cappedOutput = Math.min(record.outputTokens, 512);
  const runCap = record.runHardCapMicroUsd ?? Math.max(state.capMicroUsd, UNBOUNDED_RUN_CAP_MICRO_USD);
  const salvageReq: ReserveRequest = {
    tenantId: record.tenantId,
    model: rescueModel,
    maxOutputTokens: cappedOutput,
    estimatedInputTokens: record.inputTokens,
    cacheReadTokens: record.cacheReadTokens,
    cacheWriteTokens: record.cacheWriteTokens,
    reasoningTokens: 0,
    maxIdenticalStepRepeats: 3,
    runId,
    runHardCapMicroUsd: runCap,
    ...(record.costCategory === undefined ? {} : { costCategory: record.costCategory }),
  };

  const salvageRes = applyReserve(state.db, salvageReq, state.engineConfig);
  if (!salvageRes.ok) {
    if (salvageRes.error === "BUDGET_EXCEEDED" || salvageRes.error === "TENANT_FROZEN") {
      state.monthlyCapDenials += 1;
    }
    return 0;
  }

  state.salvagedLoops += 1;
  if (salvageRes.events.some((ev) => ev.detailType === "BudgetThresholdReached")) {
    markTenantMonthThrottled(state.db, record.tenantId, period);
  }
  const settled = applySettle(
    state.db,
    {
      reservationId: salvageRes.reservationId,
      inputTokens: record.inputTokens,
      outputTokens: cappedOutput,
      cacheReadTokens: record.cacheReadTokens,
      cacheWriteTokens: record.cacheWriteTokens,
      reasoningTokens: 0,
      outcome: "COMPLETED",
      isSalvageTurn: true,
    },
    state.engineConfig,
  );
  evictSettled(state.db, salvageRes.reservationId);
  return settled.ok ? settled.receipt.actualMicroUsd : 0;
}

function handleActionLoopSalvage(
  state: SimulationState,
  record: NormalizedRecord,
  period: string,
  nowEpoch: number,
  salvageEstMicroUsd: number,
): number {
  const runId = record.runId;
  if (runId === undefined) return 0;
  const rKey = runMapKey(record.tenantId, runId);
  if (state.salvagedRuns.has(rKey)) {
    state.suppressedRetryCalls += 1;
    return 0;
  }

  state.salvagedRuns.set(rKey, nowEpoch + 86_400);
  state.clustersDetected += 1;

  const runCap = record.runHardCapMicroUsd ?? Math.max(state.capMicroUsd, UNBOUNDED_RUN_CAP_MICRO_USD);
  const salvageReq: ReserveRequest = {
    tenantId: record.tenantId,
    kind: "action",
    actionName: record.model,
    model: `action:${record.model}`,
    maxOutputTokens: 0,
    estimatedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    maxIdenticalStepRepeats: 3,
    estMicroUsd: salvageEstMicroUsd,
    runId,
    runHardCapMicroUsd: runCap,
    ...(record.costCategory === undefined ? {} : { costCategory: record.costCategory }),
  };

  const salvageRes = applyReserve(state.db, salvageReq, state.engineConfig);
  if (!salvageRes.ok) {
    if (salvageRes.error === "BUDGET_EXCEEDED" || salvageRes.error === "TENANT_FROZEN") {
      state.monthlyCapDenials += 1;
    }
    return 0;
  }

  state.salvagedLoops += 1;
  if (salvageRes.events.some((ev) => ev.detailType === "BudgetThresholdReached")) {
    markTenantMonthThrottled(state.db, record.tenantId, period);
  }
  const settled = applySettle(
    state.db,
    {
      reservationId: salvageRes.reservationId,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      actualMicroUsd: salvageEstMicroUsd,
      outcome: "COMPLETED",
      isSalvageTurn: true,
    },
    state.engineConfig,
  );
  evictSettled(state.db, salvageRes.reservationId);
  return settled.ok ? settled.receipt.actualMicroUsd : 0;
}

function downgradedSpendOnlyMicroUsd(
  baselineMicroUsd: number,
  primaryModel: string,
  fallbackOverride: string | null,
  rateCard: RateCard,
): number {
  if (baselineMicroUsd <= 0) return 0;
  const primaryEntry = lookupRate(rateCard, primaryModel);
  const rescueId = fallbackOverride ?? primaryEntry?.fallbackModel;
  const rescueEntry = rescueId ? lookupRate(rateCard, rescueId) : undefined;
  if (primaryEntry && rescueEntry) {
    const primaryWeight = primaryEntry.inputMicroUsdPer1M + primaryEntry.outputMicroUsdPer1M;
    const rescueWeight = rescueEntry.inputMicroUsdPer1M + rescueEntry.outputMicroUsdPer1M;
    if (primaryWeight > 0 && rescueWeight < primaryWeight) {
      return Math.max(1, Math.ceil((baselineMicroUsd * rescueWeight) / primaryWeight));
    }
  }
  return Math.max(1, Math.ceil(baselineMicroUsd * UNKNOWN_SKU_DOWNGRADE_RATIO));
}

function markTenantMonthThrottled(db: MemoryDb, tenantId: string, period: string): void {
  const cap = db.caps.get(capMapKey(tenantId, period));
  if (cap && cap.status === "ACTIVE") {
    cap.status = "THROTTLED";
  }
}

function evictSettled(db: MemoryDb, reservationId: string): void {
  db.reservations.delete(reservationId);
  db.ledger.length = 0;
}

function maybePruneRuns(state: SimulationState, simulatedNowEpoch: number): void {
  if (state.totalRecords % RUN_PRUNE_INTERVAL === 0) {
    pruneExpiredRuns(state.db, state.salvagedRuns, simulatedNowEpoch);
  }
}

function pruneExpiredRuns(
  db: MemoryDb,
  salvagedRuns: Map<string, number>,
  simulatedNowEpoch: number,
): void {
  for (const [key, run] of db.runs.entries()) {
    if (run.ttl <= simulatedNowEpoch) {
      db.runs.delete(key);
    }
  }
  for (const [key, ttl] of salvagedRuns.entries()) {
    if (ttl <= simulatedNowEpoch) {
      salvagedRuns.delete(key);
    }
  }
}

function buildReport(state: SimulationState, revenueOverrides: Map<string, number>): ReplayReport {
  let totalRevenueMicroUsd = 0;
  let protectedCogsMicroUsd = 0;
  let negativeMarginTenantMonths = 0;

  const negativeRows: ReplayReport["topNegativeMarginTenantMonths"] = [];

  for (const tm of state.tenantMonths.values()) {
    const rev = revenueOverrides.get(tm.tenantId) ?? state.unitRevenueMicroUsd;
    totalRevenueMicroUsd += rev;
    protectedCogsMicroUsd += tm.projectedCogsMicroUsd;

    if (tm.baselineCogsMicroUsd > rev) {
      negativeMarginTenantMonths += 1;
      negativeRows.push({
        tenantId: tm.tenantId,
        period: tm.period,
        revenueMicroUsd: rev,
        baselineCogsMicroUsd: tm.baselineCogsMicroUsd,
        projectedCogsMicroUsd: tm.projectedCogsMicroUsd,
        baselineMarginPct: computeMarginPct(rev, tm.baselineCogsMicroUsd),
        projectedMarginPct: computeMarginPct(rev, tm.projectedCogsMicroUsd),
      });
    }
  }

  negativeRows.sort((a, b) => {
    const lossDiff =
      b.baselineCogsMicroUsd - b.revenueMicroUsd - (a.baselineCogsMicroUsd - a.revenueMicroUsd);
    if (lossDiff !== 0) return lossDiff;
    const periodCmp = a.period.localeCompare(b.period);
    if (periodCmp !== 0) return periodCmp;
    return a.tenantId.localeCompare(b.tenantId);
  });

  const baselineCustomerCogsMicroUsd =
    state.baselineCogsMicroUsd + state.baselineUnclassifiedMicroUsd;
  const recoverableMarginMicroUsd = Math.max(
    0,
    baselineCustomerCogsMicroUsd - protectedCogsMicroUsd,
  );

  const observability: "observed" | "not_observable" = state.hasObservedRunId
    ? "observed"
    : "not_observable";

  return {
    totalRecords: state.totalRecords,
    skippedLines: state.skippedLines,
    outOfOrderTimestamps: state.outOfOrderTimestamps,
    unmappedSpendRecords: state.unmappedSpendRecords,
    loopObservability: observability,
    config: {
      unitRevenueMicroUsd: state.unitRevenueMicroUsd,
      capMicroUsd: state.capMicroUsd,
      softWarnPct: state.softWarnPct,
      fallbackModel: state.fallbackModel,
    },
    baseline: {
      totalMicroUsd: state.baselineTotalMicroUsd,
      cogsMicroUsd: state.baselineCogsMicroUsd,
      rndMicroUsd: state.baselineRndMicroUsd,
      evalMicroUsd: state.baselineEvalMicroUsd,
      unclassifiedMicroUsd: state.baselineUnclassifiedMicroUsd,
      activeTenantMonths: state.tenantMonths.size,
      negativeMarginTenantMonths,
      grossMarginPct: computeMarginPct(totalRevenueMicroUsd, baselineCustomerCogsMicroUsd),
    },
    projected: {
      protectedCogsMicroUsd,
      recoverableMarginMicroUsd,
      grossMarginPct: computeMarginPct(totalRevenueMicroUsd, protectedCogsMicroUsd),
      downgradedCalls: state.downgradedCalls,
      salvagedLoops: state.salvagedLoops,
      suppressedRetryCalls: state.suppressedRetryCalls,
      monthlyCapDenials: state.monthlyCapDenials,
    },
    longContextCliffs: {
      calls: state.cliffCalls,
      baselineMicroUsd: state.cliffBaselineMicroUsd,
    },
    loops: {
      observability,
      clustersDetected: observability === "observed" ? state.clustersDetected : 0,
    },
    topNegativeMarginTenantMonths: negativeRows.slice(0, 10),
    disclaimer: REPLAY_DISCLAIMER,
  };
}

function computeMarginPct(revenueMicroUsd: number, cogsMicroUsd: number): number | null {
  if (revenueMicroUsd <= 0) return null;
  return Math.round(((revenueMicroUsd - cogsMicroUsd) / revenueMicroUsd) * 10_000) / 100;
}

function formatReplayReport(report: ReplayReport): string {
  const usd = (micro: number): string => `$${(micro / 1_000_000).toFixed(2)}`;
  const pct = (val: number | null): string => (val === null ? "N/A" : `${val.toFixed(2)}%`);

  const lines = [
    "MeterHold AI Gross-Margin & Blast-Radius Replay",
    "===============================================",
    `Records: ${report.totalRecords} processed | ${report.skippedLines} skipped | ${report.outOfOrderTimestamps} out-of-order | ${report.unmappedSpendRecords} unmapped spend SKUs`,
    `Active Tenant-Months: ${report.baseline.activeTenantMonths} (Default Seat/Unit Rev: ${usd(report.config.unitRevenueMicroUsd)}, Monthly Cap: ${usd(report.config.capMicroUsd)}, Soft-Warn: ${report.config.softWarnPct}%)`,
    "",
    "Baseline GAAP Spend Breakdown:",
    `  Total Spend:        ${usd(report.baseline.totalMicroUsd)}`,
    `  Customer COGS:      ${usd(report.baseline.cogsMicroUsd)}`,
    `  Unclassified:       ${usd(report.baseline.unclassifiedMicroUsd)}`,
    `  Internal R&D:       ${usd(report.baseline.rndMicroUsd)} (excluded from customer gross margin)`,
    `  Internal Eval:      ${usd(report.baseline.evalMicroUsd)} (excluded from customer gross margin)`,
    `  Baseline Margin:    ${pct(report.baseline.grossMarginPct)} (${report.baseline.negativeMarginTenantMonths} negative-margin tenant-months)`,
    "",
    "Projected with MeterHold In-Account Controls:",
    `  Protected COGS:     ${usd(report.projected.protectedCogsMicroUsd)}`,
    `  Recoverable Margin: ${usd(report.projected.recoverableMarginMicroUsd)}`,
    `  Projected Margin:   ${pct(report.projected.grossMarginPct)}`,
    `  Interventions:      ${report.projected.downgradedCalls} downgraded | ${report.projected.salvagedLoops} salvaged loops | ${report.projected.suppressedRetryCalls} suppressed retries | ${report.projected.monthlyCapDenials} cap denials`,
    "",
    `Long-Context Cliffs (>200k): ${report.longContextCliffs.calls} calls (${usd(report.longContextCliffs.baselineMicroUsd)})`,
    `Loop Telemetry: ${report.loops.observability} (${report.loops.clustersDetected} loop clusters)`,
  ];

  if (report.topNegativeMarginTenantMonths.length > 0) {
    lines.push("", "Top Negative-Margin Tenant-Months:");
    for (const row of report.topNegativeMarginTenantMonths) {
      lines.push(
        `  ${row.tenantId} (${row.period}): Rev ${usd(row.revenueMicroUsd)} | Baseline COGS ${usd(row.baselineCogsMicroUsd)} (${pct(row.baselineMarginPct)}) -> Projected ${usd(row.projectedCogsMicroUsd)} (${pct(row.projectedMarginPct)})`,
      );
    }
  }

  lines.push("", `Disclaimer: ${report.disclaimer}`);
  return lines.join("\n");
}

async function streamJsonlFile(
  filePath: string,
  rateCard: RateCard,
  onRecord: (record: NormalizedRecord) => void,
  onSkip: () => void,
): Promise<void> {
  const rl = createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const rawLine of rl) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      onSkip();
      continue;
    }
    const normalized = normalizeLogRecord(parsed, rateCard);
    if (!normalized) {
      onSkip();
      continue;
    }
    onRecord(normalized);
  }
}

async function processJsonArrayFile(
  filePath: string,
  rateCard: RateCard,
  onRecord: (record: NormalizedRecord) => void,
  onSkip: () => void,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const raw = await readFile(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { ok: false, error: `Invalid JSON file: ${filePath}\n` };
  }
  const items: unknown[] = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.records)
      ? parsed.records
      : isRecord(parsed) && Array.isArray(parsed.logs)
        ? parsed.logs
        : [parsed];

  for (const item of items) {
    const normalized = normalizeLogRecord(item, rateCard);
    if (!normalized) {
      onSkip();
      continue;
    }
    onRecord(normalized);
  }
  return { ok: true };
}

async function streamCsvFile(
  filePath: string,
  rateCard: RateCard,
  onRecord: (record: NormalizedRecord) => void,
  onSkip: () => void,
): Promise<void> {
  const rl = createInterface({
    input: createReadStream(filePath, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  let headers: string[] | undefined;
  let isFirstLine = true;
  for await (const rawLine of rl) {
    const line = isFirstLine ? rawLine.replace(/^\uFEFF/, "") : rawLine;
    isFirstLine = false;
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const cols = parseCsvLine(line);
    if (!cols) {
      onSkip();
      continue;
    }
    if (!headers) {
      headers = cols.map((col) => col.trim());
      continue;
    }
    const rowObj: Record<string, unknown> = {};
    for (let i = 0; i < headers.length; i += 1) {
      const key = headers[i];
      if (key && key.length > 0) {
        rowObj[key] = cols[i] ?? "";
      }
    }
    const normalized = normalizeLogRecord(rowObj, rateCard);
    if (!normalized) {
      onSkip();
      continue;
    }
    onRecord(normalized);
  }
}

async function loadRevenueMap(
  filePath: string,
): Promise<{ ok: true; map: Map<string, number> } | { ok: false; error: string }> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `Failed to read --revenue-map file ${filePath}: ${msg}\n` };
  }
  const map = new Map<string, number>();
  const lines = content.split(/\r?\n/);
  let rowIndex = 0;
  for (const rawLine of lines) {
    const trimmed = rawLine.replace(/^\uFEFF/, "").trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    rowIndex += 1;
    const cols = parseCsvLine(trimmed);
    if (!cols || cols.length < 2) {
      return { ok: false, error: `Malformed row in --revenue-map: ${trimmed}\n` };
    }
    const tenant = (cols[0] ?? "").trim();
    const revStr = (cols[1] ?? "").trim();
    const revNum = Number(revStr);
    if (rowIndex === 1 && Number.isNaN(revNum)) {
      // Header row such as "tenantId,monthlyRevenueUsd"
      continue;
    }
    if (tenant.length === 0 || !Number.isFinite(revNum) || revNum < 0) {
      return {
        ok: false,
        error: `Invalid tenant revenue entry in --revenue-map: ${trimmed}\n`,
      };
    }
    map.set(tenant, Math.round(revNum * 1_000_000));
  }
  return { ok: true, map };
}

function parseCsvLine(line: string): string[] | null {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
    } else {
      if (ch === '"' && current.length === 0) {
        inQuotes = true;
        i += 1;
        continue;
      }
      if (ch === ",") {
        result.push(current);
        current = "";
        i += 1;
        continue;
      }
      if (ch === "\r") {
        i += 1;
        continue;
      }
      current += ch;
      i += 1;
    }
  }
  if (inQuotes) return null;
  result.push(current);
  return result;
}

function normalizeLogRecord(raw: unknown, rateCard: RateCard): NormalizedRecord | null {
  if (!isRecord(raw)) return null;
  const metadata = extractMetadata(raw.metadata);

  const timestamp = parseUtcTimestamp(
    raw.timestamp ?? raw.startTime ?? raw.start_time ?? raw.created_at ?? raw.time,
  );
  if (!timestamp) return null;

  const identityObj = isRecord(raw.identity) ? raw.identity : undefined;
  const tenantId = firstNonEmptyString([
    raw.tenantId,
    raw.tenant_id,
    raw.team_id,
    metadata.user_api_key_team_id,
    metadata.tenantId,
    metadata.tenant_id,
    raw.end_user,
    raw.user,
    metadata.user_api_key_user_id,
    typeof raw.identity === "string" ? raw.identity : identityObj?.arn,
    raw.accountId,
    raw.account_id,
  ]);
  if (!tenantId) return null;

  const rawModel = firstNonEmptyString([raw.model, raw.modelId, raw.model_id]);
  if (!rawModel) return null;
  const model = normalizeModelId(rawModel, rateCard);

  const inputObj = isRecord(raw.input) ? raw.input : undefined;
  const outputObj = isRecord(raw.output) ? raw.output : undefined;
  const detailsObj = isRecord(raw.completion_tokens_details)
    ? raw.completion_tokens_details
    : undefined;

  const inTok = parseOptionalInt(
    firstDefined([
      raw.inputTokens,
      raw.prompt_tokens,
      raw.input_tokens,
      inputObj?.inputTokenCount,
    ]),
  );
  const outTok = parseOptionalInt(
    firstDefined([
      raw.outputTokens,
      raw.completion_tokens,
      raw.output_tokens,
      outputObj?.outputTokenCount,
    ]),
  );
  const cacheRead = parseOptionalInt(
    firstDefined([
      raw.cacheReadTokens,
      raw.cache_read_input_tokens,
      inputObj?.cacheReadInputTokenCount,
      metadata.cache_read_input_tokens,
    ]),
  );
  const cacheWrite = parseOptionalInt(
    firstDefined([
      raw.cacheWriteTokens,
      raw.cache_creation_input_tokens,
      raw.cache_write_input_tokens,
      inputObj?.cacheWriteInputTokenCount,
      metadata.cache_creation_input_tokens,
    ]),
  );
  const reasoning = parseOptionalInt(
    firstDefined([raw.reasoningTokens, raw.reasoning_tokens, detailsObj?.reasoning_tokens]),
  );

  if (
    inTok === "invalid" ||
    outTok === "invalid" ||
    cacheRead === "invalid" ||
    cacheWrite === "invalid" ||
    reasoning === "invalid"
  ) {
    return null;
  }

  const actualMicro = parseOptionalInt(firstDefined([raw.actualMicroUsd, raw.actual_micro_usd]));
  const spendFloat = parseOptionalFloat(firstDefined([raw.spendUsd, raw.spend_usd, raw.spend]));
  if (actualMicro === "invalid" || spendFloat === "invalid") return null;

  const explicitMicroUsd =
    actualMicro !== undefined
      ? actualMicro
      : spendFloat !== undefined
        ? Math.round(spendFloat * 1_000_000)
        : undefined;

  const hasKnownRate = lookupRate(rateCard, model) !== undefined;
  const hasAnyTokenField =
    inTok !== undefined ||
    outTok !== undefined ||
    cacheRead !== undefined ||
    cacheWrite !== undefined ||
    reasoning !== undefined;

  if (!hasKnownRate && explicitMicroUsd === undefined) {
    return null;
  }
  if (hasKnownRate && !hasAnyTokenField && explicitMicroUsd === undefined) {
    return null;
  }

  const runId = firstNonEmptyString([
    raw.runId,
    raw.run_id,
    raw.session_id,
    metadata.runId,
    metadata.run_id,
    metadata.session_id,
  ]);

  const rawRunCap = parseOptionalInt(
    firstDefined([raw.runHardCapMicroUsd, metadata.runHardCapMicroUsd]),
  );
  if (rawRunCap === "invalid") return null;

  const rawStep = firstNonEmptyString([
    raw.stepFingerprint,
    raw.step_fingerprint,
    metadata.stepFingerprint,
    metadata.step_fingerprint,
    metadata.tool_call_fingerprint,
    raw.toolName,
    metadata.tool_name,
  ]);
  const stepFingerprint =
    rawStep === undefined
      ? undefined
      : STEP_FINGERPRINT_PATTERN.test(rawStep)
        ? rawStep
        : sha256Hex(rawStep).slice(0, 32);

  const rawCategory = firstNonEmptyString([
    raw.costCategory,
    raw.cost_category,
    metadata.costCategory,
    metadata.cost_category,
  ]);
  let costCategory: CostCategory | undefined;
  if (rawCategory !== undefined) {
    const catParsed = CostCategorySchema.safeParse(rawCategory.toUpperCase());
    if (catParsed.success) {
      costCategory = catParsed.data;
    }
  }

  return {
    timestamp,
    tenantId,
    model,
    inputTokens: inTok ?? 0,
    outputTokens: outTok ?? 0,
    cacheReadTokens: cacheRead ?? 0,
    cacheWriteTokens: cacheWrite ?? 0,
    reasoningTokens: reasoning ?? 0,
    hasTokens: hasAnyTokenField,
    ...(explicitMicroUsd === undefined ? {} : { explicitMicroUsd }),
    ...(runId === undefined ? {} : { runId }),
    ...(rawRunCap !== undefined && rawRunCap > 0 ? { runHardCapMicroUsd: rawRunCap } : {}),
    ...(stepFingerprint === undefined ? {} : { stepFingerprint }),
    ...(costCategory === undefined ? {} : { costCategory }),
  };
}

function hasOwnRate(rateCard: RateCard, model: string): boolean {
  return Object.hasOwn(rateCard, model) && rateCard[model] !== undefined;
}

export function normalizeModelId(rawModel: string, rateCard: RateCard): string {
  const trimmed = rawModel.trim();
  if (hasOwnRate(rateCard, trimmed)) return trimmed;

  let candidate = trimmed;
  // Strip Bedrock ARN prefix (foundation-model/... or inference-profile/...)
  if (candidate.startsWith("arn:aws:") && candidate.includes("/")) {
    candidate = candidate.slice(candidate.lastIndexOf("/") + 1);
    if (hasOwnRate(rateCard, candidate)) return candidate;
  }

  // Progressively strip provider / router slash prefixes (e.g. openai/gpt-5.2, openrouter/anthropic/..., bedrock/converse/...)
  let slashCandidate = candidate;
  while (slashCandidate.includes("/")) {
    slashCandidate = slashCandidate.slice(slashCandidate.indexOf("/") + 1);
    if (slashCandidate.length === 0) break;
    if (hasOwnRate(rateCard, slashCandidate)) return slashCandidate;
    const nextAttempt = resolveBedrockCandidate(slashCandidate, rateCard);
    if (nextAttempt !== undefined) return nextAttempt;
  }

  const resolved = resolveBedrockCandidate(candidate, rateCard);
  return resolved ?? trimmed;
}

function resolveBedrockCandidate(candidate: string, rateCard: RateCard): string | undefined {
  let current = candidate.replace(/^(?:us|eu|apac|global)\./, "");
  if (hasOwnRate(rateCard, current)) return current;

  current = current.replace(/-v\d+:\d+$/, "").replace(/:\d+$/, "");
  if (hasOwnRate(rateCard, current)) return current;

  current = current.replace(/-\d{4}-\d{2}-\d{2}$/, "").replace(/-\d{8}$/, "");
  if (hasOwnRate(rateCard, current)) return current;

  const dotIdx = current.indexOf(".");
  if (dotIdx > 0) {
    const withoutVendor = current.slice(dotIdx + 1);
    if (hasOwnRate(rateCard, withoutVendor)) return withoutVendor;
  }
  return undefined;
}

export function parseUtcTimestamp(raw: unknown): Date | null {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    const ms = raw < 1e11 ? raw * 1000 : raw;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num <= 0) return null;
    const ms = num < 1e11 ? num * 1000 : num;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  let normalized = trimmed;
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}/i.test(normalized)) {
    normalized = normalized.replace(/^(\d{4}-\d{2}-\d{2})[T ]/i, "$1T");
    if (!/(?:Z|[+-]\d{2}(?::?\d{2})?)$/i.test(normalized)) {
      normalized = `${normalized}Z`;
    }
  }
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? null : d;
}

function extractMetadata(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) return raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isRecord(parsed)) return parsed;
      } catch {
        return {};
      }
    }
  }
  return {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function firstDefined(values: unknown[]): unknown {
  for (const val of values) {
    if (val !== undefined && val !== null && val !== "") return val;
  }
  return undefined;
}

function firstNonEmptyString(values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function parseOptionalInt(raw: unknown): number | undefined | "invalid" {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return "invalid";
    return Math.round(raw);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) return "invalid";
    return Math.round(num);
  }
  return "invalid";
}

function parseOptionalFloat(raw: unknown): number | undefined | "invalid" {
  if (raw === undefined || raw === null || raw === "") return undefined;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return "invalid";
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return undefined;
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) return "invalid";
    return num;
  }
  return "invalid";
}
