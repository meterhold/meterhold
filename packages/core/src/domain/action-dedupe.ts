import { epochSeconds, periodOf } from "../ports/clock.js";
import type { ReserveRequest, SettleRequest } from "./schemas.js";
import { boundReceiptSummary, judgeDedupe, type DedupeRecord } from "./dedupe-key.js";
import { applySettle, capMapKey, type EngineConfig, type MemoryDb } from "./state-machine.js";
import type { ReserveResult, SettlementReceipt } from "./types.js";

export { boundReceiptSummary } from "./dedupe-key.js";

function addPrevented(db: MemoryDb, tenantId: string, period: string, amount: number): void {
  const cap = db.caps.get(capMapKey(tenantId, period));
  if (!cap || amount <= 0) return;
  cap.preventedMicroUsd = (cap.preventedMicroUsd ?? 0) + amount;
}

function releaseExpired(db: MemoryDb, record: DedupeRecord, config: EngineConfig): boolean {
  if (record.reservationId) {
    const reservation = db.reservations.get(record.reservationId);
    if (reservation && (reservation.status === "OPEN" || reservation.status === "EXPIRED")) {
      const settled = applySettle(
        db,
        {
          reservationId: record.reservationId,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          outcome: "CANCELLED",
        },
        config,
      );
      if (!settled.ok) return false;
    }
  }
  record.status = "RELEASED";
  record.ttl = epochSeconds(config.now) + 60;
  db.dedupes.set(record.dedupeKey, record);
  return true;
}

function replayResult(prepared: ReserveRequest, record: DedupeRecord, period: string, holdMicroUsd: number): ReserveResult {
  return {
    ok: true,
    httpStatus: 200,
    reservationId: record.reservationId ?? `res_${record.dedupeKey.slice(0, 32)}`,
    tenantId: prepared.tenantId,
    period,
    requestedModel: prepared.model,
    approvedModel: prepared.model,
    estMicroUsd: 0,
    downgraded: false,
    expiresAt: new Date(record.ttl * 1000).toISOString(),
    idempotent: true,
    decision: "DEDUPED_REPLAY",
    chargedMicroUsd: 0,
    preventedMicroUsd: holdMicroUsd,
    ...(record.cachedReceipt === undefined ? {} : { cachedReceipt: record.cachedReceipt }),
    events: [],
  };
}

/** Stop the reserve when another worker owns the lease or the tool already committed. */
export function gateActionDedupe(db: MemoryDb, prepared: ReserveRequest, config: EngineConfig): ReserveResult | undefined {
  if (prepared.dedupeKey === undefined) return undefined;
  const nowEpoch = epochSeconds(config.now);
  const period = periodOf(config.now);
  const verdict = judgeDedupe(db.dedupes.get(prepared.dedupeKey), nowEpoch);
  if (verdict.kind === "conflict") {
    return {
      ok: false,
      httpStatus: 409,
      error: "IN_FLIGHT_CONFLICT",
      body: { error: "IN_FLIGHT_CONFLICT", decision: "IN_FLIGHT_CONFLICT", retryAfterMs: verdict.retryAfterMs },
      events: [],
    };
  }
  if (verdict.kind === "replay") {
    const holdMicroUsd = prepared.estMicroUsd ?? verdict.record.holdMicroUsd;
    addPrevented(db, prepared.tenantId, period, holdMicroUsd);
    return replayResult(prepared, verdict.record, period, holdMicroUsd);
  }
  if (verdict.kind === "release" && !releaseExpired(db, verdict.record, config)) {
    return { ok: false, httpStatus: 500, error: "INTERNAL", body: { error: "INTERNAL" }, events: [] };
  }
  return undefined;
}

export function armInFlight(db: MemoryDb, prepared: ReserveRequest, reservationId: string, now: Date): void {
  if (prepared.dedupeKey === undefined) return;
  const nowEpoch = epochSeconds(now);
  const lease = prepared.leaseTtlSeconds ?? 90;
  const receiptTtl = prepared.receiptTtlSeconds ?? 86_400;
  const record: DedupeRecord = {
    dedupeKey: prepared.dedupeKey,
    tenantId: prepared.tenantId,
    status: "IN_FLIGHT",
    leaseExpiresAtEpoch: nowEpoch + lease,
    ttl: nowEpoch + lease,
    reservationId,
    holdMicroUsd: prepared.estMicroUsd ?? 0,
    receiptTtlSeconds: receiptTtl,
  };
  db.dedupes.set(prepared.dedupeKey, record);
  const reservation = db.reservations.get(reservationId);
  if (!reservation) return;
  reservation.dedupeKey = prepared.dedupeKey;
  reservation.receiptTtlSeconds = receiptTtl;
}

export function syncSettledDedupe(db: MemoryDb, request: SettleRequest, receipt: SettlementReceipt, now: Date): void {
  const key = db.reservations.get(request.reservationId)?.dedupeKey;
  if (key === undefined) return;
  const record = db.dedupes.get(key);
  if (!record) return;
  const nowEpoch = epochSeconds(now);
  if (request.outcome !== "COMPLETED") {
    record.status = "RELEASED";
    record.ttl = nowEpoch + 60;
    return;
  }
  const summary = boundReceiptSummary(request.receiptSummary ?? JSON.stringify(receipt));
  record.status = "COMMITTED";
  record.ttl = nowEpoch + record.receiptTtlSeconds;
  record.leaseExpiresAtEpoch = record.ttl;
  record.receiptSummary = summary;
  record.cachedReceipt = {
    receiptSummary: summary,
    reservationId: receipt.reservationId,
    actualMicroUsd: receipt.actualMicroUsd,
  };
}
