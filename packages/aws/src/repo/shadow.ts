import type { DynamoDBDocumentClient, TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import {
  appendFingerprint,
  classifyShadowVerdict,
  crossesSoftWarn,
  evaluateLoop,
  fitsBudget,
  loopApplies,
  shouldRetryAfterReclaim,
  softWarnHeadroom,
  type ReserveRequest,
  type ReserveResult,
  type ShadowVerdict,
} from "@meterhold/core";
import { META_SK, capSk, reservationPk, runPk, tenantPk } from "../keys.js";
import {
  reservationItem,
  reserveTransactLayout,
  rootReserveClause,
  runReserveClause,
  transactWithRetry,
} from "./clauses.js";
import { dedupeLoss, dedupePut, type DedupeDeps } from "./dedupe.js";
import { reclaimExpired } from "./reclaim.js";
import {
  inFlightConflictResult,
  internal,
  num,
  quoteModel,
  reservedResult,
  str,
  strings,
  suggestFallback,
  tenantStatusOf,
  type Engine,
  type Item,
  type ReserveWrite,
} from "./types.js";
import { maybeBreach, type WarnProbeCache } from "./warn-cache.js";

export interface ShadowReserveWrite extends ReserveWrite {
  readonly verdict: ShadowVerdict;
}

export interface ShadowReserveDeps {
  readonly doc: DynamoDBDocumentClient;
  readonly tableName: string;
  readonly sleep: (ms: number) => Promise<void>;
  readonly warnCache: WarnProbeCache;
  readonly dedupeDeps: DedupeDeps;
  getItem(pk: string, sk: string): Promise<Item | undefined>;
  resolveDuplicate(
    reservationId: string,
    fingerprint: string,
    tenantId: string,
    knownCap?: Item,
    knownReservation?: Item,
  ): Promise<ReserveResult>;
}

export interface ShadowReserveExecutionInput {
  readonly prepared: ReserveRequest;
  readonly ctx: Engine;
  readonly reservationId: string;
  readonly fingerprint: string;
  readonly primary: number;
  readonly retried: boolean;
  readonly reclaimedAlready?: boolean;
  readonly knownCap?: Item;
  readonly knownRun?: Item;
}

export function shadowCapReserveClause(input: ShadowReserveWrite): {
  condition?: string;
  update: string;
  names?: Record<string, string>;
  values: Record<string, unknown>;
} {
  const seeded = input.ctx.seedCap > 0;
  if (seeded) {
    const warnAt = input.warnAt ?? softWarnHeadroom(input.ctx.seedCap, input.ctx.softWarnPct);
    const values: Record<string, unknown> = {
      ":est": input.est,
      ":zero": 0,
      ":seedCap": input.ctx.seedCap,
      ":warnAt": warnAt,
      ":active": "ACTIVE",
      ":now": input.ctx.now.toISOString(),
      ":softWarn": input.ctx.softWarnPct,
    };
    let update =
      "SET hardCapMicroUsd = if_not_exists(hardCapMicroUsd, :seedCap), spentMicroUsd = if_not_exists(spentMicroUsd, :zero), reservedMicroUsd = if_not_exists(reservedMicroUsd, :zero) + :est, headroomMicroUsd = if_not_exists(headroomMicroUsd, :seedCap) - :est, softWarnHeadroomMicroUsd = if_not_exists(softWarnHeadroomMicroUsd, :warnAt), #status = if_not_exists(#status, :active), softWarnPct = if_not_exists(softWarnPct, :softWarn), updatedAt = :now";
    if (input.ctx.seedFallback) {
      values[":seedFallback"] = input.ctx.seedFallback;
      update += ", fallbackModel = if_not_exists(fallbackModel, :seedFallback)";
    }
    update = appendShadowCounterClauses(update, values, input.verdict, true);
    return { update, names: { "#status": "status" }, values };
  }

  const values: Record<string, unknown> = {
    ":est": input.est,
    ":now": input.ctx.now.toISOString(),
    ":softWarn": input.ctx.softWarnPct,
  };
  let update =
    "SET reservedMicroUsd = reservedMicroUsd + :est, headroomMicroUsd = headroomMicroUsd - :est, softWarnPct = if_not_exists(softWarnPct, :softWarn), updatedAt = :now";
  if (input.warnAt !== undefined) {
    values[":warnAt"] = input.warnAt;
    update += ", softWarnHeadroomMicroUsd = if_not_exists(softWarnHeadroomMicroUsd, :warnAt)";
  }
  if (input.ctx.seedFallback) {
    values[":seedFallback"] = input.ctx.seedFallback;
    update += ", fallbackModel = if_not_exists(fallbackModel, :seedFallback)";
  }
  update = appendShadowCounterClauses(update, values, input.verdict, false);
  return { condition: "attribute_exists(PK)", update, values };
}

function appendShadowCounterClauses(
  baseUpdate: string,
  values: Record<string, unknown>,
  verdict: ShadowVerdict,
  hasZero: boolean,
): string {
  if (verdict.shadowDecision === "WOULD_DENY") {
    if (!hasZero) values[":zero"] = 0;
    values[":one"] = 1;
    return `${baseUpdate}, wouldBlockMicroUsd = if_not_exists(wouldBlockMicroUsd, :zero) + :est, shadowDeniedCount = if_not_exists(shadowDeniedCount, :zero) + :one`;
  }
  if (verdict.shadowDecision === "WOULD_DOWNGRADE") {
    if (!hasZero) values[":zero"] = 0;
    values[":one"] = 1;
    return `${baseUpdate}, shadowDowngradedCount = if_not_exists(shadowDowngradedCount, :zero) + :one`;
  }
  return baseUpdate;
}

export function buildShadowReserveTransact(
  tableName: string,
  input: ShadowReserveWrite,
): TransactWriteCommandInput {
  const cap = shadowCapReserveClause(input);
  const resItem: Item = {
    ...reservationItem(input),
    shadowMode: true,
    ...(input.verdict.shadowDecision === undefined
      ? {}
      : { shadowDecision: input.verdict.shadowDecision }),
    ...(input.verdict.shadowReason === undefined ? {} : { shadowReason: input.verdict.shadowReason }),
    ...(input.verdict.suggestedModel === undefined
      ? {}
      : { suggestedModel: input.verdict.suggestedModel }),
  };

  const items: NonNullable<TransactWriteCommandInput["TransactItems"]> = [
    {
      Update: {
        TableName: tableName,
        Key: { PK: tenantPk(input.prepared.tenantId), SK: capSk(input.ctx.period) },
        ...(cap.condition === undefined ? {} : { ConditionExpression: cap.condition }),
        UpdateExpression: cap.update,
        ...(cap.names === undefined ? {} : { ExpressionAttributeNames: cap.names }),
        ExpressionAttributeValues: cap.values,
      },
    },
    {
      Put: {
        TableName: tableName,
        Item: resItem,
        ConditionExpression: "attribute_not_exists(PK)",
      },
    },
  ];

  const run = runReserveClause(input);
  if (run && input.prepared.runId) {
    items.push({
      Update: {
        TableName: tableName,
        Key: { PK: runPk(input.prepared.tenantId, input.prepared.runId), SK: META_SK },
        UpdateExpression: run.update,
        ExpressionAttributeNames: run.names,
        ExpressionAttributeValues: run.values,
      },
    });
  }

  const root = rootReserveClause(input);
  if (root && input.prepared.rootRunId) {
    items.push({
      Update: {
        TableName: tableName,
        Key: { PK: runPk(input.prepared.tenantId, input.prepared.rootRunId), SK: META_SK },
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

function runCapExceeded(
  existing: Item | undefined,
  est: number,
  targetCap: number | undefined,
): boolean {
  if (targetCap === undefined) return false;
  if (!existing) return !fitsBudget(0, 0, est, targetCap);
  const headroom = num(existing, "headroomMicroUsd");
  if (headroom !== undefined) return headroom < est;
  const hard = num(existing, "hardCapMicroUsd") ?? targetCap;
  const spent = num(existing, "spentMicroUsd") ?? 0;
  const reserved = num(existing, "reservedMicroUsd") ?? 0;
  return !fitsBudget(spent, reserved, est, hard);
}

export async function executeShadowReserve(
  deps: ShadowReserveDeps,
  input: ShadowReserveExecutionInput,
): Promise<ReserveResult> {
  const { prepared, ctx, reservationId, fingerprint, primary, retried } = input;
  const cap =
    input.knownCap ?? (await deps.getItem(tenantPk(prepared.tenantId), capSk(ctx.period)));
  if (!cap && ctx.seedCap <= 0) {
    return {
      ok: false,
      httpStatus: 404,
      error: "TENANT_CAP_NOT_FOUND",
      body: { error: "TENANT_CAP_NOT_FOUND", tenantId: prepared.tenantId, period: ctx.period },
      events: [],
    };
  }

  const run =
    prepared.runId === undefined
      ? undefined
      : (input.knownRun ?? (await deps.getItem(runPk(prepared.tenantId, prepared.runId), META_SK)));
  const rootRun =
    prepared.rootRunId !== undefined &&
    prepared.maxRootRunMicroUsd !== undefined &&
    prepared.rootRunId !== prepared.runId
      ? await deps.getItem(runPk(prepared.tenantId, prepared.rootRunId), META_SK)
      : undefined;

  const hardCapMicroUsd = num(cap ?? {}, "hardCapMicroUsd") ?? ctx.seedCap;
  const spentMicroUsd = num(cap ?? {}, "spentMicroUsd") ?? 0;
  const reservedMicroUsd = num(cap ?? {}, "reservedMicroUsd") ?? 0;
  const softWarnPct = num(cap ?? {}, "softWarnPct") ?? ctx.softWarnPct;
  const capStatus = cap ? tenantStatusOf(cap) : "ACTIVE";
  const globalShadow = ctx.enforcementMode === "shadow";
  const autoThrottleOnSoftWarn = ctx.autoThrottleOnSoftWarn === true;

  const childExceeded =
    prepared.runId !== undefined && runCapExceeded(run, primary, prepared.runHardCapMicroUsd);
  const rootExceeded =
    prepared.rootRunId !== undefined &&
    prepared.rootRunId !== prepared.runId &&
    runCapExceeded(rootRun, primary, prepared.maxRootRunMicroUsd);
  const runExceeded = childExceeded || rootExceeded;
  const capOverflow = !fitsBudget(spentMicroUsd, reservedMicroUsd, primary, hardCapMicroUsd);
  const softWarnCrossed =
    globalShadow &&
    autoThrottleOnSoftWarn &&
    crossesSoftWarn(spentMicroUsd, reservedMicroUsd, hardCapMicroUsd, softWarnPct);

  if ((runExceeded || capOverflow || softWarnCrossed) && !retried && !input.reclaimedAlready) {
    if (prepared.idempotencyKey !== undefined) {
      const existingRes = await deps.getItem(reservationPk(reservationId), META_SK);
      if (existingRes) {
        return deps.resolveDuplicate(reservationId, fingerprint, prepared.tenantId, cap, existingRes);
      }
    }
    const reclaimed = await reclaimExpired(deps.doc, deps.tableName, prepared.tenantId, ctx);
    if (shouldRetryAfterReclaim(reclaimed.reclaimedCount, reclaimed.racedCount)) {
      return executeShadowReserve(deps, {
        prepared,
        ctx,
        reservationId,
        fingerprint,
        primary,
        retried: true,
      });
    }
  }

  let loopDetected = false;
  let window: string[] | undefined;
  if (loopApplies(prepared.stepFingerprint) && prepared.runId !== undefined) {
    const recent = strings(run?.recentFingerprints);
    loopDetected = evaluateLoop(
      recent,
      prepared.stepFingerprint,
      prepared.maxIdenticalStepRepeats,
    ).detected;
    window = appendFingerprint(recent, prepared.stepFingerprint);
  }

  const suggested =
    prepared.kind === "action"
      ? null
      : suggestFallback(prepared.model, ctx, str(cap ?? {}, "fallbackModel"));
  const rescueModel = suggested ?? undefined;
  const rescueEstMicroUsd =
    rescueModel !== undefined && rescueModel !== prepared.model
      ? quoteModel(rescueModel, prepared, ctx.rateCard)
      : undefined;

  const verdict = classifyShadowVerdict({
    kind: prepared.kind,
    requestedModel: prepared.model,
    primaryEstMicroUsd: primary,
    rescueModel,
    rescueEstMicroUsd,
    capStatus,
    spentMicroUsd,
    reservedMicroUsd,
    hardCapMicroUsd,
    softWarnPct,
    loopDetected,
    runExceeded,
    globalShadow,
    autoThrottleOnSoftWarn,
  });

  const warnAt = hardCapMicroUsd > 0 ? softWarnHeadroom(hardCapMicroUsd, softWarnPct) : undefined;
  const layout = reserveTransactLayout(prepared);
  const shadowWrite = buildShadowReserveTransact(deps.tableName, {
    ctx,
    prepared,
    reservationId,
    fingerprint,
    approvedModel: prepared.model,
    est: primary,
    allowThrottled: true,
    window,
    warnAt,
    verdict,
  });
  const shadowResult = await transactWithRetry(deps.doc, deps.sleep, shadowWrite, 0, layout);
  const loss = await dedupeLoss(
    deps.dedupeDeps,
    prepared,
    ctx,
    shadowResult,
    shadowWrite.TransactItems?.length ?? 0,
  );
  if (loss) return loss;

  if (!shadowResult.ok) {
    if (shadowResult.kind === "idempotency") {
      return deps.resolveDuplicate(reservationId, fingerprint, prepared.tenantId, cap);
    }
    if (shadowResult.kind === "dedupe") {
      return retried
        ? inFlightConflictResult()
        : executeShadowReserve(deps, {
            prepared,
            ctx,
            reservationId,
            fingerprint,
            primary,
            retried: true,
          });
    }
    if (shadowResult.kind === "cap") {
      return {
        ok: false,
        httpStatus: 404,
        error: "TENANT_CAP_NOT_FOUND",
        body: { error: "TENANT_CAP_NOT_FOUND", tenantId: prepared.tenantId, period: ctx.period },
        events: [],
      };
    }
    return internal();
  }

  const warn = await deps.warnCache.maybeSoftWarn(
    deps.doc,
    deps.tableName,
    prepared.tenantId,
    ctx,
    primary,
    true,
  );
  const breachEvents = verdict.emitBreachAlert
    ? await maybeBreach(deps.doc, deps.tableName, prepared.tenantId, ctx, primary)
    : [];
  const tenantStatus = capStatus === "FROZEN" ? undefined : capStatus;

  return reservedResult({
    prepared,
    ctx,
    reservationId,
    approvedModel: prepared.model,
    est: primary,
    idempotent: false,
    events: [...warn.events, ...breachEvents],
    tenantStatus,
    shadowMode: true,
    shadowDecision: verdict.shadowDecision,
    shadowReason: verdict.shadowReason,
    suggestedModel: verdict.suggestedModel,
  });
}
