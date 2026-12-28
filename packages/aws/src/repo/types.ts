import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  DEFAULT_RATE_CARD,
  DEFAULT_RESERVATION_LEASE_TTL_SECONDS,
  RECEIPT_SCHEMA_VERSION,
  appendFingerprint,
  epochSeconds,
  estimateMicroUsd,
  estimatedLoopSavingsMicroUsd,
  evaluateLoop,
  fallbackSavingsMicroUsd,
  isShadowActive,
  lookupRate,
  loopApplies,
  periodOf,
  requestFingerprint,
  scaleLongContext,
  systemClock,
  totalContextInputTokens,
  type ClockPort,
  type CostCategory,
  type DomainEvent,
  type EnforcementMode,
  type IdGeneratorPort,
  type RateCard,
  type ReserveRequest,
  type ReserveResult,
  type ReserveSuccess,
  type SettleRequest,
  type SettleResult,
  type SettlementReceipt,
  type ShadowDecision,
  type ShadowReason,
  type StatusResult,
  type TenantCapSeed,
  type TenantStatus,
  type TokenCounts,
} from "@meterhold/core";
import { type CancellationReason, type ReserveSlotLayout } from "../cancellation-reasons.js";
import { META_SK, capSk, reservationPk, runPk, tenantPk } from "../keys.js";

export type Item = Record<string, unknown>;

export interface DynamoBudgetOptions {
  doc: DynamoDBDocumentClient;
  tableName: string;
  clock?: ClockPort;
  ids?: IdGeneratorPort;
  rateCard?: RateCard;
  defaultHardCapMicroUsd?: number;
  tenantCaps?: Record<string, TenantCapSeed>;
  breachAlertCooldownSeconds?: number;
  softWarnPct?: number;
  autoThrottleOnSoftWarn?: boolean;
  enforcementMode?: EnforcementMode;
  defaultRunHardCapMicroUsd?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface Engine {
  now: Date;
  period: string;
  nowEpoch: number;
  rateCard: RateCard;
  seedCap: number;
  seedFallback?: string;
  cooldown: number;
  softWarnPct: number;
  autoThrottleOnSoftWarn?: boolean;
  enforcementMode: EnforcementMode;
}

export interface ReserveWrite {
  ctx: Engine;
  prepared: ReserveRequest;
  reservationId: string;
  fingerprint: string;
  approvedModel: string;
  est: number;
  allowThrottled: boolean;
  window?: string[];
  warnAt?: number;
}

export interface PreventedBreakdown {
  fallbackSavingsMicroUsd: number;
  estimatedLoopSavingsMicroUsd: number;
  preventedMicroUsd: number;
}

export interface SettleWrite {
  tableName: string;
  item: Item;
  request: SettleRequest;
  actual: number;
  settledAt: string;
  nowEpoch: number;
  includeRun: boolean;
  excludedRunIds?: ReadonlySet<string>;
  includeDedupe?: boolean;
  prevented: PreventedBreakdown;
}

export function str(item: Item, key: string): string | undefined {
  const value = item[key];
  return typeof value === "string" ? value : undefined;
}

export function num(item: Item, key: string): number | undefined {
  const value = item[key];
  return typeof value === "number" ? value : undefined;
}

export function bool(item: Item, key: string): boolean | undefined {
  const value = item[key];
  return typeof value === "boolean" ? value : undefined;
}

export function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

export function costCategoryOf(item: Item): CostCategory | undefined {
  const raw = str(item, "costCategory");
  if (raw === "COGS" || raw === "R_AND_D" || raw === "EVAL") return raw;
  return undefined;
}

export function tenantStatusOf(item: Item): TenantStatus {
  const raw = str(item, "status");
  if (raw === "THROTTLED" || raw === "FROZEN" || raw === "SHADOW") return raw;
  return "ACTIVE";
}

export function activeTenantStatus(item: Item | undefined): ReserveSuccess["tenantStatus"] {
  const raw = item ? str(item, "status") : undefined;
  if (raw === "THROTTLED") return "THROTTLED";
  if (raw === "SHADOW") return "SHADOW";
  if (raw === "ACTIVE") return "ACTIVE";
  return undefined;
}

export function shadowDecisionOf(item: Item): ShadowDecision | undefined {
  const raw = str(item, "shadowDecision");
  if (raw === "WOULD_DENY" || raw === "WOULD_DOWNGRADE") return raw;
  return undefined;
}

export function shadowReasonOf(item: Item): ShadowReason | undefined {
  const raw = str(item, "shadowReason");
  if (
    raw === "BUDGET_EXCEEDED" ||
    raw === "RUN_BUDGET_EXCEEDED" ||
    raw === "LOOP_DETECTED" ||
    raw === "TENANT_FROZEN" ||
    raw === "THROTTLED_DOWNGRADE" ||
    raw === "CAP_OVERFLOW_DOWNGRADE"
  ) {
    return raw;
  }
  return undefined;
}

export function suggestFallback(model: string, ctx: Engine, capFallback: string | undefined): string | null {
  return capFallback ?? ctx.seedFallback ?? lookupRate(ctx.rateCard, model)?.fallbackModel ?? null;
}

export function buildEngine(options: DynamoBudgetOptions, tenantId: string): Engine {
  const now = (options.clock ?? systemClock).now();
  const override =
    options.tenantCaps !== undefined && Object.hasOwn(options.tenantCaps, tenantId)
      ? options.tenantCaps[tenantId]
      : undefined;
  return {
    now,
    period: periodOf(now),
    nowEpoch: epochSeconds(now),
    rateCard: options.rateCard ?? DEFAULT_RATE_CARD,
    seedCap: override?.hardCapMicroUsd ?? options.defaultHardCapMicroUsd ?? 0,
    seedFallback: override?.fallbackModel,
    cooldown: options.breachAlertCooldownSeconds ?? 300,
    softWarnPct: options.softWarnPct ?? 80,
    autoThrottleOnSoftWarn: options.autoThrottleOnSoftWarn === true,
    enforcementMode: options.enforcementMode === "shadow" ? "shadow" : "enforce",
  };
}

export type LoopResolution =
  | { ok: true; window?: string[] }
  | { ok: true; shadow: true; cap: Item; run?: Item }
  | { ok: false; duplicate: Item }
  | { ok: false; result: ReserveResult };

export async function resolveLoopWindow(
  getItem: (pk: string, sk: string) => Promise<Item | undefined>,
  prepared: ReserveRequest,
  ctx: Engine,
  reservationId?: string,
  reusedWindow?: string[],
): Promise<LoopResolution> {
  if (reusedWindow !== undefined) return { ok: true, window: reusedWindow };
  if (!loopApplies(prepared.stepFingerprint) || !prepared.runId) return { ok: true };
  const run = await getItem(runPk(prepared.tenantId, prepared.runId), META_SK);
  const recent = strings(run?.recentFingerprints);
  const verdict = evaluateLoop(recent, prepared.stepFingerprint, prepared.maxIdenticalStepRepeats);
  if (!verdict.detected) {
    return { ok: true, window: appendFingerprint(recent, prepared.stepFingerprint) };
  }
  if (prepared.idempotencyKey !== undefined && reservationId !== undefined) {
    const existingRes = await getItem(reservationPk(reservationId), META_SK);
    if (existingRes) return { ok: false, duplicate: existingRes };
  }
  const cap = await getItem(tenantPk(prepared.tenantId), capSk(ctx.period));
  if (cap && isShadowActive(ctx.enforcementMode, tenantStatusOf(cap))) {
    return { ok: true, shadow: true, cap, run };
  }
  return {
    ok: false,
    result: {
      ok: false,
      httpStatus: 429,
      error: "LOOP_DETECTED",
      body: {
        error: "LOOP_DETECTED",
        pattern: verdict.pattern,
        tenantId: prepared.tenantId,
        runId: prepared.runId,
        suggestedRescueModel: suggestFallback(prepared.model, ctx, str(cap ?? {}, "fallbackModel")),
      },
      events: [],
    },
  };
}

export function named(error: unknown, name: string): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === name;
}

export function isCanceled(error: unknown): error is { CancellationReasons?: CancellationReason[] } {
  return named(error, "TransactionCanceledException");
}

export function isConditionalFailure(error: unknown): boolean {
  return named(error, "ConditionalCheckFailedException") || named(error, "TransactionCanceledException");
}

export function isRootRunCancellation(
  prepared: ReserveRequest,
  reasons: readonly CancellationReason[] | undefined,
  layout?: ReserveSlotLayout,
): boolean {
  if (
    prepared.rootRunId === undefined ||
    prepared.maxRootRunMicroUsd === undefined ||
    prepared.rootRunId === prepared.runId
  ) {
    return false;
  }
  const hasRun = prepared.runId !== undefined && prepared.runHardCapMicroUsd !== undefined;
  const runIndex = layout !== undefined ? layout.runIndex : hasRun ? 2 : undefined;
  const rootIndex = layout !== undefined ? layout.rootIndex : hasRun ? 3 : 2;
  const dedupeIndex =
    layout !== undefined
      ? layout.dedupeIndex
      : prepared.dedupeKey !== undefined && rootIndex !== undefined
        ? rootIndex + 1
        : undefined;
  if (rootIndex === undefined || !reasons || reasons.length <= rootIndex) return false;
  if (reasons[rootIndex]?.Code !== "ConditionalCheckFailed") return false;
  if (runIndex !== undefined && reasons[runIndex]?.Code === "ConditionalCheckFailed") return false;
  return reasons.every(
    (reason, position) =>
      position === rootIndex ||
      position === dedupeIndex ||
      reason.Code === "None" ||
      reason.Code === undefined,
  );
}

export function inFlightConflictResult(retryAfterMs = 100): ReserveResult {
  return {
    ok: false,
    httpStatus: 409,
    error: "IN_FLIGHT_CONFLICT",
    body: { error: "IN_FLIGHT_CONFLICT", decision: "IN_FLIGHT_CONFLICT", retryAfterMs },
    events: [],
  };
}

export function validation(issues: string[]): ReserveResult {
  return {
    ok: false,
    httpStatus: 400,
    error: "VALIDATION_ERROR",
    body: { error: "VALIDATION_ERROR", issues },
    events: [],
  };
}

export function internal(): ReserveResult {
  return { ok: false, httpStatus: 500, error: "INTERNAL", body: { error: "INTERNAL" }, events: [] };
}

export function statusFromCapItem(tenantId: string, period: string, item: Item): StatusResult {
  const hard = num(item, "hardCapMicroUsd") ?? 0;
  const spent = num(item, "spentMicroUsd") ?? 0;
  const reserved = num(item, "reservedMicroUsd") ?? 0;
  const fallback = str(item, "fallbackModel");
  const prevented = num(item, "preventedMicroUsd");
  const blockedBurst = num(item, "blockedBurstMicroUsd");
  const deniedRequests = num(item, "deniedRequestsCount");
  const wouldBlock = num(item, "wouldBlockMicroUsd");
  const shadowDenied = num(item, "shadowDeniedCount");
  const shadowDowngraded = num(item, "shadowDowngradedCount");
  const cogs = num(item, "cogsSpentMicroUsd");
  const rnd = num(item, "rndSpentMicroUsd");
  const evalSpent = num(item, "evalSpentMicroUsd");
  const unclassified = num(item, "unclassifiedSpentMicroUsd");
  return {
    ok: true,
    httpStatus: 200,
    body: {
      tenantId,
      period,
      hardCapMicroUsd: hard,
      spentMicroUsd: spent,
      reservedMicroUsd: reserved,
      remainingMicroUsd: hard - spent - reserved,
      status: tenantStatusOf(item),
      ...(fallback === undefined ? {} : { fallbackModel: fallback }),
      ...(prevented === undefined ? {} : { preventedMicroUsd: prevented }),
      ...(blockedBurst === undefined ? {} : { blockedBurstMicroUsd: blockedBurst }),
      ...(deniedRequests === undefined ? {} : { deniedRequestsCount: deniedRequests }),
      ...(wouldBlock === undefined ? {} : { wouldBlockMicroUsd: wouldBlock }),
      ...(shadowDenied === undefined ? {} : { shadowDeniedCount: shadowDenied }),
      ...(shadowDowngraded === undefined ? {} : { shadowDowngradedCount: shadowDowngraded }),
      ...(cogs === undefined ? {} : { cogsSpentMicroUsd: cogs }),
      ...(rnd === undefined ? {} : { rndSpentMicroUsd: rnd }),
      ...(evalSpent === undefined ? {} : { evalSpentMicroUsd: evalSpent }),
      ...(unclassified === undefined ? {} : { unclassifiedSpentMicroUsd: unclassified }),
    },
  };
}

export function reservedResult(input: {
  prepared: ReserveRequest;
  ctx: Engine;
  reservationId: string;
  approvedModel: string;
  est: number;
  idempotent: boolean;
  events: DomainEvent[];
  tenantStatus?: "ACTIVE" | "THROTTLED" | "SHADOW";
  shadowMode?: boolean;
  shadowDecision?: ShadowDecision;
  shadowReason?: ShadowReason;
  suggestedModel?: string;
}): ReserveResult {
  const leaseSeconds =
    input.prepared.reservationLeaseTtlSeconds ?? DEFAULT_RESERVATION_LEASE_TTL_SECONDS;
  return {
    ok: true,
    httpStatus: 200,
    reservationId: input.reservationId,
    tenantId: input.prepared.tenantId,
    period: input.ctx.period,
    requestedModel: input.prepared.model,
    approvedModel: input.approvedModel,
    estMicroUsd: input.est,
    downgraded: input.approvedModel !== input.prepared.model,
    ...(input.tenantStatus === undefined ? {} : { tenantStatus: input.tenantStatus }),
    ...(input.shadowMode === true ? { shadowMode: true } : {}),
    ...(input.shadowDecision === undefined ? {} : { shadowDecision: input.shadowDecision }),
    ...(input.shadowReason === undefined ? {} : { shadowReason: input.shadowReason }),
    ...(input.suggestedModel === undefined ? {} : { suggestedModel: input.suggestedModel }),
    expiresAt: new Date((input.ctx.nowEpoch + leaseSeconds) * 1000).toISOString(),
    idempotent: input.idempotent,
    events: input.events,
  };
}

export function duplicateResult(
  reservationId: string,
  fingerprint: string,
  tenantId: string,
  item: Item | undefined,
  cap: Item | undefined,
): ReserveResult {
  const status = str(item ?? {}, "status");
  const stored = str(item ?? {}, "requestFingerprint");
  if (item && status === "OPEN" && stored === fingerprint) {
    const est = num(item, "estMicroUsd") ?? 0;
    const approved = str(item, "approvedModel") ?? "";
    const requested = str(item, "requestedModel") ?? "";
    const expires = num(item, "expiresAtEpoch") ?? 0;
    const tenantStatus = activeTenantStatus(cap);
    const shadowMode = bool(item, "shadowMode") === true;
    const shadowDecision = shadowDecisionOf(item);
    const shadowReason = shadowReasonOf(item);
    const suggestedModel = str(item, "suggestedModel");
    return {
      ok: true,
      httpStatus: 200,
      reservationId,
      tenantId,
      period: str(item, "period") ?? "",
      requestedModel: requested,
      approvedModel: approved,
      estMicroUsd: est,
      downgraded: approved !== requested,
      ...(tenantStatus === undefined ? {} : { tenantStatus }),
      ...(shadowMode ? { shadowMode: true } : {}),
      ...(shadowDecision === undefined ? {} : { shadowDecision }),
      ...(shadowReason === undefined ? {} : { shadowReason }),
      ...(suggestedModel === undefined ? {} : { suggestedModel }),
      expiresAt: new Date(expires * 1000).toISOString(),
      idempotent: true,
      events: [],
    };
  }
  return {
    ok: false,
    httpStatus: 409,
    error: "IDEMPOTENCY_CONFLICT",
    body: { error: "IDEMPOTENCY_CONFLICT", reservationId, tenantId, status: status ?? null },
    events: [],
  };
}

export function runDeniedResult(
  prepared: ReserveRequest,
  est: number,
  scope: "run" | "root_run",
  run: Item | undefined,
): ReserveResult {
  const targetCap = scope === "root_run" ? prepared.maxRootRunMicroUsd : prepared.runHardCapMicroUsd;
  return {
    ok: false,
    httpStatus: 429,
    error: "RUN_BUDGET_EXCEEDED",
    body: {
      error: "RUN_BUDGET_EXCEEDED",
      tenantId: prepared.tenantId,
      runId: prepared.runId ?? null,
      hardCapMicroUsd: num(run ?? {}, "hardCapMicroUsd") ?? targetCap ?? 0,
      spentMicroUsd: num(run ?? {}, "spentMicroUsd") ?? 0,
      reservedMicroUsd: num(run ?? {}, "reservedMicroUsd") ?? 0,
      requestedMicroUsd: est,
      ...(scope === "root_run" ? { scope, rootRunId: prepared.rootRunId ?? null } : {}),
    },
    events: [],
  };
}

export function budgetDeniedResult(
  prepared: ReserveRequest,
  ctx: Engine,
  cap: Item | undefined,
  primary: number,
  events: DomainEvent[],
): ReserveResult {
  return {
    ok: false,
    httpStatus: 429,
    error: "BUDGET_EXCEEDED",
    body: {
      error: "BUDGET_EXCEEDED",
      tenantId: prepared.tenantId,
      period: ctx.period,
      hardCapMicroUsd: num(cap ?? {}, "hardCapMicroUsd") ?? ctx.seedCap,
      spentMicroUsd: num(cap ?? {}, "spentMicroUsd") ?? 0,
      reservedMicroUsd: num(cap ?? {}, "reservedMicroUsd") ?? 0,
      requestedMicroUsd: primary,
    },
    events,
  };
}

export function blockedCapResult(
  prepared: ReserveRequest,
  ctx: Engine,
  cap: Item | undefined,
): ReserveResult | undefined {
  if (!cap && ctx.seedCap <= 0) {
    return {
      ok: false,
      httpStatus: 404,
      error: "TENANT_CAP_NOT_FOUND",
      body: { error: "TENANT_CAP_NOT_FOUND", tenantId: prepared.tenantId, period: ctx.period },
      events: [],
    };
  }
  if (str(cap ?? {}, "status") !== "FROZEN") return undefined;
  return {
    ok: false,
    httpStatus: 429,
    error: "TENANT_FROZEN",
    body: { error: "TENANT_FROZEN", tenantId: prepared.tenantId, period: ctx.period },
    events: [],
  };
}

export function settledResult(
  item: Item,
  request: SettleRequest,
  approvedModel: string,
  actual: number,
  settledAt: string,
  prevented: PreventedBreakdown,
): SettleResult {
  const nextStatus = request.outcome === "COMPLETED" ? "SETTLED" : "CANCELLED";
  const costCategory = costCategoryOf(item);
  return {
    ok: true,
    httpStatus: 200,
    idempotent: false,
    status: nextStatus,
    receipt: {
      reservationId: request.reservationId,
      tenantId: str(item, "tenantId") ?? "",
      period: str(item, "period") ?? "",
      requestedModel: str(item, "requestedModel") ?? "",
      approvedModel,
      actualMicroUsd: actual,
      settledAt,
      ...(costCategory === undefined ? {} : { costCategory }),
      ...(str(item, "status") === "EXPIRED" ? { settledAfterExpiry: true } : {}),
      ...(prevented.preventedMicroUsd > 0 ? { schema: RECEIPT_SCHEMA_VERSION, ...prevented } : {}),
    },
  };
}

export function quotePrimary(prepared: ReserveRequest, card: RateCard): number | undefined {
  if (prepared.estMicroUsd !== undefined) return prepared.estMicroUsd;
  return quoteModel(prepared.model, prepared, card);
}

export function quoteModel(model: string, prepared: ReserveRequest, card: RateCard): number | undefined {
  const entry = lookupRate(card, model);
  if (!entry) return undefined;
  const tokens: TokenCounts = {
    input: prepared.estimatedInputTokens,
    output: prepared.maxOutputTokens,
    cacheRead: prepared.cacheReadTokens,
    cacheWrite: prepared.cacheWriteTokens,
    reasoning: prepared.reasoningTokens,
  };
  return estimateMicroUsd(tokens, scaleLongContext(entry, totalContextInputTokens(tokens)));
}

export function actualOf(request: SettleRequest, approvedModel: string, card: RateCard): number | undefined {
  if (request.outcome !== "COMPLETED") return 0;
  if (request.actualMicroUsd !== undefined) return request.actualMicroUsd;
  const entry = lookupRate(card, approvedModel);
  if (!entry) return undefined;
  const tokens: TokenCounts = {
    input: request.inputTokens,
    output: request.outputTokens,
    cacheRead: request.cacheReadTokens,
    cacheWrite: request.cacheWriteTokens,
    reasoning: request.reasoningTokens,
  };
  return estimateMicroUsd(tokens, scaleLongContext(entry, totalContextInputTokens(tokens)));
}

export function preventedOf(
  item: Item,
  request: SettleRequest,
  actual: number,
  card: RateCard,
): PreventedBreakdown {
  const requestedModel = str(item, "requestedModel") ?? "";
  const approvedModel = str(item, "approvedModel") ?? "";
  let fallback = 0;
  if (request.outcome === "COMPLETED" && requestedModel !== approvedModel) {
    const requested = lookupRate(card, requestedModel);
    const approved = lookupRate(card, approvedModel);
    if (requested && approved) {
      const tokens: TokenCounts = {
        input: request.inputTokens,
        output: request.outputTokens,
        cacheRead: request.cacheReadTokens,
        cacheWrite: request.cacheWriteTokens,
        reasoning: request.reasoningTokens,
      };
      const totalInput = totalContextInputTokens(tokens);
      fallback = fallbackSavingsMicroUsd(
        estimateMicroUsd(tokens, scaleLongContext(requested, totalInput)),
        estimateMicroUsd(tokens, scaleLongContext(approved, totalInput)),
      );
    }
  }
  const loop =
    request.isSalvageTurn === true
      ? estimatedLoopSavingsMicroUsd({
          maxExpectedLoopSteps: request.maxExpectedLoopSteps ?? 10,
          salvageTriggerStep: request.salvageTriggerStep ?? 3,
          preSalvageStepEstMicroUsd: request.preSalvageStepEstMicroUsd ?? num(item, "estMicroUsd") ?? 0,
          actualMicroUsd: actual,
        })
      : 0;
  return {
    fallbackSavingsMicroUsd: fallback,
    estimatedLoopSavingsMicroUsd: loop,
    preventedMicroUsd: fallback + loop,
  };
}

export function fingerprintOf(prepared: ReserveRequest): string {
  return requestFingerprint({
    tenantId: prepared.tenantId,
    model: prepared.model,
    maxOutputTokens: prepared.maxOutputTokens,
    estimatedInputTokens: prepared.estimatedInputTokens,
    cacheReadTokens: prepared.cacheReadTokens,
    cacheWriteTokens: prepared.cacheWriteTokens,
    reasoningTokens: prepared.reasoningTokens,
    estMicroUsd: prepared.estMicroUsd,
    runId: prepared.runId,
    runHardCapMicroUsd: prepared.runHardCapMicroUsd,
    stepFingerprint: prepared.stepFingerprint,
    maxIdenticalStepRepeats: prepared.maxIdenticalStepRepeats,
    rootRunId: prepared.rootRunId,
    maxRootRunMicroUsd: prepared.maxRootRunMicroUsd,
    actionName: prepared.actionName,
    costCategory: prepared.costCategory,
    leaseTtlSeconds: prepared.reservationLeaseTtlSeconds,
  });
}

export function receiptFrom(item: Item): SettlementReceipt {
  const costCategory = costCategoryOf(item);
  const prevented = num(item, "preventedMicroUsd");
  return {
    reservationId: str(item, "reservationId") ?? "",
    tenantId: str(item, "tenantId") ?? "",
    period: str(item, "period") ?? "",
    requestedModel: str(item, "requestedModel") ?? "",
    approvedModel: str(item, "approvedModel") ?? "",
    actualMicroUsd: num(item, "actualMicroUsd") ?? 0,
    settledAt: str(item, "settledAt") ?? str(item, "createdAt") ?? "",
    ...(costCategory === undefined ? {} : { costCategory }),
    ...(bool(item, "settledAfterExpiry") === true ? { settledAfterExpiry: true } : {}),
    ...(prevented !== undefined && prevented > 0
      ? {
          schema: RECEIPT_SCHEMA_VERSION,
          fallbackSavingsMicroUsd: num(item, "fallbackSavingsMicroUsd") ?? 0,
          estimatedLoopSavingsMicroUsd: num(item, "estimatedLoopSavingsMicroUsd") ?? 0,
          preventedMicroUsd: prevented,
        }
      : {}),
  };
}
