import { createMeterHold, resolveSharedKey } from "@meterhold/aws";
import { rateCardFromJson, tenantCapsFromJson, type EnforcementMode } from "@meterhold/core";
import { createHandler, type HandlerDeps } from "./handler.js";
import type { HttpEvent, HttpResponse } from "./types.js";

export const PACKAGE_NAME = "@meterhold/lambda-api";
export {
  createHandler,
  sharedKeysMatch,
  SERVICE_VERSION,
  type HandlerDeps,
  type HandlerLogEntry,
  type HandlerResponse,
} from "./handler.js";
export { route, MAX_BODY_BYTES, MAX_ENCODED_BODY_CHARS } from "./router.js";

let runtime: Promise<ReturnType<typeof createHandler>> | undefined;

/**
 * One DynamoDB client, one EventBridge client, and one repository (with its warn cache)
 * for the life of the execution environment. Built at module scope so INIT owns the
 * clients and the handler does not construct them per request.
 */
function sharedRuntime(): Promise<ReturnType<typeof createHandler>> {
  runtime ??= loadHandler().catch((error: unknown) => {
    runtime = undefined;
    throw error;
  });
  return runtime;
}

void sharedRuntime().catch(() => {
  // The next invoke calls sharedRuntime again. A failed INIT must not stick.
});

export function resolveEnforcementMode(raw: string | undefined): EnforcementMode {
  return raw === "shadow" ? "shadow" : "enforce";
}

async function loadHandler(): Promise<ReturnType<typeof createHandler>> {
  const controlPlane =
    process.env.CONTROL_PLANE_EVENT_BUS_ARN || process.env.CONTROL_PLANE_EVENT_BUS_NAME || undefined;
  const sharedKey = await resolveSharedKey(process.env);
  const { repo, bus } = createMeterHold({
    tableName: process.env.TABLE_NAME ?? "meterhold",
    eventBusName: process.env.EVENT_BUS_NAME ?? "meterhold",
    region: process.env.AWS_REGION ?? "us-east-1",
    ...(controlPlane ? { controlPlaneBusName: controlPlane } : {}),
    defaultHardCapMicroUsd: Number(process.env.DEFAULT_HARD_CAP_MICRO_USD ?? "0"),
    rateCard: rateCardFromJson(process.env.RATE_CARD_JSON),
    tenantCaps: tenantCapsFromJson(process.env.TENANT_CAPS_JSON),
    breachAlertCooldownSeconds: Number(process.env.BREACH_ALERT_COOLDOWN_SECONDS ?? "300"),
    softWarnPct: Number(process.env.SOFT_WARN_PCT ?? "80"),
    autoThrottleOnSoftWarn: process.env.AUTO_THROTTLE_ON_SOFT_WARN === "true",
    enforcementMode: resolveEnforcementMode(process.env.ENFORCEMENT_MODE),
    ...(process.env.DEFAULT_RUN_HARD_CAP_MICRO_USD
      ? { defaultRunHardCapMicroUsd: Number(process.env.DEFAULT_RUN_HARD_CAP_MICRO_USD) }
      : {}),
  });
  const deps: HandlerDeps = {
    repo,
    bus,
    ...(sharedKey ? { sharedKey } : {}),
    trustBaggageHeaders: process.env.TRUST_BAGGAGE_HEADERS === "true",
  };
  return createHandler(deps);
}

export async function handler(event: HttpEvent): Promise<HttpResponse> {
  return (await sharedRuntime())(event);
}

export type { HttpEvent, HttpResponse };
