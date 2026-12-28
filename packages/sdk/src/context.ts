import { MeterHoldDeniedError } from "./errors.js";
import type { CostCategory } from "./lease.js";

export interface MeterHoldContext {
  readonly tenantId?: string;
  readonly runId?: string;
  readonly rootRunId?: string;
  readonly maxRootRunMicroUsd?: number;
  readonly costCategory?: CostCategory;
  readonly fallbackModel?: string;
}

export type MeterHoldContextOverrides = {
  -readonly [K in keyof MeterHoldContext]?: MeterHoldContext[K] | null;
};

export interface MeterHoldContextProvider {
  getContext(): Readonly<MeterHoldContext> | undefined;
}

export class NullContextProvider implements MeterHoldContextProvider {
  getContext(): undefined {
    return undefined;
  }
}

export const nullContextProvider: MeterHoldContextProvider = Object.freeze(new NullContextProvider());

const DEFAULT_CONTEXT_PROVIDER_SYMBOL = Symbol.for("meterhold.sdk.defaultContextProvider");

type GlobalContextRegistry = typeof globalThis & {
  [DEFAULT_CONTEXT_PROVIDER_SYMBOL]?: MeterHoldContextProvider;
};

export function registerDefaultContextProvider(provider: MeterHoldContextProvider): void {
  (globalThis as GlobalContextRegistry)[DEFAULT_CONTEXT_PROVIDER_SYMBOL] = provider;
}

export function getDefaultContextProvider(): MeterHoldContextProvider {
  return (globalThis as GlobalContextRegistry)[DEFAULT_CONTEXT_PROVIDER_SYMBOL] ?? nullContextProvider;
}

const CONTEXT_KEYS: ReadonlyArray<keyof MeterHoldContext> = [
  "tenantId",
  "runId",
  "rootRunId",
  "maxRootRunMicroUsd",
  "costCategory",
  "fallbackModel",
];

export function mergeMeterHoldContext(
  parent: Readonly<MeterHoldContext> | undefined,
  overrides: MeterHoldContextOverrides,
): Readonly<MeterHoldContext> {
  const mutable: Record<string, unknown> = {};
  if (parent !== undefined) {
    for (const key of CONTEXT_KEYS) {
      const existing = parent[key];
      if (existing !== undefined) {
        mutable[key] = existing;
      }
    }
  }
  for (const key of CONTEXT_KEYS) {
    if (!Object.hasOwn(overrides, key)) continue;
    const nextValue = overrides[key];
    if (nextValue === null) {
      delete mutable[key];
    } else if (nextValue !== undefined) {
      mutable[key] = nextValue;
    }
  }
  return Object.freeze(mutable as MeterHoldContext);
}

export function resolveContextualTenantId(
  explicitTenantId: string | undefined,
  ctx: Readonly<MeterHoldContext> | undefined,
): string {
  const ctxTenant =
    typeof ctx?.tenantId === "string" && ctx.tenantId.trim().length > 0 ? ctx.tenantId : undefined;

  if (explicitTenantId !== undefined) {
    if (typeof explicitTenantId !== "string" || explicitTenantId.trim().length === 0) {
      throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
        error: "VALIDATION_ERROR",
        message: "tenantId is required",
      });
    }
    if (ctxTenant !== undefined && explicitTenantId !== ctxTenant) {
      throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
        error: "VALIDATION_ERROR",
        message: "tenantId conflicts with active MeterHold context",
      });
    }
    return explicitTenantId;
  }

  if (ctxTenant === undefined) {
    throw new MeterHoldDeniedError("VALIDATION_ERROR", 400, {
      error: "VALIDATION_ERROR",
      message: "tenantId is required",
    });
  }
  return ctxTenant;
}
