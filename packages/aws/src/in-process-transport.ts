import type { BudgetRepositoryPort, SettlementReceipt } from "@meterhold/core";

export type InProcessResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; status: number; body: Record<string, unknown> };

export interface InProcessReserveValue {
  reservationId: string;
  tenantId: string;
  period: string;
  requestedModel: string;
  approvedModel: string;
  estMicroUsd: number;
  downgraded: boolean;
  tenantStatus?: "ACTIVE" | "THROTTLED";
  expiresAt: string;
  idempotent: boolean;
  decision?: "DEDUPED_REPLAY";
  chargedMicroUsd?: number;
  preventedMicroUsd?: number;
  cachedReceipt?: Record<string, unknown>;
}

/** Calls the repository in this process. The returned shape matches `MeterHoldTransport`. */
export function inProcessTransport(repo: BudgetRepositoryPort): {
  reserve(body: unknown): Promise<InProcessResult<InProcessReserveValue>>;
  settle(body: unknown): Promise<InProcessResult<SettlementReceipt>>;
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
          ...(result.tenantStatus === undefined ? {} : { tenantStatus: result.tenantStatus }),
          expiresAt: result.expiresAt,
          idempotent: result.idempotent,
          ...(result.decision === undefined ? {} : { decision: result.decision }),
          ...(result.chargedMicroUsd === undefined ? {} : { chargedMicroUsd: result.chargedMicroUsd }),
          ...(result.preventedMicroUsd === undefined ? {} : { preventedMicroUsd: result.preventedMicroUsd }),
          ...(result.cachedReceipt === undefined ? {} : { cachedReceipt: result.cachedReceipt }),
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
