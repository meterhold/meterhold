import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import {
  DEFAULT_RATE_CARD,
  EVENT_SOURCE,
  IDENTIFIER_PATTERN,
  PERIOD_PATTERN,
  ReserveRequestSchema,
  SettleRequestSchema,
  applyRunCapDefault,
  appendFingerprint,
  endOfBillingMonthEpoch,
  epochSeconds,
  estimateMicroUsd,
  lookupRate,
  scaleLongContext,
  RECEIPT_SCHEMA_VERSION,
  estimatedLoopSavingsMicroUsd,
  fallbackSavingsMicroUsd,
  evaluateLoop,
  fitsBudget,
  loopApplies,
  periodOf,
  boundReceiptSummary,
  judgeDedupe,
  requestFingerprint,
  reservationIdFor,
  shouldRetryAfterReclaim,
  softWarnHeadroom,
  systemClock,
  createRandomIdGenerator,
  type BudgetRepositoryPort,
  type ClockPort,
  type DomainEvent,
  type IdGeneratorPort,
  type DedupeRecord,
  type RateCard,
  type ReserveRequest,
  type ReserveResult,
  type SettleRequest,
  type SettleResult,
  type SettlementReceipt,
  type StatusResult,
  type TenantCapSeed,
} from "@meterhold/core";
import { classifyCancellation, onlyIndexFailed, type CancellationReason } from "./cancellation-reasons.js";
import {
  META_SK,
  capSk,
  dedupePk,
  ledgerPk,
  ledgerSk,
  openGsiPk,
  reservationPk,
  runPk,
  tenantPk,
} from "./keys.js";

type Item = Record<string, unknown>;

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
  defaultRunHardCapMicroUsd?: number;
  sleep?: (ms: number) => Promise<void>;
}

interface ReserveWrite {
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

interface Engine {
  now: Date;
  period: string;
  nowEpoch: number;
  rateCard: RateCard;
  seedCap: number;
  seedFallback?: string;
  cooldown: number;
  softWarnPct: number;
}

type WarnMemory =
  | { kind: "fired" }
  | {
      kind: "under";
      headroomMicroUsd: number;
      warnLineMicroUsd: number;
      hardCapMicroUsd: number;
      refreshAtMs: number;
    };

export class DynamoBudgetRepository implements BudgetRepositoryPort {
  private readonly ids: IdGeneratorPort;
  private readonly sleep: (ms: number) => Promise<void>;
  /** Process-local. A cold start probes again. It never authorizes spend. */
  private readonly warnMemory = new Map<string, WarnMemory>();

  constructor(private readonly options: DynamoBudgetOptions) {
    this.ids = options.ids ?? createRandomIdGenerator();
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async reserve(input: unknown): Promise<ReserveResult> {
    const parsed = ReserveRequestSchema.safeParse(
      applyRunCapDefault(input, this.options.defaultRunHardCapMicroUsd),
    );
    if (!parsed.success) return validation(parsed.error.issues.map((issue) => issue.message));
    return this.reservePrepared(parsed.data, false);
  }

  async settle(input: unknown): Promise<SettleResult> {
    const parsed = SettleRequestSchema.safeParse(input);
    if (!parsed.success) {
      return {
        ok: false,
        httpStatus: 400,
        error: "VALIDATION_ERROR",
        body: { error: "VALIDATION_ERROR", issues: parsed.error.issues.map((issue) => issue.message) },
      };
    }
    return this.settlePrepared(parsed.data);
  }

  async getStatus(tenantId: string, period: string): Promise<StatusResult> {
    if (!IDENTIFIER_PATTERN.test(tenantId) || !PERIOD_PATTERN.test(period)) {
      return {
        ok: false,
        httpStatus: 400,
        error: "VALIDATION_ERROR",
        body: { error: "VALIDATION_ERROR", tenantId, period },
      };
    }
    const item = await this.getItem(tenantPk(tenantId), capSk(period));
    if (!item) {
      return {
        ok: false,
        httpStatus: 404,
        error: "TENANT_CAP_NOT_FOUND",
        body: { error: "TENANT_CAP_NOT_FOUND", tenantId, period },
      };
    }
    const hard = num(item, "hardCapMicroUsd") ?? 0;
    const spent = num(item, "spentMicroUsd") ?? 0;
    const reserved = num(item, "reservedMicroUsd") ?? 0;
    const fallback = str(item, "fallbackModel");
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
        status: (str(item, "status") ?? "ACTIVE") as "ACTIVE" | "THROTTLED" | "FROZEN",
        ...(fallback === undefined ? {} : { fallbackModel: fallback }),
        ...(num(item, "preventedMicroUsd") === undefined ? {} : { preventedMicroUsd: num(item, "preventedMicroUsd") }),
      },
    };
  }

  private engine(tenantId: string): Engine {
    const now = (this.options.clock ?? systemClock).now();
    const override = this.options.tenantCaps?.[tenantId];
    return {
      now,
      period: periodOf(now),
      nowEpoch: epochSeconds(now),
      rateCard: this.options.rateCard ?? DEFAULT_RATE_CARD,
      seedCap: override?.hardCapMicroUsd ?? this.options.defaultHardCapMicroUsd ?? 0,
      seedFallback: override?.fallbackModel,
      cooldown: this.options.breachAlertCooldownSeconds ?? 300,
      softWarnPct: this.options.softWarnPct ?? 80,
    };
  }

  private async reservePrepared(
    prepared: ReserveRequest,
    retried: boolean,
    reusedWindow?: string[],
  ): Promise<ReserveResult> {
    const ctx = this.engine(prepared.tenantId);
    const primary = quotePrimary(prepared, ctx.rateCard);
    if (primary === undefined) {
      return {
        ok: false,
        httpStatus: 400,
        error: "UNKNOWN_MODEL",
        body: { error: "UNKNOWN_MODEL", model: prepared.model },
        events: [],
      };
    }
    const gated = await this.gateDedupe(prepared, ctx);
    if (gated) return gated;
    const fingerprint = fingerprintOf(prepared);
    const reservationId = prepared.idempotencyKey
      ? reservationIdFor(prepared.tenantId, prepared.idempotencyKey)
      : this.ids.newReservationId();

    let window = reusedWindow;
    if (window === undefined && loopApplies(prepared.stepFingerprint) && prepared.runId) {
      const run = await this.getItem(runPk(prepared.tenantId, prepared.runId), META_SK);
      const recent = strings(run?.recentFingerprints);
      const verdict = evaluateLoop(recent, prepared.stepFingerprint, prepared.maxIdenticalStepRepeats);
      if (verdict.detected) {
        return {
          ok: false,
          httpStatus: 429,
          error: "LOOP_DETECTED",
          body: {
            error: "LOOP_DETECTED",
            pattern: verdict.pattern,
            tenantId: prepared.tenantId,
            runId: prepared.runId,
            suggestedRescueModel: this.suggest(prepared.model, ctx, undefined),
          },
          events: [],
        };
      }
      window = appendFingerprint(recent, prepared.stepFingerprint);
    }

    const warnAt = this.warnThreshold(ctx);
    const primaryWrite = this.reserveTransact({
      ctx,
      prepared,
      reservationId,
      fingerprint,
      approvedModel: prepared.model,
      est: primary,
      allowThrottled: false,
      window,
      warnAt,
    });
    const primaryResult = await this.write(primaryWrite);
    const dedupeLoss = await this.dedupeLoss(prepared, ctx, primaryResult, primaryWrite.TransactItems?.length ?? 0);
    if (dedupeLoss) return dedupeLoss;
    if (primaryResult.ok) {
      const events = await this.maybeSoftWarn(prepared.tenantId, ctx, primary);
      return this.reserved(prepared, ctx, reservationId, prepared.model, primary, false, events);
    }
    if (primaryResult.kind === "idempotency") return this.resolveDuplicate(reservationId, fingerprint, prepared.tenantId);
    if (primaryResult.kind === "validation" || primaryResult.kind === "unknown") {
      return internal();
    }
    if (primaryResult.kind === "run") {
      return await this.runDenied(prepared, primary, onlyIndexFailed(primaryResult.reasons, 3) ? "root_run" : "run");
    }
    if (!retried) {
      const reclaimed = await this.reclaimExpired(prepared.tenantId, ctx);
      if (shouldRetryAfterReclaim(reclaimed.reclaimedCount, reclaimed.racedCount)) {
        return this.reservePrepared(prepared, true, window);
      }
    }
    return this.fallbackOrDeny(prepared, ctx, reservationId, fingerprint, primary, window, warnAt);
  }

  private async fallbackOrDeny(
    prepared: ReserveRequest,
    ctx: Engine,
    reservationId: string,
    fingerprint: string,
    primary: number,
    window: string[] | undefined,
    warnAt: number | undefined,
  ): Promise<ReserveResult> {
    const cap = await this.getItem(tenantPk(prepared.tenantId), capSk(ctx.period));
    const blocked = this.blockedCap(prepared, ctx, cap);
    if (blocked) return blocked;
    const downgraded = await this.writeFallback({
      prepared,
      ctx,
      cap,
      reservationId,
      fingerprint,
      primary,
      window,
      warnAt,
    });
    if (downgraded) return downgraded;
    return this.budgetDenied(prepared, ctx, cap, primary);
  }

  private blockedCap(prepared: ReserveRequest, ctx: Engine, cap: Item | undefined): ReserveResult | undefined {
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

  private async writeFallback(input: {
    prepared: ReserveRequest;
    ctx: Engine;
    cap: Item | undefined;
    reservationId: string;
    fingerprint: string;
    primary: number;
    window: string[] | undefined;
    warnAt: number | undefined;
  }): Promise<ReserveResult | undefined> {
    const { prepared, ctx, cap, reservationId, fingerprint, primary, window, warnAt } = input;
    const fallbackModel = this.suggest(prepared.model, ctx, str(cap ?? {}, "fallbackModel"));
    if (!fallbackModel || fallbackModel === prepared.model) return undefined;
    const fallbackEst = quoteModel(fallbackModel, prepared, ctx.rateCard);
    const spent = num(cap ?? {}, "spentMicroUsd") ?? 0;
    const reserved = num(cap ?? {}, "reservedMicroUsd") ?? 0;
    const hard = num(cap ?? {}, "hardCapMicroUsd") ?? ctx.seedCap;
    const throttled = str(cap ?? {}, "status") === "THROTTLED";
    const eligible =
      fallbackEst !== undefined && (throttled || fallbackEst < primary) && fitsBudget(spent, reserved, fallbackEst, hard);
    if (!eligible || fallbackEst === undefined) return undefined;
    const fallbackWrite = this.reserveTransact({
      ctx,
      prepared,
      reservationId,
      fingerprint,
      approvedModel: fallbackModel,
      est: fallbackEst,
      allowThrottled: true,
      window,
      warnAt,
    });
    const fallbackResult = await this.write(fallbackWrite);
    const fallbackLoss = await this.dedupeLoss(prepared, ctx, fallbackResult, fallbackWrite.TransactItems?.length ?? 0);
    if (fallbackLoss) return fallbackLoss;
    if (fallbackResult.ok) {
      const events = await this.maybeSoftWarn(prepared.tenantId, ctx, fallbackEst);
      return this.reserved(prepared, ctx, reservationId, fallbackModel, fallbackEst, true, events);
    }
    if (fallbackResult.kind === "idempotency") {
      return this.resolveDuplicate(reservationId, fingerprint, prepared.tenantId);
    }
    if (fallbackResult.kind === "run") return this.runDenied(prepared, fallbackEst);
    return undefined;
  }

  private async budgetDenied(
    prepared: ReserveRequest,
    ctx: Engine,
    cap: Item | undefined,
    primary: number,
  ): Promise<ReserveResult> {
    if (!cap && ctx.seedCap > 0) await this.seedDeniedCap(prepared.tenantId, ctx);
    const events = await this.maybeBreach(prepared.tenantId, ctx, primary);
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

  private warnThreshold(ctx: Engine): number | undefined {
    if (ctx.seedCap <= 0) return undefined;
    return softWarnHeadroom(ctx.seedCap, ctx.softWarnPct);
  }

  private async seedDeniedCap(tenantId: string, ctx: Engine): Promise<void> {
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
      await this.options.doc.send(
        new UpdateCommand({
          TableName: this.options.tableName,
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

  private reserved(
    prepared: ReserveRequest,
    ctx: Engine,
    reservationId: string,
    approvedModel: string,
    est: number,
    idempotent: boolean,
    events: DomainEvent[],
  ): ReserveResult {
    return {
      ok: true,
      httpStatus: 200,
      reservationId,
      tenantId: prepared.tenantId,
      period: ctx.period,
      requestedModel: prepared.model,
      approvedModel,
      estMicroUsd: est,
      downgraded: approvedModel !== prepared.model,
      expiresAt: new Date((ctx.nowEpoch + 900) * 1000).toISOString(),
      idempotent,
      events,
    };
  }

  private async resolveDuplicate(
    reservationId: string,
    fingerprint: string,
    tenantId: string,
  ): Promise<ReserveResult> {
    const item = await this.getItem(reservationPk(reservationId), META_SK);
    const status = str(item ?? {}, "status");
    const stored = str(item ?? {}, "requestFingerprint");
    if (item && status === "OPEN" && stored === fingerprint) {
      const est = num(item, "estMicroUsd") ?? 0;
      const approved = str(item, "approvedModel") ?? "";
      const requested = str(item, "requestedModel") ?? "";
      const expires = num(item, "expiresAtEpoch") ?? 0;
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

  private async runDenied(prepared: ReserveRequest, est: number, scope: "run" | "root_run" = "run"): Promise<ReserveResult> {
    const run =
      prepared.runId === undefined
        ? undefined
        : await this.getItem(runPk(prepared.tenantId, prepared.runId), META_SK);
    return {
      ok: false,
      httpStatus: 429,
      error: "RUN_BUDGET_EXCEEDED",
      body: {
        error: "RUN_BUDGET_EXCEEDED",
        tenantId: prepared.tenantId,
        runId: prepared.runId ?? null,
        hardCapMicroUsd: num(run ?? {}, "hardCapMicroUsd") ?? prepared.runHardCapMicroUsd ?? 0,
        spentMicroUsd: num(run ?? {}, "spentMicroUsd") ?? 0,
        reservedMicroUsd: num(run ?? {}, "reservedMicroUsd") ?? 0,
        requestedMicroUsd: est,
        ...(scope === "root_run" ? { scope, rootRunId: prepared.rootRunId ?? null } : {}),
      },
      events: [],
    };
  }

  private suggest(model: string, ctx: Engine, capFallback: string | undefined): string | null {
    return capFallback ?? ctx.seedFallback ?? lookupRate(ctx.rateCard, model)?.fallbackModel ?? null;
  }

  private reserveTransact(input: ReserveWrite): TransactWriteCommandInput {
    const cap = capReserveClause(input);
    const items: NonNullable<TransactWriteCommandInput["TransactItems"]> = [
      {
        Update: {
          TableName: this.options.tableName,
          Key: { PK: tenantPk(input.prepared.tenantId), SK: capSk(input.ctx.period) },
          ConditionExpression: cap.condition,
          UpdateExpression: cap.update,
          ExpressionAttributeNames: cap.names,
          ExpressionAttributeValues: cap.values,
        },
      },
      {
        Put: {
          TableName: this.options.tableName,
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
          TableName: this.options.tableName,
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
          TableName: this.options.tableName,
          Key: { PK: runPk(input.prepared.tenantId, input.prepared.rootRunId), SK: META_SK },
          ConditionExpression: root.condition,
          UpdateExpression: root.update,
          ExpressionAttributeNames: root.names,
          ExpressionAttributeValues: root.values,
        },
      });
    }
    const dedupe = dedupePut(this.options.tableName, input);
    if (dedupe) items.push(dedupe);
    return { TransactItems: items };
  }

  private async gateDedupe(prepared: ReserveRequest, ctx: Engine): Promise<ReserveResult | undefined> {
    if (prepared.dedupeKey === undefined) return undefined;
    const record = dedupeFromItem(await this.getItem(dedupePk(prepared.dedupeKey), META_SK));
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
      await this.addPrevented(prepared.tenantId, ctx, holdMicroUsd);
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
      await this.settle({ reservationId: verdict.record.reservationId, outcome: "FAILED_RETRYABLE" });
    }
    return undefined;
  }

  private async dedupeLoss(
    prepared: ReserveRequest,
    ctx: Engine,
    result: { ok: boolean; reasons?: CancellationReason[] },
    itemCount: number,
  ): Promise<ReserveResult | undefined> {
    if (result.ok || prepared.dedupeKey === undefined) return undefined;
    if (result.reasons?.[itemCount - 1]?.Code !== "ConditionalCheckFailed") return undefined;
    return this.gateDedupe(prepared, ctx);
  }

  private async addPrevented(tenantId: string, ctx: Engine, amount: number): Promise<void> {
    if (amount <= 0) return;
    try {
      await this.options.doc.send(
        new UpdateCommand({
          TableName: this.options.tableName,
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

  private async reclaimExpired(
    tenantId: string,
    ctx: Engine,
  ): Promise<{ reclaimedCount: number; racedCount: number }> {
    const queried = await this.options.doc.send(
      new QueryCommand({
        TableName: this.options.tableName,
        IndexName: "GSI1",
        KeyConditionExpression: "GSI1PK = :pk AND GSI1SK <= :now",
        ExpressionAttributeValues: {
          ":pk": openGsiPk(tenantId, ctx.period),
          ":now": ctx.nowEpoch,
        },
        Limit: 25,
      }),
    );
    let reclaimedCount = 0;
    let racedCount = 0;
    for (const candidate of queried.Items ?? []) {
      const reservationId = str(candidate, "reservationId");
      const est = num(candidate, "estMicroUsd");
      if (!reservationId || est === undefined) {
        racedCount += 1;
        continue;
      }
      try {
        await this.options.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Update: {
                  TableName: this.options.tableName,
                  Key: { PK: reservationPk(reservationId), SK: META_SK },
                  ConditionExpression: "#status = :open AND expiresAtEpoch <= :nowEpoch",
                  UpdateExpression: "SET #status = :expired, #ttl = :closedTtl REMOVE GSI1PK, GSI1SK",
                  ExpressionAttributeNames: { "#status": "status", "#ttl": "ttl" },
                  ExpressionAttributeValues: {
                    ":open": "OPEN",
                    ":expired": "EXPIRED",
                    ":nowEpoch": ctx.nowEpoch,
                    ":closedTtl": ctx.nowEpoch + 604_800,
                  },
                },
              },
              {
                Update: {
                  TableName: this.options.tableName,
                  Key: { PK: tenantPk(tenantId), SK: capSk(ctx.period) },
                  ConditionExpression: "reservedMicroUsd >= :est",
                  UpdateExpression:
                    "SET reservedMicroUsd = reservedMicroUsd - :est, headroomMicroUsd = headroomMicroUsd + :est, updatedAt = :nowIso",
                  ExpressionAttributeValues: {
                    ":est": est,
                    ":nowIso": ctx.now.toISOString(),
                  },
                },
              },
            ],
          }),
        );
        reclaimedCount += 1;
        const runId = str(candidate, "runId");
        if (runId) await this.releaseRun(tenantId, runId, est);
      } catch (error) {
        if (!isConditionalFailure(error)) throw error;
        racedCount += 1;
      }
    }
    return { reclaimedCount, racedCount };
  }

  private async releaseRun(tenantId: string, runId: string, est: number): Promise<void> {
    try {
      await this.options.doc.send(
        new UpdateCommand({
          TableName: this.options.tableName,
          Key: { PK: runPk(tenantId, runId), SK: META_SK },
          ConditionExpression: "attribute_exists(PK) AND reservedMicroUsd >= :est",
          UpdateExpression:
            "SET reservedMicroUsd = reservedMicroUsd - :est, headroomMicroUsd = headroomMicroUsd + :est",
          ExpressionAttributeValues: { ":est": est },
        }),
      );
    } catch (error) {
      if (!isConditionalFailure(error)) throw error;
    }
  }

  private async maybeSoftWarn(tenantId: string, ctx: Engine, est: number): Promise<DomainEvent[]> {
    const key = warnKey(tenantId, ctx.period);
    const nowMs = ctx.nowEpoch * 1000;
    if (this.skipSoftWarn(key, nowMs, est)) {
      this.debitWarnHeadroom(key, est);
      return [];
    }
    try {
      const updated = await this.options.doc.send(
        new UpdateCommand({
          TableName: this.options.tableName,
          Key: { PK: tenantPk(tenantId), SK: capSk(ctx.period) },
          ConditionExpression:
            "attribute_exists(PK) AND attribute_not_exists(lastWarnAlertEpoch) AND attribute_exists(softWarnHeadroomMicroUsd) AND headroomMicroUsd <= softWarnHeadroomMicroUsd",
          UpdateExpression: "SET lastWarnAlertEpoch = :now",
          ExpressionAttributeValues: { ":now": ctx.nowEpoch },
          ReturnValues: "ALL_NEW",
          ReturnValuesOnConditionCheckFailure: "ALL_OLD",
        }),
      );
      this.warnMemory.set(key, { kind: "fired" });
      const attrs = updated.Attributes ?? {};
      return [
        {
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
        },
      ];
    } catch (error) {
      if (!isConditionalFailure(error)) return [];
      this.rememberWarnFailure(key, nowMs, conditionalItem(error));
      return [];
    }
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
    this.warnMemory.set(key, { ...cached, headroomMicroUsd: cached.headroomMicroUsd - est });
  }

  private rememberWarnFailure(key: string, nowMs: number, item: Item | undefined): void {
    if (!item) return;
    if (num(item, "lastWarnAlertEpoch") !== undefined) {
      this.warnMemory.set(key, { kind: "fired" });
      return;
    }
    const headroom = num(item, "headroomMicroUsd");
    const warnAt = num(item, "softWarnHeadroomMicroUsd");
    const hard = num(item, "hardCapMicroUsd");
    if (headroom === undefined || warnAt === undefined || hard === undefined) return;
    this.warnMemory.set(key, {
      kind: "under",
      headroomMicroUsd: headroom,
      warnLineMicroUsd: warnAt,
      hardCapMicroUsd: hard,
      refreshAtMs: nowMs + refreshDelayMs(headroom, hard),
    });
  }

  private async maybeBreach(tenantId: string, ctx: Engine, requested: number): Promise<DomainEvent[]> {
    try {
      const updated = await this.options.doc.send(
        new UpdateCommand({
          TableName: this.options.tableName,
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

  private async settlePrepared(request: SettleRequest, replay = false): Promise<SettleResult> {
    const item = await this.getItem(reservationPk(request.reservationId), META_SK);
    if (!item) {
      return {
        ok: false,
        httpStatus: 404,
        error: "RESERVATION_NOT_FOUND",
        body: { error: "RESERVATION_NOT_FOUND", reservationId: request.reservationId },
      };
    }
    const status = str(item, "status");
    if (status === "SETTLED" || status === "CANCELLED") {
      return { ok: true, httpStatus: 200, idempotent: true, status, receipt: receiptFrom(item) };
    }
    const approved = str(item, "approvedModel") ?? "";
    const actual = actualOf(request, approved, this.options.rateCard ?? DEFAULT_RATE_CARD);
    if (actual === undefined) {
      return { ok: false, httpStatus: 400, error: "UNKNOWN_MODEL", body: { error: "UNKNOWN_MODEL", model: approved } };
    }
    const ctx = this.engine(str(item, "tenantId") ?? "");
    const settledAt = ctx.now.toISOString();
    const includeRun = Boolean(str(item, "runId"));
    const prevented = preventedOf(item, request, actual, this.options.rateCard ?? DEFAULT_RATE_CARD);
    const committed = await this.commitSettlement(
      item,
      request,
      actual,
      settledAt,
      ctx.nowEpoch,
      includeRun,
      prevented.preventedMicroUsd,
      replay,
    );
    if (committed !== true) return committed;
    const nextStatus = request.outcome === "COMPLETED" ? "SETTLED" : "CANCELLED";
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
        approvedModel: approved,
        actualMicroUsd: actual,
        settledAt,
        ...(prevented.preventedMicroUsd > 0
          ? { schema: RECEIPT_SCHEMA_VERSION, ...prevented }
          : {}),
      },
    };
  }

  private async commitSettlement(
    item: Item,
    request: SettleRequest,
    actual: number,
    settledAt: string,
    nowEpoch: number,
    includeRun: boolean,
    preventedMicroUsd: number,
    replay: boolean,
  ): Promise<true | SettleResult> {
    const outcome = await this.write(
      this.settleTransact(item, request, actual, settledAt, nowEpoch, includeRun, preventedMicroUsd),
    );
    if (outcome.ok) return true;
    if (!replay && outcome.reasons?.[0]?.Code === "ConditionalCheckFailed") {
      return this.settlePrepared(request, true);
    }
    if (includeRun && onlyIndexFailed(outcome.reasons, 3)) {
      const retry = await this.write(
        this.settleTransact(item, request, actual, settledAt, nowEpoch, false, preventedMicroUsd),
      );
      if (retry.ok) return true;
    }
    return {
      ok: false,
      httpStatus: 500,
      error: "INTERNAL",
      body: { error: "INTERNAL", reservationId: request.reservationId },
    };
  }

  private settleTransact(
    item: Item,
    request: SettleRequest,
    actual: number,
    settledAt: string,
    nowEpoch: number,
    includeRun: boolean,
    preventedMicroUsd: number,
  ): TransactWriteCommandInput {
    const tenantId = str(item, "tenantId") ?? "";
    const period = str(item, "period") ?? "";
    const est = num(item, "estMicroUsd") ?? 0;
    const status = str(item, "status");
    const open = status === "OPEN";
    const nextStatus = request.outcome === "COMPLETED" ? "SETTLED" : "CANCELLED";
    const refund = est - actual;
    const resUpdate = open
      ? "SET #status = :next, actualMicroUsd = :actual, settledAt = :now, #ttl = :ttl REMOVE GSI1PK, GSI1SK"
      : "SET #status = :next, actualMicroUsd = :actual, settledAt = :now, #ttl = :ttl";
    const savingsClause =
      preventedMicroUsd > 0 ? ", preventedMicroUsd = if_not_exists(preventedMicroUsd, :zeroPrev) + :prevented" : "";
    const capUpdate = open
      ? `SET reservedMicroUsd = reservedMicroUsd - :est, spentMicroUsd = spentMicroUsd + :actual, headroomMicroUsd = headroomMicroUsd + :refund, updatedAt = :now${savingsClause}`
      : `SET spentMicroUsd = spentMicroUsd + :actual, headroomMicroUsd = headroomMicroUsd - :actual, updatedAt = :now${savingsClause}`;
    const capCondition = open ? "reservedMicroUsd >= :est" : "attribute_exists(PK)";
    const items: NonNullable<TransactWriteCommandInput["TransactItems"]> = [
      {
        Update: {
          TableName: this.options.tableName,
          Key: { PK: reservationPk(request.reservationId), SK: META_SK },
          ConditionExpression: open ? "#status = :open" : "#status = :expired",
          UpdateExpression: resUpdate,
          ExpressionAttributeNames: { "#status": "status", "#ttl": "ttl" },
          ExpressionAttributeValues: {
            ":next": nextStatus,
            ":actual": actual,
            ":now": settledAt,
            ":ttl": nowEpoch + 604_800,
            ...(open ? { ":open": "OPEN" } : { ":expired": "EXPIRED" }),
          },
        },
      },
      {
        Update: {
          TableName: this.options.tableName,
          Key: { PK: tenantPk(tenantId), SK: capSk(period) },
          ConditionExpression: capCondition,
          UpdateExpression: capUpdate,
          ExpressionAttributeValues: {
            ":actual": actual,
            ":now": settledAt,
            ...(open ? { ":est": est, ":refund": refund } : {}),
            ...(preventedMicroUsd > 0 ? { ":prevented": preventedMicroUsd, ":zeroPrev": 0 } : {}),
          },
        },
      },
      {
        Put: {
          TableName: this.options.tableName,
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
            outcome: request.outcome,
            createdAt: settledAt,
          },
          ConditionExpression: "attribute_not_exists(PK)",
        },
      },
    ];
    const runIds = runIdsToRelease(str(item, "runId"), str(item, "rootRunId"), includeRun);
    for (const runId of runIds) {
      items.push(runRelease(this.options.tableName, tenantId, runId, open, est, actual, refund));
    }
    const dedupe = dedupeSettle(this.options.tableName, item, request, actual, nowEpoch);
    if (dedupe) items.push(dedupe);
    return { TransactItems: items };
  }

  private async write(
    input: TransactWriteCommandInput,
    attempt = 0,
  ): Promise<{ ok: true } | { ok: false; kind: ReturnType<typeof classifyCancellation>; reasons?: CancellationReason[] }> {
    try {
      await this.options.doc.send(new TransactWriteCommand(input));
      return { ok: true };
    } catch (error) {
      if (!isCanceled(error)) throw error;
      const kind = classifyCancellation(error.CancellationReasons);
      if (kind === "retry" && attempt < 2) {
        const base = 10 * 2 ** attempt;
        const jitter = Math.floor(Math.random() * base);
        await this.sleep(base + jitter);
        return this.write(input, attempt + 1);
      }
      if (kind === "retry") return { ok: false, kind, reasons: error.CancellationReasons };
      return { ok: false, kind, reasons: error.CancellationReasons };
    }
  }

  private async getItem(pk: string, sk: string): Promise<Item | undefined> {
    const result = await this.options.doc.send(
      new GetCommand({
        TableName: this.options.tableName,
        Key: { PK: pk, SK: sk },
        ConsistentRead: true,
      }),
    );
    return result.Item;
  }
}

function runIdsToRelease(runId: string | undefined, rootRunId: string | undefined, includeRun: boolean): string[] {
  const ids: string[] = [];
  if (includeRun && runId) ids.push(runId);
  if (rootRunId && rootRunId !== runId) ids.push(rootRunId);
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

function preventedOf(
  item: Item,
  request: SettleRequest,
  actual: number,
  card: RateCard,
): {
  fallbackSavingsMicroUsd: number;
  estimatedLoopSavingsMicroUsd: number;
  preventedMicroUsd: number;
} {
  const requestedModel = str(item, "requestedModel") ?? "";
  const approvedModel = str(item, "approvedModel") ?? "";
  let fallback = 0;
  if (request.outcome === "COMPLETED" && requestedModel !== approvedModel) {
    const requested = lookupRate(card, requestedModel);
    const approved = lookupRate(card, approvedModel);
    if (requested && approved) {
      const tokens = {
        input: request.inputTokens,
        output: request.outputTokens,
        cacheRead: request.cacheReadTokens,
        cacheWrite: request.cacheWriteTokens,
        reasoning: request.reasoningTokens,
      };
      fallback = fallbackSavingsMicroUsd(
        estimateMicroUsd(tokens, scaleLongContext(requested, request.inputTokens)),
        estimateMicroUsd(tokens, scaleLongContext(approved, request.inputTokens)),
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

function quotePrimary(prepared: ReserveRequest, card: RateCard): number | undefined {
  if (prepared.estMicroUsd !== undefined) return prepared.estMicroUsd;
  return quoteModel(prepared.model, prepared, card);
}

function quoteModel(model: string, prepared: ReserveRequest, card: RateCard): number | undefined {
  const entry = lookupRate(card, model);
  if (!entry) return undefined;
  return estimateMicroUsd(
    {
      input: prepared.estimatedInputTokens,
      output: prepared.maxOutputTokens,
      cacheRead: prepared.cacheReadTokens,
      cacheWrite: prepared.cacheWriteTokens,
      reasoning: prepared.reasoningTokens,
    },
    scaleLongContext(entry, prepared.estimatedInputTokens),
  );
}

function fingerprintOf(prepared: ReserveRequest): string {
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
  });
}

function actualOf(request: SettleRequest, approvedModel: string, card: RateCard): number | undefined {
  if (request.outcome !== "COMPLETED") return 0;
  if (request.actualMicroUsd !== undefined) return request.actualMicroUsd;
  const entry = lookupRate(card, approvedModel);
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

function receiptFrom(item: Item): SettlementReceipt {
  return {
    reservationId: str(item, "reservationId") ?? "",
    tenantId: str(item, "tenantId") ?? "",
    period: str(item, "period") ?? "",
    requestedModel: str(item, "requestedModel") ?? "",
    approvedModel: str(item, "approvedModel") ?? "",
    actualMicroUsd: num(item, "actualMicroUsd") ?? 0,
    settledAt: str(item, "settledAt") ?? str(item, "createdAt") ?? "",
  };
}

function validation(issues: string[]): ReserveResult {
  return {
    ok: false,
    httpStatus: 400,
    error: "VALIDATION_ERROR",
    body: { error: "VALIDATION_ERROR", issues },
    events: [],
  };
}

function internal(): ReserveResult {
  return { ok: false, httpStatus: 500, error: "INTERNAL", body: { error: "INTERNAL" }, events: [] };
}

function str(item: Item, key: string): string | undefined {
  const value = item[key];
  return typeof value === "string" ? value : undefined;
}

function num(item: Item, key: string): number | undefined {
  const value = item[key];
  return typeof value === "number" ? value : undefined;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function isCanceled(error: unknown): error is { CancellationReasons?: CancellationReason[] } {
  return named(error, "TransactionCanceledException");
}

function isConditionalFailure(error: unknown): boolean {
  return named(error, "ConditionalCheckFailedException") || named(error, "TransactionCanceledException");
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

function named(error: unknown, name: string): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === name;
}

function statusClause(allowThrottled: boolean): string {
  if (allowThrottled) return "(#status = :active OR #status = :throttled)";
  return "#status = :active";
}

function capReserveClause(input: ReserveWrite): {
  condition: string;
  update: string;
  names: Record<string, string>;
  values: Record<string, unknown>;
} {
  const values: Record<string, unknown> = {
    ":est": input.est,
    ":zero": 0,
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

function seededCapCondition(input: ReserveWrite, values: Record<string, unknown>): string {
  values[":seedCap"] = input.ctx.seedCap;
  values[":warnAt"] = input.warnAt ?? softWarnHeadroom(input.ctx.seedCap, input.ctx.softWarnPct);
  const live = `${statusClause(input.allowThrottled)} AND headroomMicroUsd >= :est`;
  return `(attribute_not_exists(PK) AND :est <= :seedCap) OR (${live})`;
}

function seededCapUpdate(input: ReserveWrite, values: Record<string, unknown>): string {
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

function reservationItem(input: ReserveWrite): Item {
  const expiresAtEpoch = input.ctx.nowEpoch + 900;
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
  if (input.prepared.dedupeKey) {
    item.dedupeKey = input.prepared.dedupeKey;
    item.receiptTtlSeconds = input.prepared.receiptTtlSeconds ?? 86_400;
  }
  return item;
}

function dedupePut(
  tableName: string,
  input: ReserveWrite,
): NonNullable<TransactWriteCommandInput["TransactItems"]>[number] | undefined {
  const key = input.prepared.dedupeKey;
  if (key === undefined) return undefined;
  const lease = input.prepared.leaseTtlSeconds ?? 90;
  const expires = input.ctx.nowEpoch + lease;
  return {
    Put: {
      TableName: tableName,
      Item: {
        PK: dedupePk(key),
        SK: META_SK,
        dedupeKey: key,
        tenantId: input.prepared.tenantId,
        status: "IN_FLIGHT",
        leaseExpiresAtEpoch: expires,
        ttl: expires,
        reservationId: input.reservationId,
        holdMicroUsd: input.est,
        receiptTtlSeconds: input.prepared.receiptTtlSeconds ?? 86_400,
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

function dedupeFromItem(item: Item | undefined): DedupeRecord | undefined {
  if (!item) return undefined;
  const dedupeKey = str(item, "dedupeKey");
  const status = str(item, "status");
  if (dedupeKey === undefined) return undefined;
  if (status !== "IN_FLIGHT" && status !== "COMMITTED" && status !== "RELEASED") return undefined;
  const cached = item.cachedReceipt;
  return {
    dedupeKey,
    tenantId: str(item, "tenantId") ?? "",
    status,
    leaseExpiresAtEpoch: num(item, "leaseExpiresAtEpoch") ?? 0,
    ttl: num(item, "ttl") ?? 0,
    ...(str(item, "reservationId") === undefined ? {} : { reservationId: str(item, "reservationId") }),
    holdMicroUsd: num(item, "holdMicroUsd") ?? 0,
    receiptTtlSeconds: num(item, "receiptTtlSeconds") ?? 86_400,
    ...(str(item, "receiptSummary") === undefined ? {} : { receiptSummary: str(item, "receiptSummary") }),
    ...(typeof cached === "object" && cached !== null && !Array.isArray(cached)
      ? { cachedReceipt: cached as Record<string, unknown> }
      : {}),
  };
}

function dedupeSettle(
  tableName: string,
  item: Item,
  request: SettleRequest,
  actual: number,
  nowEpoch: number,
): NonNullable<TransactWriteCommandInput["TransactItems"]>[number] | undefined {
  const key = str(item, "dedupeKey");
  if (key === undefined) return undefined;
  const completed = request.outcome === "COMPLETED";
  const summary = boundReceiptSummary(
    request.receiptSummary ?? JSON.stringify({ reservationId: request.reservationId, actualMicroUsd: actual }),
  );
  const ttl = completed ? nowEpoch + (num(item, "receiptTtlSeconds") ?? 86_400) : nowEpoch + 60;
  if (!completed) {
    return {
      Update: {
        TableName: tableName,
        Key: { PK: dedupePk(key), SK: META_SK },
        ConditionExpression: "#status = :inflight OR #status = :released",
        UpdateExpression: "SET #status = :released, #ttl = :ttl",
        ExpressionAttributeNames: { "#status": "status", "#ttl": "ttl" },
        ExpressionAttributeValues: { ":inflight": "IN_FLIGHT", ":released": "RELEASED", ":ttl": ttl },
      },
    };
  }
  return {
    Update: {
      TableName: tableName,
      Key: { PK: dedupePk(key), SK: META_SK },
      ConditionExpression: "#status = :inflight OR #status = :committed",
      UpdateExpression: "SET #status = :committed, #ttl = :ttl, receiptSummary = :summary, cachedReceipt = :cached",
      ExpressionAttributeNames: { "#status": "status", "#ttl": "ttl" },
      ExpressionAttributeValues: {
        ":inflight": "IN_FLIGHT",
        ":committed": "COMMITTED",
        ":ttl": ttl,
        ":summary": summary,
        ":cached": { receiptSummary: summary, reservationId: request.reservationId, actualMicroUsd: actual },
      },
    },
  };
}

function runReserveClause(input: ReserveWrite): {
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

function rootReserveClause(input: ReserveWrite): {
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
