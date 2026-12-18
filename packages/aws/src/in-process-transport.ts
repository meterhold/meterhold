import type { BudgetRepositoryPort } from "@meterhold/core";

export type InProcessResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; status: number; body: Record<string, unknown> };

/** Calls the repository in this process. The returned shape matches `MeterHoldTransport`. */
export function inProcessTransport(repo: BudgetRepositoryPort): {
  reserve(body: unknown): Promise<InProcessResult<{
    reservationId: string;
    tenantId: string;
    period: string;
    requestedModel: string;
    approvedModel: string;
    estMicroUsd: number;
    downgraded: boolean;
    expiresAt: string;
    idempotent: boolean;
  }>>;
  settle(body: unknown): Promise<InProcessResult<{
    reservationId: string;
    tenantId: string;
    period: string;
    requestedModel: string;
    approvedModel: string;
    actualMicroUsd: number;
    settledAt: string;
  }>>;
} {
  return {
    async reserve(body) {
      const result = await repo.reserve(body);
      if (!result.ok) return { ok: false, code: result.error, status: result.httpStatus, body: result.body };
      return {
        ok: true,
        value: {
          reservationId: result.reservationId,
          tenantId: result.tenantId,
          period: result.period,
          requestedModel: result.requestedModel,
          approvedModel: result.approvedModel,
          estMicroUsd: result.estMicroUsd,
          downgraded: result.downgraded,
          expiresAt: result.expiresAt,
          idempotent: result.idempotent,
        },
      };
    },
    async settle(body) {
      const result = await repo.settle(body);
      if (!result.ok) return { ok: false, code: result.error, status: result.httpStatus, body: result.body };
      return { ok: true, value: result.receipt };
    },
  };
}
