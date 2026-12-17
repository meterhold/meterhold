import type { SettlementReceipt } from "@spendgate/core";
import { SpendGateDeniedError, SpendGateUnavailableError } from "./errors.js";
import { ReservationLease } from "./lease.js";
import { withCap, type CapFnResult, type CapRequest, type CapSuccess, type LeaseView } from "./with-cap.js";

export type UnavailablePolicy = "fail-closed" | "fail-open" | { fallbackModel: string };

export interface SpendGateClientConfig {
  endpoint: string;
  apiKey?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  onUnavailable?: UnavailablePolicy;
  onDegraded?: (error: Error) => void;
}

export interface ReserveBody {
  tenantId: string;
  model: string;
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

export class SpendGateClient {
  readonly timeoutMs: number;
  readonly onUnavailable: UnavailablePolicy;
  readonly onDegraded: ((error: Error) => void) | undefined;
  readonly #fetch: typeof fetch;
  readonly #endpoint: string;
  readonly #headers: Record<string, string>;

  constructor(config: SpendGateClientConfig) {
    this.#fetch = config.fetchImpl ?? fetch;
    this.#endpoint = config.endpoint.replace(/\/$/, "");
    this.timeoutMs = config.timeoutMs ?? 3000;
    this.onUnavailable = config.onUnavailable ?? "fail-closed";
    this.onDegraded = config.onDegraded;
    this.#headers = {
      "content-type": "application/json",
      ...(config.headers ?? {}),
      ...(config.apiKey === undefined ? {} : { "x-spendgate-key": config.apiKey }),
    };
  }

  reserve(body: ReserveBody): Promise<ReserveResponse> {
    return this.#request<ReserveResponse>("/v1/reserve", body);
  }

  settle(body: Record<string, unknown>): Promise<SettlementReceipt> {
    return this.#request<{ receipt?: SettlementReceipt } & SettlementReceipt>("/v1/settle", body).then(
      (payload) => payload.receipt ?? payload,
    );
  }

  withCap<T>(request: CapRequest, fn: (view: LeaseView) => Promise<CapFnResult<T>>): Promise<CapSuccess<T>> {
    return withCap(this, request, fn);
  }

  openLease(response: ReserveResponse): ReservationLease {
    return new ReservationLease(response.reservationId, response.approvedModel, response.downgraded, (body) =>
      this.settle(body),
    );
  }

  noopLease(model: string): ReservationLease {
    const receipt: SettlementReceipt = {
      reservationId: "res_unavailable",
      tenantId: "",
      period: "",
      requestedModel: model,
      approvedModel: model,
      actualMicroUsd: 0,
      settledAt: new Date(0).toISOString(),
    };
    return new ReservationLease("res_unavailable", model, model !== "", async () => receipt);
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
      const payload = (await response.json()) as Record<string, unknown>;
      if (!response.ok) {
        const code = typeof payload.error === "string" ? payload.error : "INTERNAL";
        if (response.status >= 500) throw new SpendGateUnavailableError(code, response.status, payload);
        throw new SpendGateDeniedError(code, response.status, payload);
      }
      return payload as T;
    } catch (error) {
      if (error instanceof SpendGateDeniedError || error instanceof SpendGateUnavailableError) throw error;
      const aborted = error instanceof Error && error.name === "AbortError";
      throw new SpendGateUnavailableError(aborted ? "TIMEOUT" : "UNAVAILABLE", 0, {});
    } finally {
      clearTimeout(timer);
    }
  }
}
