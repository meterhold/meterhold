import { MeterHoldDeniedError, MeterHoldUnavailableError } from "./errors.js";
import { ReservationLease, type SettlementReceipt } from "./lease.js";
import { withCap, type CapFnResult, type CapRequest, type CapSuccess, type LeaseView } from "./with-cap.js";

export type UnavailablePolicy = "fail-closed" | "fail-open" | { fallbackModel: string };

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
}

export interface ReserveBody {
  tenantId: string;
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
}

export interface ReserveResponse {
  reservationId: string;
  tenantId: string;
  period: string;
  requestedModel: string;
  approvedModel: string;
  estMicroUsd: number;
  downgraded: boolean;
  expiresAt: string;
  idempotent: boolean;
}

export class MeterHoldClient {
  readonly timeoutMs: number;
  readonly onUnavailable: UnavailablePolicy;
  readonly onDegraded: ((error: Error) => void) | undefined;
  readonly #fetch: typeof fetch;
  readonly #endpoint: string;
  readonly #headers: Record<string, string>;
  readonly #transport: MeterHoldTransport | undefined;

  constructor(config: MeterHoldClientConfig) {
    if (!config.transport && (config.endpoint === undefined || config.endpoint.length === 0)) {
      throw new Error("MeterHoldClient requires an endpoint or a transport");
    }
    this.#transport = config.transport;
    this.#fetch = config.fetchImpl ?? fetch;
    this.#endpoint = (config.endpoint ?? "").replace(/\/$/, "");
    this.timeoutMs = config.timeoutMs ?? 3000;
    this.onUnavailable = config.onUnavailable ?? "fail-closed";
    this.onDegraded = config.onDegraded;
    this.#headers = {
      "content-type": "application/json",
      ...config.headers,
    };
    if (config.apiKey !== undefined) this.#headers["x-meterhold-key"] = config.apiKey;
  }

  reserve(body: ReserveBody): Promise<ReserveResponse> {
    if (this.#transport) return this.#invoke(() => this.#transport!.reserve(body));
    return this.#request<ReserveResponse>("/v1/reserve", body);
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

  openLease(response: ReserveResponse, extras?: Record<string, unknown>): ReservationLease {
    return new ReservationLease(
      response.reservationId,
      response.approvedModel,
      response.downgraded,
      (body) => this.settle(body),
      extras,
    );
  }

  async holdAction<T>(
    input: {
      tenantId: string;
      runId: string;
      action: string;
      estMicroUsd: number;
      actualMicroUsd?: number;
      rootRunId?: string;
      maxRootRunMicroUsd?: number;
      maxRunMicroUsd?: number;
      stepFingerprint?: string;
      idempotencyKey?: string;
    },
    fn: () => Promise<T>,
  ): Promise<{ value: T; receipt: SettlementReceipt }> {
    const reserved = await this.reserve({
      tenantId: input.tenantId,
      kind: "action",
      actionName: input.action,
      estMicroUsd: input.estMicroUsd,
      maxOutputTokens: 0,
      runId: input.runId,
      runHardCapMicroUsd: input.maxRunMicroUsd ?? input.estMicroUsd,
      ...(input.rootRunId === undefined ? {} : { rootRunId: input.rootRunId }),
      ...(input.maxRootRunMicroUsd === undefined ? {} : { maxRootRunMicroUsd: input.maxRootRunMicroUsd }),
      ...(input.stepFingerprint === undefined ? {} : { stepFingerprint: input.stepFingerprint }),
      ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
    });
    try {
      const value = await fn();
      const receipt = await this.settle({
        reservationId: reserved.reservationId,
        actualMicroUsd: input.actualMicroUsd ?? input.estMicroUsd,
        outcome: "COMPLETED",
      });
      return { value, receipt };
    } catch (error) {
      await this.settle({ reservationId: reserved.reservationId, actualMicroUsd: 0, outcome: "CANCELLED" }).catch(
        () => undefined,
      );
      throw error;
    }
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
