import {
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import {
  DEFAULT_RECEIPT_TTL_SECONDS,
  DEFAULT_RESERVATION_LEASE_TTL_SECONDS,
  boundReceiptSummary,
  costBucketAttr,
  endOfBillingMonthEpoch,
  softWarnHeadroom,
  type ReserveRequest,
} from "@meterhold/core";
import {
  classifyCancellation,
  onlyIndexFailed,
  type CancellationReason,
  type ReserveSlotLayout,
} from "../cancellation-reasons.js";
import {
  META_SK,
  capSk,
  ledgerPk,
  ledgerSk,
  openGsiPk,
  reservationPk,
  runPk,
  tenantPk,
} from "../keys.js";
import { dedupePut, dedupeSettle } from "./dedupe.js";
import {
  costCategoryOf,
  isCanceled,
  isConditionalFailure,
  num,
  str,
  type Engine,
  type Item,
  type ReserveWrite,
  type SettleWrite,
} from "./types.js";

function statusClause(allowThrottled: boolean): string {
  if (allowThrottled) return "(#status = :active OR #status = :throttled)";
  return "#status = :active";
}

function seededCapCondition(input: ReserveWrite, values: Record<string, unknown>): string {
  values[":seedCap"] = input.ctx.seedCap;
  values[":warnAt"] = input.warnAt ?? softWarnHeadroom(input.ctx.seedCap, input.ctx.softWarnPct);
  const live = `${statusClause(input.allowThrottled)} AND headroomMicroUsd >= :est`;
  return `(attribute_not_exists(PK) AND :est <= :seedCap) OR (${live})`;
}

function seededCapUpdate(input: ReserveWrite, values: Record<string, unknown>): string {
  values[":zero"] = 0;
  values[":seedCap"] = input.ctx.seedCap;
  values[":warnAt"] = input.warnAt ?? softWarnHeadroom(input.ctx.seedCap, input.ctx.softWarnPct);
  return "SET hardCapMicroUsd = if_not_exists(hardCapMicroUsd, :seedCap), spentMicroUsd = if_not_exists(spentMicroUsd, :zero), reservedMicroUsd = if_not_exists(reservedMicroUsd, :zero) + :est, headroomMicroUsd = if_not_exists(headroomMicroUsd, :seedCap) - :est, softWarnHeadroomMicroUsd = if_not_exists(softWarnHeadroomMicroUsd, :warnAt), #status = if_not_exists(#status, :active), softWarnPct = if_not_exists(softWarnPct, :softWarn), updatedAt = :now";
}

function existingCapCondition(input: ReserveWrite): string {
  return `attribute_exists(PK) AND ${statusClause(input.allowThrottled)} AND headroomMicroUsd >= :est`;
}

function existingCapUpdate(input: ReserveWrite, values: Record<string, unknown>): string {
  let update =
    "SET reservedMicroUsd = reservedMicroUsd + :est, headroomMicroUsd = headroomMicroUsd - :est, softWarnPct = if_not_exists(softWarnPct, :softWarn), updatedAt = :now";
  if (input.warnAt === undefined) return update;
  values[":warnAt"] = input.warnAt;
  update += ", softWarnHeadroomMicroUsd = if_not_exists(softWarnHeadroomMicroUsd, :warnAt)";
  return update;
}

export function capReserveClause(input: ReserveWrite): {
  condition: string;
  update: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
} {
  const values: Record<string, unknown> = {
    ":est": input.est,
    ":active": "ACTIVE",
    ":now": input.ctx.now.toISOString(),
    ":softWarn": input.ctx.softWarnPct,
  };
  if (input.allowThrottled) values[":throttled"] = "THROTTLED";
  const seeded = input.ctx.seedCap > 0;
  let update = seeded ? seededCapUpdate(input, values) : existingCapUpdate(input, values);
  if (input.ctx.seedFallback) {
    values[":seedFallback"] = input.ctx.seedFallback;
    update += ", fallbackModel = if_not_exists(fallbackModel, :seedFallback)";
  }
  const condition = seeded ? seededCapCondition(input, values) : existingCapCondition(input);
  return { condition, update, names: { "#status": "status" }, values };
}

export function reservationItem(input: ReserveWrite): Item {
  const leaseSeconds =
    input.prepared.reservationLeaseTtlSeconds ?? DEFAULT_RESERVATION_LEASE_TTL_SECONDS;
  const expiresAtEpoch = input.ctx.nowEpoch + leaseSeconds;
  const item: Item = {
    PK: reservationPk(input.reservationId),
    SK: META_SK,
    reservationId: input.reservationId,
    tenantId: input.prepared.tenantId,
    period: input.ctx.period,
    requestedModel: input.prepared.model,
    approvedModel: input.approvedModel,
    estMicroUsd: input.est,
    requestFingerprint: input.fingerprint,
    status: "OPEN",
    expiresAtEpoch,
    ttl: Math.max(expiresAtEpoch + 3600, endOfBillingMonthEpoch(input.ctx.period) + 3600),
    createdAt: input.ctx.now.toISOString(),
    GSI1PK: openGsiPk(input.prepared.tenantId, input.ctx.period),
    GSI1SK: expiresAtEpoch,
  };
  if (input.prepared.runId) item.runId = input.prepared.runId;
  if (input.prepared.rootRunId) item.rootRunId = input.prepared.rootRunId;
  if (input.prepared.idempotencyKey) item.idempotencyKey = input.prepared.idempotencyKey;
  if (input.prepared.costCategory !== undefined) item.costCategory = input.prepared.costCategory;
  if (input.prepared.dedupeKey) {
    item.dedupeKey = input.prepared.dedupeKey;
    item.receiptTtlSeconds = input.prepared.receiptTtlSeconds ?? DEFAULT_RECEIPT_TTL_SECONDS;
  }
  return item;
}

export function runReserveClause(input: ReserveWrite): {
  condition: string;
  update: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
} | undefined {
  const { prepared, est, ctx } = input;
  if (prepared.runId === undefined || prepared.runHardCapMicroUsd === undefined) return undefined;
  const values: Record<string, unknown> = {
    ":est": est,
    ":zero": 0,
    ":runCap": prepared.runHardCapMicroUsd,
    ":estInput": prepared.estimatedInputTokens,
    ":runTtl": ctx.nowEpoch + 86_400,
    ":tenantId": prepared.tenantId,
    ":runId": prepared.runId,
  };
  let update =
    "SET hardCapMicroUsd = if_not_exists(hardCapMicroUsd, :runCap), spentMicroUsd = if_not_exists(spentMicroUsd, :zero), reservedMicroUsd = if_not_exists(reservedMicroUsd, :zero) + :est, headroomMicroUsd = if_not_exists(headroomMicroUsd, :runCap) - :est, lastEstInputTokens = :estInput, #ttl = :runTtl, tenantId = :tenantId, runId = :runId";
  if (input.window) {
    values[":window"] = input.window;
    update += ", recentFingerprints = :window";
  }
  const condition =
    est <= prepared.runHardCapMicroUsd
      ? "(attribute_not_exists(PK) OR attribute_not_exists(headroomMicroUsd) OR headroomMicroUsd >= :est)"
      : "(attribute_exists(PK) AND headroomMicroUsd >= :est)";
  return { condition, update, names: { "#ttl": "ttl" }, values };
}

export function rootReserveClause(input: ReserveWrite): {
  condition: string;
  update: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
} | undefined {
  const { prepared, est, ctx } = input;
  if (
    prepared.rootRunId === undefined ||
    prepared.maxRootRunMicroUsd === undefined ||
    prepared.rootRunId === prepared.runId
  ) {
    return undefined;
  }
  const values: Record<string, unknown> = {
    ":est": est,
    ":zero": 0,
    ":runCap": prepared.maxRootRunMicroUsd,
    ":runTtl": ctx.nowEpoch + 86_400,
    ":tenantId": prepared.tenantId,
    ":runId": prepared.rootRunId,
  };
  const update =
    "SET hardCapMicroUsd = if_not_exists(hardCapMicroUsd, :runCap), spentMicroUsd = if_not_exists(spentMicroUsd, :zero), reservedMicroUsd = if_not_exists(reservedMicroUsd, :zero) + :est, headroomMicroUsd = if_not_exists(headroomMicroUsd, :runCap) - :est, #ttl = :runTtl, tenantId = :tenantId, runId = :runId";
  const condition =
    est <= prepared.maxRootRunMicroUsd
      ? "(attribute_not_exists(PK) OR attribute_not_exists(headroomMicroUsd) OR headroomMicroUsd >= :est)"
      : "(attribute_exists(PK) AND headroomMicroUsd >= :est)";
  return { condition, update, names: { "#ttl": "ttl" }, values };
}

export function reserveTransactLayout(prepared: ReserveRequest): ReserveSlotLayout {
  let next = 2;
  const layout: ReserveSlotLayout = {};
  if (prepared.runId && prepared.runHardCapMicroUsd !== undefined) {
    layout.runIndex = next;
    next += 1;
  }
  if (
    prepared.rootRunId &&
    prepared.maxRootRunMicroUsd !== undefined &&
    prepared.rootRunId !== prepared.runId
  ) {
    layout.rootIndex = next;
    next += 1;
  }
  if (prepared.dedupeKey !== undefined) {
    layout.dedupeIndex = next;
  }
  return layout;
}

export function buildReserveTransact(tableName: string, input: ReserveWrite): TransactWriteCommandInput {
  const cap = capReserveClause(input);
  const items: NonNullable<TransactWriteCommandInput["TransactItems"]> = [
    {
      Update: {
        TableName: tableName,
        Key: { PK: tenantPk(input.prepared.tenantId), SK: capSk(input.ctx.period) },
        ConditionExpression: cap.condition,
        UpdateExpression: cap.update,
        ExpressionAttributeNames: cap.names,
        ExpressionAttributeValues: cap.values,
      },
    },
    {
      Put: {
        TableName: tableName,
        Item: reservationItem(input),
        ConditionExpression: "attribute_not_exists(PK)",
      },
    },
  ];
  const run = runReserveClause(input);
  const root = rootReserveClause(input);
  if (run && input.prepared.runId) {
    items.push({
      Update: {
        TableName: tableName,
        Key: { PK: runPk(input.prepared.tenantId, input.prepared.runId), SK: META_SK },
        ConditionExpression: run.condition,
        UpdateExpression: run.update,
        ExpressionAttributeNames: run.names,
        ExpressionAttributeValues: run.values,
      },
    });
  }
  if (root && input.prepared.rootRunId) {
    items.push({
      Update: {
        TableName: tableName,
        Key: { PK: runPk(input.prepared.tenantId, input.prepared.rootRunId), SK: META_SK },
        ConditionExpression: root.condition,
        UpdateExpression: root.update,
        ExpressionAttributeNames: root.names,
        ExpressionAttributeValues: root.values,
      },
    });
  }
  const dedupe = dedupePut(tableName, input);
  if (dedupe) items.push(dedupe);
  return { TransactItems: items };
}

export function buildSettleTransact(input: SettleWrite): TransactWriteCommandInput {
  const { tableName, item, request, actual, settledAt, nowEpoch, includeRun, prevented } = input;
  const tenantId = str(item, "tenantId") ?? "";
  const period = str(item, "period") ?? "";
  const est = num(item, "estMicroUsd") ?? 0;
  const open = str(item, "status") === "OPEN";
  const nextStatus = request.outcome === "COMPLETED" ? "SETTLED" : "CANCELLED";
  const refund = est - actual;
  const costCategory = costCategoryOf(item);
  const summary =
    request.receiptSummary === undefined ? undefined : boundReceiptSummary(request.receiptSummary);

  const resSetParts = ["#status = :next", "actualMicroUsd = :actual", "settledAt = :now", "#ttl = :ttl"];
  const resValues: Record<string, unknown> = {
    ":next": nextStatus,
    ":actual": actual,
    ":now": settledAt,
    ":ttl": nowEpoch + 604_800,
    ...(open ? { ":open": "OPEN" } : { ":expired": "EXPIRED" }),
  };
  if (!open) {
    resSetParts.push("settledAfterExpiry = :true");
    resValues[":true"] = true;
  }
  if (summary !== undefined) {
    resSetParts.push("receiptSummary = :summary");
    resValues[":summary"] = summary;
  }
  if (prevented.preventedMicroUsd > 0) {
    resSetParts.push(
      "fallbackSavingsMicroUsd = :fallbackSav",
      "estimatedLoopSavingsMicroUsd = :loopSav",
      "preventedMicroUsd = :prevented",
    );
    resValues[":fallbackSav"] = prevented.fallbackSavingsMicroUsd;
    resValues[":loopSav"] = prevented.estimatedLoopSavingsMicroUsd;
    resValues[":prevented"] = prevented.preventedMicroUsd;
  }
  const resUpdate = `SET ${resSetParts.join(", ")}${open ? " REMOVE GSI1PK, GSI1SK" : ""}`;

  const savingsClause =
    prevented.preventedMicroUsd > 0
      ? ", preventedMicroUsd = if_not_exists(preventedMicroUsd, :zeroPrev) + :prevented"
      : "";
  const trackCostBucket = request.outcome === "COMPLETED" && actual > 0;
  const costBucketClause = trackCostBucket
    ? ", #costBucket = if_not_exists(#costBucket, :zeroCost) + :actual"
    : "";
  const capUpdate = open
    ? `SET reservedMicroUsd = reservedMicroUsd - :est, spentMicroUsd = spentMicroUsd + :actual, headroomMicroUsd = headroomMicroUsd + :refund, updatedAt = :now${savingsClause}${costBucketClause}`
    : `SET spentMicroUsd = spentMicroUsd + :actual, headroomMicroUsd = headroomMicroUsd - :actual, updatedAt = :now${savingsClause}${costBucketClause}`;
  const capCondition = open ? "reservedMicroUsd >= :est" : "attribute_exists(PK)";

  const items: NonNullable<TransactWriteCommandInput["TransactItems"]> = [
    {
      Update: {
        TableName: tableName,
        Key: { PK: reservationPk(request.reservationId), SK: META_SK },
        ConditionExpression: open ? "#status = :open" : "#status = :expired",
        UpdateExpression: resUpdate,
        ExpressionAttributeNames: { "#status": "status", "#ttl": "ttl" },
        ExpressionAttributeValues: resValues,
      },
    },
    {
      Update: {
        TableName: tableName,
        Key: { PK: tenantPk(tenantId), SK: capSk(period) },
        ConditionExpression: capCondition,
        UpdateExpression: capUpdate,
        ...(trackCostBucket
          ? { ExpressionAttributeNames: { "#costBucket": costBucketAttr(costCategory) } }
          : {}),
        ExpressionAttributeValues: {
          ":actual": actual,
          ":now": settledAt,
          ...(open ? { ":est": est, ":refund": refund } : {}),
          ...(prevented.preventedMicroUsd > 0
            ? { ":prevented": prevented.preventedMicroUsd, ":zeroPrev": 0 }
            : {}),
          ...(trackCostBucket ? { ":zeroCost": 0 } : {}),
        },
      },
    },
    {
      Put: {
        TableName: tableName,
        Item: {
          PK: ledgerPk(tenantId, period),
          SK: ledgerSk(settledAt, request.reservationId),
          reservationId: request.reservationId,
          tenantId,
          period,
          requestedModel: str(item, "requestedModel") ?? "",
          approvedModel: str(item, "approvedModel") ?? "",
          inputTokens: request.inputTokens,
          outputTokens: request.outputTokens,
          cacheReadTokens: request.cacheReadTokens,
          cacheWriteTokens: request.cacheWriteTokens,
          reasoningTokens: request.reasoningTokens,
          estMicroUsd: est,
          actualMicroUsd: actual,
          ...(prevented.preventedMicroUsd > 0 ? { preventedMicroUsd: prevented.preventedMicroUsd } : {}),
          outcome: request.outcome,
          createdAt: settledAt,
          ...(costCategory === undefined ? {} : { costCategory }),
          ...(open ? {} : { settledAfterExpiry: true }),
          ...(summary === undefined ? {} : { receiptSummary: summary }),
        },
        ConditionExpression: "attribute_not_exists(PK)",
      },
    },
  ];
  const runIds = runIdsToRelease(
    str(item, "runId"),
    str(item, "rootRunId"),
    includeRun,
    input.excludedRunIds,
  );
  for (const runId of runIds) {
    items.push(runRelease(tableName, tenantId, runId, open, est, actual, refund));
  }
  if (input.includeDedupe !== false) {
    const dedupe = dedupeSettle(tableName, item, request, actual, nowEpoch);
    if (dedupe) items.push(dedupe);
  }
  return { TransactItems: items };
}

export function settleClauseIndices(
  item: Item,
  includeRun: boolean,
  includeDedupe = true,
  excludedRunIds?: ReadonlySet<string>,
): { runIndices: number[]; runIds: string[]; dedupeIndex?: number } {
  const runIds = runIdsToRelease(str(item, "runId"), str(item, "rootRunId"), includeRun, excludedRunIds);
  const runIndices = runIds.map((_, offset) => 3 + offset);
  const hasDedupe =
    includeDedupe && str(item, "dedupeKey") !== undefined && str(item, "tenantId") !== undefined;
  const dedupeIndex = hasDedupe ? 3 + runIds.length : undefined;
  return dedupeIndex === undefined ? { runIndices, runIds } : { runIndices, runIds, dedupeIndex };
}

export function dropFailedSettleClauses(
  reasons: readonly CancellationReason[] | undefined,
  indices: { runIndices: number[]; runIds?: readonly string[]; dedupeIndex?: number },
): { dropRunIds: Set<string>; dropDedupe: boolean } | undefined {
  if (!reasons || reasons.length === 0) return undefined;
  const dropRunIds = new Set<string>();
  if (indices.dedupeIndex !== undefined && onlyIndexFailed(reasons, indices.dedupeIndex)) {
    return { dropRunIds, dropDedupe: true };
  }
  const runIdByIndex = new Map<number, string>();
  for (let i = 0; i < indices.runIndices.length; i += 1) {
    const idx = indices.runIndices[i];
    if (idx !== undefined) {
      runIdByIndex.set(idx, indices.runIds?.[i] ?? String(idx));
    }
  }
  let dropDedupe = false;
  for (let pos = 0; pos < reasons.length; pos += 1) {
    const code = reasons[pos]?.Code;
    if (code === undefined || code === "None") continue;
    if (code !== "ConditionalCheckFailed") return undefined;
    const runId = runIdByIndex.get(pos);
    if (runId !== undefined) dropRunIds.add(runId);
    else if (pos === indices.dedupeIndex) dropDedupe = true;
    else return undefined;
  }
  return dropRunIds.size > 0 || dropDedupe ? { dropRunIds, dropDedupe } : undefined;
}

function runIdsToRelease(
  runId: string | undefined,
  rootRunId: string | undefined,
  includeRun: boolean,
  excludedRunIds?: ReadonlySet<string>,
): string[] {
  if (!includeRun) return [];
  const ids: string[] = [];
  if (runId && !excludedRunIds?.has(runId)) ids.push(runId);
  if (rootRunId && rootRunId !== runId && !excludedRunIds?.has(rootRunId)) ids.push(rootRunId);
  return ids;
}

function runRelease(
  tableName: string,
  tenantId: string,
  runId: string,
  open: boolean,
  est: number,
  actual: number,
  refund: number,
): NonNullable<TransactWriteCommandInput["TransactItems"]>[number] {
  const values = open ? { ":est": est, ":actual": actual, ":refund": refund } : { ":actual": actual };
  const expression = open
    ? "SET reservedMicroUsd = reservedMicroUsd - :est, spentMicroUsd = spentMicroUsd + :actual, headroomMicroUsd = headroomMicroUsd + :refund"
    : "SET spentMicroUsd = spentMicroUsd + :actual, headroomMicroUsd = headroomMicroUsd - :actual";
  return {
    Update: {
      TableName: tableName,
      Key: { PK: runPk(tenantId, runId), SK: META_SK },
      ConditionExpression: open ? "attribute_exists(PK) AND reservedMicroUsd >= :est" : "attribute_exists(PK)",
      UpdateExpression: expression,
      ExpressionAttributeValues: values,
    },
  };
}

export async function seedDeniedCap(
  doc: DynamoDBDocumentClient,
  tableName: string,
  tenantId: string,
  ctx: Engine,
): Promise<void> {
  const values: Record<string, unknown> = {
    ":tenant": tenantId,
    ":period": ctx.period,
    ":seed": ctx.seedCap,
    ":zero": 0,
    ":active": "ACTIVE",
    ":pct": ctx.softWarnPct,
    ":now": ctx.now.toISOString(),
  };
  let update =
    "SET tenantId = :tenant, period = :period, hardCapMicroUsd = :seed, spentMicroUsd = :zero, reservedMicroUsd = :zero, headroomMicroUsd = :seed, #status = :active, softWarnPct = :pct, updatedAt = :now";
  if (ctx.seedFallback) {
    values[":fallback"] = ctx.seedFallback;
    update += ", fallbackModel = :fallback";
  }
  try {
    await doc.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { PK: tenantPk(tenantId), SK: capSk(ctx.period) },
        ConditionExpression: "attribute_not_exists(PK)",
        UpdateExpression: update,
        ExpressionAttributeNames: { "#status": "status" },
        ExpressionAttributeValues: values,
      }),
    );
  } catch (error) {
    if (!isConditionalFailure(error)) throw error;
  }
}

export async function transactWithRetry(
  doc: DynamoDBDocumentClient,
  sleep: (ms: number) => Promise<void>,
  input: TransactWriteCommandInput,
  attempt = 0,
  layout?: ReserveSlotLayout,
): Promise<{ ok: true } | { ok: false; kind: ReturnType<typeof classifyCancellation>; reasons?: CancellationReason[] }> {
  try {
    await doc.send(new TransactWriteCommand(input));
    return { ok: true };
  } catch (error) {
    if (!isCanceled(error)) throw error;
    const kind = classifyCancellation(error.CancellationReasons, layout);
    if (kind === "retry" && attempt < 2) {
      const base = 10 * 2 ** attempt;
      const jitter = Math.floor(Math.random() * base);
      await sleep(base + jitter);
      return transactWithRetry(doc, sleep, input, attempt + 1, layout);
    }
    return { ok: false, kind, reasons: error.CancellationReasons };
  }
}
