import type {
  MeterHoldClient,
  MeterHoldTransport,
  ReserveBody,
  ReserveResponse,
  TransportResult,
} from "./client.js";
import type { SdkRateCard, SdkRateCardEntry } from "./default-rate-card.generated.js";
import { MeterHoldDeniedError, MeterHoldUnavailableError } from "./errors.js";
import {
  ReservationLease,
  usageFrom,
  type CostCategory,
  type SettlementReceipt,
} from "./lease.js";
import {
  DEFAULT_MAX_REFILLS,
  DEFAULT_TRANCHE_LEASE_TTL_SECONDS,
  DEFAULT_TRANCHE_MAX_MICRO_USD,
  DEFAULT_TRANCHE_MAX_OUTPUT_TOKENS,
  MAX_TRANCHE_LEASE_TTL_SECONDS,
  MIN_TRANCHE_LEASE_TTL_SECONDS,
  TRANCHE_SUMMARY_MAX_BYTES,
  lookupSdkRate,
  mergeSdkRateCards,
  quotePrimaryLlmMicroUsd,
  quoteSdkModelTokens,
  resolveCandidateFallback,
  type ResolvedCandidateFallback,
  type SdkTokenCounts,
} from "./tranche-pricing.js";
import type { CapFnResult, CapRequest, CapSuccess, LeaseView } from "./with-cap.js";

const LOOP_WINDOW = 6;
const AGE_FLUSH_RATIO = 0.6;

export interface TrancheConfig {
  tenantId: string;
  runId: string;
  runHardCapMicroUsd: number;
  trancheMicroUsd?: number;
  maxRefills?: number;
  leaseTtlSeconds?: number;
  maxUnflushedMicroUsd?: number;
  rootRunId?: string;
  maxRootRunMicroUsd?: number;
  costCategory?: CostCategory;
  fallbackModel?: string;
  shadowMode?: boolean;
  rateCard?: SdkRateCard;
  clock?: () => number;
}

export interface TrancheSummaryV1 {
  kind: "meterhold.tranche.v1";
  stepsCompleted: number;
  downgradedSteps: number;
  salvaged: boolean;
  shadowMode?: boolean;
  shadowWouldDenySteps?: number;
  shadowWouldDowngradeSteps?: number;
  models: Record<
    string,
    { calls: number; inputTokens: number; outputTokens: number; microUsd: number }
  >;
}

export type TrancheStepRequest = Omit<
  CapRequest,
  "tenantId" | "runId" | "runHardCapMicroUsd"
> &
  Partial<Pick<CapRequest, "tenantId" | "runId" | "runHardCapMicroUsd">>;

export interface TrancheHoldActionInput {
  action: string;
  estMicroUsd: number;
  actualMicroUsd?: number;
  stepFingerprint?: string;
  retryableOnThrow?: boolean;
}

export interface TrancheHoldActionResult<T> {
  decision: "HELD";
  value: T;
  receipt: SettlementReceipt;
  chargedMicroUsd: number;
}

interface TrancheBlock {
  reservationId: string;
  reservedMicroUsd: number;
  allocatedActualMicroUsd: number;
  settled: boolean;
  openedAtMs: number;
  includesRunScope: boolean;
  lastReceipt?: SettlementReceipt;
}

interface InFlightSubLease {
  reservationId: string;
  kind: "llm" | "action";
  requestedModel: string;
  approvedModel: string;
  estMicroUsd: number;
  scopedHoldMicroUsd: number;
  unscopedHoldMicroUsd: number;
  usesUnscopedCapacity: boolean;
  downgraded: boolean;
  isSalvageTurn: boolean;
  expiresAt: string;
}

interface PendingTransportSalvageTicket {
  salvageIdempotencyKey: string;
  allow: boolean;
  triggerError: MeterHoldDeniedError;
  originalRequestedModel: string;
  expectedSalvageModel: string;
}

type LoopPattern = "IDENTICAL_RETRY" | "PING_PONG";

type LoopVerdict = { detected: false } | { detected: true; pattern: LoopPattern };

class AsyncMutex {
  #tail: Promise<void> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(fn);
    this.#tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

export class RunTranche implements AsyncDisposable {
  readonly #client: MeterHoldClient;
  readonly #config: TrancheConfig;
  readonly #rateCard: SdkRateCard;
  readonly #clock: () => number;
  readonly #runHardCapMicroUsd: number;
  readonly #maxRootRunMicroUsd: number | undefined;
  readonly #trancheMicroUsd: number;
  readonly #maxRefills: number;
  readonly #leaseTtlSeconds: number;
  readonly #maxUnflushedMicroUsd: number;
  readonly #ageFlushThresholdMs: number;
  readonly #mutex = new AsyncMutex();

  readonly #blocks: TrancheBlock[] = [];
  readonly #inFlightSubLeases = new Map<string, InFlightSubLease>();
  readonly #completedSubReceipts = new Map<string, SettlementReceipt>();
  readonly #models: TrancheSummaryV1["models"] = {};

  #recentFingerprints: string[] = [];
  #tenantStatus: "ACTIVE" | "THROTTLED" | "SHADOW" | undefined;
  #shadowMode = false;
  #shadowWouldDenySteps = 0;
  #shadowWouldDowngradeSteps = 0;
  #latestPeriod = "";
  #latestExpiresAt = new Date(0).toISOString();
  #subSequence = 0;

  #hasOpenedInitialBlock = false;
  #refillsUsed = 0;
  #ageReplacementCredits = 0;
  #inFlightSteps = 0;
  #inFlightScopedSteps = 0;
  #inFlightUnscopedSteps = 0;
  #inFlightScopedReservedMicroUsd = 0;
  #inFlightUnscopedReservedMicroUsd = 0;
  #totalScopedActualMicroUsd = 0;
  #unallocatedScopedActualMicroUsd = 0;
  #unallocatedUnscopedActualMicroUsd = 0;

  #stepsCompleted = 0;
  #downgradedSteps = 0;
  #salvaged = false;
  #salvageAttempted = false;
  #salvageNonce = 0;
  readonly #pendingTransportSalvages: PendingTransportSalvageTicket[] = [];
  #closing = false;

  constructor(client: MeterHoldClient, config: TrancheConfig, clientRateCard?: SdkRateCard) {
    validateTrancheConfig(config);
    this.#client = client;
    this.#config = config;
    this.#rateCard = mergeSdkRateCards(clientRateCard, config.rateCard);
    this.#clock = config.clock ?? Date.now;
    this.#runHardCapMicroUsd = Math.ceil(config.runHardCapMicroUsd);
    this.#maxRootRunMicroUsd =
      config.maxRootRunMicroUsd === undefined ? undefined : Math.ceil(config.maxRootRunMicroUsd);
    this.#trancheMicroUsd =
      config.trancheMicroUsd !== undefined
        ? Math.ceil(config.trancheMicroUsd)
        : Math.min(DEFAULT_TRANCHE_MAX_MICRO_USD, this.#runHardCapMicroUsd);
    this.#maxRefills = config.maxRefills ?? DEFAULT_MAX_REFILLS;
    this.#leaseTtlSeconds = config.leaseTtlSeconds ?? DEFAULT_TRANCHE_LEASE_TTL_SECONDS;
    this.#maxUnflushedMicroUsd =
      config.maxUnflushedMicroUsd !== undefined
        ? Math.ceil(config.maxUnflushedMicroUsd)
        : Math.ceil(0.5 * this.#trancheMicroUsd);
    this.#ageFlushThresholdMs = AGE_FLUSH_RATIO * this.#leaseTtlSeconds * 1_000;
    this.#latestPeriod = periodFromMs(this.#clock());
    this.#shadowMode = config.shadowMode === true;
  }

  async withStep<T>(
    request: TrancheStepRequest,
    fn: (view: LeaseView) => Promise<CapFnResult<T>>,
  ): Promise<CapSuccess<T>> {
    const view = await this.#mutex.run(() => this.#acquireSubLease(request, true));
    let value: CapFnResult<T>;
    try {
      value = await fn(view);
    } catch (error) {
      try {
        await view.lease.cancel();
      } catch {
        // Keep the original caller failure.
      }
      throw error;
    }
    const usage = usageFrom(value);
    const receipt = await view.lease.settle(usage);
    return { output: value.output, receipt };
  }

  async holdAction<T>(
    input: TrancheHoldActionInput,
    fn: () => Promise<T>,
  ): Promise<TrancheHoldActionResult<T>> {
    if (typeof input.action !== "string" || input.action.length === 0) {
      throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
        error: "VALIDATION_ERROR",
        message: "action is required",
      });
    }
    if (!Number.isFinite(input.estMicroUsd) || input.estMicroUsd <= 0) {
      throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
        error: "VALIDATION_ERROR",
        message: "estMicroUsd must be a positive number",
      });
    }
    if (
      input.actualMicroUsd !== undefined &&
      (!Number.isFinite(input.actualMicroUsd) || input.actualMicroUsd < 0)
    ) {
      throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
        error: "VALIDATION_ERROR",
        message: "actualMicroUsd must be a non-negative finite number",
      });
    }

    const estMicroUsd = Math.ceil(input.estMicroUsd);
    const view = await this.#mutex.run(() =>
      this.#acquireSubLease(
        {
          kind: "action",
          actionName: input.action,
          estMicroUsd,
          maxOutputTokens: 0,
          ...(input.stepFingerprint === undefined
            ? {}
            : { stepFingerprint: input.stepFingerprint }),
        },
        false,
      ),
    );

    let value: T;
    try {
      value = await fn();
    } catch (error) {
      const outcome = input.retryableOnThrow ? "FAILED_RETRYABLE" : "CANCELLED";
      await this.#mutex
        .run(() =>
          this.#settleSubLease(view.reservationId, {
            reservationId: view.reservationId,
            outcome,
            actualMicroUsd: 0,
          }),
        )
        .catch(() => undefined);
      throw error;
    }
    const chargedMicroUsd =
      input.actualMicroUsd === undefined ? estMicroUsd : Math.ceil(input.actualMicroUsd);
    const receipt = await this.#mutex.run(() =>
      this.#settleSubLease(view.reservationId, {
        reservationId: view.reservationId,
        outcome: "COMPLETED",
        actualMicroUsd: chargedMicroUsd,
      }),
    );
    return {
      decision: "HELD",
      value,
      receipt,
      chargedMicroUsd,
    };
  }

  asTransport(): MeterHoldTransport {
    return {
      reserve: async (body: ReserveBody): Promise<TransportResult<ReserveResponse>> => {
        try {
          const view = await this.#mutex.run(() => this.#acquireSubLease(body, false));
          const subLease = this.#inFlightSubLeases.get(view.reservationId);
          const requestedModel =
            subLease?.requestedModel ??
            (body.kind === "action"
              ? (body.model ?? `action:${body.actionName ?? "unknown"}`)
              : (body.model ?? ""));
          return {
            ok: true,
            value: {
              reservationId: view.reservationId,
              tenantId: this.#config.tenantId,
              period: this.#latestPeriod,
              requestedModel,
              approvedModel: view.approvedModel,
              estMicroUsd: view.estMicroUsd,
              downgraded: view.downgraded,
              ...(this.#tenantStatus === undefined ? {} : { tenantStatus: this.#tenantStatus }),
              ...(this.#shadowMode ? { shadowMode: true } : {}),
              expiresAt: view.expiresAt,
              idempotent: false,
            },
          };
        } catch (error) {
          if (error instanceof MeterHoldDeniedError) {
            return {
              ok: false,
              code: error.code,
              status: error.status,
              body: error.body,
            };
          }
          if (error instanceof MeterHoldUnavailableError) {
            throw error;
          }
          throw error;
        }
      },
      settle: async (body: Record<string, unknown>): Promise<TransportResult<SettlementReceipt>> => {
        const reservationId = typeof body.reservationId === "string" ? body.reservationId : "";
        if (reservationId.length === 0) {
          return {
            ok: false,
            code: "VALIDATION_ERROR",
            status: 400,
            body: { error: "VALIDATION_ERROR", message: "reservationId is required" },
          };
        }
        try {
          const receipt = await this.#mutex.run(() => this.#settleSubLease(reservationId, body));
          return { ok: true, value: receipt };
        } catch (error) {
          if (error instanceof MeterHoldDeniedError) {
            return {
              ok: false,
              code: error.code,
              status: error.status,
              body: error.body,
            };
          }
          if (error instanceof MeterHoldUnavailableError) {
            throw error;
          }
          throw error;
        }
      },
    };
  }

  checkpoint(): Promise<void> {
    return this.#mutex.run(async () => {
      await this.#flushEligibleOpenBlocks();
    });
  }

  close(): Promise<SettlementReceipt[]> {
    return this.#mutex.run(async () => {
      if (this.#inFlightSteps > 0) {
        throw new MeterHoldDeniedError("TRANCHE_BUSY", 409, {
          error: "TRANCHE_BUSY",
          tenantId: this.#config.tenantId,
          runId: this.#config.runId,
          inFlightSteps: this.#inFlightSteps,
        });
      }
      this.#closing = true;
      const unsettled = this.#blocks.filter((block) => !block.settled);
      if (unsettled.length > 0) {
        this.#assignRemainingOverageToFinalBlocks(unsettled);
        const summaryJson = serializeTrancheSummary(this.#buildSummary());
        for (let i = 0; i < unsettled.length; i += 1) {
          const block = unsettled[i]!;
          const isFinal = i === unsettled.length - 1;
          await this.#settleBlock(block, isFinal ? summaryJson : undefined, false);
        }
      }
      return this.#blocks.flatMap((block) => (block.lastReceipt ? [block.lastReceipt] : []));
    });
  }

  async [Symbol.asyncDispose](): Promise<void> {
    try {
      await this.close();
    } catch {
      // Disposal is best-effort and must not mask the caller's error.
    }
  }

  #buildSummary(): TrancheSummaryV1 {
    const models: TrancheSummaryV1["models"] = {};
    for (const key of Object.keys(this.#models)) {
      const entry = this.#models[key];
      if (entry) {
        models[key] = { ...entry };
      }
    }
    return {
      kind: "meterhold.tranche.v1",
      stepsCompleted: this.#stepsCompleted,
      downgradedSteps: this.#downgradedSteps,
      salvaged: this.#salvaged,
      ...(this.#shadowMode ? { shadowMode: true } : {}),
      ...(this.#shadowWouldDenySteps > 0
        ? { shadowWouldDenySteps: this.#shadowWouldDenySteps }
        : {}),
      ...(this.#shadowWouldDowngradeSteps > 0
        ? { shadowWouldDowngradeSteps: this.#shadowWouldDowngradeSteps }
        : {}),
      models,
    };
  }

  async #acquireSubLease(
    request: TrancheStepRequest,
    allowInlineSalvage: boolean,
  ): Promise<LeaseView> {
    if (this.#closing) {
      throw new MeterHoldDeniedError("TRANCHE_CLOSED", 409, {
        error: "TRANCHE_CLOSED",
        tenantId: this.#config.tenantId,
        runId: this.#config.runId,
      });
    }

    if (
      !allowInlineSalvage &&
      this.#pendingTransportSalvages.length > 0 &&
      typeof request.idempotencyKey === "string" &&
      request.idempotencyKey.length > 0
    ) {
      const requestedSalvageModel = request.model ?? "";
      const idx = this.#pendingTransportSalvages.findIndex(
        (ticket) =>
          ticket.salvageIdempotencyKey === request.idempotencyKey &&
          (ticket.expectedSalvageModel === requestedSalvageModel ||
            ticket.originalRequestedModel === requestedSalvageModel),
      );
      if (idx >= 0) {
        const [ticket] = this.#pendingTransportSalvages.splice(idx, 1);
        if (ticket && !ticket.allow) {
          throw ticket.triggerError;
        }
        if (ticket) {
          const salvageModel = ticket.expectedSalvageModel;
          const tokens: SdkTokenCounts = {
            input: request.estimatedInputTokens ?? 0,
            output: request.maxOutputTokens ?? request.maxTokens ?? 512,
            cacheRead: request.cacheReadTokens ?? 0,
            cacheWrite: request.cacheWriteTokens ?? 0,
            reasoning: request.reasoningTokens ?? 0,
          };
          const entry = lookupSdkRate(this.#rateCard, salvageModel);
          return this.#acquireSalvageSubLease(
            request,
            ticket.originalRequestedModel,
            entry,
            entry === undefined ? undefined : { model: salvageModel, entry },
            tokens,
            ticket.triggerError,
          );
        }
      }
    }
    if (
      request.tenantId !== undefined &&
      request.tenantId !== "" &&
      request.tenantId !== this.#config.tenantId
    ) {
      throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
        error: "VALIDATION_ERROR",
        message: "step tenantId does not match tranche tenantId",
      });
    }
    if (
      request.runId !== undefined &&
      request.runId !== "" &&
      request.runId !== this.#config.runId
    ) {
      throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
        error: "VALIDATION_ERROR",
        message: "step runId does not match tranche runId",
      });
    }

    // Flush any aged open blocks before allocating new steps onto expiring leases.
    if (this.#hasAgedOpenBlock()) {
      try {
        await this.#flushEligibleOpenBlocks();
      } catch (error) {
        if (!(error instanceof MeterHoldUnavailableError)) {
          throw error;
        }
      }
    }

    const kind = request.kind ?? "llm";
    if (kind === "action") {
      return this.#acquireActionSubLease(request);
    }
    return this.#acquireLlmSubLease(request, allowInlineSalvage);
  }

  async #acquireActionSubLease(request: TrancheStepRequest): Promise<LeaseView> {
    const actionName = request.actionName;
    if (typeof actionName !== "string" || actionName.length === 0) {
      throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
        error: "VALIDATION_ERROR",
        message: "actionName is required for an action hold",
      });
    }
    if (
      request.estMicroUsd === undefined ||
      !Number.isFinite(request.estMicroUsd) ||
      request.estMicroUsd <= 0
    ) {
      throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
        error: "VALIDATION_ERROR",
        message: "estMicroUsd is required for an action hold",
      });
    }
    const estMicroUsd = Math.ceil(request.estMicroUsd);
    const requestedModel =
      request.model !== undefined && request.model.length > 0
        ? request.model
        : `action:${actionName}`;

    let loopDetected = false;
    if (loopApplies(request.stepFingerprint)) {
      const verdict = evaluateTrancheLoop(
        this.#recentFingerprints,
        request.stepFingerprint,
        request.maxIdenticalStepRepeats ?? 3,
      );
      if (verdict.detected) {
        if (!this.#shadowMode) {
          throw new MeterHoldDeniedError("LOOP_DETECTED", 429, {
            error: "LOOP_DETECTED",
            pattern: verdict.pattern,
            tenantId: this.#config.tenantId,
            runId: this.#config.runId,
            suggestedRescueModel: null,
          });
        }
        loopDetected = true;
      }
    }

    const exceedsLocalRunHeadroom = estMicroUsd > this.#remainingLocalRunHeadroom();
    const needsOverLimitRefill = this.#wouldExceedMaxRefills(estMicroUsd);

    if (!this.#shadowMode && exceedsLocalRunHeadroom && this.#hasOpenedInitialBlock) {
      throw this.#runBudgetExceededError(estMicroUsd);
    }

    const wasShadowBeforeBlock = this.#shadowMode;
    await this.#ensureOpenBlockCapacity(estMicroUsd, true);

    if (this.#shadowMode) {
      if (
        loopDetected ||
        exceedsLocalRunHeadroom ||
        (wasShadowBeforeBlock && needsOverLimitRefill)
      ) {
        this.#shadowWouldDenySteps += 1;
      }
    }

    if (loopApplies(request.stepFingerprint)) {
      this.#recentFingerprints = appendFingerprint(
        this.#recentFingerprints,
        request.stepFingerprint,
      );
    }

    return this.#registerSubLease({
      kind: "action",
      requestedModel,
      approvedModel: requestedModel,
      estMicroUsd,
      scopedHoldMicroUsd: estMicroUsd,
      unscopedHoldMicroUsd: 0,
      usesUnscopedCapacity: false,
      downgraded: false,
      isSalvageTurn: false,
    });
  }

  async #acquireLlmSubLease(
    request: TrancheStepRequest,
    allowInlineSalvage: boolean,
  ): Promise<LeaseView> {
    const requestedModel = request.model ?? "";
    if (requestedModel.length === 0) {
      throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
        error: "VALIDATION_ERROR",
        message: "model is required",
      });
    }

    const tokens: SdkTokenCounts = {
      input: request.estimatedInputTokens ?? 0,
      output: request.maxOutputTokens ?? request.maxTokens ?? DEFAULT_TRANCHE_MAX_OUTPUT_TOKENS,
      cacheRead: request.cacheReadTokens ?? 0,
      cacheWrite: request.cacheWriteTokens ?? 0,
      reasoning: request.reasoningTokens ?? 0,
    };

    const { estMicroUsd: primaryEstMicroUsd, primaryEntry } = quotePrimaryLlmMicroUsd(
      this.#rateCard,
      requestedModel,
      tokens,
      request.estMicroUsd,
    );
    const fallback = resolveCandidateFallback(
      this.#rateCard,
      requestedModel,
      request.fallbackModel,
      this.#config.fallbackModel,
      primaryEntry,
    );
    const fallbackEstMicroUsd =
      fallback === undefined ? undefined : quoteSdkModelTokens(tokens, fallback.entry);

    const suggestedRescueModel = fallback?.model ?? null;
    const primaryHold = Math.max(1, primaryEstMicroUsd);

    let loopDetected = false;
    if (loopApplies(request.stepFingerprint)) {
      const verdict = evaluateTrancheLoop(
        this.#recentFingerprints,
        request.stepFingerprint,
        request.maxIdenticalStepRepeats ?? 3,
      );
      if (verdict.detected) {
        if (!this.#shadowMode) {
          const loopError = new MeterHoldDeniedError("LOOP_DETECTED", 429, {
            error: "LOOP_DETECTED",
            pattern: verdict.pattern,
            tenantId: this.#config.tenantId,
            runId: this.#config.runId,
            suggestedRescueModel,
          });
          return this.#routeLlmLoopOrRunCapDenial(
            request,
            allowInlineSalvage,
            requestedModel,
            primaryEntry,
            fallback,
            tokens,
            loopError,
          );
        }
        loopDetected = true;
      }
    }

    const remainingRunHeadroom = this.#remainingLocalRunHeadroom();

    if (this.#shadowMode) {
      const needsOverLimitRefill = this.#wouldExceedMaxRefills(primaryHold);
      const fallbackFitsHeadroom =
        fallback !== undefined &&
        fallbackEstMicroUsd !== undefined &&
        Math.max(1, fallbackEstMicroUsd) <= remainingRunHeadroom;
      const fallbackNeedsOverLimitRefill =
        fallback !== undefined &&
        fallbackEstMicroUsd !== undefined &&
        this.#wouldExceedMaxRefills(Math.max(1, fallbackEstMicroUsd));

      await this.#ensureOpenBlockCapacity(primaryHold, true);

      if (loopDetected) {
        this.#shadowWouldDenySteps += 1;
      } else if (primaryHold > remainingRunHeadroom) {
        if (fallbackFitsHeadroom && !fallbackNeedsOverLimitRefill) {
          this.#shadowWouldDowngradeSteps += 1;
        } else {
          this.#shadowWouldDenySteps += 1;
        }
      } else if (needsOverLimitRefill) {
        this.#shadowWouldDenySteps += 1;
      } else if (
        this.#tenantStatus === "THROTTLED" &&
        fallback !== undefined &&
        fallbackEstMicroUsd !== undefined
      ) {
        if (!fallbackFitsHeadroom || fallbackNeedsOverLimitRefill) {
          this.#shadowWouldDenySteps += 1;
        } else {
          this.#shadowWouldDowngradeSteps += 1;
        }
      }

      if (loopApplies(request.stepFingerprint)) {
        this.#recentFingerprints = appendFingerprint(
          this.#recentFingerprints,
          request.stepFingerprint,
        );
      }

      return this.#registerSubLease({
        kind: "llm",
        requestedModel,
        approvedModel: requestedModel,
        estMicroUsd: primaryEstMicroUsd,
        scopedHoldMicroUsd: primaryHold,
        unscopedHoldMicroUsd: 0,
        usesUnscopedCapacity: false,
        downgraded: false,
        isSalvageTurn: false,
      });
    }

    let approvedModel = requestedModel;
    let estMicroUsd = primaryEstMicroUsd;
    let downgraded = false;
    let tentativeHeadroomDowngrade = false;
    let tentativeInitialRunOverflow = false;

    if (
      this.#tenantStatus === "THROTTLED" &&
      fallback !== undefined &&
      fallbackEstMicroUsd !== undefined
    ) {
      approvedModel = fallback.model;
      estMicroUsd = fallbackEstMicroUsd;
      downgraded = true;
    } else if (
      primaryHold > remainingRunHeadroom &&
      fallback !== undefined &&
      fallbackEstMicroUsd !== undefined &&
      Math.max(1, fallbackEstMicroUsd) <= remainingRunHeadroom
    ) {
      approvedModel = fallback.model;
      estMicroUsd = fallbackEstMicroUsd;
      downgraded = true;
      tentativeHeadroomDowngrade = true;
    }

    const effectiveHoldMicroUsd = Math.max(1, estMicroUsd);

    if (effectiveHoldMicroUsd > remainingRunHeadroom) {
      if (this.#hasOpenedInitialBlock) {
        const runError = this.#runBudgetExceededError(effectiveHoldMicroUsd, suggestedRescueModel);
        return this.#routeLlmLoopOrRunCapDenial(
          request,
          allowInlineSalvage,
          requestedModel,
          primaryEntry,
          fallback,
          tokens,
          runError,
        );
      }
      tentativeInitialRunOverflow = true;
    }

    try {
      await this.#ensureOpenBlockCapacity(effectiveHoldMicroUsd, true);
    } catch (capacityError) {
      if (
        capacityError instanceof MeterHoldDeniedError &&
        capacityError.code === "RUN_BUDGET_EXCEEDED"
      ) {
        return this.#routeLlmLoopOrRunCapDenial(
          request,
          allowInlineSalvage,
          requestedModel,
          primaryEntry,
          fallback,
          tokens,
          withSuggestedRescueModel(capacityError, suggestedRescueModel),
        );
      }
      throw capacityError;
    }

    // If the initial block response activated shadow mode, undo any tentative downgrade and count counterfactuals!
    if (this.#shadowMode) {
      if (tentativeInitialRunOverflow) {
        this.#shadowWouldDenySteps += 1;
      } else if (
        tentativeHeadroomDowngrade ||
        (this.#tenantStatus === "THROTTLED" &&
          fallback !== undefined &&
          fallbackEstMicroUsd !== undefined)
      ) {
        this.#shadowWouldDowngradeSteps += 1;
      }
      if (downgraded) {
        approvedModel = requestedModel;
        estMicroUsd = primaryEstMicroUsd;
        downgraded = false;
        await this.#ensureOpenBlockCapacity(primaryHold, true);
      }
    } else if (
      !downgraded &&
      this.#tenantStatus === "THROTTLED" &&
      fallback !== undefined &&
      fallbackEstMicroUsd !== undefined
    ) {
      // Re-check THROTTLED right after the initial/refill block response updates #tenantStatus.
      const effectiveFallbackHold = Math.max(1, fallbackEstMicroUsd);
      if (effectiveFallbackHold > remainingRunHeadroom) {
        const runError = this.#runBudgetExceededError(effectiveFallbackHold, suggestedRescueModel);
        return this.#routeLlmLoopOrRunCapDenial(
          request,
          allowInlineSalvage,
          requestedModel,
          primaryEntry,
          fallback,
          tokens,
          runError,
        );
      }
      if (effectiveFallbackHold > effectiveHoldMicroUsd) {
        try {
          await this.#ensureOpenBlockCapacity(effectiveFallbackHold, true);
        } catch (capacityError) {
          if (
            capacityError instanceof MeterHoldDeniedError &&
            capacityError.code === "RUN_BUDGET_EXCEEDED"
          ) {
            return this.#routeLlmLoopOrRunCapDenial(
              request,
              allowInlineSalvage,
              requestedModel,
              primaryEntry,
              fallback,
              tokens,
              withSuggestedRescueModel(capacityError, suggestedRescueModel),
            );
          }
          throw capacityError;
        }
      }
      approvedModel = fallback.model;
      estMicroUsd = fallbackEstMicroUsd;
      downgraded = true;
    }

    if (loopApplies(request.stepFingerprint)) {
      this.#recentFingerprints = appendFingerprint(
        this.#recentFingerprints,
        request.stepFingerprint,
      );
    }

    return this.#registerSubLease({
      kind: "llm",
      requestedModel,
      approvedModel,
      estMicroUsd,
      scopedHoldMicroUsd: Math.max(1, estMicroUsd),
      unscopedHoldMicroUsd: 0,
      usesUnscopedCapacity: false,
      downgraded,
      isSalvageTurn: false,
    });
  }

  async #routeLlmLoopOrRunCapDenial(
    request: TrancheStepRequest,
    allowInlineSalvage: boolean,
    requestedModel: string,
    primaryEntry: SdkRateCardEntry | undefined,
    fallback: ResolvedCandidateFallback | undefined,
    tokens: SdkTokenCounts,
    denialError: MeterHoldDeniedError,
  ): Promise<LeaseView> {
    if (request.onLoopOrRunCap === "salvage-final-answer") {
      if (allowInlineSalvage) {
        if (!this.#salvageAttempted) {
          return this.#acquireSalvageSubLease(
            request,
            requestedModel,
            primaryEntry,
            fallback,
            tokens,
            denialError,
          );
        }
      } else {
        const allow = !this.#salvageAttempted;
        if (allow) {
          this.#salvageAttempted = true;
        }
        const salvageIdempotencyKey =
          `mh_salvage_${++this.#salvageNonce}_${this.#config.runId}`.slice(0, 128);
        this.#pendingTransportSalvages.push({
          salvageIdempotencyKey,
          allow,
          triggerError: denialError,
          originalRequestedModel: requestedModel,
          expectedSalvageModel:
            fallback?.model ??
            request.fallbackModel ??
            this.#config.fallbackModel ??
            primaryEntry?.fallbackModel ??
            requestedModel,
        });
        throw new MeterHoldDeniedError(denialError.code, denialError.status, {
          ...denialError.body,
          salvageIdempotencyKey,
        });
      }
    }
    throw denialError;
  }

  async #acquireSalvageSubLease(
    request: TrancheStepRequest,
    requestedModel: string,
    primaryEntry: SdkRateCardEntry | undefined,
    fallback: ResolvedCandidateFallback | undefined,
    tokens: SdkTokenCounts,
    triggerError: MeterHoldDeniedError,
  ): Promise<LeaseView> {
    this.#salvageAttempted = true;
    const salvageModel =
      fallback?.model ??
      request.fallbackModel ??
      this.#config.fallbackModel ??
      primaryEntry?.fallbackModel ??
      requestedModel;
    const salvageTokens: SdkTokenCounts = {
      input: tokens.input,
      output: Math.min(request.maxOutputTokens ?? request.maxTokens ?? 512, 512),
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      reasoning: Math.min(tokens.reasoning, 512),
    };
    const salvageEntry = lookupSdkRate(this.#rateCard, salvageModel);
    let salvageEstMicroUsd: number;
    if (salvageEntry !== undefined) {
      salvageEstMicroUsd = quoteSdkModelTokens(salvageTokens, salvageEntry);
    } else if (salvageModel === requestedModel && request.estMicroUsd !== undefined) {
      salvageEstMicroUsd = Math.ceil(request.estMicroUsd);
    } else {
      throw triggerError;
    }

    const effectiveSalvageHold = Math.max(1, salvageEstMicroUsd);
    const remainingRunHeadroom = this.#remainingLocalRunHeadroom();
    let scopedHoldMicroUsd = 0;
    let unscopedHoldMicroUsd = 0;
    let usesUnscopedCapacity = false;

    const assignUnscopedOrMixedSalvage = async (): Promise<void> => {
      const usableOpenScoped = this.#hasUnsettledBlock(true)
        ? Math.max(0, Math.min(remainingRunHeadroom, this.#netOpenAvailable(true)))
        : 0;
      scopedHoldMicroUsd = Math.min(effectiveSalvageHold, usableOpenScoped);
      unscopedHoldMicroUsd = effectiveSalvageHold - scopedHoldMicroUsd;
      if (unscopedHoldMicroUsd > 0) {
        usesUnscopedCapacity = true;
        await this.#ensureOpenBlockCapacity(unscopedHoldMicroUsd, false);
      }
    };

    try {
      if (
        this.#hasUnsettledBlock(true) &&
        this.#netOpenAvailable(true) >= effectiveSalvageHold &&
        effectiveSalvageHold <= remainingRunHeadroom
      ) {
        scopedHoldMicroUsd = effectiveSalvageHold;
        unscopedHoldMicroUsd = 0;
        usesUnscopedCapacity = false;
      } else if (
        triggerError.code !== "RUN_BUDGET_EXCEEDED" &&
        effectiveSalvageHold <= remainingRunHeadroom
      ) {
        try {
          await this.#ensureOpenBlockCapacity(effectiveSalvageHold, true);
          scopedHoldMicroUsd = effectiveSalvageHold;
          unscopedHoldMicroUsd = 0;
          usesUnscopedCapacity = false;
        } catch (scopedError) {
          if (
            scopedError instanceof MeterHoldDeniedError &&
            scopedError.code === "RUN_BUDGET_EXCEEDED" &&
            scopedError.body.reason !== "MAX_REFILLS_EXCEEDED"
          ) {
            await assignUnscopedOrMixedSalvage();
          } else {
            throw scopedError;
          }
        }
      } else {
        await assignUnscopedOrMixedSalvage();
      }
    } catch (salvageError) {
      if (
        salvageError instanceof MeterHoldDeniedError ||
        salvageError instanceof MeterHoldUnavailableError
      ) {
        throw triggerError;
      }
      throw salvageError;
    }

    return this.#registerSubLease({
      kind: "llm",
      requestedModel,
      approvedModel: salvageModel,
      estMicroUsd: salvageEstMicroUsd,
      scopedHoldMicroUsd,
      unscopedHoldMicroUsd,
      usesUnscopedCapacity,
      downgraded: true,
      isSalvageTurn: true,
    });
  }

  #registerSubLease(input: {
    kind: "llm" | "action";
    requestedModel: string;
    approvedModel: string;
    estMicroUsd: number;
    scopedHoldMicroUsd: number;
    unscopedHoldMicroUsd: number;
    usesUnscopedCapacity: boolean;
    downgraded: boolean;
    isSalvageTurn: boolean;
  }): LeaseView {
    this.#subSequence += 1;
    const subReservationId = `tranche_sub_${this.#subSequence}`;
    const expiresAt = this.#latestExpiresAt;
    const subLease: InFlightSubLease = {
      reservationId: subReservationId,
      kind: input.kind,
      requestedModel: input.requestedModel,
      approvedModel: input.approvedModel,
      estMicroUsd: input.estMicroUsd,
      scopedHoldMicroUsd: input.scopedHoldMicroUsd,
      unscopedHoldMicroUsd: input.unscopedHoldMicroUsd,
      usesUnscopedCapacity: input.usesUnscopedCapacity,
      downgraded: input.downgraded,
      isSalvageTurn: input.isSalvageTurn,
      expiresAt,
    };
    this.#inFlightSubLeases.set(subReservationId, subLease);
    this.#inFlightSteps += 1;
    if (!input.usesUnscopedCapacity || input.scopedHoldMicroUsd > 0) {
      this.#inFlightScopedSteps += 1;
    }
    if (input.usesUnscopedCapacity) {
      this.#inFlightUnscopedSteps += 1;
    }
    this.#inFlightScopedReservedMicroUsd += input.scopedHoldMicroUsd;
    this.#inFlightUnscopedReservedMicroUsd += input.unscopedHoldMicroUsd;

    const lease = new ReservationLease(
      subReservationId,
      input.approvedModel,
      input.downgraded,
      (body) => this.#mutex.run(() => this.#settleSubLease(subReservationId, body)),
      input.isSalvageTurn ? { isSalvageTurn: true } : {},
      this.#tenantStatus,
    );

    return {
      reservationId: subReservationId,
      approvedModel: input.approvedModel,
      downgraded: input.downgraded,
      estMicroUsd: input.estMicroUsd,
      expiresAt,
      isSalvageTurn: input.isSalvageTurn,
      disableTools: input.isSalvageTurn,
      lease,
    };
  }

  async #settleSubLease(
    subReservationId: string,
    body: Record<string, unknown>,
  ): Promise<SettlementReceipt> {
    const cached = this.#completedSubReceipts.get(subReservationId);
    if (cached !== undefined) {
      return cached;
    }

    if (this.#closing) {
      throw new MeterHoldDeniedError("TRANCHE_CLOSED", 409, {
        error: "TRANCHE_CLOSED",
        tenantId: this.#config.tenantId,
        runId: this.#config.runId,
        reservationId: subReservationId,
      });
    }

    const subLease = this.#inFlightSubLeases.get(subReservationId);
    if (subLease === undefined) {
      throw new MeterHoldDeniedError("RESERVATION_NOT_FOUND", 404, {
        error: "RESERVATION_NOT_FOUND",
        reservationId: subReservationId,
      });
    }

    const rawOutcome = body.outcome;
    const outcome =
      rawOutcome === "CANCELLED" || rawOutcome === "FAILED_RETRYABLE" ? rawOutcome : "COMPLETED";

    const inputTokens = finiteNonNegInt(body.inputTokens) ?? 0;
    const outputTokens = finiteNonNegInt(body.outputTokens) ?? 0;
    const cacheReadTokens = finiteNonNegInt(body.cacheReadTokens) ?? 0;
    const cacheWriteTokens = finiteNonNegInt(body.cacheWriteTokens) ?? 0;
    const reasoningTokens = finiteNonNegInt(body.reasoningTokens) ?? 0;

    let actualMicroUsd = 0;
    if (outcome === "COMPLETED") {
      const explicitActual = finiteNonNegInt(body.actualMicroUsd);
      if (explicitActual !== undefined) {
        actualMicroUsd = explicitActual;
      } else if (subLease.kind === "action") {
        actualMicroUsd = subLease.estMicroUsd;
      } else if (
        body.actualMicroUsd === undefined &&
        body.inputTokens === undefined &&
        body.outputTokens === undefined &&
        body.cacheReadTokens === undefined &&
        body.cacheWriteTokens === undefined &&
        body.reasoningTokens === undefined
      ) {
        actualMicroUsd = subLease.estMicroUsd;
      } else {
        const entry = lookupSdkRate(this.#rateCard, subLease.approvedModel);
        if (entry === undefined) {
          throw new MeterHoldDeniedError("UNKNOWN_MODEL", 400, {
            error: "UNKNOWN_MODEL",
            model: subLease.approvedModel,
          });
        }
        actualMicroUsd = quoteSdkModelTokens(
          {
            input: inputTokens,
            output: outputTokens,
            cacheRead: cacheReadTokens,
            cacheWrite: cacheWriteTokens,
            reasoning: reasoningTokens,
          },
          entry,
        );
      }
    }

    // Release in-flight hold state only after pricing succeeds so UNKNOWN_MODEL leaves the sub-lease open and retryable.
    this.#inFlightSubLeases.delete(subReservationId);
    this.#inFlightSteps = Math.max(0, this.#inFlightSteps - 1);
    if (!subLease.usesUnscopedCapacity || subLease.scopedHoldMicroUsd > 0) {
      this.#inFlightScopedSteps = Math.max(0, this.#inFlightScopedSteps - 1);
    }
    if (subLease.usesUnscopedCapacity) {
      this.#inFlightUnscopedSteps = Math.max(0, this.#inFlightUnscopedSteps - 1);
    }
    this.#inFlightScopedReservedMicroUsd = Math.max(
      0,
      this.#inFlightScopedReservedMicroUsd - subLease.scopedHoldMicroUsd,
    );
    this.#inFlightUnscopedReservedMicroUsd = Math.max(
      0,
      this.#inFlightUnscopedReservedMicroUsd - subLease.unscopedHoldMicroUsd,
    );

    if (outcome === "COMPLETED") {
      this.#stepsCompleted += 1;
      if (subLease.approvedModel !== subLease.requestedModel) {
        this.#downgradedSteps += 1;
      }
      if (subLease.isSalvageTurn || body.isSalvageTurn === true) {
        this.#salvaged = true;
        this.#salvageAttempted = true;
      }

      const existingModelStats = Object.hasOwn(this.#models, subLease.approvedModel)
        ? this.#models[subLease.approvedModel]
        : undefined;
      if (existingModelStats !== undefined) {
        existingModelStats.calls += 1;
        existingModelStats.inputTokens += inputTokens;
        existingModelStats.outputTokens += outputTokens;
        existingModelStats.microUsd += actualMicroUsd;
      } else {
        this.#models[subLease.approvedModel] = {
          calls: 1,
          inputTokens,
          outputTokens,
          microUsd: actualMicroUsd,
        };
      }

      if (!subLease.usesUnscopedCapacity) {
        this.#totalScopedActualMicroUsd += actualMicroUsd;
        this.#unallocatedScopedActualMicroUsd += actualMicroUsd;
        this.#allocatePendingActualsWithinReserved(true);
      } else if (subLease.scopedHoldMicroUsd === 0) {
        this.#unallocatedUnscopedActualMicroUsd += actualMicroUsd;
        this.#allocatePendingActualsWithinReserved(false);
      } else {
        const scopedPortion = Math.min(actualMicroUsd, subLease.scopedHoldMicroUsd);
        const unscopedPortion = actualMicroUsd - scopedPortion;
        this.#totalScopedActualMicroUsd += scopedPortion;
        this.#unallocatedScopedActualMicroUsd += scopedPortion;
        this.#allocatePendingActualsWithinReserved(true);
        this.#unallocatedUnscopedActualMicroUsd += unscopedPortion;
        this.#allocatePendingActualsWithinReserved(false);
      }
    }

    const subReceipt: SettlementReceipt = {
      reservationId: subReservationId,
      tenantId: this.#config.tenantId,
      period: this.#latestPeriod,
      requestedModel: subLease.requestedModel,
      approvedModel: subLease.approvedModel,
      actualMicroUsd,
      settledAt: new Date(this.#clock()).toISOString(),
      ...(this.#config.costCategory === undefined
        ? {}
        : { costCategory: this.#config.costCategory }),
    };
    this.#completedSubReceipts.set(subReservationId, subReceipt);

    if (this.#shouldTriggerCheckpoint()) {
      try {
        await this.#flushEligibleOpenBlocks();
      } catch (error) {
        if (!(error instanceof MeterHoldUnavailableError)) {
          throw error;
        }
      }
    }

    return subReceipt;
  }

  #wouldExceedMaxRefills(requiredEstMicroUsd: number): boolean {
    const effectiveRequired = Math.max(1, requiredEstMicroUsd);
    const netOpenAvailable = this.#netOpenAvailable(true);
    if (this.#hasUnsettledBlock(true) && netOpenAvailable >= effectiveRequired) {
      return false;
    }
    return (
      this.#hasOpenedInitialBlock &&
      this.#ageReplacementCredits === 0 &&
      this.#refillsUsed >= this.#maxRefills
    );
  }

  async #ensureOpenBlockCapacity(
    requiredEstMicroUsd: number,
    includeRunScope: boolean,
  ): Promise<void> {
    const effectiveRequired = Math.max(1, requiredEstMicroUsd);
    const netOpenAvailable = this.#netOpenAvailable(includeRunScope);
    if (this.#hasUnsettledBlock(includeRunScope) && netOpenAvailable >= effectiveRequired) {
      return;
    }

    const neededDelta = Math.max(1, effectiveRequired - netOpenAvailable);
    const isInitialBlock = !this.#hasOpenedInitialBlock;
    if (
      !this.#shadowMode &&
      !isInitialBlock &&
      this.#ageReplacementCredits === 0 &&
      this.#refillsUsed >= this.#maxRefills
    ) {
      throw new MeterHoldDeniedError("RUN_BUDGET_EXCEEDED", 429, {
        error: "RUN_BUDGET_EXCEEDED",
        reason: "MAX_REFILLS_EXCEEDED",
        tenantId: this.#config.tenantId,
        runId: this.#config.runId,
        maxRefills: this.#maxRefills,
        refillsUsed: this.#refillsUsed,
      });
    }

    let blockMicroUsd = includeRunScope
      ? Math.max(this.#trancheMicroUsd, neededDelta)
      : neededDelta;
    if (includeRunScope) {
      const backendRunHeadroom = this.#backendRunHeadroom();
      if (backendRunHeadroom < neededDelta) {
        if (!this.#shadowMode && !isInitialBlock) {
          throw this.#runBudgetExceededError(neededDelta);
        }
      } else {
        blockMicroUsd = Math.min(blockMicroUsd, backendRunHeadroom);
      }
      if (this.#config.rootRunId !== undefined && this.#maxRootRunMicroUsd !== undefined) {
        const backendRootHeadroom = this.#backendRootRunHeadroom();
        if (backendRootHeadroom < neededDelta) {
          if (!this.#shadowMode && !isInitialBlock) {
            throw this.#rootRunBudgetExceededError(neededDelta);
          }
        } else {
          blockMicroUsd = Math.min(blockMicroUsd, backendRootHeadroom);
        }
      }
    }

    const reserveBody: ReserveBody = {
      tenantId: this.#config.tenantId,
      kind: "action",
      actionName: "meterhold.tranche",
      estMicroUsd: blockMicroUsd,
      maxOutputTokens: 0,
      ...(includeRunScope
        ? {
            runId: this.#config.runId,
            runHardCapMicroUsd: this.#runHardCapMicroUsd,
            ...(this.#config.rootRunId !== undefined && this.#maxRootRunMicroUsd !== undefined
              ? {
                  rootRunId: this.#config.rootRunId,
                  maxRootRunMicroUsd: this.#maxRootRunMicroUsd,
                }
              : {}),
          }
        : {}),
      ...(this.#config.costCategory === undefined
        ? {}
        : { costCategory: this.#config.costCategory }),
      leaseTtlSeconds: this.#leaseTtlSeconds,
    };

    const reserved = await this.#reserveBlockWithShrink(reserveBody, blockMicroUsd, neededDelta);

    if (isInitialBlock) {
      this.#hasOpenedInitialBlock = true;
    } else if (this.#ageReplacementCredits > 0) {
      this.#ageReplacementCredits -= 1;
    } else {
      this.#refillsUsed += 1;
    }

    if (reserved.tenantStatus !== undefined) {
      this.#tenantStatus = reserved.tenantStatus;
    }
    if (reserved.shadowMode === true || reserved.tenantStatus === "SHADOW") {
      this.#shadowMode = true;
    }
    if (reserved.period.length > 0) {
      this.#latestPeriod = reserved.period;
    }
    this.#latestExpiresAt = reserved.expiresAt;

    this.#blocks.push({
      reservationId: reserved.reservationId,
      reservedMicroUsd: reserved.estMicroUsd,
      allocatedActualMicroUsd: 0,
      settled: false,
      openedAtMs: this.#clock(),
      includesRunScope: includeRunScope,
    });

    this.#allocatePendingActualsWithinReserved(includeRunScope);
  }

  async #reserveBlockWithShrink(
    body: ReserveBody,
    blockMicroUsd: number,
    stepNeededMicroUsd: number,
  ): Promise<ReserveResponse> {
    try {
      return await this.#client.reserve(body, { skipRunScope: true });
    } catch (error) {
      if (
        error instanceof MeterHoldDeniedError &&
        error.status === 429 &&
        error.code === "BUDGET_EXCEEDED"
      ) {
        const remaining = extractRemainingTenantHeadroom(error.body);
        if (
          remaining !== undefined &&
          remaining >= stepNeededMicroUsd &&
          remaining < blockMicroUsd
        ) {
          return await this.#client.reserve(
            {
              ...body,
              estMicroUsd: remaining,
            },
            { skipRunScope: true },
          );
        }
      }
      throw error;
    }
  }

  #allocatePendingActualsWithinReserved(includeRunScope: boolean): void {
    let pending = includeRunScope
      ? this.#unallocatedScopedActualMicroUsd
      : this.#unallocatedUnscopedActualMicroUsd;
    if (pending <= 0) return;
    for (const block of this.#blocks) {
      if (block.settled || block.includesRunScope !== includeRunScope) continue;
      const capacity = Math.max(0, block.reservedMicroUsd - block.allocatedActualMicroUsd);
      if (capacity <= 0) continue;
      const take = Math.min(pending, capacity);
      block.allocatedActualMicroUsd += take;
      pending -= take;
      if (pending <= 0) break;
    }
    if (includeRunScope) {
      this.#unallocatedScopedActualMicroUsd = pending;
    } else {
      this.#unallocatedUnscopedActualMicroUsd = pending;
    }
  }

  #assignRemainingOverageToFinalBlocks(unsettled: readonly TrancheBlock[]): void {
    if (unsettled.length === 0) return;
    if (this.#unallocatedScopedActualMicroUsd > 0) {
      const target =
        findLastMatchingBlock(unsettled, (block) => block.includesRunScope) ??
        unsettled[unsettled.length - 1]!;
      target.allocatedActualMicroUsd += this.#unallocatedScopedActualMicroUsd;
      this.#unallocatedScopedActualMicroUsd = 0;
    }
    if (this.#unallocatedUnscopedActualMicroUsd > 0) {
      const target =
        findLastMatchingBlock(unsettled, (block) => !block.includesRunScope) ??
        unsettled[unsettled.length - 1]!;
      target.allocatedActualMicroUsd += this.#unallocatedUnscopedActualMicroUsd;
      this.#unallocatedUnscopedActualMicroUsd = 0;
    }
  }

  #hasUnsettledBlock(includeRunScope: boolean): boolean {
    return this.#blocks.some(
      (block) => !block.settled && block.includesRunScope === includeRunScope,
    );
  }

  #hasAgedOpenBlock(): boolean {
    const nowMs = this.#clock();
    return this.#blocks.some(
      (block) => !block.settled && nowMs - block.openedAtMs >= this.#ageFlushThresholdMs,
    );
  }

  #unflushedActualMicroUsd(): number {
    let total = this.#unallocatedScopedActualMicroUsd + this.#unallocatedUnscopedActualMicroUsd;
    for (const block of this.#blocks) {
      if (!block.settled) {
        total += block.allocatedActualMicroUsd;
      }
    }
    return total;
  }

  #shouldTriggerCheckpoint(): boolean {
    if (this.#unflushedActualMicroUsd() >= this.#maxUnflushedMicroUsd) {
      return true;
    }
    return this.#hasAgedOpenBlock();
  }

  async #flushEligibleOpenBlocks(): Promise<void> {
    const unsettled = this.#blocks.filter((block) => !block.settled);
    if (unsettled.length === 0) return;

    if (this.#inFlightSteps === 0) {
      this.#assignRemainingOverageToFinalBlocks(unsettled);
      for (const block of unsettled) {
        await this.#settleBlock(block, undefined, true);
      }
      return;
    }

    let remainingScopedCount = 0;
    let remainingUnscopedCount = 0;
    let remainingScopedUnallocated = 0;
    let remainingUnscopedUnallocated = 0;
    for (const block of unsettled) {
      const unalloc = Math.max(0, block.reservedMicroUsd - block.allocatedActualMicroUsd);
      if (block.includesRunScope) {
        remainingScopedCount += 1;
        remainingScopedUnallocated += unalloc;
      } else {
        remainingUnscopedCount += 1;
        remainingUnscopedUnallocated += unalloc;
      }
    }

    for (const block of unsettled) {
      const blockUnallocated = Math.max(0, block.reservedMicroUsd - block.allocatedActualMicroUsd);
      const canSettle = block.includesRunScope
        ? (this.#inFlightScopedSteps === 0 || remainingScopedCount - 1 >= 1) &&
          remainingScopedUnallocated - blockUnallocated - this.#unallocatedScopedActualMicroUsd >=
            this.#inFlightScopedReservedMicroUsd
        : (this.#inFlightUnscopedSteps === 0 || remainingUnscopedCount - 1 >= 1) &&
          remainingUnscopedUnallocated -
            blockUnallocated -
            this.#unallocatedUnscopedActualMicroUsd >=
            this.#inFlightUnscopedReservedMicroUsd;
      if (!canSettle) break;
      await this.#settleBlock(block, undefined, true);
      if (block.includesRunScope) {
        remainingScopedCount -= 1;
        remainingScopedUnallocated -= blockUnallocated;
      } else {
        remainingUnscopedCount -= 1;
        remainingUnscopedUnallocated -= blockUnallocated;
      }
    }
  }

  async #settleBlock(
    block: TrancheBlock,
    receiptSummary: string | undefined,
    grantAgeCredit: boolean,
  ): Promise<SettlementReceipt> {
    const agedWithUnspentHeadroom =
      grantAgeCredit &&
      block.includesRunScope &&
      this.#clock() - block.openedAtMs >= this.#ageFlushThresholdMs &&
      block.allocatedActualMicroUsd < block.reservedMicroUsd;

    const receipt = await this.#client.settle({
      reservationId: block.reservationId,
      actualMicroUsd: block.allocatedActualMicroUsd,
      outcome: "COMPLETED",
      ...(receiptSummary === undefined ? {} : { receiptSummary }),
    });
    block.settled = true;
    block.lastReceipt = receipt;
    if (agedWithUnspentHeadroom) {
      this.#ageReplacementCredits += 1;
    }
    return receipt;
  }

  #netOpenAvailable(includeRunScope: boolean): number {
    let openUnallocated = 0;
    for (const block of this.#blocks) {
      if (!block.settled && block.includesRunScope === includeRunScope) {
        openUnallocated += Math.max(0, block.reservedMicroUsd - block.allocatedActualMicroUsd);
      }
    }
    const unallocatedActual = includeRunScope
      ? this.#unallocatedScopedActualMicroUsd
      : this.#unallocatedUnscopedActualMicroUsd;
    const inFlightReserved = includeRunScope
      ? this.#inFlightScopedReservedMicroUsd
      : this.#inFlightUnscopedReservedMicroUsd;
    return openUnallocated - unallocatedActual - inFlightReserved;
  }

  #remainingLocalRunHeadroom(): number {
    const runRemaining =
      this.#runHardCapMicroUsd -
      this.#totalScopedActualMicroUsd -
      this.#inFlightScopedReservedMicroUsd;
    if (this.#maxRootRunMicroUsd !== undefined) {
      const rootRemaining =
        this.#maxRootRunMicroUsd -
        this.#totalScopedActualMicroUsd -
        this.#inFlightScopedReservedMicroUsd;
      return Math.max(0, Math.min(runRemaining, rootRemaining));
    }
    return Math.max(0, runRemaining);
  }

  #backendRunHeadroom(): number {
    let committedOrReserved = 0;
    for (const block of this.#blocks) {
      if (!block.includesRunScope) continue;
      committedOrReserved += block.settled ? block.allocatedActualMicroUsd : block.reservedMicroUsd;
    }
    return Math.max(0, this.#runHardCapMicroUsd - committedOrReserved);
  }

  #backendRootRunHeadroom(): number {
    if (this.#maxRootRunMicroUsd === undefined) return Number.POSITIVE_INFINITY;
    let committedOrReserved = 0;
    for (const block of this.#blocks) {
      if (!block.includesRunScope) continue;
      committedOrReserved += block.settled ? block.allocatedActualMicroUsd : block.reservedMicroUsd;
    }
    return Math.max(0, this.#maxRootRunMicroUsd - committedOrReserved);
  }

  #runBudgetExceededError(
    requestedMicroUsd: number,
    suggestedRescueModel: string | null = null,
  ): MeterHoldDeniedError {
    return new MeterHoldDeniedError("RUN_BUDGET_EXCEEDED", 429, {
      error: "RUN_BUDGET_EXCEEDED",
      tenantId: this.#config.tenantId,
      runId: this.#config.runId,
      hardCapMicroUsd: this.#runHardCapMicroUsd,
      spentMicroUsd: this.#totalScopedActualMicroUsd,
      reservedMicroUsd: this.#inFlightScopedReservedMicroUsd,
      requestedMicroUsd,
      suggestedRescueModel,
    });
  }

  #rootRunBudgetExceededError(
    requestedMicroUsd: number,
    suggestedRescueModel: string | null = null,
  ): MeterHoldDeniedError {
    return new MeterHoldDeniedError("RUN_BUDGET_EXCEEDED", 429, {
      error: "RUN_BUDGET_EXCEEDED",
      tenantId: this.#config.tenantId,
      runId: this.#config.runId,
      rootRunId: this.#config.rootRunId ?? null,
      scope: "root_run",
      hardCapMicroUsd: this.#maxRootRunMicroUsd ?? 0,
      spentMicroUsd: this.#totalScopedActualMicroUsd,
      reservedMicroUsd: this.#inFlightScopedReservedMicroUsd,
      requestedMicroUsd,
      suggestedRescueModel,
    });
  }
}

function findLastMatchingBlock(
  blocks: readonly TrancheBlock[],
  predicate: (block: TrancheBlock) => boolean,
): TrancheBlock | undefined {
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i];
    if (block !== undefined && predicate(block)) {
      return block;
    }
  }
  return undefined;
}

function withSuggestedRescueModel(
  error: MeterHoldDeniedError,
  suggestedRescueModel: string | null,
): MeterHoldDeniedError {
  if (error.body.suggestedRescueModel !== undefined) return error;
  return new MeterHoldDeniedError(error.code, error.status, {
    ...error.body,
    suggestedRescueModel,
  });
}

export function serializeTrancheSummary(summary: TrancheSummaryV1): string {
  const encoder = new TextEncoder();
  const full = JSON.stringify(summary);
  if (encoder.encode(full).byteLength <= TRANCHE_SUMMARY_MAX_BYTES) {
    return full;
  }

  const entries = Object.entries(summary.models).sort((a, b) => b[1].microUsd - a[1].microUsd);
  for (let keep = entries.length - 1; keep >= 0; keep -= 1) {
    const keptModels: TrancheSummaryV1["models"] = {};
    for (let i = 0; i < keep; i += 1) {
      const entry = entries[i]!;
      keptModels[entry[0]] = entry[1];
    }
    const otherStats = { calls: 0, inputTokens: 0, outputTokens: 0, microUsd: 0 };
    for (let i = keep; i < entries.length; i += 1) {
      const stats = entries[i]![1];
      otherStats.calls += stats.calls;
      otherStats.inputTokens += stats.inputTokens;
      otherStats.outputTokens += stats.outputTokens;
      otherStats.microUsd += stats.microUsd;
    }
    const otherKey = Object.hasOwn(keptModels, "other") ? "__other__" : "other";
    keptModels[otherKey] = otherStats;
    const candidate: TrancheSummaryV1 = {
      ...summary,
      models: keptModels,
    };
    const json = JSON.stringify(candidate);
    if (encoder.encode(json).byteLength <= TRANCHE_SUMMARY_MAX_BYTES) {
      return json;
    }
  }

  return JSON.stringify({ ...summary, models: {} });
}

function validateTrancheConfig(config: TrancheConfig): void {
  if (typeof config.tenantId !== "string" || config.tenantId.length === 0) {
    throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
      error: "VALIDATION_ERROR",
      message: "tenantId is required",
    });
  }
  if (typeof config.runId !== "string" || config.runId.length === 0) {
    throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
      error: "VALIDATION_ERROR",
      message: "runId is required",
    });
  }
  if (!Number.isFinite(config.runHardCapMicroUsd) || config.runHardCapMicroUsd <= 0) {
    throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
      error: "VALIDATION_ERROR",
      message: "runHardCapMicroUsd must be positive",
    });
  }
  if (
    config.trancheMicroUsd !== undefined &&
    (!Number.isFinite(config.trancheMicroUsd) || config.trancheMicroUsd <= 0)
  ) {
    throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
      error: "VALIDATION_ERROR",
      message: "trancheMicroUsd must be positive",
    });
  }
  if (
    config.maxRefills !== undefined &&
    (!Number.isInteger(config.maxRefills) || config.maxRefills < 0)
  ) {
    throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
      error: "VALIDATION_ERROR",
      message: "maxRefills must be a non-negative integer",
    });
  }
  if (
    config.leaseTtlSeconds !== undefined &&
    (!Number.isInteger(config.leaseTtlSeconds) ||
      config.leaseTtlSeconds < MIN_TRANCHE_LEASE_TTL_SECONDS ||
      config.leaseTtlSeconds > MAX_TRANCHE_LEASE_TTL_SECONDS)
  ) {
    throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
      error: "VALIDATION_ERROR",
      message: `leaseTtlSeconds must be an integer between ${MIN_TRANCHE_LEASE_TTL_SECONDS} and ${MAX_TRANCHE_LEASE_TTL_SECONDS}`,
    });
  }
  if (
    config.maxUnflushedMicroUsd !== undefined &&
    (!Number.isFinite(config.maxUnflushedMicroUsd) || config.maxUnflushedMicroUsd <= 0)
  ) {
    throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
      error: "VALIDATION_ERROR",
      message: "maxUnflushedMicroUsd must be positive",
    });
  }
  const hasRoot = config.rootRunId !== undefined;
  const hasRootCap = config.maxRootRunMicroUsd !== undefined;
  if (hasRoot !== hasRootCap) {
    throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
      error: "VALIDATION_ERROR",
      message: "rootRunId and maxRootRunMicroUsd must both be set or both omitted",
    });
  }
  if (
    hasRoot &&
    (typeof config.rootRunId !== "string" ||
      config.rootRunId.length === 0 ||
      typeof config.maxRootRunMicroUsd !== "number" ||
      !Number.isFinite(config.maxRootRunMicroUsd) ||
      config.maxRootRunMicroUsd <= 0)
  ) {
    throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
      error: "VALIDATION_ERROR",
      message: "rootRunId must be non-empty and maxRootRunMicroUsd must be positive",
    });
  }
  if (config.shadowMode !== undefined && typeof config.shadowMode !== "boolean") {
    throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
      error: "VALIDATION_ERROR",
      message: "shadowMode must be a boolean",
    });
  }
}

function extractRemainingTenantHeadroom(body: Record<string, unknown>): number | undefined {
  if (typeof body.remainingMicroUsd === "number" && Number.isFinite(body.remainingMicroUsd)) {
    return Math.trunc(body.remainingMicroUsd);
  }
  const hardCap = body.hardCapMicroUsd;
  const spent = body.spentMicroUsd;
  const reserved = body.reservedMicroUsd;
  if (
    typeof hardCap === "number" &&
    Number.isFinite(hardCap) &&
    typeof spent === "number" &&
    Number.isFinite(spent) &&
    typeof reserved === "number" &&
    Number.isFinite(reserved)
  ) {
    return Math.trunc(hardCap - spent - reserved);
  }
  return undefined;
}

function loopApplies(stepFingerprint: string | undefined): stepFingerprint is string {
  return typeof stepFingerprint === "string" && stepFingerprint.length > 0;
}

function evaluateTrancheLoop(
  recentFingerprints: readonly string[],
  stepFingerprint: string,
  maxIdenticalStepRepeats: number,
): LoopVerdict {
  const identicalNeed = maxIdenticalStepRepeats - 1;
  if (identicalNeed > 0 && recentFingerprints.length >= identicalNeed) {
    const tail = recentFingerprints.slice(-identicalNeed);
    if (tail.every((fingerprint) => fingerprint === stepFingerprint)) {
      return { detected: true, pattern: "IDENTICAL_RETRY" };
    }
  }
  if (recentFingerprints.length >= 4) {
    const tail = recentFingerprints.slice(-4);
    const first = tail[0];
    const second = tail[1];
    const third = tail[2];
    const fourth = tail[3];
    if (
      first !== undefined &&
      second !== undefined &&
      third !== undefined &&
      fourth !== undefined &&
      first === third &&
      second === fourth &&
      first !== second &&
      stepFingerprint === first
    ) {
      return { detected: true, pattern: "PING_PONG" };
    }
  }
  return { detected: false };
}

function appendFingerprint(recent: readonly string[], fingerprint: string): string[] {
  return [...recent, fingerprint].slice(-LOOP_WINDOW);
}

function finiteNonNegInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.ceil(value);
}

function periodFromMs(epochMs: number): string {
  const date = new Date(epochMs);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}
