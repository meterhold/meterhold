import {
  getDefaultContextProvider,
  resolveContextualTenantId,
  type MeterHoldContext,
  type MeterHoldContextProvider,
} from "./context.js";
import type { SdkRateCard } from "./default-rate-card.generated.js";
import { MeterHoldDeniedError, MeterHoldUnavailableError } from "./errors.js";
import { ReservationLease, type CostCategory, type SettlementReceipt } from "./lease.js";
import { RunTranche, type TrancheConfig } from "./tranche.js";
import { withCap, type CapFnResult, type CapRequest, type CapSuccess, type LeaseView } from "./with-cap.js";

export type UnavailablePolicy = "fail-closed" | "fail-open" | { fallbackModel: string };

export type ShadowDecision = "WOULD_DENY" | "WOULD_DOWNGRADE";
export type ShadowReason =
  | "BUDGET_EXCEEDED"
  | "RUN_BUDGET_EXCEEDED"
  | "LOOP_DETECTED"
  | "TENANT_FROZEN"
  | "THROTTLED_DOWNGRADE"
  | "CAP_OVERFLOW_DOWNGRADE";

export type TransportResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; status: number; body: Record<string, unknown> };

/** In-process or any non-HTTP caller. The AWS package's inProcessTransport returns this shape. */
export interface MeterHoldTransport {
  reserve(body: ReserveBody): Promise<TransportResult<ReserveResponse>>;
  settle(body: Record<string, unknown>): Promise<TransportResult<SettlementReceipt>>;
}

export interface MeterHoldClientConfig {
  endpoint?: string;
  transport?: MeterHoldTransport;
  apiKey?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  onUnavailable?: UnavailablePolicy;
  onDegraded?: (error: Error) => void;
  rateCard?: SdkRateCard;
  contextProvider?: MeterHoldContextProvider;
}

export interface ReserveBody {
  tenantId?: string;
  model?: string;
  maxOutputTokens?: number;
  maxTokens?: number;
  estimatedInputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  estMicroUsd?: number;
  idempotencyKey?: string;
  runId?: string;
  runHardCapMicroUsd?: number;
  stepFingerprint?: string;
  maxIdenticalStepRepeats?: number;
  kind?: "llm" | "action";
  actionName?: string;
  rootRunId?: string;
  maxRootRunMicroUsd?: number;
  actionId?: string;
  toolVendor?: string;
  args?: unknown;
  costCategory?: CostCategory;
  leaseTtlSeconds?: number;
  idempotency?: {
    mode?: "off" | "step" | "run";
    stepKey?: string;
    leaseTtlSeconds?: number;
    receiptTtlSeconds?: number;
  };
}

export interface ReserveResponse {
  reservationId: string;
  tenantId: string;
  period: string;
  requestedModel: string;
  approvedModel: string;
  estMicroUsd: number;
  downgraded: boolean;
  tenantStatus?: "ACTIVE" | "THROTTLED" | "SHADOW";
  shadowMode?: boolean;
  shadowDecision?: ShadowDecision;
  shadowReason?: ShadowReason;
  suggestedModel?: string;
  expiresAt: string;
  idempotent: boolean;
  decision?: "DEDUPED_REPLAY";
  chargedMicroUsd?: number;
  preventedMicroUsd?: number;
  cachedReceipt?: Record<string, unknown>;
  retryAfterMs?: number;
}

export class MeterHoldClient {
  readonly timeoutMs: number;
  readonly onUnavailable: UnavailablePolicy;
  readonly onDegraded: ((error: Error) => void) | undefined;
  readonly rateCard: SdkRateCard | undefined;
  readonly #fetch: typeof fetch;
  readonly #endpoint: string;
  readonly #headers: Record<string, string>;
  readonly #transport: MeterHoldTransport | undefined;
  readonly #contextProvider: MeterHoldContextProvider | undefined;

  constructor(config: MeterHoldClientConfig) {
    if (!config.transport && (config.endpoint === undefined || config.endpoint.length === 0)) {
      throw new Error("MeterHoldClient requires an endpoint or a transport");
    }
    this.#transport = config.transport;
    this.#contextProvider = config.contextProvider;
    this.#fetch = config.fetchImpl ?? fetch;
    this.#endpoint = (config.endpoint ?? "").replace(/\/$/, "");
    this.timeoutMs = config.timeoutMs ?? 3000;
    this.onUnavailable = config.onUnavailable ?? "fail-closed";
    this.onDegraded = config.onDegraded;
    this.rateCard = config.rateCard;
    this.#headers = {
      "content-type": "application/json",
      ...config.headers,
    };
    if (config.apiKey !== undefined) this.#headers["x-meterhold-key"] = config.apiKey;
  }

  getContext(): Readonly<MeterHoldContext> | undefined {
    return (this.#contextProvider ?? getDefaultContextProvider()).getContext();
  }

  hydrateReserveBody<T extends ReserveBody>(
    body: T,
    options?: { skipRunScope?: boolean },
  ): T & { tenantId: string } {
    const ctx = this.getContext();
    const tenantId = resolveContextualTenantId(body.tenantId, ctx);
    const costCategory = body.costCategory ?? ctx?.costCategory;
    const skipRunScope = options?.skipRunScope === true;
    const runId = skipRunScope ? body.runId : (body.runId ?? ctx?.runId);
    const rootRunId = skipRunScope ? body.rootRunId : (body.rootRunId ?? ctx?.rootRunId);
    const maxRootRunMicroUsd = skipRunScope
      ? body.maxRootRunMicroUsd
      : (body.maxRootRunMicroUsd ??
        (rootRunId !== undefined && rootRunId === ctx?.rootRunId
          ? ctx?.maxRootRunMicroUsd
          : undefined));

    return {
      ...body,
      tenantId,
      ...(costCategory === undefined ? {} : { costCategory }),
      ...(runId === undefined ? {} : { runId }),
      ...(rootRunId === undefined ? {} : { rootRunId }),
      ...(maxRootRunMicroUsd === undefined ? {} : { maxRootRunMicroUsd }),
    };
  }

  async reserve(body: ReserveBody, options?: { skipRunScope?: boolean }): Promise<ReserveResponse> {
    const hydrated = this.hydrateReserveBody(body, options);
    if (this.#transport) return this.#invoke(() => this.#transport!.reserve(hydrated));
    return this.#request<ReserveResponse>("/v1/reserve", hydrated);
  }

  settle(body: Record<string, unknown>): Promise<SettlementReceipt> {
    if (this.#transport) return this.#invoke(() => this.#transport!.settle(body));
    return this.#request<{ receipt?: SettlementReceipt } & SettlementReceipt>("/v1/settle", body).then(
      (payload) => payload.receipt ?? payload,
    );
  }

  withCap<T>(request: CapRequest, fn: (view: LeaseView) => Promise<CapFnResult<T>>): Promise<CapSuccess<T>> {
    return withCap(this, request, fn);
  }

  async openTranche(config: TrancheConfig): Promise<RunTranche> {
    return new RunTranche(this, config, this.rateCard);
  }

  openLease(response: ReserveResponse, extras?: Record<string, unknown>): ReservationLease {
    return new ReservationLease(
      response.reservationId,
      response.approvedModel,
      response.downgraded,
      (body) => this.settle(body),
      extras,
      response.tenantStatus,
    );
  }

  async holdAction<T>(
    input: {
      tenantId?: string;
      runId?: string;
      action: string;
      estMicroUsd: number;
      actualMicroUsd?: number;
      holdMicroUsd?: number;
      rateCardOverride?: Record<string, number>;
      rootRunId?: string;
      maxRootRunMicroUsd?: number;
      maxRunMicroUsd?: number;
      stepFingerprint?: string;
      idempotencyKey?: string;
      actionId?: string;
      toolVendor?: string;
      args?: unknown;
      costCategory?: CostCategory;
      leaseTtlSeconds?: number;
      idempotency?: {
        mode?: "off" | "step" | "run";
        stepKey?: string;
        leaseTtlSeconds?: number;
        receiptTtlSeconds?: number;
      };
      receiptSummary?: string;
      retryableOnThrow?: boolean;
    },
    fn: () => Promise<T>,
  ): Promise<
    | { decision: "HELD"; value: T; receipt: SettlementReceipt; chargedMicroUsd: number }
    | { decision: "DEDUPED_REPLAY"; chargedMicroUsd: 0; preventedMicroUsd: number; cachedReceipt?: Record<string, unknown> }
    | { decision: "IN_FLIGHT_CONFLICT"; retryAfterMs: number }
  > {
    const ctx = this.getContext();
    const tenantId = resolveContextualTenantId(input.tenantId, ctx);
    const runId = input.runId ?? ctx?.runId;
    if (typeof runId !== "string" || runId.trim().length === 0) {
      throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
        error: "VALIDATION_ERROR",
        message: "runId is required",
      });
    }
    const rootRunId = input.rootRunId ?? ctx?.rootRunId;
    const maxRootRunMicroUsd =
      input.maxRootRunMicroUsd ??
      (rootRunId !== undefined && rootRunId === ctx?.rootRunId
        ? ctx?.maxRootRunMicroUsd
        : undefined);
    const costCategory = input.costCategory ?? ctx?.costCategory;

    const estMicroUsd = actionEstimate(input);
    let reserved: ReserveResponse;
    try {
      reserved = await this.reserve({
        tenantId,
        kind: "action",
        actionName: input.action,
        estMicroUsd,
        maxOutputTokens: 0,
        runId,
        runHardCapMicroUsd: input.maxRunMicroUsd ?? estMicroUsd,
        ...(rootRunId === undefined ? {} : { rootRunId }),
        ...(maxRootRunMicroUsd === undefined ? {} : { maxRootRunMicroUsd }),
        ...(input.stepFingerprint === undefined ? {} : { stepFingerprint: input.stepFingerprint }),
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
        ...(input.actionId === undefined ? {} : { actionId: input.actionId }),
        ...(input.toolVendor === undefined ? {} : { toolVendor: input.toolVendor }),
        ...(input.args === undefined ? {} : { args: input.args }),
        ...(costCategory === undefined ? {} : { costCategory }),
        ...(input.leaseTtlSeconds === undefined ? {} : { leaseTtlSeconds: input.leaseTtlSeconds }),
        ...(input.idempotency === undefined ? {} : { idempotency: input.idempotency }),
      });
    } catch (error) {
      if (error instanceof MeterHoldDeniedError && error.code === "IN_FLIGHT_CONFLICT") {
        const retryAfter = error.body.retryAfterMs;
        return { decision: "IN_FLIGHT_CONFLICT", retryAfterMs: typeof retryAfter === "number" ? retryAfter : 0 };
      }
      throw error;
    }
    if (reserved.decision === "DEDUPED_REPLAY") {
      return {
        decision: "DEDUPED_REPLAY",
        chargedMicroUsd: 0,
        preventedMicroUsd: reserved.preventedMicroUsd ?? estMicroUsd,
        ...(reserved.cachedReceipt === undefined ? {} : { cachedReceipt: reserved.cachedReceipt }),
      };
    }

    let value: T;
    try {
      value = await fn();
    } catch (error) {
      const outcome = input.retryableOnThrow ? "FAILED_RETRYABLE" : "CANCELLED";
      await this.settle({ reservationId: reserved.reservationId, actualMicroUsd: 0, outcome }).catch(() => undefined);
      throw error;
    }

    const chargedMicroUsd = input.actualMicroUsd ?? estMicroUsd;
    const settleBody: Record<string, unknown> = {
      reservationId: reserved.reservationId,
      actualMicroUsd: chargedMicroUsd,
      outcome: "COMPLETED",
      ...(input.receiptSummary === undefined ? {} : { receiptSummary: input.receiptSummary }),
    };
    let receipt: SettlementReceipt;
    try {
      receipt = await this.settle(settleBody);
    } catch (settleError) {
      if (settleError instanceof MeterHoldUnavailableError) {
        receipt = await this.settle(settleBody);
      } else {
        throw settleError;
      }
    }
    return { decision: "HELD", value, receipt, chargedMicroUsd };
  }

  noopLease(model: string, downgraded = false): ReservationLease {
    const receipt: SettlementReceipt = {
      reservationId: "res_unavailable",
      tenantId: "",
      period: "",
      requestedModel: model,
      approvedModel: model,
      actualMicroUsd: 0,
      settledAt: new Date(0).toISOString(),
    };
    return new ReservationLease("res_unavailable", model, downgraded, async () => receipt);
  }

  async #invoke<T>(run: () => Promise<TransportResult<T>>): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const result = await Promise.race([
        run(),
        new Promise<never>((_resolve, reject) => {
          controller.signal.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        }),
      ]);
      if (!result.ok) {
        if (result.status >= 500) throw new MeterHoldUnavailableError(result.code, result.status, result.body);
        throw new MeterHoldDeniedError(result.code, result.status, result.body);
      }
      return result.value;
    } catch (error) {
      if (error instanceof MeterHoldDeniedError || error instanceof MeterHoldUnavailableError) throw error;
      const aborted = error instanceof Error && error.name === "AbortError";
      throw new MeterHoldUnavailableError(aborted ? "TIMEOUT" : "UNAVAILABLE", 0, {});
    } finally {
      clearTimeout(timer);
    }
  }

  async #request<T>(path: string, body: unknown): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.#fetch(`${this.#endpoint}${path}`, {
        method: "POST",
        headers: this.#headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const payload = await readPayload(response);
      if (!response.ok) {
        const code = typeof payload.error === "string" ? payload.error : "INTERNAL";
        if (response.status >= 500) throw new MeterHoldUnavailableError(code, response.status, payload);
        throw new MeterHoldDeniedError(code, response.status, payload);
      }
      return payload as T;
    } catch (error) {
      if (error instanceof MeterHoldDeniedError || error instanceof MeterHoldUnavailableError) throw error;
      const aborted = error instanceof Error && error.name === "AbortError";
      throw new MeterHoldUnavailableError(aborted ? "TIMEOUT" : "UNAVAILABLE", 0, {});
    } finally {
      clearTimeout(timer);
    }
  }
}

function actionEstimate(input: {
  action: string;
  estMicroUsd: number;
  holdMicroUsd?: number;
  rateCardOverride?: Record<string, number>;
}): number {
  if (input.holdMicroUsd !== undefined) return input.holdMicroUsd;
  const overridden =
    input.rateCardOverride !== undefined && Object.hasOwn(input.rateCardOverride, input.action)
      ? input.rateCardOverride[input.action]
      : undefined;
  if (overridden !== undefined) return overridden;
  return input.estMicroUsd;
}

async function readPayload(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (text.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON bodies are classified from the status below.
  }
  if (!response.ok && response.status < 500) {
    throw new MeterHoldDeniedError("INTERNAL", response.status, {});
  }
  if (!response.ok) throw new MeterHoldUnavailableError("UNAVAILABLE", response.status, {});
  throw new MeterHoldUnavailableError("UNAVAILABLE", response.status, {});
}
