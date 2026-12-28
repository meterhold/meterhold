export type CostCategory = "COGS" | "R_AND_D" | "EVAL";

export interface SettlementReceipt {
  reservationId: string;
  tenantId: string;
  period: string;
  requestedModel: string;
  approvedModel: string;
  actualMicroUsd: number;
  settledAt: string;
  costCategory?: CostCategory;
  settledAfterExpiry?: boolean;
  schema?: "compositelogic.meterhold.receipt.v1";
  fallbackSavingsMicroUsd?: number;
  estimatedLoopSavingsMicroUsd?: number;
  preventedMicroUsd?: number;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  actualMicroUsd?: number;
}

export type FinalizeAction =
  | { outcome: "COMPLETED"; usage?: Usage }
  | { outcome: "CANCELLED" };

export function usageFrom(value: object): Usage {
  const record = value as Record<string, unknown>;
  const usage: Usage = {};
  if (typeof record.inputTokens === "number") usage.inputTokens = record.inputTokens;
  if (typeof record.outputTokens === "number") usage.outputTokens = record.outputTokens;
  if (typeof record.cacheReadTokens === "number") usage.cacheReadTokens = record.cacheReadTokens;
  if (typeof record.cacheWriteTokens === "number") usage.cacheWriteTokens = record.cacheWriteTokens;
  if (typeof record.reasoningTokens === "number") usage.reasoningTokens = record.reasoningTokens;
  if (typeof record.actualMicroUsd === "number") usage.actualMicroUsd = record.actualMicroUsd;
  return usage;
}

export class ReservationLease implements AsyncDisposable {
  #settlement: "open" | "pending" | "done" = "open";
  #inflight: Promise<SettlementReceipt> | undefined;

  constructor(
    readonly reservationId: string,
    readonly approvedModel: string,
    readonly downgraded: boolean,
    private readonly postSettle: (body: Record<string, unknown>) => Promise<SettlementReceipt>,
    private readonly extras: Record<string, unknown> = {},
    readonly tenantStatus?: "ACTIVE" | "THROTTLED" | "SHADOW",
  ) {}

  settle(usage: Usage = {}): Promise<SettlementReceipt> {
    return this.finalize({ outcome: "COMPLETED", usage });
  }

  cancel(): Promise<SettlementReceipt> {
    return this.finalize({ outcome: "CANCELLED" });
  }

  finalize(action: FinalizeAction): Promise<SettlementReceipt> {
    if (this.#settlement !== "open") {
      return this.#inflight ?? Promise.reject(new Error("settlement missing"));
    }
    this.#settlement = "pending";
    const body: Record<string, unknown> = {
      reservationId: this.reservationId,
      outcome: action.outcome === "CANCELLED" ? "CANCELLED" : "COMPLETED",
    };
    if (action.outcome === "COMPLETED") Object.assign(body, action.usage);
    Object.assign(body, this.extras);
    const inflight = this.postSettle(body).then(
      (receipt) => {
        this.#settlement = "done";
        return receipt;
      },
      (error: unknown) => {
        this.#settlement = "done";
        throw error;
      },
    );
    this.#inflight = inflight;
    return inflight;
  }

  async [Symbol.asyncDispose](): Promise<void> {
    try {
      if (this.#settlement === "open") {
        await this.finalize({ outcome: "CANCELLED" });
      } else if (this.#inflight) {
        await this.#inflight;
      }
    } catch {
      // Disposal is best-effort and must not mask the caller's error.
    }
  }
}
