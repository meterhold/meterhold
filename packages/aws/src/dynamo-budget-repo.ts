import { GetCommand } from "@aws-sdk/lib-dynamodb";
import {
  DEFAULT_RATE_CARD, IDENTIFIER_PATTERN, PERIOD_PATTERN, ReserveRequestSchema, SettleRequestSchema,
  applyRunCapDefault, createRandomIdGenerator, fitsBudget, isShadowActive, reservationIdFor,
  shouldRetryAfterReclaim, softWarnHeadroom,
  type BudgetRepositoryPort, type IdGeneratorPort, type ReserveRequest, type ReserveResult,
  type SettleRequest, type SettleResult, type StatusResult,
} from "@meterhold/core";
import { META_SK, capSk, reservationPk, runPk, tenantPk } from "./keys.js";
import {
  buildReserveTransact, buildSettleTransact, dropFailedSettleClauses, reserveTransactLayout,
  seedDeniedCap, settleClauseIndices, transactWithRetry,
} from "./repo/clauses.js";
import { dedupeLoss, gateDedupe, type DedupeDeps } from "./repo/dedupe.js";
import { expireReservationById, reclaimExpired } from "./repo/reclaim.js";
import { executeShadowReserve, type ShadowReserveDeps } from "./repo/shadow.js";
import {
  actualOf, blockedCapResult, budgetDeniedResult, buildEngine, duplicateResult, fingerprintOf,
  inFlightConflictResult, internal, isRootRunCancellation, num, preventedOf, quoteModel, quotePrimary,
  receiptFrom, reservedResult, resolveLoopWindow, runDeniedResult, settledResult, statusFromCapItem,
  str, suggestFallback, tenantStatusOf, validation,
  type DynamoBudgetOptions, type Engine, type Item, type PreventedBreakdown,
} from "./repo/types.js";
import { WarnProbeCache, maybeBreach } from "./repo/warn-cache.js";

export type { DynamoBudgetOptions } from "./repo/types.js";

export class DynamoBudgetRepository implements BudgetRepositoryPort {
  private readonly ids: IdGeneratorPort;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly warnCache = new WarnProbeCache();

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
    return statusFromCapItem(tenantId, period, item);
  }

  private dedupeDeps(ctx: Engine): DedupeDeps {
    return {
      doc: this.options.doc,
      tableName: this.options.tableName,
      getItem: (pk, sk) => this.getItem(pk, sk),
      releaseExpiredReservation: (reservationId) =>
        expireReservationById(this.options.doc, this.options.tableName, reservationId, ctx),
    };
  }

  private shadowDeps(ctx: Engine): ShadowReserveDeps {
    return {
      doc: this.options.doc,
      tableName: this.options.tableName,
      sleep: this.sleep,
      warnCache: this.warnCache,
      dedupeDeps: this.dedupeDeps(ctx),
      getItem: (pk, sk) => this.getItem(pk, sk),
      resolveDuplicate: (id, fp, tenant, cap, res) => this.resolveDuplicate(id, fp, tenant, cap, res),
    };
  }

  private async reservePrepared(
    prepared: ReserveRequest,
    retried: boolean,
    reusedWindow?: string[],
  ): Promise<ReserveResult> {
    const ctx = buildEngine(this.options, prepared.tenantId);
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
    const deps = this.dedupeDeps(ctx);
    const gated = await gateDedupe(deps, prepared, ctx);
    if (gated) return gated;
    const fingerprint = fingerprintOf(prepared);
    const reservationId = prepared.idempotencyKey
      ? reservationIdFor(prepared.tenantId, prepared.idempotencyKey)
      : this.ids.newReservationId();
    const shadowBase = { prepared, ctx, reservationId, fingerprint, primary, retried };

    if (isShadowActive(ctx.enforcementMode)) {
      return executeShadowReserve(this.shadowDeps(ctx), shadowBase);
    }

    const loop = await resolveLoopWindow((pk, sk) => this.getItem(pk, sk), prepared, ctx, reservationId, reusedWindow);
    if (!loop.ok) {
      return "duplicate" in loop
        ? this.resolveDuplicate(reservationId, fingerprint, prepared.tenantId, undefined, loop.duplicate)
        : loop.result;
    }
    if ("shadow" in loop) {
      return executeShadowReserve(this.shadowDeps(ctx), { ...shadowBase, knownCap: loop.cap, knownRun: loop.run });
    }

    const initialRescue =
      prepared.kind === "action" ? null : suggestFallback(prepared.model, ctx, undefined);
    const preReadCap =
      initialRescue === null || initialRescue === prepared.model
        ? await this.getItem(tenantPk(prepared.tenantId), capSk(ctx.period))
        : undefined;
    if (preReadCap && isShadowActive(ctx.enforcementMode, tenantStatusOf(preReadCap))) {
      return executeShadowReserve(this.shadowDeps(ctx), { ...shadowBase, knownCap: preReadCap });
    }
    const rescue =
      prepared.kind === "action"
        ? null
        : suggestFallback(prepared.model, ctx, str(preReadCap ?? {}, "fallbackModel"));
    const allowThrottled = rescue === null || rescue === prepared.model;
    const tenantStatus: "ACTIVE" | "THROTTLED" =
      allowThrottled && str(preReadCap ?? {}, "status") === "THROTTLED" ? "THROTTLED" : "ACTIVE";

    const warnAt = ctx.seedCap > 0 ? softWarnHeadroom(ctx.seedCap, ctx.softWarnPct) : undefined;
    const layout = reserveTransactLayout(prepared);
    const primaryWrite = buildReserveTransact(this.options.tableName, {
      ctx, prepared, reservationId, fingerprint, approvedModel: prepared.model, est: primary,
      allowThrottled, window: loop.window, warnAt,
    });
    const primaryResult = await transactWithRetry(this.options.doc, this.sleep, primaryWrite, 0, layout);
    const loss = await dedupeLoss(deps, prepared, ctx, primaryResult, primaryWrite.TransactItems?.length ?? 0);
    if (loss) return loss;
    if (primaryResult.ok) {
      const warn = await this.warnCache.maybeSoftWarn(this.options.doc, this.options.tableName, prepared.tenantId, ctx, primary);
      return reservedResult({
        prepared, ctx, reservationId, approvedModel: prepared.model, est: primary, idempotent: false,
        events: warn.events, tenantStatus: warn.throttled ? "THROTTLED" : tenantStatus,
      });
    }
    if (primaryResult.kind === "idempotency") {
      return this.resolveDuplicate(reservationId, fingerprint, prepared.tenantId, preReadCap);
    }
    if (primaryResult.kind === "dedupe") {
      return retried ? inFlightConflictResult() : this.reservePrepared(prepared, true, loop.window);
    }
    if (primaryResult.kind === "validation" || primaryResult.kind === "unknown") return internal();
    if (!retried) {
      const reclaimed = await reclaimExpired(this.options.doc, this.options.tableName, prepared.tenantId, ctx);
      if (shouldRetryAfterReclaim(reclaimed.reclaimedCount, reclaimed.racedCount)) {
        return this.reservePrepared(prepared, true, loop.window);
      }
    }
    if (primaryResult.kind === "run") {
      const isRoot = isRootRunCancellation(prepared, primaryResult.reasons, layout);
      return this.runDenied(prepared, primary, isRoot ? "root_run" : "run");
    }
    return this.fallbackOrDeny(prepared, ctx, reservationId, fingerprint, primary, loop.window, warnAt, retried);
  }

  private async fallbackOrDeny(
    prepared: ReserveRequest,
    ctx: Engine,
    reservationId: string,
    fingerprint: string,
    primary: number,
    window: string[] | undefined,
    warnAt: number | undefined,
    retried: boolean,
  ): Promise<ReserveResult> {
    const cap = await this.getItem(tenantPk(prepared.tenantId), capSk(ctx.period));
    if (cap && isShadowActive(ctx.enforcementMode, tenantStatusOf(cap))) {
      return executeShadowReserve(this.shadowDeps(ctx), {
        prepared, ctx, reservationId, fingerprint, primary, retried, reclaimedAlready: true, knownCap: cap,
      });
    }
    const blocked = blockedCapResult(prepared, ctx, cap);
    if (blocked) return blocked;
    const downgraded = await this.writeFallback({ prepared, ctx, cap, reservationId, fingerprint, primary, window, warnAt });
    if (downgraded) return downgraded;
    if (!cap && ctx.seedCap > 0) {
      await seedDeniedCap(this.options.doc, this.options.tableName, prepared.tenantId, ctx);
    }
    const events = await maybeBreach(this.options.doc, this.options.tableName, prepared.tenantId, ctx, primary);
    return budgetDeniedResult(prepared, ctx, cap, primary, events);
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
    if (prepared.kind === "action") return undefined;
    const throttled = str(cap ?? {}, "status") === "THROTTLED";
    const tenantStatus: "ACTIVE" | "THROTTLED" = throttled ? "THROTTLED" : "ACTIVE";
    const fallbackModel = suggestFallback(prepared.model, ctx, str(cap ?? {}, "fallbackModel"));
    const spent = num(cap ?? {}, "spentMicroUsd") ?? 0;
    const reserved = num(cap ?? {}, "reservedMicroUsd") ?? 0;
    const hard = num(cap ?? {}, "hardCapMicroUsd") ?? ctx.seedCap;
    const targetModel =
      throttled && (!fallbackModel || fallbackModel === prepared.model) ? prepared.model : fallbackModel;
    if (!targetModel || (!throttled && targetModel === prepared.model)) return undefined;
    const targetEst = targetModel === prepared.model ? primary : quoteModel(targetModel, prepared, ctx.rateCard);
    if (targetEst === undefined || !(throttled || targetEst < primary) || !fitsBudget(spent, reserved, targetEst, hard)) {
      return undefined;
    }

    const layout = reserveTransactLayout(prepared);
    const fallbackWrite = buildReserveTransact(this.options.tableName, {
      ctx, prepared, reservationId, fingerprint, approvedModel: targetModel, est: targetEst,
      allowThrottled: true, window, warnAt,
    });
    const fallbackResult = await transactWithRetry(this.options.doc, this.sleep, fallbackWrite, 0, layout);
    const loss = await dedupeLoss(this.dedupeDeps(ctx), prepared, ctx, fallbackResult, fallbackWrite.TransactItems?.length ?? 0);
    if (loss) return loss;
    if (fallbackResult.ok) {
      const warn = await this.warnCache.maybeSoftWarn(this.options.doc, this.options.tableName, prepared.tenantId, ctx, targetEst);
      return reservedResult({
        prepared, ctx, reservationId, approvedModel: targetModel, est: targetEst, idempotent: false,
        events: warn.events, tenantStatus: warn.throttled ? "THROTTLED" : tenantStatus,
      });
    }
    if (fallbackResult.kind === "idempotency") {
      return this.resolveDuplicate(reservationId, fingerprint, prepared.tenantId, cap);
    }
    if (fallbackResult.kind === "dedupe") return inFlightConflictResult();
    if (fallbackResult.kind === "run") {
      const isRoot = isRootRunCancellation(prepared, fallbackResult.reasons, layout);
      return this.runDenied(prepared, targetEst, isRoot ? "root_run" : "run");
    }
    return undefined;
  }

  private async resolveDuplicate(
    reservationId: string,
    fingerprint: string,
    tenantId: string,
    knownCap?: Item,
    knownReservation?: Item,
  ): Promise<ReserveResult> {
    const item = knownReservation ?? (await this.getItem(reservationPk(reservationId), META_SK));
    const period = str(item ?? {}, "period");
    const matchedCap =
      knownCap !== undefined && period !== undefined && str(knownCap, "period") === period
        ? knownCap
        : undefined;
    const cap =
      item && str(item, "status") === "OPEN" && str(item, "requestFingerprint") === fingerprint
        ? (matchedCap ?? (period ? await this.getItem(tenantPk(tenantId), capSk(period)) : undefined))
        : undefined;
    return duplicateResult(reservationId, fingerprint, tenantId, item, cap);
  }

  private async runDenied(
    prepared: ReserveRequest,
    est: number,
    scope: "run" | "root_run",
  ): Promise<ReserveResult> {
    const targetRunId = scope === "root_run" ? prepared.rootRunId : prepared.runId;
    const run =
      targetRunId === undefined ? undefined : await this.getItem(runPk(prepared.tenantId, targetRunId), META_SK);
    return runDeniedResult(prepared, est, scope, run);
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
    const card = this.options.rateCard ?? DEFAULT_RATE_CARD;
    const actual = actualOf(request, approved, card);
    if (actual === undefined) {
      return { ok: false, httpStatus: 400, error: "UNKNOWN_MODEL", body: { error: "UNKNOWN_MODEL", model: approved } };
    }
    const ctx = buildEngine(this.options, str(item, "tenantId") ?? "");
    const settledAt = ctx.now.toISOString();
    const includeRun = Boolean(str(item, "runId") || str(item, "rootRunId"));
    const prevented = preventedOf(item, request, actual, card);
    const committed = await this.commitSettlement(
      item,
      request,
      actual,
      settledAt,
      ctx.nowEpoch,
      includeRun,
      prevented,
      replay,
    );
    if (committed !== true) return committed;
    return settledResult(item, request, approved, actual, settledAt, prevented);
  }

  private async commitSettlement(
    item: Item,
    request: SettleRequest,
    actual: number,
    settledAt: string,
    nowEpoch: number,
    includeRun: boolean,
    prevented: PreventedBreakdown,
    replay: boolean,
  ): Promise<true | SettleResult> {
    const base = { tableName: this.options.tableName, item, request, actual, settledAt, nowEpoch, prevented };
    const droppedRuns = new Set<string>();
    let nextDedupe = str(item, "dedupeKey") !== undefined;
    for (let step = 0; step < 4; step += 1) {
      const indices = settleClauseIndices(item, includeRun, nextDedupe, droppedRuns);
      const outcome = await transactWithRetry(
        this.options.doc,
        this.sleep,
        buildSettleTransact({ ...base, includeRun, excludedRunIds: droppedRuns, includeDedupe: nextDedupe }),
      );
      if (outcome.ok) return true;
      if (!replay && outcome.reasons?.[0]?.Code === "ConditionalCheckFailed") {
        return this.settlePrepared(request, true);
      }
      const dropped = dropFailedSettleClauses(outcome.reasons, indices);
      if (!dropped) break;
      for (const id of dropped.dropRunIds) droppedRuns.add(id);
      if (dropped.dropDedupe) nextDedupe = false;
    }
    return {
      ok: false,
      httpStatus: 500,
      error: "INTERNAL",
      body: { error: "INTERNAL", reservationId: request.reservationId },
    };
  }

  private async getItem(pk: string, sk: string): Promise<Item | undefined> {
    const result = await this.options.doc.send(
      new GetCommand({ TableName: this.options.tableName, Key: { PK: pk, SK: sk }, ConsistentRead: true }),
    );
    return result?.Item;
  }
}
