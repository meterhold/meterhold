import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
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
  evaluateLoop,
  fitsBudget,
  loopApplies,
  periodOf,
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
  type RateCard,
  type ReserveRequest,
  type ReserveResult,
  type SettleRequest,
  type SettleResult,
  type SettlementReceipt,
  type StatusResult,
  type TenantCapSeed,
  type TokenCounts,
} from "@spendgate/core";
import { classifyCancellation, onlyIndexFailed, type CancellationReason } from "./cancellation-reasons.js";
import {
  META_SK,
  capSk,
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

export class DynamoBudgetRepository implements BudgetRepositoryPort {
  private readonly ids: IdGeneratorPort;
  private readonly sleep: (ms: number) => Promise<void>;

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

    const primaryWrite = this.reserveTransact({
      ctx,
      prepared,
      reservationId,
      fingerprint,
      approvedModel: prepared.model,
      est: primary,
      allowThrottled: false,
      window,
    });
    const primaryResult = await this.write(primaryWrite);
    if (primaryResult.ok) {
      const events = await this.maybeSoftWarn(prepared.tenantId, ctx);
      return this.reserved(prepared, ctx, reservationId, prepared.model, primary, false, events);
    }
    if (primaryResult.kind === "idempotency") return this.resolveDuplicate(reservationId, fingerprint, prepared.tenantId);
    if (primaryResult.kind === "validation" || primaryResult.kind === "unknown") {
      return internal();
    }
    if (primaryResult.kind === "run") return await this.runDenied(prepared, primary);
    if (!retried) {
      const reclaimed = await this.reclaimExpired(prepared.tenantId, ctx);
      if (shouldRetryAfterReclaim(reclaimed.reclaimedCount, reclaimed.racedCount)) {
        return this.reservePrepared(prepared, true, window);
      }
    }
    return this.fallbackOrDeny(prepared, ctx, reservationId, fingerprint, primary, window);
  }

  private async fallbackOrDeny(
    prepared: ReserveRequest,
    ctx: Engine,
    reservationId: string,
    fingerprint: string,
    primary: number,
    window: string[] | undefined,
  ): Promise<ReserveResult> {
    const cap = await this.getItem(tenantPk(prepared.tenantId), capSk(ctx.period));
    if (!cap && ctx.seedCap <= 0) {
      return {
        ok: false,
        httpStatus: 404,
        error: "TENANT_CAP_NOT_FOUND",
        body: { error: "TENANT_CAP_NOT_FOUND", tenantId: prepared.tenantId, period: ctx.period },
        events: [],
      };
    }
    const status = str(cap ?? {}, "status");
    if (status === "FROZEN") {
      return {
        ok: false,
        httpStatus: 429,
        error: "TENANT_FROZEN",
        body: { error: "TENANT_FROZEN", tenantId: prepared.tenantId, period: ctx.period },
        events: [],
      };
    }
    const fallbackModel = this.suggest(prepared.model, ctx, str(cap ?? {}, "fallbackModel"));
    const spent = num(cap ?? {}, "spentMicroUsd") ?? 0;
    const reserved = num(cap ?? {}, "reservedMicroUsd") ?? 0;
    const hard = num(cap ?? {}, "hardCapMicroUsd") ?? ctx.seedCap;
    if (fallbackModel && fallbackModel !== prepared.model) {
      const fallbackEst = quoteModel(fallbackModel, prepared, ctx.rateCard);
      const throttled = status === "THROTTLED";
      if (
        fallbackEst !== undefined &&
        (throttled || fallbackEst < primary) &&
        fitsBudget(spent, reserved, fallbackEst, hard)
      ) {
        const fallbackWrite = this.reserveTransact({
          ctx,
          prepared,
          reservationId,
          fingerprint,
          approvedModel: fallbackModel,
          est: fallbackEst,
          allowThrottled: true,
          window,
        });
        const fallbackResult = await this.write(fallbackWrite);
        if (fallbackResult.ok) {
          const events = await this.maybeSoftWarn(prepared.tenantId, ctx);
          return this.reserved(prepared, ctx, reservationId, fallbackModel, fallbackEst, true, events);
        }
        if (fallbackResult.kind === "idempotency") {
          return this.resolveDuplicate(reservationId, fingerprint, prepared.tenantId);
        }
        if (fallbackResult.kind === "run") return await this.runDenied(prepared, fallbackEst);
      }
    }
    const events = await this.maybeBreach(prepared.tenantId, ctx, primary);
    return {
      ok: false,
      httpStatus: 429,
      error: "BUDGET_EXCEEDED",
      body: {
        error: "BUDGET_EXCEEDED",
        tenantId: prepared.tenantId,
        period: ctx.period,
        hardCapMicroUsd: hard,
        spentMicroUsd: spent,
        reservedMicroUsd: reserved,
        requestedMicroUsd: primary,
      },
      events,
    };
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

  private async runDenied(prepared: ReserveRequest, est: number): Promise<ReserveResult> {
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
      },
      events: [],
    };
  }

  private suggest(model: string, ctx: Engine, capFallback: string | undefined): string | null {
    return capFallback ?? ctx.seedFallback ?? ctx.rateCard[model]?.fallbackModel ?? null;
  }

  private reserveTransact(input: {
    ctx: Engine;
    prepared: ReserveRequest;
    reservationId: string;
    fingerprint: string;
    approvedModel: string;
    est: number;
    allowThrottled: boolean;
    window?: string[];
  }): TransactWriteCommandInput {
    const { ctx, prepared, est } = input;
    const nowIso = ctx.now.toISOString();
    const names: Record<string, string> = { "#status": "status", "#ttl": "ttl" };
    const values: Record<string, unknown> = {
      ":est": est,
      ":zero": 0,
      ":active": "ACTIVE",
      ":now": nowIso,
      ":softWarn": ctx.softWarnPct,
    };
    let condition: string;
    let update: string;
    if (ctx.seedCap > 0) {
      values[":seedCap"] = ctx.seedCap;
      const statusOk = input.allowThrottled
        ? "(attribute_not_exists(#status) OR #status = :active OR #status = :throttled)"
        : "(attribute_not_exists(#status) OR #status = :active)";
      if (input.allowThrottled) values[":throttled"] = "THROTTLED";
      // First write may omit headroom only when the seed itself covers :est.
      const headroomOk =
        est <= ctx.seedCap
          ? "(attribute_not_exists(headroomMicroUsd) OR headroomMicroUsd >= :est)"
          : "headroomMicroUsd >= :est";
      condition = `${statusOk} AND ${headroomOk}`;
      values[":warnAt"] = softWarnHeadroom(ctx.seedCap, ctx.softWarnPct);
      update =
        "SET hardCapMicroUsd = if_not_exists(hardCapMicroUsd, :seedCap), spentMicroUsd = if_not_exists(spentMicroUsd, :zero), reservedMicroUsd = if_not_exists(reservedMicroUsd, :zero) + :est, headroomMicroUsd = if_not_exists(headroomMicroUsd, :seedCap) - :est, softWarnHeadroomMicroUsd = if_not_exists(softWarnHeadroomMicroUsd, :warnAt), #status = if_not_exists(#status, :active), softWarnPct = if_not_exists(softWarnPct, :softWarn), updatedAt = :now";
    } else {
      const statusOk = input.allowThrottled
        ? "(#status = :active OR #status = :throttled)"
        : "#status = :active";
      if (input.allowThrottled) values[":throttled"] = "THROTTLED";
      condition = `attribute_exists(PK) AND ${statusOk} AND headroomMicroUsd >= :est`;
      update =
        "SET reservedMicroUsd = reservedMicroUsd + :est, headroomMicroUsd = headroomMicroUsd - :est, softWarnPct = if_not_exists(softWarnPct, :softWarn), updatedAt = :now";
    }
    if (ctx.seedFallback) {
      values[":seedFallback"] = ctx.seedFallback;
      update += ", fallbackModel = if_not_exists(fallbackModel, :seedFallback)";
    }
    const expiresAtEpoch = ctx.nowEpoch + 900;
    const item: Item = {
      PK: reservationPk(input.reservationId),
      SK: META_SK,
      reservationId: input.reservationId,
      tenantId: prepared.tenantId,
      period: ctx.period,
      requestedModel: prepared.model,
      approvedModel: input.approvedModel,
      estMicroUsd: est,
      requestFingerprint: input.fingerprint,
      status: "OPEN",
      expiresAtEpoch,
      ttl: Math.max(expiresAtEpoch + 3600, endOfBillingMonthEpoch(ctx.period) + 3600),
      createdAt: nowIso,
      GSI1PK: openGsiPk(prepared.tenantId, ctx.period),
      GSI1SK: expiresAtEpoch,
    };
    if (prepared.runId) item.runId = prepared.runId;
    if (prepared.idempotencyKey) item.idempotencyKey = prepared.idempotencyKey;

    const transact: TransactWriteCommandInput = {
      TransactItems: [
        {
          Update: {
            TableName: this.options.tableName,
            Key: { PK: tenantPk(prepared.tenantId), SK: capSk(ctx.period) },
            ConditionExpression: condition,
            UpdateExpression: update,
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
          },
        },
        {
          Put: {
            TableName: this.options.tableName,
            Item: item,
            ConditionExpression: "attribute_not_exists(PK)",
          },
        },
      ],
    };
    if (prepared.runId !== undefined && prepared.runHardCapMicroUsd !== undefined) {
      const runNames: Record<string, string> = { "#ttl": "ttl" };
      const runValues: Record<string, unknown> = {
        ":est": est,
        ":zero": 0,
        ":runCap": prepared.runHardCapMicroUsd,
        ":estInput": prepared.estimatedInputTokens,
        ":runTtl": ctx.nowEpoch + 86_400,
        ":tenantId": prepared.tenantId,
        ":runId": prepared.runId,
      };
      let runUpdate =
        "SET hardCapMicroUsd = if_not_exists(hardCapMicroUsd, :runCap), spentMicroUsd = if_not_exists(spentMicroUsd, :zero), reservedMicroUsd = if_not_exists(reservedMicroUsd, :zero) + :est, headroomMicroUsd = if_not_exists(headroomMicroUsd, :runCap) - :est, lastEstInputTokens = :estInput, #ttl = :runTtl, tenantId = :tenantId, runId = :runId";
      if (input.window) {
        runValues[":window"] = input.window;
        runUpdate += ", recentFingerprints = :window";
      }
      const runHeadroomOk =
        est <= prepared.runHardCapMicroUsd
          ? "(attribute_not_exists(PK) OR attribute_not_exists(headroomMicroUsd) OR headroomMicroUsd >= :est)"
          : "(attribute_exists(PK) AND headroomMicroUsd >= :est)";
      transact.TransactItems?.push({
        Update: {
          TableName: this.options.tableName,
          Key: { PK: runPk(prepared.tenantId, prepared.runId), SK: META_SK },
          ConditionExpression: runHeadroomOk,
          UpdateExpression: runUpdate,
          ExpressionAttributeNames: runNames,
          ExpressionAttributeValues: runValues,
        },
      });
    }
    return transact;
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

  private async maybeSoftWarn(tenantId: string, ctx: Engine): Promise<DomainEvent[]> {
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
        }),
      );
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
      return [];
    }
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
    const outcome = await this.write(
      this.settleTransact(item, request, actual, settledAt, ctx.nowEpoch, includeRun),
    );
    if (!outcome.ok) {
      if (includeRun && onlyIndexFailed(outcome.reasons, 3)) {
        const retry = await this.write(
          this.settleTransact(item, request, actual, settledAt, ctx.nowEpoch, false),
        );
        if (!retry.ok) {
          return {
            ok: false,
            httpStatus: 500,
            error: "INTERNAL",
            body: { error: "INTERNAL", reservationId: request.reservationId },
          };
        }
      } else if (!replay && onlyIndexFailed(outcome.reasons, 0)) {
        return this.settlePrepared(request, true);
      } else {
        return {
          ok: false,
          httpStatus: 500,
          error: "INTERNAL",
          body: { error: "INTERNAL", reservationId: request.reservationId },
        };
      }
    }
    const nextStatus = request.outcome === "CANCELLED" ? "CANCELLED" : "SETTLED";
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
      },
    };
  }

  private settleTransact(
    item: Item,
    request: SettleRequest,
    actual: number,
    settledAt: string,
    nowEpoch: number,
    includeRun: boolean,
  ): TransactWriteCommandInput {
    const tenantId = str(item, "tenantId") ?? "";
    const period = str(item, "period") ?? "";
    const est = num(item, "estMicroUsd") ?? 0;
    const status = str(item, "status");
    const open = status === "OPEN";
    const nextStatus = request.outcome === "CANCELLED" ? "CANCELLED" : "SETTLED";
    const refund = est - actual;
    const resUpdate = open
      ? "SET #status = :next, actualMicroUsd = :actual, settledAt = :now, #ttl = :ttl REMOVE GSI1PK, GSI1SK"
      : "SET #status = :next, actualMicroUsd = :actual, settledAt = :now, #ttl = :ttl";
    const capUpdate = open
      ? "SET reservedMicroUsd = reservedMicroUsd - :est, spentMicroUsd = spentMicroUsd + :actual, headroomMicroUsd = headroomMicroUsd + :refund, updatedAt = :now"
      : "SET spentMicroUsd = spentMicroUsd + :actual, headroomMicroUsd = headroomMicroUsd - :actual, updatedAt = :now";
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
    const runId = str(item, "runId");
    if (includeRun && runId) {
      items.push({
        Update: {
          TableName: this.options.tableName,
          Key: { PK: runPk(tenantId, runId), SK: META_SK },
          ConditionExpression: open ? "attribute_exists(PK) AND reservedMicroUsd >= :est" : "attribute_exists(PK)",
          UpdateExpression: open
            ? "SET reservedMicroUsd = reservedMicroUsd - :est, spentMicroUsd = spentMicroUsd + :actual, headroomMicroUsd = headroomMicroUsd + :refund"
            : "SET spentMicroUsd = spentMicroUsd + :actual, headroomMicroUsd = headroomMicroUsd - :actual",
          ExpressionAttributeValues: open
            ? { ":est": est, ":actual": actual, ":refund": refund }
            : { ":actual": actual },
        },
      });
    }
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

function quotePrimary(prepared: ReserveRequest, card: RateCard): number | undefined {
  if (prepared.estMicroUsd !== undefined) return prepared.estMicroUsd;
  return quoteModel(prepared.model, prepared, card);
}

function quoteModel(model: string, prepared: ReserveRequest, card: RateCard): number | undefined {
  const entry = card[model];
  if (!entry) return undefined;
  const tokens: TokenCounts = {
    input: prepared.estimatedInputTokens,
    output: prepared.maxOutputTokens,
    cacheRead: prepared.cacheReadTokens,
    cacheWrite: prepared.cacheWriteTokens,
    reasoning: prepared.reasoningTokens,
  };
  return estimateMicroUsd(tokens, entry);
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
  });
}

function actualOf(request: SettleRequest, approvedModel: string, card: RateCard): number | undefined {
  if (request.outcome === "CANCELLED") return 0;
  if (request.actualMicroUsd !== undefined) return request.actualMicroUsd;
  const entry = card[approvedModel];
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

function named(error: unknown, name: string): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === name;
}
