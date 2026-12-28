import { crossesSoftWarn, estimateMicroUsd, fitsBudget } from "./estimator.js";
import { lookupRate, scaleLongContext, totalContextInputTokens } from "./rate-card.js";
import {
  RECEIPT_SCHEMA_VERSION,
  estimatedLoopSavingsMicroUsd,
  fallbackSavingsMicroUsd,
} from "./receipt.js";
import {
  requestFingerprint,
  reservationIdFor,
  type FingerprintInput,
} from "./fingerprint.js";
import { appendFingerprint, evaluateLoop, loopApplies } from "./loop-detector.js";
import { classifyShadowVerdict, isShadowActive, type ShadowVerdict } from "./shadow-policy.js";
import {
  EVENT_SOURCE,
  costBucketAttr,
  type CapRecord,
  type DomainEvent,
  type EnforcementMode,
  type LedgerRecord,
  type RateCard,
  type ReservationRecord,
  type ReserveFailure,
  type ReserveResult,
  type ReserveSuccess,
  type RunRecord,
  type SettleFailure,
  type SettleResult,
  type SettlementReceipt,
  type MeterHoldErrorCode,
  type StatusResult,
  type TenantStatusBody,
  type TokenCounts,
} from "./types.js";
import { boundReceiptSummary, type DedupeRecord } from "./dedupe-key.js";
import {
  DEFAULT_RESERVATION_LEASE_TTL_SECONDS,
  type ReserveRequest,
  type SettleRequest,
} from "./schemas.js";
import { epochSeconds, endOfBillingMonthEpoch, periodOf } from "../ports/clock.js";

export interface MemoryDb {
  caps: Map<string, CapRecord>;
  reservations: Map<string, ReservationRecord>;
  runs: Map<string, RunRecord>;
  ledger: LedgerRecord[];
  dedupes: Map<string, DedupeRecord>;
}

export interface TenantCapSeed {
  hardCapMicroUsd: number;
  fallbackModel?: string;
}

export interface EngineConfig {
  defaultHardCapMicroUsd: number;
  tenantCaps?: Record<string, TenantCapSeed>;
  rateCard: RateCard;
  breachAlertCooldownSeconds: number;
  softWarnPct: number;
  autoThrottleOnSoftWarn?: boolean;
  enforcementMode?: EnforcementMode;
  now: Date;
  newReservationId: () => string;
}

export function createMemoryDb(): MemoryDb {
  return {
    caps: new Map(),
    reservations: new Map(),
    runs: new Map(),
    ledger: [],
    dedupes: new Map(),
  };
}

export function capMapKey(tenantId: string, period: string): string {
  return `${tenantId}#${period}`;
}

export function runMapKey(tenantId: string, runId: string): string {
  return `${tenantId}#${runId}`;
}

export function ledgerPk(tenantId: string, period: string): string {
  return `TENANT#${tenantId}#LEDGER#${period}`;
}

export function ledgerSk(settledAtIso: string, reservationId: string): string {
  return `TX#${settledAtIso}#${reservationId}`;
}

export function shouldRetryAfterReclaim(reclaimedCount: number, racedCount: number): boolean {
  return reclaimedCount + racedCount > 0;
}

export function sumLedger(db: MemoryDb, tenantId: string, period: string): number {
  return db.ledger
    .filter((entry) => entry.tenantId === tenantId && entry.period === period)
    .reduce((sum, entry) => sum + entry.actualMicroUsd, 0);
}

interface Seed {
  hardCap: number;
  fallback?: string;
}

function seedFor(tenantId: string, config: EngineConfig): Seed {
  const override =
    config.tenantCaps !== undefined && Object.hasOwn(config.tenantCaps, tenantId)
      ? config.tenantCaps[tenantId]
      : undefined;
  if (override) {
    return { hardCap: override.hardCapMicroUsd, fallback: override.fallbackModel };
  }
  return { hardCap: config.defaultHardCapMicroUsd };
}

function tokensFor(prepared: ReserveRequest): TokenCounts {
  return {
    input: prepared.estimatedInputTokens,
    output: prepared.maxOutputTokens,
    cacheRead: prepared.cacheReadTokens,
    cacheWrite: prepared.cacheWriteTokens,
    reasoning: prepared.reasoningTokens,
  };
}

function quotePrimary(prepared: ReserveRequest, card: RateCard): number | undefined {
  if (prepared.estMicroUsd !== undefined) return prepared.estMicroUsd;
  const entry = lookupRate(card, prepared.model);
  if (!entry) return undefined;
  const tokens = tokensFor(prepared);
  return estimateMicroUsd(tokens, scaleLongContext(entry, totalContextInputTokens(tokens)));
}

function quoteModel(model: string, prepared: ReserveRequest, card: RateCard): number | undefined {
  const entry = lookupRate(card, model);
  if (!entry) return undefined;
  const tokens = tokensFor(prepared);
  return estimateMicroUsd(tokens, scaleLongContext(entry, totalContextInputTokens(tokens)));
}

function fingerprintOf(prepared: ReserveRequest): string {
  const input: FingerprintInput = {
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
  };
  return requestFingerprint(input);
}

function suggestRescue(
  cap: CapRecord | undefined,
  seed: Seed,
  card: RateCard,
  model: string,
): string | undefined {
  return cap?.fallbackModel ?? seed.fallback ?? lookupRate(card, model)?.fallbackModel;
}

function failure(
  httpStatus: ReserveFailure["httpStatus"],
  error: MeterHoldErrorCode,
  fields: Record<string, unknown>,
  events: DomainEvent[] = [],
): ReserveFailure {
  return { ok: false, httpStatus, error, body: { error, ...fields }, events };
}

function settleFailure(
  httpStatus: SettleFailure["httpStatus"],
  error: MeterHoldErrorCode,
  fields: Record<string, unknown>,
): SettleFailure {
  return { ok: false, httpStatus, error, body: { error, ...fields } };
}

type RejectReason = "dup" | "cap" | "run" | "root" | "missing";

interface CommitInput {
  prepared: ReserveRequest;
  fingerprint: string;
  reservationId: string;
  approvedModel: string;
  est: number;
  allowThrottled: boolean;
  window?: string[];
  period: string;
  now: Date;
  seed: Seed;
  softWarnPct: number;
}

function capAllowsReserve(status: CapRecord["status"], allowThrottled: boolean): boolean {
  if (status === "FROZEN") return false;
  if (allowThrottled) return status === "ACTIVE" || status === "THROTTLED";
  return status === "ACTIVE";
}

function seedCap(input: CommitInput, nowIso: string): { ok: true; cap: CapRecord } | { ok: false; reason: RejectReason } {
  if (input.seed.hardCap <= 0) return { ok: false, reason: "missing" };
  if (!fitsBudget(0, 0, input.est, input.seed.hardCap)) return { ok: false, reason: "cap" };
  return {
    ok: true,
    cap: {
      tenantId: input.prepared.tenantId,
      period: input.period,
      hardCapMicroUsd: input.seed.hardCap,
      spentMicroUsd: 0,
      reservedMicroUsd: input.est,
      headroomMicroUsd: input.seed.hardCap - input.est,
      ...(input.seed.fallback === undefined ? {} : { fallbackModel: input.seed.fallback }),
      status: "ACTIVE",
      softWarnPct: input.softWarnPct,
      updatedAt: nowIso,
    },
  };
}

function debitCap(
  existingCap: CapRecord,
  input: CommitInput,
  nowIso: string,
): { ok: true; cap: CapRecord } | { ok: false; reason: RejectReason } {
  if (!capAllowsReserve(existingCap.status, input.allowThrottled)) return { ok: false, reason: "cap" };
  const headroom =
    existingCap.headroomMicroUsd ??
    existingCap.hardCapMicroUsd - existingCap.spentMicroUsd - existingCap.reservedMicroUsd;
  if (headroom < input.est) return { ok: false, reason: "cap" };
  return {
    ok: true,
    cap: {
      ...existingCap,
      reservedMicroUsd: existingCap.reservedMicroUsd + input.est,
      headroomMicroUsd: headroom - input.est,
      updatedAt: nowIso,
      ...(existingCap.fallbackModel === undefined && input.seed.fallback !== undefined
        ? { fallbackModel: input.seed.fallback }
        : {}),
    },
  };
}

function debitRun(
  db: MemoryDb,
  input: CommitInput,
  nowEpoch: number,
): { ok: true; run?: RunRecord } | { ok: false; reason: "run" } {
  if (input.prepared.runId === undefined || input.prepared.runHardCapMicroUsd === undefined) return { ok: true };
  const existingRun = db.runs.get(runMapKey(input.prepared.tenantId, input.prepared.runId));
  if (!existingRun) {
    if (!fitsBudget(0, 0, input.est, input.prepared.runHardCapMicroUsd)) return { ok: false, reason: "run" };
    return {
      ok: true,
      run: {
        tenantId: input.prepared.tenantId,
        runId: input.prepared.runId,
        hardCapMicroUsd: input.prepared.runHardCapMicroUsd,
        spentMicroUsd: 0,
        reservedMicroUsd: input.est,
        headroomMicroUsd: input.prepared.runHardCapMicroUsd - input.est,
        recentFingerprints: input.window ?? [],
        lastEstInputTokens: input.prepared.estimatedInputTokens,
        ttl: nowEpoch + 86_400,
      },
    };
  }
  const runHeadroom =
    existingRun.headroomMicroUsd ??
    existingRun.hardCapMicroUsd - existingRun.spentMicroUsd - existingRun.reservedMicroUsd;
  if (runHeadroom < input.est) return { ok: false, reason: "run" };
  return {
    ok: true,
    run: {
      ...existingRun,
      reservedMicroUsd: existingRun.reservedMicroUsd + input.est,
      headroomMicroUsd: runHeadroom - input.est,
      recentFingerprints: input.window ?? existingRun.recentFingerprints,
      lastEstInputTokens: input.prepared.estimatedInputTokens,
      ttl: nowEpoch + 86_400,
    },
  };
}

function attemptCommit(db: MemoryDb, input: CommitInput): { ok: true; cap: CapRecord } | { ok: false; reason: RejectReason } {
  if (db.reservations.has(input.reservationId)) return { ok: false, reason: "dup" };
  const nowIso = input.now.toISOString();
  const nowEpoch = epochSeconds(input.now);
  const existingCap = db.caps.get(capMapKey(input.prepared.tenantId, input.period));
  const capResult = existingCap ? debitCap(existingCap, input, nowIso) : seedCap(input, nowIso);
  if (!capResult.ok) return capResult;
  const runResult = debitRun(db, input, nowEpoch);
  if (!runResult.ok) return runResult;
  const rootResult = debitRoot(db, input, nowEpoch);
  if (!rootResult.ok) return rootResult;

  const expiresAtEpoch =
    nowEpoch + (input.prepared.reservationLeaseTtlSeconds ?? DEFAULT_RESERVATION_LEASE_TTL_SECONDS);
  db.caps.set(capMapKey(input.prepared.tenantId, input.period), capResult.cap);
  if (runResult.run && input.prepared.runId) {
    db.runs.set(runMapKey(input.prepared.tenantId, input.prepared.runId), runResult.run);
  }
  if (rootResult.run && input.prepared.rootRunId) {
    db.runs.set(runMapKey(input.prepared.tenantId, input.prepared.rootRunId), rootResult.run);
  }
  db.reservations.set(input.reservationId, openReservation(input, expiresAtEpoch, nowIso));
  return { ok: true, cap: capResult.cap };
}

function debitRoot(
  db: MemoryDb,
  input: CommitInput,
  nowEpoch: number,
): { ok: true; run?: RunRecord } | { ok: false; reason: "root" } {
  const rootId = input.prepared.rootRunId;
  const rootCap = input.prepared.maxRootRunMicroUsd;
  if (rootId === undefined || rootCap === undefined || rootId === input.prepared.runId) return { ok: true };
  const existingRun = db.runs.get(runMapKey(input.prepared.tenantId, rootId));
  if (!existingRun) {
    if (!fitsBudget(0, 0, input.est, rootCap)) return { ok: false, reason: "root" };
    return {
      ok: true,
      run: {
        tenantId: input.prepared.tenantId,
        runId: rootId,
        hardCapMicroUsd: rootCap,
        spentMicroUsd: 0,
        reservedMicroUsd: input.est,
        headroomMicroUsd: rootCap - input.est,
        recentFingerprints: [],
        ttl: nowEpoch + 86_400,
      },
    };
  }
  const headroom =
    existingRun.headroomMicroUsd ??
    existingRun.hardCapMicroUsd - existingRun.spentMicroUsd - existingRun.reservedMicroUsd;
  if (headroom < input.est) return { ok: false, reason: "root" };
  return {
    ok: true,
    run: {
      ...existingRun,
      reservedMicroUsd: existingRun.reservedMicroUsd + input.est,
      headroomMicroUsd: headroom - input.est,
      ttl: nowEpoch + 86_400,
    },
  };
}

function openReservation(input: CommitInput, expiresAtEpoch: number, nowIso: string): ReservationRecord {
  return {
    reservationId: input.reservationId,
    tenantId: input.prepared.tenantId,
    period: input.period,
    requestedModel: input.prepared.model,
    approvedModel: input.approvedModel,
    estMicroUsd: input.est,
    requestFingerprint: input.fingerprint,
    ...(input.prepared.runId === undefined ? {} : { runId: input.prepared.runId }),
    ...(input.prepared.rootRunId === undefined ? {} : { rootRunId: input.prepared.rootRunId }),
    status: "OPEN",
    expiresAtEpoch,
    ttl: Math.max(expiresAtEpoch + 3600, endOfBillingMonthEpoch(input.period) + 3600),
    createdAt: nowIso,
    ...(input.prepared.idempotencyKey === undefined ? {} : { idempotencyKey: input.prepared.idempotencyKey }),
    ...(input.prepared.costCategory === undefined ? {} : { costCategory: input.prepared.costCategory }),
  };
}

function activeTenantStatus(cap: CapRecord | undefined): ReserveSuccess["tenantStatus"] {
  if (cap?.status === "ACTIVE" || cap?.status === "THROTTLED" || cap?.status === "SHADOW") {
    return cap.status;
  }
  return undefined;
}

function successFrom(
  reservation: ReservationRecord,
  idempotent: boolean,
  events: DomainEvent[],
  cap?: CapRecord,
): ReserveSuccess {
  const tenantStatus = activeTenantStatus(cap);
  return {
    ok: true,
    httpStatus: 200,
    reservationId: reservation.reservationId,
    tenantId: reservation.tenantId,
    period: reservation.period,
    requestedModel: reservation.requestedModel,
    approvedModel: reservation.approvedModel,
    estMicroUsd: reservation.estMicroUsd,
    downgraded: reservation.approvedModel !== reservation.requestedModel,
    ...(tenantStatus === undefined ? {} : { tenantStatus }),
    ...(reservation.shadowMode === true ? { shadowMode: true } : {}),
    ...(reservation.shadowDecision === undefined ? {} : { shadowDecision: reservation.shadowDecision }),
    ...(reservation.shadowReason === undefined ? {} : { shadowReason: reservation.shadowReason }),
    ...(reservation.suggestedModel === undefined ? {} : { suggestedModel: reservation.suggestedModel }),
    expiresAt: new Date(reservation.expiresAtEpoch * 1000).toISOString(),
    idempotent,
    events,
  };
}

export function claimSoftWarn(cap: CapRecord, nowEpoch: number): boolean {
  if (cap.lastWarnAlertEpoch !== undefined) return false;
  if (!crossesSoftWarn(cap.spentMicroUsd, cap.reservedMicroUsd, cap.hardCapMicroUsd, cap.softWarnPct)) {
    return false;
  }
  cap.lastWarnAlertEpoch = nowEpoch;
  return true;
}

export function claimBreachAlert(cap: CapRecord, nowEpoch: number, cooldownSeconds: number): boolean {
  if (
    cap.lastBreachAlertEpoch !== undefined &&
    nowEpoch - cap.lastBreachAlertEpoch < cooldownSeconds
  ) {
    return false;
  }
  cap.lastBreachAlertEpoch = nowEpoch;
  return true;
}

function softWarnEvent(cap: CapRecord): DomainEvent {
  return {
    source: EVENT_SOURCE,
    detailType: "BudgetThresholdReached",
    detail: {
      tenantId: cap.tenantId,
      period: cap.period,
      hardCapMicroUsd: cap.hardCapMicroUsd,
      spentMicroUsd: cap.spentMicroUsd,
      reservedMicroUsd: cap.reservedMicroUsd,
      softWarnPct: cap.softWarnPct,
    },
  };
}

function breachEvent(cap: CapRecord, requestedMicroUsd: number): DomainEvent {
  return {
    source: EVENT_SOURCE,
    detailType: "BudgetBreached",
    detail: {
      tenantId: cap.tenantId,
      period: cap.period,
      hardCapMicroUsd: cap.hardCapMicroUsd,
      spentMicroUsd: cap.spentMicroUsd,
      reservedMicroUsd: cap.reservedMicroUsd,
      requestedMicroUsd,
    },
  };
}

function finishCommit(
  cap: CapRecord,
  reservationId: string,
  db: MemoryDb,
  nowEpoch: number,
  autoThrottleOnSoftWarn = false,
  shadowOptions?: {
    shadowActive: boolean;
    emitBreachAlert: boolean;
    breachAlertCooldownSeconds: number;
    requestedMicroUsd: number;
  },
): ReserveSuccess {
  const reservation = db.reservations.get(reservationId);
  if (!reservation) {
    throw new Error("reservation missing after commit");
  }
  const shadowActive = shadowOptions?.shadowActive === true || cap.status === "SHADOW";
  const events: DomainEvent[] = [];
  if (claimSoftWarn(cap, nowEpoch)) {
    events.push(softWarnEvent(cap));
    if (!shadowActive && autoThrottleOnSoftWarn && cap.status === "ACTIVE") {
      cap.status = "THROTTLED";
    }
  }
  if (
    shadowOptions?.emitBreachAlert === true &&
    claimBreachAlert(cap, nowEpoch, shadowOptions.breachAlertCooldownSeconds)
  ) {
    events.push(breachEvent(cap, shadowOptions.requestedMicroUsd));
  }
  return successFrom(reservation, false, events, cap);
}

function resolveDuplicate(
  db: MemoryDb,
  reservationId: string,
  fingerprint: string,
  tenantId: string,
): ReserveResult {
  const existing = db.reservations.get(reservationId);
  if (!existing) {
    return failure(409, "IDEMPOTENCY_CONFLICT", { reservationId, tenantId });
  }
  if (existing.status === "OPEN" && existing.requestFingerprint === fingerprint) {
    const cap = db.caps.get(capMapKey(existing.tenantId, existing.period));
    return successFrom(existing, true, [], cap);
  }
  return failure(409, "IDEMPOTENCY_CONFLICT", {
    reservationId,
    tenantId,
    status: existing.status,
  });
}

function runDenied(
  prepared: ReserveRequest,
  est: number,
  db: MemoryDb,
): ReserveFailure {
  const run =
    prepared.runId === undefined
      ? undefined
      : db.runs.get(runMapKey(prepared.tenantId, prepared.runId));
  return failure(
    429,
    "RUN_BUDGET_EXCEEDED",
    {
      tenantId: prepared.tenantId,
      runId: prepared.runId ?? null,
      hardCapMicroUsd: run?.hardCapMicroUsd ?? prepared.runHardCapMicroUsd ?? 0,
      spentMicroUsd: run?.spentMicroUsd ?? 0,
      reservedMicroUsd: run?.reservedMicroUsd ?? 0,
      requestedMicroUsd: est,
    },
    [],
  );
}

function rootDenied(prepared: ReserveRequest, est: number, db: MemoryDb): ReserveFailure {
  const rootId = prepared.rootRunId;
  const run = rootId === undefined ? undefined : db.runs.get(runMapKey(prepared.tenantId, rootId));
  return failure(
    429,
    "RUN_BUDGET_EXCEEDED",
    {
      tenantId: prepared.tenantId,
      runId: prepared.runId ?? null,
      rootRunId: rootId ?? null,
      scope: "root_run",
      hardCapMicroUsd: run?.hardCapMicroUsd ?? prepared.maxRootRunMicroUsd ?? 0,
      spentMicroUsd: run?.spentMicroUsd ?? 0,
      reservedMicroUsd: run?.reservedMicroUsd ?? 0,
      requestedMicroUsd: est,
    },
    [],
  );
}

export function expireOpenReservation(
  db: MemoryDb,
  res: ReservationRecord,
  nowEpoch: number,
  nowIso: string,
): boolean {
  if (res.status !== "OPEN") return false;
  const cap = db.caps.get(capMapKey(res.tenantId, res.period));
  if (!cap || cap.reservedMicroUsd < res.estMicroUsd) return false;
  res.status = "EXPIRED";
  res.ttl = nowEpoch + 604_800;
  cap.reservedMicroUsd -= res.estMicroUsd;
  cap.headroomMicroUsd = (cap.headroomMicroUsd ?? 0) + res.estMicroUsd;
  cap.updatedAt = nowIso;
  if (res.runId) {
    const run = db.runs.get(runMapKey(res.tenantId, res.runId));
    if (run && run.reservedMicroUsd >= res.estMicroUsd) {
      run.reservedMicroUsd -= res.estMicroUsd;
      run.headroomMicroUsd = (run.headroomMicroUsd ?? 0) + res.estMicroUsd;
    }
  }
  if (res.rootRunId && res.rootRunId !== res.runId) {
    const rootRun = db.runs.get(runMapKey(res.tenantId, res.rootRunId));
    if (rootRun && rootRun.reservedMicroUsd >= res.estMicroUsd) {
      rootRun.reservedMicroUsd -= res.estMicroUsd;
      rootRun.headroomMicroUsd = (rootRun.headroomMicroUsd ?? 0) + res.estMicroUsd;
    }
  }
  return true;
}

export function reclaimReservation(
  db: MemoryDb,
  reservationId: string,
  nowEpoch: number,
  nowIso: string,
): "reclaimed" | "raced" {
  const res = db.reservations.get(reservationId);
  if (res?.status !== "OPEN" || res.expiresAtEpoch > nowEpoch) return "raced";
  return expireOpenReservation(db, res, nowEpoch, nowIso) ? "reclaimed" : "raced";
}

export function reclaimExpired(
  db: MemoryDb,
  tenantId: string,
  period: string,
  nowEpoch: number,
  nowIso: string,
): { reclaimedCount: number; racedCount: number } {
  const candidates: string[] = [];
  for (const reservation of db.reservations.values()) {
    if (reservation.tenantId !== tenantId || reservation.period !== period) continue;
    if (reservation.status !== "OPEN" || reservation.expiresAtEpoch > nowEpoch) continue;
    candidates.push(reservation.reservationId);
    if (candidates.length === 25) break;
  }
  let reclaimedCount = 0;
  let racedCount = 0;
  for (const id of candidates) {
    const outcome = reclaimReservation(db, id, nowEpoch, nowIso);
    if (outcome === "reclaimed") reclaimedCount += 1;
    else racedCount += 1;
  }
  return { reclaimedCount, racedCount };
}

function loopWindow(
  db: MemoryDb,
  prepared: ReserveRequest,
  period: string,
  seed: Seed,
  card: RateCard,
): { ok: true; window?: string[] } | { ok: false; result: ReserveResult } {
  if (!loopApplies(prepared.stepFingerprint) || prepared.runId === undefined) return { ok: true };
  const run = db.runs.get(runMapKey(prepared.tenantId, prepared.runId));
  const recent = run?.recentFingerprints ?? [];
  const verdict = evaluateLoop(recent, prepared.stepFingerprint, prepared.maxIdenticalStepRepeats);
  if (!verdict.detected) return { ok: true, window: appendFingerprint(recent, prepared.stepFingerprint) };
  const cap = db.caps.get(capMapKey(prepared.tenantId, period));
  return {
    ok: false,
    result: failure(
      429,
      "LOOP_DETECTED",
      {
        pattern: verdict.pattern,
        tenantId: prepared.tenantId,
        runId: prepared.runId,
        suggestedRescueModel: suggestRescue(cap, seed, card, prepared.model) ?? null,
      },
      [],
    ),
  };
}

function fallbackReserve(
  db: MemoryDb,
  input: {
    commitBase: CommitInput;
    cap: CapRecord | undefined;
    seed: Seed;
    card: RateCard;
    primary: number;
    prepared: ReserveRequest;
    nowEpoch: number;
    autoThrottleOnSoftWarn: boolean;
  },
): ReserveResult | undefined {
  const { commitBase, cap, seed, card, primary, prepared, nowEpoch, autoThrottleOnSoftWarn } = input;
  if (prepared.kind === "action") return undefined;
  const fallbackModel = suggestRescue(cap, seed, card, prepared.model);
  if (!fallbackModel || fallbackModel === prepared.model) return undefined;
  const fallbackEst = quoteModel(fallbackModel, prepared, card);
  const cheaper = cap?.status === "THROTTLED" || (fallbackEst !== undefined && fallbackEst < primary);
  if (fallbackEst === undefined || !cheaper) return undefined;
  const fallbackAttempt = attemptCommit(db, {
    ...commitBase,
    approvedModel: fallbackModel,
    est: fallbackEst,
    allowThrottled: true,
  });
  if (fallbackAttempt.ok) {
    return finishCommit(fallbackAttempt.cap, commitBase.reservationId, db, nowEpoch, autoThrottleOnSoftWarn);
  }
  if (fallbackAttempt.reason === "dup") {
    return resolveDuplicate(db, commitBase.reservationId, commitBase.fingerprint, prepared.tenantId);
  }
  if (fallbackAttempt.reason === "run") return runDenied(prepared, fallbackEst, db);
  if (fallbackAttempt.reason === "root") return rootDenied(prepared, fallbackEst, db);
  return undefined;
}

function budgetExceeded(
  db: MemoryDb,
  cap: CapRecord | undefined,
  seed: Seed,
  prepared: ReserveRequest,
  period: string,
  primary: number,
  nowEpoch: number,
  cooldown: number,
  softWarnPct: number,
): ReserveResult {
  let active = cap;
  if (!active && seed.hardCap > 0) {
    active = {
      tenantId: prepared.tenantId,
      period,
      hardCapMicroUsd: seed.hardCap,
      spentMicroUsd: 0,
      reservedMicroUsd: 0,
      headroomMicroUsd: seed.hardCap,
      ...(seed.fallback === undefined ? {} : { fallbackModel: seed.fallback }),
      status: "ACTIVE",
      softWarnPct,
      updatedAt: new Date(nowEpoch * 1000).toISOString(),
    };
    db.caps.set(capMapKey(prepared.tenantId, period), active);
  }
  const events: DomainEvent[] = [];
  if (active) {
    active.deniedRequestsCount = (active.deniedRequestsCount ?? 0) + 1;
    active.blockedBurstMicroUsd = (active.blockedBurstMicroUsd ?? 0) + primary;
  }
  if (active && claimBreachAlert(active, nowEpoch, cooldown)) events.push(breachEvent(active, primary));
  return failure(
    429,
    "BUDGET_EXCEEDED",
    {
      tenantId: prepared.tenantId,
      period,
      hardCapMicroUsd: cap?.hardCapMicroUsd ?? seed.hardCap,
      spentMicroUsd: cap?.spentMicroUsd ?? 0,
      reservedMicroUsd: cap?.reservedMicroUsd ?? 0,
      requestedMicroUsd: primary,
    },
    events,
  );
}

function wouldExceedRunCaps(db: MemoryDb, prepared: ReserveRequest, est: number): boolean {
  if (prepared.runId !== undefined && prepared.runHardCapMicroUsd !== undefined) {
    const existingRun = db.runs.get(runMapKey(prepared.tenantId, prepared.runId));
    if (!existingRun) {
      if (!fitsBudget(0, 0, est, prepared.runHardCapMicroUsd)) return true;
    } else {
      const headroom =
        existingRun.headroomMicroUsd ??
        existingRun.hardCapMicroUsd - existingRun.spentMicroUsd - existingRun.reservedMicroUsd;
      if (headroom < est) return true;
    }
  }
  const rootId = prepared.rootRunId;
  const rootCap = prepared.maxRootRunMicroUsd;
  if (rootId !== undefined && rootCap !== undefined && rootId !== prepared.runId) {
    const existingRoot = db.runs.get(runMapKey(prepared.tenantId, rootId));
    if (!existingRoot) {
      if (!fitsBudget(0, 0, est, rootCap)) return true;
    } else {
      const headroom =
        existingRoot.headroomMicroUsd ??
        existingRoot.hardCapMicroUsd - existingRoot.spentMicroUsd - existingRoot.reservedMicroUsd;
      if (headroom < est) return true;
    }
  }
  return false;
}

function commitShadowReservation(
  db: MemoryDb,
  input: CommitInput,
  existingCap: CapRecord | undefined,
  verdict: ShadowVerdict,
): { ok: true; cap: CapRecord } | { ok: false; reason: "dup" } {
  if (db.reservations.has(input.reservationId)) return { ok: false, reason: "dup" };
  const nowIso = input.now.toISOString();
  const nowEpoch = epochSeconds(input.now);

  let cap: CapRecord;
  if (existingCap) {
    const headroom =
      existingCap.headroomMicroUsd ??
      existingCap.hardCapMicroUsd - existingCap.spentMicroUsd - existingCap.reservedMicroUsd;
    cap = {
      ...existingCap,
      reservedMicroUsd: existingCap.reservedMicroUsd + input.est,
      headroomMicroUsd: headroom - input.est,
      updatedAt: nowIso,
      ...(existingCap.fallbackModel === undefined && input.seed.fallback !== undefined
        ? { fallbackModel: input.seed.fallback }
        : {}),
    };
  } else {
    cap = {
      tenantId: input.prepared.tenantId,
      period: input.period,
      hardCapMicroUsd: input.seed.hardCap,
      spentMicroUsd: 0,
      reservedMicroUsd: input.est,
      headroomMicroUsd: input.seed.hardCap - input.est,
      ...(input.seed.fallback === undefined ? {} : { fallbackModel: input.seed.fallback }),
      status: "ACTIVE",
      softWarnPct: input.softWarnPct,
      updatedAt: nowIso,
    };
  }

  if (verdict.shadowDecision === "WOULD_DENY") {
    cap.wouldBlockMicroUsd = (cap.wouldBlockMicroUsd ?? 0) + input.est;
    cap.shadowDeniedCount = (cap.shadowDeniedCount ?? 0) + 1;
  } else if (verdict.shadowDecision === "WOULD_DOWNGRADE") {
    cap.shadowDowngradedCount = (cap.shadowDowngradedCount ?? 0) + 1;
  }

  db.caps.set(capMapKey(input.prepared.tenantId, input.period), cap);

  if (input.prepared.runId !== undefined && input.prepared.runHardCapMicroUsd !== undefined) {
    const runKey = runMapKey(input.prepared.tenantId, input.prepared.runId);
    const existingRun = db.runs.get(runKey);
    if (!existingRun) {
      db.runs.set(runKey, {
        tenantId: input.prepared.tenantId,
        runId: input.prepared.runId,
        hardCapMicroUsd: input.prepared.runHardCapMicroUsd,
        spentMicroUsd: 0,
        reservedMicroUsd: input.est,
        headroomMicroUsd: input.prepared.runHardCapMicroUsd - input.est,
        recentFingerprints: input.window ?? [],
        lastEstInputTokens: input.prepared.estimatedInputTokens,
        ttl: nowEpoch + 86_400,
      });
    } else {
      const runHeadroom =
        existingRun.headroomMicroUsd ??
        existingRun.hardCapMicroUsd - existingRun.spentMicroUsd - existingRun.reservedMicroUsd;
      db.runs.set(runKey, {
        ...existingRun,
        reservedMicroUsd: existingRun.reservedMicroUsd + input.est,
        headroomMicroUsd: runHeadroom - input.est,
        recentFingerprints: input.window ?? existingRun.recentFingerprints,
        lastEstInputTokens: input.prepared.estimatedInputTokens,
        ttl: nowEpoch + 86_400,
      });
    }
  }

  const rootId = input.prepared.rootRunId;
  const rootCap = input.prepared.maxRootRunMicroUsd;
  if (rootId !== undefined && rootCap !== undefined && rootId !== input.prepared.runId) {
    const rootKey = runMapKey(input.prepared.tenantId, rootId);
    const existingRoot = db.runs.get(rootKey);
    if (!existingRoot) {
      db.runs.set(rootKey, {
        tenantId: input.prepared.tenantId,
        runId: rootId,
        hardCapMicroUsd: rootCap,
        spentMicroUsd: 0,
        reservedMicroUsd: input.est,
        headroomMicroUsd: rootCap - input.est,
        recentFingerprints: [],
        ttl: nowEpoch + 86_400,
      });
    } else {
      const rootHeadroom =
        existingRoot.headroomMicroUsd ??
        existingRoot.hardCapMicroUsd - existingRoot.spentMicroUsd - existingRoot.reservedMicroUsd;
      db.runs.set(rootKey, {
        ...existingRoot,
        reservedMicroUsd: existingRoot.reservedMicroUsd + input.est,
        headroomMicroUsd: rootHeadroom - input.est,
        ttl: nowEpoch + 86_400,
      });
    }
  }

  const expiresAtEpoch =
    nowEpoch + (input.prepared.reservationLeaseTtlSeconds ?? DEFAULT_RESERVATION_LEASE_TTL_SECONDS);
  const reservation: ReservationRecord = {
    ...openReservation(input, expiresAtEpoch, nowIso),
    shadowMode: true,
    ...(verdict.shadowDecision === undefined ? {} : { shadowDecision: verdict.shadowDecision }),
    ...(verdict.shadowReason === undefined ? {} : { shadowReason: verdict.shadowReason }),
    ...(verdict.suggestedModel === undefined ? {} : { suggestedModel: verdict.suggestedModel }),
  };
  db.reservations.set(input.reservationId, reservation);
  return { ok: true, cap };
}

function applyShadowReserve(
  db: MemoryDb,
  prepared: ReserveRequest,
  config: EngineConfig,
  context: {
    period: string;
    nowEpoch: number;
    seed: Seed;
    primary: number;
    fingerprint: string;
    existingCap: CapRecord | undefined;
    retried: boolean;
  },
): ReserveResult {
  const { period, nowEpoch, seed, primary, fingerprint, existingCap, retried } = context;
  if (!existingCap && seed.hardCap <= 0) {
    return failure(404, "TENANT_CAP_NOT_FOUND", { tenantId: prepared.tenantId, period });
  }

  const hardCapMicroUsd = existingCap?.hardCapMicroUsd ?? seed.hardCap;
  const spentMicroUsd = existingCap?.spentMicroUsd ?? 0;
  const reservedMicroUsd = existingCap?.reservedMicroUsd ?? 0;
  const softWarnPct = existingCap?.softWarnPct ?? config.softWarnPct;
  const globalShadow = config.enforcementMode === "shadow";
  const autoThrottleOnSoftWarn = config.autoThrottleOnSoftWarn ?? false;

  const runExceeded = wouldExceedRunCaps(db, prepared, primary);
  const capOverflow = !fitsBudget(spentMicroUsd, reservedMicroUsd, primary, hardCapMicroUsd);
  const softWarnCrossed =
    globalShadow &&
    autoThrottleOnSoftWarn &&
    crossesSoftWarn(spentMicroUsd, reservedMicroUsd, hardCapMicroUsd, softWarnPct);

  if (
    (runExceeded || capOverflow || softWarnCrossed) &&
    reclaimAndRetry(db, prepared, config, period, nowEpoch, retried)
  ) {
    return applyReserve(db, prepared, config, true);
  }

  let loopDetected = false;
  let window: string[] | undefined;
  if (loopApplies(prepared.stepFingerprint) && prepared.runId !== undefined) {
    const run = db.runs.get(runMapKey(prepared.tenantId, prepared.runId));
    const recent = run?.recentFingerprints ?? [];
    loopDetected = evaluateLoop(
      recent,
      prepared.stepFingerprint,
      prepared.maxIdenticalStepRepeats,
    ).detected;
    window = appendFingerprint(recent, prepared.stepFingerprint);
  }

  const rescueModel =
    prepared.kind === "action"
      ? undefined
      : suggestRescue(existingCap, seed, config.rateCard, prepared.model);
  const rescueEstMicroUsd =
    rescueModel !== undefined && rescueModel !== prepared.model
      ? quoteModel(rescueModel, prepared, config.rateCard)
      : undefined;

  const verdict = classifyShadowVerdict({
    kind: prepared.kind,
    requestedModel: prepared.model,
    primaryEstMicroUsd: primary,
    rescueModel,
    rescueEstMicroUsd,
    capStatus: existingCap?.status ?? "ACTIVE",
    spentMicroUsd,
    reservedMicroUsd,
    hardCapMicroUsd,
    softWarnPct,
    loopDetected,
    runExceeded,
    globalShadow,
    autoThrottleOnSoftWarn,
  });

  const reservationId = prepared.idempotencyKey
    ? reservationIdFor(prepared.tenantId, prepared.idempotencyKey)
    : config.newReservationId();
  const committed = commitShadowReservation(
    db,
    {
      prepared,
      fingerprint,
      reservationId,
      approvedModel: prepared.model,
      est: primary,
      allowThrottled: true,
      window,
      period,
      now: config.now,
      seed,
      softWarnPct: config.softWarnPct,
    },
    existingCap,
    verdict,
  );
  if (!committed.ok) {
    return resolveDuplicate(db, reservationId, fingerprint, prepared.tenantId);
  }
  return finishCommit(
    committed.cap,
    reservationId,
    db,
    nowEpoch,
    autoThrottleOnSoftWarn,
    {
      shadowActive: true,
      emitBreachAlert: verdict.emitBreachAlert,
      breachAlertCooldownSeconds: config.breachAlertCooldownSeconds,
      requestedMicroUsd: primary,
    },
  );
}

export function applyReserve(
  db: MemoryDb,
  prepared: ReserveRequest,
  config: EngineConfig,
  retried = false,
): ReserveResult {
  const period = periodOf(config.now);
  const nowEpoch = epochSeconds(config.now);
  const seed = seedFor(prepared.tenantId, config);
  const primary = quotePrimary(prepared, config.rateCard);
  if (primary === undefined) return failure(400, "UNKNOWN_MODEL", { model: prepared.model });

  const fingerprint = fingerprintOf(prepared);
  if (prepared.idempotencyKey !== undefined) {
    const existingId = reservationIdFor(prepared.tenantId, prepared.idempotencyKey);
    if (db.reservations.has(existingId)) {
      return resolveDuplicate(db, existingId, fingerprint, prepared.tenantId);
    }
  }

  const existingCap = db.caps.get(capMapKey(prepared.tenantId, period));
  if (isShadowActive(config.enforcementMode, existingCap?.status)) {
    return applyShadowReserve(db, prepared, config, {
      period,
      nowEpoch,
      seed,
      primary,
      fingerprint,
      existingCap,
      retried,
    });
  }

  const loop = loopWindow(db, prepared, period, seed, config.rateCard);
  if (!loop.ok) return loop.result;

  const reservationId = prepared.idempotencyKey
    ? reservationIdFor(prepared.tenantId, prepared.idempotencyKey)
    : config.newReservationId();
  const rescue =
    prepared.kind === "action"
      ? undefined
      : suggestRescue(existingCap, seed, config.rateCard, prepared.model);
  const allowThrottled = rescue === undefined || rescue === prepared.model;
  const commitBase: CommitInput = {
    prepared,
    fingerprint,
    reservationId,
    approvedModel: prepared.model,
    est: primary,
    allowThrottled,
    window: loop.window,
    period,
    now: config.now,
    seed,
    softWarnPct: config.softWarnPct,
  };

  const autoThrottleOnSoftWarn = config.autoThrottleOnSoftWarn ?? false;
  const primaryAttempt = attemptCommit(db, commitBase);
  if (primaryAttempt.ok) {
    return finishCommit(primaryAttempt.cap, reservationId, db, nowEpoch, autoThrottleOnSoftWarn);
  }
  if (primaryAttempt.reason === "dup") return resolveDuplicate(db, reservationId, fingerprint, prepared.tenantId);
  if (
    (primaryAttempt.reason === "cap" ||
      primaryAttempt.reason === "run" ||
      primaryAttempt.reason === "root") &&
    reclaimAndRetry(db, prepared, config, period, nowEpoch, retried)
  ) {
    return applyReserve(db, prepared, config, true);
  }
  if (primaryAttempt.reason === "run") return runDenied(prepared, primary, db);
  if (primaryAttempt.reason === "root") return rootDenied(prepared, primary, db);

  const cap = db.caps.get(capMapKey(prepared.tenantId, period));
  if (!cap && seed.hardCap <= 0) {
    return failure(404, "TENANT_CAP_NOT_FOUND", { tenantId: prepared.tenantId, period });
  }
  if (cap?.status === "FROZEN") return failure(429, "TENANT_FROZEN", { tenantId: prepared.tenantId, period }, []);
  return (
    fallbackReserve(db, {
      commitBase,
      cap,
      seed,
      card: config.rateCard,
      primary,
      prepared,
      nowEpoch,
      autoThrottleOnSoftWarn,
    }) ??
    budgetExceeded(
      db,
      cap,
      seed,
      prepared,
      period,
      primary,
      nowEpoch,
      config.breachAlertCooldownSeconds,
      config.softWarnPct,
    )
  );
}

function reclaimAndRetry(
  db: MemoryDb,
  prepared: ReserveRequest,
  config: EngineConfig,
  period: string,
  nowEpoch: number,
  retried: boolean,
): boolean {
  if (retried) return false;
  const reclaimed = reclaimExpired(db, prepared.tenantId, period, nowEpoch, config.now.toISOString());
  return shouldRetryAfterReclaim(reclaimed.reclaimedCount, reclaimed.racedCount);
}

function receiptOf(reservation: ReservationRecord): SettlementReceipt {
  return {
    reservationId: reservation.reservationId,
    tenantId: reservation.tenantId,
    period: reservation.period,
    requestedModel: reservation.requestedModel,
    approvedModel: reservation.approvedModel,
    actualMicroUsd: reservation.actualMicroUsd ?? 0,
    settledAt: reservation.settledAt ?? reservation.createdAt,
    ...(reservation.costCategory === undefined ? {} : { costCategory: reservation.costCategory }),
    ...(reservation.settledAfterExpiry ? { settledAfterExpiry: true } : {}),
    ...(reservation.preventedMicroUsd === undefined
      ? {}
      : {
          schema: RECEIPT_SCHEMA_VERSION,
          fallbackSavingsMicroUsd: reservation.fallbackSavingsMicroUsd ?? 0,
          estimatedLoopSavingsMicroUsd: reservation.estimatedLoopSavingsMicroUsd ?? 0,
          preventedMicroUsd: reservation.preventedMicroUsd,
        }),
  };
}

function savingsOf(
  reservation: ReservationRecord,
  request: SettleRequest,
  card: RateCard,
  actual: number,
): { fallbackSavingsMicroUsd: number; estimatedLoopSavingsMicroUsd: number; preventedMicroUsd: number } {
  let fallback = 0;
  if (request.outcome === "COMPLETED" && reservation.requestedModel !== reservation.approvedModel) {
    const requested = lookupRate(card, reservation.requestedModel);
    const approved = lookupRate(card, reservation.approvedModel);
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
          preSalvageStepEstMicroUsd: request.preSalvageStepEstMicroUsd ?? reservation.estMicroUsd,
          actualMicroUsd: actual,
        })
      : 0;
  return {
    fallbackSavingsMicroUsd: fallback,
    estimatedLoopSavingsMicroUsd: loop,
    preventedMicroUsd: fallback + loop,
  };
}

function actualOf(reservation: ReservationRecord, request: SettleRequest, card: RateCard): number | undefined {
  if (request.outcome !== "COMPLETED") return 0;
  if (request.actualMicroUsd !== undefined) return request.actualMicroUsd;
  const entry = lookupRate(card, reservation.approvedModel);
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

function shiftHeadroom(current: number | undefined, delta: number): number {
  return (current ?? 0) + delta;
}

function captureRun(db: MemoryDb, reservation: ReservationRecord, actual: number, releaseHold: boolean): void {
  releaseRun(db, reservation.tenantId, reservation.runId, reservation.estMicroUsd, actual, releaseHold);
  if (reservation.rootRunId && reservation.rootRunId !== reservation.runId) {
    releaseRun(db, reservation.tenantId, reservation.rootRunId, reservation.estMicroUsd, actual, releaseHold);
  }
}

function releaseRun(
  db: MemoryDb,
  tenantId: string,
  runId: string | undefined,
  est: number,
  actual: number,
  releaseHold: boolean,
): void {
  if (runId === undefined) return;
  const run = db.runs.get(runMapKey(tenantId, runId));
  if (!run) return;
  if (releaseHold) {
    if (run.reservedMicroUsd < est) return;
    run.reservedMicroUsd -= est;
    run.headroomMicroUsd = shiftHeadroom(run.headroomMicroUsd, est - actual);
  } else {
    run.headroomMicroUsd = shiftHeadroom(run.headroomMicroUsd, -actual);
  }
  run.spentMicroUsd += actual;
}

function captureCap(
  db: MemoryDb,
  reservation: ReservationRecord,
  cap: CapRecord,
  actual: number,
  outcome: SettleRequest["outcome"],
  nowIso: string,
): boolean {
  if (reservation.status === "OPEN") {
    if (cap.reservedMicroUsd < reservation.estMicroUsd) return false;
    cap.reservedMicroUsd -= reservation.estMicroUsd;
    cap.spentMicroUsd += actual;
    cap.headroomMicroUsd = shiftHeadroom(cap.headroomMicroUsd, reservation.estMicroUsd - actual);
    if (outcome === "COMPLETED" && actual > 0) {
      const bucket = costBucketAttr(reservation.costCategory);
      cap[bucket] = (cap[bucket] ?? 0) + actual;
    }
    cap.updatedAt = nowIso;
    captureRun(db, reservation, actual, true);
    return true;
  }
  if (reservation.status !== "EXPIRED") return false;
  cap.spentMicroUsd += actual;
  cap.headroomMicroUsd = shiftHeadroom(cap.headroomMicroUsd, -actual);
  if (outcome === "COMPLETED" && actual > 0) {
    const bucket = costBucketAttr(reservation.costCategory);
    cap[bucket] = (cap[bucket] ?? 0) + actual;
  }
  cap.updatedAt = nowIso;
  captureRun(db, reservation, actual, false);
  return true;
}

export function applySettle(db: MemoryDb, request: SettleRequest, config: EngineConfig): SettleResult {
  const reservation = db.reservations.get(request.reservationId);
  if (!reservation) {
    return settleFailure(404, "RESERVATION_NOT_FOUND", { reservationId: request.reservationId });
  }
  if (reservation.status === "SETTLED" || reservation.status === "CANCELLED") {
    return {
      ok: true,
      httpStatus: 200,
      idempotent: true,
      status: reservation.status,
      receipt: receiptOf(reservation),
    };
  }

  const actual = actualOf(reservation, request, config.rateCard);
  if (actual === undefined) {
    return settleFailure(400, "UNKNOWN_MODEL", { model: reservation.approvedModel });
  }

  const wasExpired = reservation.status === "EXPIRED";
  const nowIso = config.now.toISOString();
  const nowEpoch = epochSeconds(config.now);
  const nextStatus = request.outcome === "COMPLETED" ? "SETTLED" : "CANCELLED";
  const cap = db.caps.get(capMapKey(reservation.tenantId, reservation.period));
  if (!cap || !captureCap(db, reservation, cap, actual, request.outcome, nowIso)) {
    return settleFailure(500, "INTERNAL", { reservationId: reservation.reservationId });
  }

  const savings = savingsOf(reservation, request, config.rateCard, actual);
  if (savings.preventedMicroUsd > 0) {
    cap.preventedMicroUsd = (cap.preventedMicroUsd ?? 0) + savings.preventedMicroUsd;
    reservation.fallbackSavingsMicroUsd = savings.fallbackSavingsMicroUsd;
    reservation.estimatedLoopSavingsMicroUsd = savings.estimatedLoopSavingsMicroUsd;
    reservation.preventedMicroUsd = savings.preventedMicroUsd;
  }
  const summary =
    request.receiptSummary === undefined ? undefined : boundReceiptSummary(request.receiptSummary);
  reservation.status = nextStatus;
  reservation.actualMicroUsd = actual;
  reservation.settledAt = nowIso;
  reservation.ttl = nowEpoch + 604_800;
  if (wasExpired) {
    reservation.settledAfterExpiry = true;
  }
  if (summary !== undefined) {
    reservation.receiptSummary = summary;
  }

  db.ledger.push({
    pk: ledgerPk(reservation.tenantId, reservation.period),
    sk: ledgerSk(nowIso, reservation.reservationId),
    reservationId: reservation.reservationId,
    tenantId: reservation.tenantId,
    period: reservation.period,
    requestedModel: reservation.requestedModel,
    approvedModel: reservation.approvedModel,
    inputTokens: request.inputTokens,
    outputTokens: request.outputTokens,
    cacheReadTokens: request.cacheReadTokens,
    cacheWriteTokens: request.cacheWriteTokens,
    reasoningTokens: request.reasoningTokens,
    estMicroUsd: reservation.estMicroUsd,
    actualMicroUsd: actual,
    ...(savings.preventedMicroUsd > 0 ? { preventedMicroUsd: savings.preventedMicroUsd } : {}),
    outcome: request.outcome,
    createdAt: nowIso,
    ...(reservation.costCategory === undefined ? {} : { costCategory: reservation.costCategory }),
    ...(wasExpired ? { settledAfterExpiry: true } : {}),
    ...(summary === undefined ? {} : { receiptSummary: summary }),
  });

  return {
    ok: true,
    httpStatus: 200,
    idempotent: false,
    status: nextStatus,
    receipt: receiptOf(reservation),
  };
}

export function readStatus(db: MemoryDb, tenantId: string, period: string): StatusResult {
  const cap = db.caps.get(capMapKey(tenantId, period));
  if (!cap) {
    return {
      ok: false,
      httpStatus: 404,
      error: "TENANT_CAP_NOT_FOUND",
      body: { error: "TENANT_CAP_NOT_FOUND", tenantId, period },
    };
  }
  const body: TenantStatusBody = {
    tenantId,
    period,
    hardCapMicroUsd: cap.hardCapMicroUsd,
    spentMicroUsd: cap.spentMicroUsd,
    reservedMicroUsd: cap.reservedMicroUsd,
    remainingMicroUsd: cap.hardCapMicroUsd - cap.spentMicroUsd - cap.reservedMicroUsd,
    status: cap.status,
    ...(cap.fallbackModel === undefined ? {} : { fallbackModel: cap.fallbackModel }),
    ...(cap.preventedMicroUsd === undefined ? {} : { preventedMicroUsd: cap.preventedMicroUsd }),
    ...(cap.blockedBurstMicroUsd === undefined ? {} : { blockedBurstMicroUsd: cap.blockedBurstMicroUsd }),
    ...(cap.deniedRequestsCount === undefined ? {} : { deniedRequestsCount: cap.deniedRequestsCount }),
    ...(cap.wouldBlockMicroUsd === undefined ? {} : { wouldBlockMicroUsd: cap.wouldBlockMicroUsd }),
    ...(cap.shadowDeniedCount === undefined ? {} : { shadowDeniedCount: cap.shadowDeniedCount }),
    ...(cap.shadowDowngradedCount === undefined
      ? {}
      : { shadowDowngradedCount: cap.shadowDowngradedCount }),
    ...(cap.cogsSpentMicroUsd === undefined ? {} : { cogsSpentMicroUsd: cap.cogsSpentMicroUsd }),
    ...(cap.rndSpentMicroUsd === undefined ? {} : { rndSpentMicroUsd: cap.rndSpentMicroUsd }),
    ...(cap.evalSpentMicroUsd === undefined ? {} : { evalSpentMicroUsd: cap.evalSpentMicroUsd }),
    ...(cap.unclassifiedSpentMicroUsd === undefined
      ? {}
      : { unclassifiedSpentMicroUsd: cap.unclassifiedSpentMicroUsd }),
  };
  return { ok: true, httpStatus: 200, body };
}
