import { UpdateCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { EVENT_SOURCE, type DomainEvent } from "@meterhold/core";
import { capSk, tenantPk } from "../keys.js";
import { isConditionalFailure, num, str, type Engine, type Item } from "./types.js";

type WarnMemory =
  | { kind: "fired" }
  | {
      kind: "under";
      headroomMicroUsd: number;
      warnLineMicroUsd: number;
      hardCapMicroUsd: number;
      refreshAtMs: number;
    };

export const MAX_WARN_CACHE_ENTRIES = 10_000;

/** Process-local soft-warn probe cache. A cold start probes again. It never authorizes spend. */
export class WarnProbeCache {
  private readonly warnMemory = new Map<string, WarnMemory>();

  get size(): number {
    return this.warnMemory.size;
  }

  async maybeSoftWarn(
    doc: DynamoDBDocumentClient,
    tableName: string,
    tenantId: string,
    ctx: Engine,
    est: number,
    inShadowMode = false,
  ): Promise<{ events: DomainEvent[]; throttled: boolean }> {
    const key = warnKey(tenantId, ctx.period);
    const nowMs = ctx.nowEpoch * 1000;
    if (this.skipSoftWarn(key, nowMs, est)) {
      this.debitWarnHeadroom(key, est);
      return { events: [], throttled: false };
    }
    const shadowMode = inShadowMode || ctx.enforcementMode === "shadow";
    const autoThrottle = !shadowMode && ctx.autoThrottleOnSoftWarn === true;
    try {
      const updated = await doc.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { PK: tenantPk(tenantId), SK: capSk(ctx.period) },
          ConditionExpression: autoThrottle
            ? "attribute_exists(PK) AND attribute_not_exists(lastWarnAlertEpoch) AND attribute_exists(softWarnHeadroomMicroUsd) AND headroomMicroUsd <= softWarnHeadroomMicroUsd AND #status = :active"
            : "attribute_exists(PK) AND attribute_not_exists(lastWarnAlertEpoch) AND attribute_exists(softWarnHeadroomMicroUsd) AND headroomMicroUsd <= softWarnHeadroomMicroUsd",
          UpdateExpression: autoThrottle
            ? "SET lastWarnAlertEpoch = :now, #status = :throttled"
            : "SET lastWarnAlertEpoch = :now",
          ...(autoThrottle ? { ExpressionAttributeNames: { "#status": "status" } } : {}),
          ExpressionAttributeValues: autoThrottle
            ? { ":now": ctx.nowEpoch, ":throttled": "THROTTLED", ":active": "ACTIVE" }
            : { ":now": ctx.nowEpoch },
          ReturnValues: "ALL_NEW",
          ReturnValuesOnConditionCheckFailure: "ALL_OLD",
        }),
      );
      this.setCache(key, { kind: "fired" });
      return {
        events: [thresholdEvent(tenantId, ctx, updated.Attributes ?? {})],
        throttled: autoThrottle,
      };
    } catch (error) {
      if (!isConditionalFailure(error)) return { events: [], throttled: false };
      const oldItem = conditionalItem(error);
      if (autoThrottle && shouldClaimNonActiveSoftWarn(oldItem)) {
        return this.claimNonMutatingSoftWarn(doc, tableName, tenantId, ctx, key, nowMs);
      }
      this.rememberWarnFailure(key, nowMs, oldItem);
      return { events: [], throttled: false };
    }
  }

  private async claimNonMutatingSoftWarn(
    doc: DynamoDBDocumentClient,
    tableName: string,
    tenantId: string,
    ctx: Engine,
    key: string,
    nowMs: number,
  ): Promise<{ events: DomainEvent[]; throttled: boolean }> {
    try {
      const updated = await doc.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { PK: tenantPk(tenantId), SK: capSk(ctx.period) },
          ConditionExpression:
            "attribute_exists(PK) AND attribute_not_exists(lastWarnAlertEpoch) AND attribute_exists(softWarnHeadroomMicroUsd) AND headroomMicroUsd <= softWarnHeadroomMicroUsd",
          UpdateExpression: "SET lastWarnAlertEpoch = :now",
          ExpressionAttributeValues: { ":now": ctx.nowEpoch },
          ReturnValues: "ALL_NEW",
          ReturnValuesOnConditionCheckFailure: "ALL_OLD",
        }),
      );
      this.setCache(key, { kind: "fired" });
      const attrs = updated.Attributes ?? {};
      return {
        events: [thresholdEvent(tenantId, ctx, attrs)],
        throttled: str(attrs, "status") === "THROTTLED",
      };
    } catch (error) {
      if (isConditionalFailure(error)) {
        this.rememberWarnFailure(key, nowMs, conditionalItem(error));
      }
      return { events: [], throttled: false };
    }
  }

  private setCache(key: string, value: WarnMemory): void {
    if (!this.warnMemory.has(key) && this.warnMemory.size >= MAX_WARN_CACHE_ENTRIES) {
      const oldest = this.warnMemory.keys().next();
      if (!oldest.done) {
        this.warnMemory.delete(oldest.value);
      }
    }
    this.warnMemory.set(key, value);
  }

  /** Skip the warn UpdateItem while the in-memory headroom stays above the line and before refreshAtMs. */
  private skipSoftWarn(key: string, nowMs: number, est: number): boolean {
    const cached = this.warnMemory.get(key);
    if (!cached) return false;
    if (cached.kind === "fired") return true;
    const projected = cached.headroomMicroUsd - est;
    if (projected <= cached.warnLineMicroUsd) return false;
    return nowMs < cached.refreshAtMs;
  }

  private debitWarnHeadroom(key: string, est: number): void {
    const cached = this.warnMemory.get(key);
    if (!cached || cached.kind !== "under") return;
    this.setCache(key, { ...cached, headroomMicroUsd: cached.headroomMicroUsd - est });
  }

  private rememberWarnFailure(key: string, nowMs: number, item: Item | undefined): void {
    if (!item) return;
    if (num(item, "lastWarnAlertEpoch") !== undefined) {
      this.setCache(key, { kind: "fired" });
      return;
    }
    const headroom = num(item, "headroomMicroUsd");
    const warnAt = num(item, "softWarnHeadroomMicroUsd");
    const hard = num(item, "hardCapMicroUsd");
    if (headroom === undefined || warnAt === undefined || hard === undefined) return;
    this.setCache(key, {
      kind: "under",
      headroomMicroUsd: headroom,
      warnLineMicroUsd: warnAt,
      hardCapMicroUsd: hard,
      refreshAtMs: nowMs + refreshDelayMs(headroom, hard),
    });
  }
}

export async function maybeBreach(
  doc: DynamoDBDocumentClient,
  tableName: string,
  tenantId: string,
  ctx: Engine,
  requested: number,
): Promise<DomainEvent[]> {
  try {
    const updated = await doc.send(
      new UpdateCommand({
        TableName: tableName,
        Key: { PK: tenantPk(tenantId), SK: capSk(ctx.period) },
        ConditionExpression:
          "attribute_exists(PK) AND (attribute_not_exists(lastBreachAlertEpoch) OR lastBreachAlertEpoch <= :cutoff)",
        UpdateExpression: "SET lastBreachAlertEpoch = :now",
        ExpressionAttributeValues: {
          ":cutoff": ctx.nowEpoch - ctx.cooldown,
          ":now": ctx.nowEpoch,
        },
        ReturnValues: "ALL_NEW",
      }),
    );
    const attrs = updated.Attributes ?? {};
    return [
      {
        source: EVENT_SOURCE,
        detailType: "BudgetBreached",
        detail: {
          tenantId,
          period: ctx.period,
          hardCapMicroUsd: num(attrs, "hardCapMicroUsd") ?? 0,
          spentMicroUsd: num(attrs, "spentMicroUsd") ?? 0,
          reservedMicroUsd: num(attrs, "reservedMicroUsd") ?? 0,
          requestedMicroUsd: requested,
        },
      },
    ];
  } catch {
    return [];
  }
}

function thresholdEvent(tenantId: string, ctx: Engine, attrs: Item): DomainEvent {
  return {
    source: EVENT_SOURCE,
    detailType: "BudgetThresholdReached",
    detail: {
      tenantId,
      period: ctx.period,
      hardCapMicroUsd: num(attrs, "hardCapMicroUsd") ?? 0,
      spentMicroUsd: num(attrs, "spentMicroUsd") ?? 0,
      reservedMicroUsd: num(attrs, "reservedMicroUsd") ?? 0,
      softWarnPct: num(attrs, "softWarnPct") ?? ctx.softWarnPct,
    },
  };
}

function shouldClaimNonActiveSoftWarn(item: Item | undefined): boolean {
  if (!item || num(item, "lastWarnAlertEpoch") !== undefined) return false;
  const headroom = num(item, "headroomMicroUsd");
  const warnAt = num(item, "softWarnHeadroomMicroUsd");
  if (headroom === undefined || warnAt === undefined || headroom > warnAt) return false;
  return str(item, "status") !== "ACTIVE";
}

function warnKey(tenantId: string, period: string): string {
  return `${tenantId}#${period}`;
}

function refreshDelayMs(headroomMicroUsd: number, hardCapMicroUsd: number): number {
  const utilization = hardCapMicroUsd > 0 ? (hardCapMicroUsd - headroomMicroUsd) / hardCapMicroUsd : 1;
  return utilization < 0.6 ? 60_000 : 10_000;
}

function conditionalItem(error: unknown): Item | undefined {
  if (typeof error !== "object" || error === null || !("Item" in error)) return undefined;
  const item = error.Item;
  if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
  const parsed: Item = {};
  for (const [key, value] of Object.entries(item)) {
    const field = attributeValue(value);
    if (field !== undefined) parsed[key] = field;
  }
  return parsed;
}

function attributeValue(value: unknown): unknown {
  if (typeof value === "number" || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== 1) return undefined;
  if (typeof record.N === "string") {
    const parsed = Number(record.N);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  if (typeof record.S === "string") return record.S;
  if (typeof record.BOOL === "boolean") return record.BOOL;
  return undefined;
}
