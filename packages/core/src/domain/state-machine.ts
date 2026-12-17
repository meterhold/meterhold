import { crossesSoftWarn, estimateMicroUsd, fitsBudget } from "./estimator.js";
import {
  requestFingerprint,
  reservationIdFor,
  type FingerprintInput,
} from "./fingerprint.js";
import { appendFingerprint, evaluateLoop, loopApplies } from "./loop-detector.js";
import type { RateCard, TokenCounts } from "./types.js";
import {
  EVENT_SOURCE,
  type CapRecord,
  type DomainEvent,
  type LedgerRecord,
  type ReservationRecord,
  type ReserveFailure,
  type ReserveResult,
  type ReserveSuccess,
  type RunRecord,
  type SettleFailure,
  type SettleResult,
  type SettlementReceipt,
  type SpendGateErrorCode,
  type StatusResult,
  type TenantStatusBody,
} from "./types.js";
import type { ReserveRequest, SettleRequest } from "./schemas.js";
import { epochSeconds, endOfBillingMonthEpoch, periodOf } from "../ports/clock.js";

export interface MemoryDb {
  caps: Map<string, CapRecord>;
  reservations: Map<string, ReservationRecord>;
  runs: Map<string, RunRecord>;
  ledger: LedgerRecord[];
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
  now: Date;
  newReservationId: () => string;
}

export function createMemoryDb(): MemoryDb {
  return {
    caps: new Map(),
    reservations: new Map(),
    runs: new Map(),
    ledger: [],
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
  const override = config.tenantCaps?.[tenantId];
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
  const entry = card[prepared.model];
  if (!entry) return undefined;
  return estimateMicroUsd(tokensFor(prepared), entry);
}

function quoteModel(model: string, prepared: ReserveRequest, card: RateCard): number | undefined {
  const entry = card[model];
  if (!entry) return undefined;
  return estimateMicroUsd(tokensFor(prepared), entry);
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
  };
  return requestFingerprint(input);
}

function suggestRescue(
  cap: CapRecord | undefined,
  seed: Seed,
  card: RateCard,
  model: string,
): string | undefined {
  return cap?.fallbackModel ?? seed.fallback ?? card[model]?.fallbackModel;
}

function failure(
  httpStatus: ReserveFailure["httpStatus"],
  error: SpendGateErrorCode,
  fields: Record<string, unknown>,
  events: DomainEvent[] = [],
): ReserveFailure {
  return { ok: false, httpStatus, error, body: { error, ...fields }, events };
}

function settleFailure(
  httpStatus: SettleFailure["httpStatus"],
  error: SpendGateErrorCode,
  fields: Record<string, unknown>,
): SettleFailure {
  return { ok: false, httpStatus, error, body: { error, ...fields } };
}

type RejectReason = "dup" | "cap" | "run" | "missing";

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

function attemptCommit(db: MemoryDb, input: CommitInput): { ok: true; cap: CapRecord } | { ok: false; reason: RejectReason } {
  if (db.reservations.has(input.reservationId)) return { ok: false, reason: "dup" };

  const nowIso = input.now.toISOString();
  const nowEpoch = epochSeconds(input.now);
  const capId = capMapKey(input.prepared.tenantId, input.period);
  const existingCap = db.caps.get(capId);
  let nextCap: CapRecord;

  if (!existingCap) {
    if (input.seed.hardCap <= 0) return { ok: false, reason: "missing" };
    if (!fitsBudget(0, 0, input.est, input.seed.hardCap)) return { ok: false, reason: "cap" };
    nextCap = {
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
  } else {
    if (existingCap.status === "FROZEN") return { ok: false, reason: "cap" };
    if (!input.allowThrottled && existingCap.status !== "ACTIVE") return { ok: false, reason: "cap" };
    if (input.allowThrottled && existingCap.status !== "ACTIVE" && existingCap.status !== "THROTTLED") {
      return { ok: false, reason: "cap" };
    }
    const headroom =
      existingCap.headroomMicroUsd ??
      existingCap.hardCapMicroUsd - existingCap.spentMicroUsd - existingCap.reservedMicroUsd;
    if (headroom < input.est) {
      return { ok: false, reason: "cap" };
    }
    nextCap = {
      ...existingCap,
      reservedMicroUsd: existingCap.reservedMicroUsd + input.est,
      headroomMicroUsd: headroom - input.est,
      softWarnPct: existingCap.softWarnPct || input.softWarnPct,
      updatedAt: nowIso,
      ...(existingCap.fallbackModel === undefined && input.seed.fallback !== undefined
        ? { fallbackModel: input.seed.fallback }
        : {}),
    };
  }

  let nextRun: RunRecord | undefined;
  if (input.prepared.runId !== undefined && input.prepared.runHardCapMicroUsd !== undefined) {
    const runId = runMapKey(input.prepared.tenantId, input.prepared.runId);
    const existingRun = db.runs.get(runId);
    if (!existingRun) {
      if (!fitsBudget(0, 0, input.est, input.prepared.runHardCapMicroUsd)) {
        return { ok: false, reason: "run" };
      }
      nextRun = {
        tenantId: input.prepared.tenantId,
        runId: input.prepared.runId,
        hardCapMicroUsd: input.prepared.runHardCapMicroUsd,
        spentMicroUsd: 0,
        reservedMicroUsd: input.est,
        headroomMicroUsd: input.prepared.runHardCapMicroUsd - input.est,
        recentFingerprints: input.window ?? [],
        lastEstInputTokens: input.prepared.estimatedInputTokens,
        ttl: nowEpoch + 86_400,
      };
    } else {
      const runHeadroom =
        existingRun.headroomMicroUsd ??
        existingRun.hardCapMicroUsd - existingRun.spentMicroUsd - existingRun.reservedMicroUsd;
      if (runHeadroom < input.est) {
        return { ok: false, reason: "run" };
      }
      nextRun = {
        ...existingRun,
        reservedMicroUsd: existingRun.reservedMicroUsd + input.est,
        headroomMicroUsd: runHeadroom - input.est,
        recentFingerprints: input.window ?? existingRun.recentFingerprints,
        lastEstInputTokens: input.prepared.estimatedInputTokens,
        ttl: nowEpoch + 86_400,
      };
    }
  }

  const expiresAtEpoch = nowEpoch + 900;
  const reservation: ReservationRecord = {
    reservationId: input.reservationId,
    tenantId: input.prepared.tenantId,
    period: input.period,
    requestedModel: input.prepared.model,
    approvedModel: input.approvedModel,
    estMicroUsd: input.est,
    requestFingerprint: input.fingerprint,
    ...(input.prepared.runId === undefined ? {} : { runId: input.prepared.runId }),
    status: "OPEN",
    expiresAtEpoch,
    ttl: Math.max(expiresAtEpoch + 3600, endOfBillingMonthEpoch(input.period) + 3600),
    createdAt: nowIso,
    ...(input.prepared.idempotencyKey === undefined
      ? {}
      : { idempotencyKey: input.prepared.idempotencyKey }),
  };

  db.caps.set(capId, nextCap);
  if (nextRun && input.prepared.runId) {
    db.runs.set(runMapKey(input.prepared.tenantId, input.prepared.runId), nextRun);
  }
  db.reservations.set(input.reservationId, reservation);
  return { ok: true, cap: nextCap };
}

function successFrom(
  reservation: ReservationRecord,
  idempotent: boolean,
  events: DomainEvent[],
): ReserveSuccess {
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

function finishCommit(cap: CapRecord, reservationId: string, db: MemoryDb, nowEpoch: number): ReserveSuccess {
  const reservation = db.reservations.get(reservationId);
  if (!reservation) {
    throw new Error("reservation missing after commit");
  }
  const events: DomainEvent[] = [];
  if (claimSoftWarn(cap, nowEpoch)) events.push(softWarnEvent(cap));
  return successFrom(reservation, false, events);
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
    return successFrom(existing, true, []);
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

export function reclaimReservation(
  db: MemoryDb,
  reservationId: string,
  nowEpoch: number,
  nowIso: string,
): "reclaimed" | "raced" {
  const res = db.reservations.get(reservationId);
  if (!res || res.status !== "OPEN" || res.expiresAtEpoch > nowEpoch) return "raced";
  const cap = db.caps.get(capMapKey(res.tenantId, res.period));
  if (!cap || cap.reservedMicroUsd < res.estMicroUsd) return "raced";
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
  return "reclaimed";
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
  if (primary === undefined) {
    return failure(400, "UNKNOWN_MODEL", { model: prepared.model });
  }
  const fingerprint = fingerprintOf(prepared);
  const reservationId = prepared.idempotencyKey
    ? reservationIdFor(prepared.tenantId, prepared.idempotencyKey)
    : config.newReservationId();

  let window: string[] | undefined;
  if (loopApplies(prepared.stepFingerprint) && prepared.runId) {
    const run = db.runs.get(runMapKey(prepared.tenantId, prepared.runId));
    const recent = run?.recentFingerprints ?? [];
    const verdict = evaluateLoop(recent, prepared.stepFingerprint, prepared.maxIdenticalStepRepeats);
    if (verdict.detected) {
      const cap = db.caps.get(capMapKey(prepared.tenantId, period));
      return failure(
        429,
        "LOOP_DETECTED",
        {
          pattern: verdict.pattern,
          tenantId: prepared.tenantId,
          runId: prepared.runId,
          suggestedRescueModel: suggestRescue(cap, seed, config.rateCard, prepared.model) ?? null,
        },
        [],
      );
    }
    window = appendFingerprint(recent, prepared.stepFingerprint);
  }

  const commitBase: CommitInput = {
    prepared,
    fingerprint,
    reservationId,
    approvedModel: prepared.model,
    est: primary,
    allowThrottled: false,
    window,
    period,
    now: config.now,
    seed,
    softWarnPct: config.softWarnPct,
  };

  const primaryAttempt = attemptCommit(db, commitBase);
  if (primaryAttempt.ok) return finishCommit(primaryAttempt.cap, reservationId, db, nowEpoch);
  if (primaryAttempt.reason === "dup") return resolveDuplicate(db, reservationId, fingerprint, prepared.tenantId);
  if (primaryAttempt.reason === "run") return runDenied(prepared, primary, db);

  if (!retried) {
    const reclaimed = reclaimExpired(db, prepared.tenantId, period, nowEpoch, config.now.toISOString());
    if (shouldRetryAfterReclaim(reclaimed.reclaimedCount, reclaimed.racedCount)) {
      return applyReserve(db, prepared, config, true);
    }
  }

  const cap = db.caps.get(capMapKey(prepared.tenantId, period));
  if (!cap && seed.hardCap <= 0) {
    return failure(404, "TENANT_CAP_NOT_FOUND", { tenantId: prepared.tenantId, period });
  }
  if (cap?.status === "FROZEN") {
    return failure(429, "TENANT_FROZEN", { tenantId: prepared.tenantId, period }, []);
  }

  const fallbackModel = suggestRescue(cap, seed, config.rateCard, prepared.model);
  if (fallbackModel && fallbackModel !== prepared.model) {
    const fallbackEst = quoteModel(fallbackModel, prepared, config.rateCard);
    const throttled = cap?.status === "THROTTLED";
    if (fallbackEst !== undefined && (throttled || fallbackEst < primary)) {
      const fallbackAttempt = attemptCommit(db, {
        ...commitBase,
        approvedModel: fallbackModel,
        est: fallbackEst,
        allowThrottled: true,
      });
      if (fallbackAttempt.ok) return finishCommit(fallbackAttempt.cap, reservationId, db, nowEpoch);
      if (fallbackAttempt.reason === "dup") {
        return resolveDuplicate(db, reservationId, fingerprint, prepared.tenantId);
      }
      if (fallbackAttempt.reason === "run") return runDenied(prepared, fallbackEst, db);
    }
  }

  const events: DomainEvent[] = [];
  if (cap && claimBreachAlert(cap, nowEpoch, config.breachAlertCooldownSeconds)) {
    events.push(breachEvent(cap, primary));
  }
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

function receiptOf(reservation: ReservationRecord): SettlementReceipt {
  return {
    reservationId: reservation.reservationId,
    tenantId: reservation.tenantId,
    period: reservation.period,
    requestedModel: reservation.requestedModel,
    approvedModel: reservation.approvedModel,
    actualMicroUsd: reservation.actualMicroUsd ?? 0,
    settledAt: reservation.settledAt ?? reservation.createdAt,
  };
}

function actualOf(reservation: ReservationRecord, request: SettleRequest, card: RateCard): number | undefined {
  if (request.outcome === "CANCELLED") return 0;
  if (request.actualMicroUsd !== undefined) return request.actualMicroUsd;
  const entry = card[reservation.approvedModel];
  if (!entry) return undefined;
  return estimateMicroUsd(
    {
      input: request.inputTokens,
      output: request.outputTokens,
      cacheRead: request.cacheReadTokens,
      cacheWrite: request.cacheWriteTokens,
      reasoning: request.reasoningTokens,
    },
    entry,
  );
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

  const nowIso = config.now.toISOString();
  const nowEpoch = epochSeconds(config.now);
  const nextStatus = request.outcome === "CANCELLED" ? "CANCELLED" : "SETTLED";
  const cap = db.caps.get(capMapKey(reservation.tenantId, reservation.period));
  if (!cap) return settleFailure(500, "INTERNAL", { reservationId: reservation.reservationId });

  if (reservation.status === "OPEN") {
    if (cap.reservedMicroUsd < reservation.estMicroUsd) {
      return settleFailure(500, "INTERNAL", { reservationId: reservation.reservationId });
    }
    cap.reservedMicroUsd -= reservation.estMicroUsd;
    cap.spentMicroUsd += actual;
    cap.headroomMicroUsd =
      (cap.headroomMicroUsd ?? 0) + (reservation.estMicroUsd - actual);
    cap.updatedAt = nowIso;
    if (reservation.runId) {
      const run = db.runs.get(runMapKey(reservation.tenantId, reservation.runId));
      if (run && run.reservedMicroUsd >= reservation.estMicroUsd) {
        run.reservedMicroUsd -= reservation.estMicroUsd;
        run.spentMicroUsd += actual;
        run.headroomMicroUsd =
          (run.headroomMicroUsd ?? 0) + (reservation.estMicroUsd - actual);
      }
    }
  } else if (reservation.status === "EXPIRED") {
    cap.spentMicroUsd += actual;
    cap.headroomMicroUsd = (cap.headroomMicroUsd ?? 0) - actual;
    cap.updatedAt = nowIso;
    if (reservation.runId) {
      const run = db.runs.get(runMapKey(reservation.tenantId, reservation.runId));
      if (run) {
        run.spentMicroUsd += actual;
        run.headroomMicroUsd = (run.headroomMicroUsd ?? 0) - actual;
      }
    }
  } else {
    return settleFailure(500, "INTERNAL", { reservationId: reservation.reservationId });
  }

  reservation.status = nextStatus;
  reservation.actualMicroUsd = actual;
  reservation.settledAt = nowIso;
  reservation.ttl = nowEpoch + 604_800;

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
    outcome: request.outcome,
    createdAt: nowIso,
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
  };
  return { ok: true, httpStatus: 200, body };
}
