import { DEFAULT_RATE_CARD } from "../domain/rate-card.js";
import { applyRunCapDefault, IDENTIFIER_PATTERN, PERIOD_PATTERN, ReserveRequestSchema, SettleRequestSchema } from "../domain/schemas.js";
import { armInFlight, gateActionDedupe, syncSettledDedupe } from "../domain/action-dedupe.js";
import {
  applyReserve,
  applySettle,
  createMemoryDb,
  readStatus,
  type EngineConfig,
  type MemoryDb,
  type TenantCapSeed,
} from "../domain/state-machine.js";
import type { EnforcementMode, RateCard, ReserveResult, SettleResult, StatusResult } from "../domain/types.js";
import type { BudgetRepositoryPort } from "../ports/budget-repo.js";
import { systemClock, type ClockPort } from "../ports/clock.js";
import { createRandomIdGenerator, type IdGeneratorPort } from "../ports/id-generator.js";

export interface InMemoryBudgetOptions {
  clock?: ClockPort;
  ids?: IdGeneratorPort;
  rateCard?: RateCard;
  defaultHardCapMicroUsd?: number;
  tenantCaps?: Record<string, TenantCapSeed>;
  breachAlertCooldownSeconds?: number;
  softWarnPct?: number;
  autoThrottleOnSoftWarn?: boolean;
  enforcementMode?: EnforcementMode;
  defaultRunHardCapMicroUsd?: number;
}

export class InMemoryBudgetRepository implements BudgetRepositoryPort {
  private readonly db: MemoryDb = createMemoryDb();
  private chain: Promise<void> = Promise.resolve();
  private readonly ids: IdGeneratorPort;

  constructor(private readonly options: InMemoryBudgetOptions = {}) {
    this.ids = options.ids ?? createRandomIdGenerator();
  }

  /** Live state for tests and the local demo. */
  debugState(): MemoryDb {
    return this.db;
  }

  async reserve(input: unknown): Promise<ReserveResult> {
    return this.exclusive(() => {
      const parsed = ReserveRequestSchema.safeParse(
        applyRunCapDefault(input, this.options.defaultRunHardCapMicroUsd),
      );
      if (!parsed.success) {
        return {
          ok: false,
          httpStatus: 400,
          error: "VALIDATION_ERROR",
          body: {
            error: "VALIDATION_ERROR",
            issues: parsed.error.issues.map((issue) => issue.message),
          },
          events: [],
        };
      }
      const engine = this.engine();
      const gated = gateActionDedupe(this.db, parsed.data, engine);
      if (gated) return gated;
      const reserved = applyReserve(this.db, parsed.data, engine);
      if (reserved.ok) armInFlight(this.db, parsed.data, reserved.reservationId, engine.now);
      return reserved;
    });
  }

  async settle(input: unknown): Promise<SettleResult> {
    return this.exclusive(() => {
      const parsed = SettleRequestSchema.safeParse(input);
      if (!parsed.success) {
        return {
          ok: false,
          httpStatus: 400,
          error: "VALIDATION_ERROR",
          body: {
            error: "VALIDATION_ERROR",
            issues: parsed.error.issues.map((issue) => issue.message),
          },
        };
      }
      const engine = this.engine();
      const settled = applySettle(this.db, parsed.data, engine);
      if (settled.ok && !settled.idempotent) syncSettledDedupe(this.db, parsed.data, settled.receipt, engine.now);
      return settled;
    });
  }

  async getStatus(tenantId: string, period: string): Promise<StatusResult> {
    return this.exclusive(() => {
      if (!IDENTIFIER_PATTERN.test(tenantId) || !PERIOD_PATTERN.test(period)) {
        return {
          ok: false,
          httpStatus: 400,
          error: "VALIDATION_ERROR",
          body: { error: "VALIDATION_ERROR", tenantId, period },
        };
      }
      return readStatus(this.db, tenantId, period);
    });
  }

  private engine(): EngineConfig {
    return {
      defaultHardCapMicroUsd: this.options.defaultHardCapMicroUsd ?? 0,
      ...(this.options.tenantCaps === undefined ? {} : { tenantCaps: this.options.tenantCaps }),
      rateCard: this.options.rateCard ?? DEFAULT_RATE_CARD,
      breachAlertCooldownSeconds: this.options.breachAlertCooldownSeconds ?? 300,
      softWarnPct: this.options.softWarnPct ?? 80,
      autoThrottleOnSoftWarn: this.options.autoThrottleOnSoftWarn ?? false,
      enforcementMode: this.options.enforcementMode ?? "enforce",
      now: (this.options.clock ?? systemClock).now(),
      newReservationId: () => this.ids.newReservationId(),
    };
  }

  private exclusive<T>(fn: () => T): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
