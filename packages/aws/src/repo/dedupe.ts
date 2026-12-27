import {
  UpdateCommand,
  type DynamoDBDocumentClient,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import {
  DEFAULT_LEASE_TTL_SECONDS,
  DEFAULT_RECEIPT_TTL_SECONDS,
  boundReceiptSummary,
  judgeDedupe,
  type DedupeRecord,
  type ReserveRequest,
  type ReserveResult,
  type SettleRequest,
} from "@meterhold/core";
import type { CancellationReason } from "../cancellation-reasons.js";
import { META_SK, capSk, dedupePk, tenantPk } from "../keys.js";
import {
  isConditionalFailure,
  num,
  str,
  type Engine,
  type Item,
  type ReserveWrite,
} from "./types.js";

export interface DedupeDeps {
  doc: DynamoDBDocumentClient;
  tableName: string;
  getItem: (pk: string, sk: string) => Promise<Item | undefined>;
  releaseExpiredReservation: (reservationId: string) => Promise<void>;
}

export function dedupePut(
  tableName: string,
  input: ReserveWrite,
): NonNullable<TransactWriteCommandInput["TransactItems"]>[number] | undefined {
  const key = input.prepared.dedupeKey;
  if (key === undefined) return undefined;
  const lease = input.prepared.leaseTtlSeconds ?? DEFAULT_LEASE_TTL_SECONDS;
  const expires = input.ctx.nowEpoch + lease;
  return {
    Put: {
      TableName: tableName,
      Item: {
        PK: dedupePk(input.prepared.tenantId, key),
        SK: META_SK,
        dedupeKey: key,
        tenantId: input.prepared.tenantId,
        status: "IN_FLIGHT",
        leaseExpiresAtEpoch: expires,
        ttl: expires,
        reservationId: input.reservationId,
        holdMicroUsd: input.est,
        receiptTtlSeconds: input.prepared.receiptTtlSeconds ?? DEFAULT_RECEIPT_TTL_SECONDS,
      },
      ConditionExpression:
        "attribute_not_exists(PK) OR #status = :released OR (#status = :inflight AND leaseExpiresAtEpoch <= :now) OR (#status = :committed AND #ttl <= :now)",
      ExpressionAttributeNames: { "#status": "status", "#ttl": "ttl" },
      ExpressionAttributeValues: {
        ":released": "RELEASED",
        ":inflight": "IN_FLIGHT",
        ":committed": "COMMITTED",
        ":now": input.ctx.nowEpoch,
      },
    },
  };
}

export function dedupeFromItem(item: Item | undefined): DedupeRecord | undefined {
  if (!item) return undefined;
  const dedupeKey = str(item, "dedupeKey");
  const status = str(item, "status");
  if (dedupeKey === undefined) return undefined;
  if (status !== "IN_FLIGHT" && status !== "COMMITTED" && status !== "RELEASED") return undefined;
  const cached = item.cachedReceipt;
  const reservationId = str(item, "reservationId");
  const receiptSummary = str(item, "receiptSummary");
  return {
    dedupeKey,
    tenantId: str(item, "tenantId") ?? "",
    status,
    leaseExpiresAtEpoch: num(item, "leaseExpiresAtEpoch") ?? 0,
    ttl: num(item, "ttl") ?? 0,
    ...(reservationId === undefined ? {} : { reservationId }),
    holdMicroUsd: num(item, "holdMicroUsd") ?? 0,
    receiptTtlSeconds: num(item, "receiptTtlSeconds") ?? DEFAULT_RECEIPT_TTL_SECONDS,
    ...(receiptSummary === undefined ? {} : { receiptSummary }),
    ...(typeof cached === "object" && cached !== null && !Array.isArray(cached)
      ? { cachedReceipt: cached as Record<string, unknown> }
      : {}),
  };
}

export function dedupeSettle(
  tableName: string,
  item: Item,
  request: SettleRequest,
  actual: number,
  nowEpoch: number,
): NonNullable<TransactWriteCommandInput["TransactItems"]>[number] | undefined {
  const key = str(item, "dedupeKey");
  const tenantId = str(item, "tenantId");
  if (key === undefined || tenantId === undefined) return undefined;
  const completed = request.outcome === "COMPLETED";
  const summary = boundReceiptSummary(
    request.receiptSummary ?? JSON.stringify({ reservationId: request.reservationId, actualMicroUsd: actual }),
  );
  const ttl = completed
    ? nowEpoch + (num(item, "receiptTtlSeconds") ?? DEFAULT_RECEIPT_TTL_SECONDS)
    : nowEpoch + 60;
  if (!completed) {
    return {
      Update: {
        TableName: tableName,
        Key: { PK: dedupePk(tenantId, key), SK: META_SK },
        ConditionExpression: "reservationId = :resId AND (#status = :inflight OR #status = :released)",
        UpdateExpression: "SET #status = :released, #ttl = :ttl",
        ExpressionAttributeNames: { "#status": "status", "#ttl": "ttl" },
        ExpressionAttributeValues: {
          ":resId": request.reservationId,
          ":inflight": "IN_FLIGHT",
          ":released": "RELEASED",
          ":ttl": ttl,
        },
      },
    };
  }
  return {
    Update: {
      TableName: tableName,
      Key: { PK: dedupePk(tenantId, key), SK: META_SK },
      ConditionExpression: "reservationId = :resId AND (#status = :inflight OR #status = :committed)",
      UpdateExpression: "SET #status = :committed, #ttl = :ttl, receiptSummary = :summary, cachedReceipt = :cached",
      ExpressionAttributeNames: { "#status": "status", "#ttl": "ttl" },
      ExpressionAttributeValues: {
        ":resId": request.reservationId,
        ":inflight": "IN_FLIGHT",
        ":committed": "COMMITTED",
        ":ttl": ttl,
        ":summary": summary,
        ":cached": { receiptSummary: summary, reservationId: request.reservationId, actualMicroUsd: actual },
      },
    },
  };
}

export async function gateDedupe(
  deps: DedupeDeps,
  prepared: ReserveRequest,
  ctx: Engine,
): Promise<ReserveResult | undefined> {
  if (prepared.dedupeKey === undefined) return undefined;
  const record = dedupeFromItem(
    await deps.getItem(dedupePk(prepared.tenantId, prepared.dedupeKey), META_SK),
  );
  const verdict = judgeDedupe(record, ctx.nowEpoch);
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
    await addPrevented(deps.doc, deps.tableName, prepared.tenantId, ctx, holdMicroUsd);
    return {
      ok: true,
      httpStatus: 200,
      reservationId: verdict.record.reservationId ?? `res_${verdict.record.dedupeKey.slice(0, 32)}`,
      tenantId: prepared.tenantId,
      period: ctx.period,
      requestedModel: prepared.model,
      approvedModel: prepared.model,
      estMicroUsd: 0,
      downgraded: false,
      expiresAt: new Date(verdict.record.ttl * 1000).toISOString(),
      idempotent: true,
      decision: "DEDUPED_REPLAY",
      chargedMicroUsd: 0,
      preventedMicroUsd: holdMicroUsd,
      ...(verdict.record.cachedReceipt === undefined ? {} : { cachedReceipt: verdict.record.cachedReceipt }),
      events: [],
    };
  }
  if (verdict.kind === "release" && verdict.record.reservationId) {
    await deps.releaseExpiredReservation(verdict.record.reservationId);
  }
  return undefined;
}

export async function dedupeLoss(
  deps: DedupeDeps,
  prepared: ReserveRequest,
  ctx: Engine,
  result: { ok: boolean; reasons?: CancellationReason[] },
  itemCount: number,
): Promise<ReserveResult | undefined> {
  if (result.ok || prepared.dedupeKey === undefined) return undefined;
  if (result.reasons?.[itemCount - 1]?.Code !== "ConditionalCheckFailed") return undefined;
  return gateDedupe(deps, prepared, ctx);
}

async function addPrevented(
  doc: DynamoDBDocumentClient,
  tableName: string,
  tenantId: string,
  ctx: Engine,
  amount: number,
): Promise<void> {
  if (amount <= 0) return;
  try {
    await doc.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { PK: tenantPk(tenantId), SK: capSk(ctx.period) },
        ConditionExpression: "attribute_exists(PK)",
        UpdateExpression: "SET preventedMicroUsd = if_not_exists(preventedMicroUsd, :zero) + :inc, updatedAt = :now",
        ExpressionAttributeValues: { ":zero": 0, ":inc": amount, ":now": ctx.now.toISOString() },
      }),
    );
  } catch (error) {
    if (!isConditionalFailure(error)) throw error;
  }
}
