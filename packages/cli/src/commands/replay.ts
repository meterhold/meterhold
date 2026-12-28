import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_RATE_CARD,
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
  totalContextInputTokens,
  type EngineConfig,
  type MemoryDb,
  type RateCard,
  type ReserveRequest,
  type TenantCapSeed,
  type TokenCounts,
} from "@meterhold/core";
import {
  AnthropicUsageParser,
  GenericSpendLogParser,
  LangfuseObservationParser,
  LogRecordNormalizerChain,
  OpenAiUsageParser,
  normalizeModelId,
  parseCsvLine,
  parseUtcTimestamp,
  type LogFormatParser,
  type NormalizedRecord,
} from "./replay-parsers.js";
import {
  HtmlReplayRenderer,
  JsonReplayRenderer,
  MarkdownReplayRenderer,
  TextReplayRenderer,
  escapeHtml,
  renderReplayHtml,
  renderReplayMarkdown,
  type ReplayReportRenderer,
} from "./replay-renderers.js";
import { buildSampleReplayRecords } from "./replay-sample.js";
import {
  CsvRecordSource,
  JsonArrayRecordSource,
  JsonlRecordSource,
  MAX_JSON_ARRAY_BYTES,
  SampleRecordSource,
  createFileRecordSource,
  type ReplayRecordSource,
  type ReplaySourceOutcome,
} from "./replay-sources.js";

export {
  AnthropicUsageParser,
  CsvRecordSource,
  GenericSpendLogParser,
  HtmlReplayRenderer,
  JsonArrayRecordSource,
  JsonReplayRenderer,
  JsonlRecordSource,
  LangfuseObservationParser,
  LogRecordNormalizerChain,
  MAX_JSON_ARRAY_BYTES,
  MarkdownReplayRenderer,
  OpenAiUsageParser,
  SampleRecordSource,
  TextReplayRenderer,
  buildSampleReplayRecords,
  createFileRecordSource,
  escapeHtml,
  normalizeModelId,
  parseUtcTimestamp,
  renderReplayHtml,
  renderReplayMarkdown,
};
export type {
  LogFormatParser,
  NormalizedRecord,
  ReplayRecordSource,
  ReplayReportRenderer,
  ReplaySourceOutcome,
};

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
  file?: string;
  sample?: boolean;
  unitRevenueUsd?: number;
  seatUsd?: number;
  revenueMapPath?: string;
  revenueMap?: string;
  capUsd?: number;
  fallbackModel?: string;
  fallback?: string;
  softWarnPct?: number;
  json?: boolean;
  markdown?: boolean;
  htmlPath?: string;
  html?: string;
  rateCard?: RateCard;
  source?: ReplayRecordSource;
  normalizer?: LogRecordNormalizerChain;
  renderer?: ReplayReportRenderer;
}

export interface ReplayResult {
  exitCode: number;
  text: string;
  htmlPath?: string;
  report?: ReplayReport;
  internalDbSizes?: { reservations: number; ledger: number; runs: number };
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

  let recordSource: ReplayRecordSource;
  if (options.source !== undefined) {
    recordSource = options.source;
  } else if (options.sample === true) {
    recordSource = new SampleRecordSource();
  } else {
    const created = await createFileRecordSource(validated.filePath ?? "");
    if (!created.ok) {
      return { exitCode: 1, text: created.error };
    }
    recordSource = created.source;
  }

  const state = createSimulationState({
    unitRevenueMicroUsd: validated.unitRevenueMicroUsd,
    capMicroUsd: validated.capMicroUsd,
    softWarnPct: validated.softWarnPct,
    fallbackModel: validated.fallbackModel,
    rateCard,
  });

  const normalizer = options.normalizer ?? new LogRecordNormalizerChain();
  try {
    const streamed = await recordSource.stream(
      rateCard,
      (record) => processRecord(state, record),
      () => {
        state.skippedLines += 1;
      },
      normalizer,
    );
    if (!streamed.ok) {
      return { exitCode: 1, text: streamed.error };
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return { exitCode: 1, text: `Replay failed: ${msg}\n` };
  }

  if (state.maxSimulatedEpoch > 0) {
    pruneExpiredRuns(state.db, state.salvagedRuns, state.maxSimulatedEpoch);
  }

  const report = buildReport(state, revenueOverrides);

  if (validated.htmlOutputPath !== undefined) {
    try {
      const htmlContent = renderReplayHtml(report);
      const resolvedHtml = path.resolve(validated.htmlOutputPath);
      await mkdir(path.dirname(resolvedHtml), { recursive: true });
      await writeFile(validated.htmlOutputPath, htmlContent, "utf8");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        exitCode: 1,
        text: `Failed to write HTML replay report to ${validated.htmlOutputPath}: ${msg}\n`,
      };
    }
  }

  const renderer: ReplayReportRenderer =
    options.renderer ??
    (options.json
      ? new JsonReplayRenderer()
      : options.markdown
        ? new MarkdownReplayRenderer()
        : new TextReplayRenderer());

  const rendered = renderer.render(report);
  const text =
    validated.htmlOutputPath !== undefined && renderer.format !== "json"
      ? `${rendered}\n\nWrote HTML report: ${validated.htmlOutputPath}`
      : rendered;

  return {
    exitCode: 0,
    text,
    ...(validated.htmlOutputPath === undefined ? {} : { htmlPath: validated.htmlOutputPath }),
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
  filePath?: string;
  htmlOutputPath?: string;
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
  const hasFile = typeof options.file === "string" && options.file.trim().length > 0;
  const hasSample = options.sample === true;
  if (options.source === undefined) {
    if (hasFile && hasSample) {
      return {
        ok: false,
        error: "Cannot combine a replay <file> path with --sample; pass one or the other\n",
      };
    }
    if (!hasFile && !hasSample) {
      return { ok: false, error: "replay requires a log file path or --sample\n" };
    }
  }

  if (options.json === true && options.markdown === true) {
    return {
      ok: false,
      error: "Cannot combine --json and --markdown; choose one stdout format\n",
    };
  }

  const rawHtml = options.htmlPath ?? options.html;
  if (rawHtml !== undefined && rawHtml.trim().length === 0) {
    return { ok: false, error: "--html requires a non-empty output file path\n" };
  }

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
  const htmlOutputPath = rawHtml?.trim();
  return {
    ok: true,
    ...(hasFile && options.file !== undefined ? { filePath: options.file } : {}),
    ...(htmlOutputPath !== undefined ? { htmlOutputPath } : {}),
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
  const runCap =
    record.runHardCapMicroUsd ?? Math.max(state.capMicroUsd, UNBOUNDED_RUN_CAP_MICRO_USD);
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
  const runCap =
    record.runHardCapMicroUsd ?? Math.max(state.capMicroUsd, UNBOUNDED_RUN_CAP_MICRO_USD);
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
      (existingCap?.status !== "FROZEN" &&
        baselineMicroUsd > headroom &&
        downgradedEst <= headroom));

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
  const runCap =
    record.runHardCapMicroUsd ?? Math.max(state.capMicroUsd, UNBOUNDED_RUN_CAP_MICRO_USD);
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

  const runCap =
    record.runHardCapMicroUsd ?? Math.max(state.capMicroUsd, UNBOUNDED_RUN_CAP_MICRO_USD);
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
