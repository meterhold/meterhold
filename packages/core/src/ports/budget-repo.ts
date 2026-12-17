import type { ReserveResult, SettleResult, StatusResult } from "../domain/types.js";

export interface BudgetRepositoryPort {
  reserve(input: unknown): Promise<ReserveResult>;
  settle(input: unknown): Promise<SettleResult>;
  getStatus(tenantId: string, period: string): Promise<StatusResult>;
}
