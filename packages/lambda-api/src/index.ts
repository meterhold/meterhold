import { createMeterHold, resolveSharedKey } from "@meterhold/aws";
import { rateCardFromJson, tenantCapsFromJson } from "@meterhold/core";
import { createHandler, type HandlerDeps } from "./handler.js";
import type { HttpEvent, HttpResponse } from "./types.js";

export const PACKAGE_NAME = "@meterhold/lambda-api";
export { createHandler, sharedKeysMatch, SERVICE_VERSION } from "./handler.js";
export { route, MAX_BODY_BYTES, MAX_ENCODED_BODY_CHARS } from "./router.js";

let cached: Promise<ReturnType<typeof createHandler>> | undefined;

/** Cached for the life of the execution environment. Key and cap env changes apply on the next cold start. */
function defaultHandler(): Promise<ReturnType<typeof createHandler>> {
  if (!cached) {
    cached = loadHandler().catch((error: unknown) => {
      cached = undefined;
      throw error;
    });
  }
  return cached;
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
    ...(process.env.DEFAULT_RUN_HARD_CAP_MICRO_USD
      ? { defaultRunHardCapMicroUsd: Number(process.env.DEFAULT_RUN_HARD_CAP_MICRO_USD) }
      : {}),
  });
  const deps: HandlerDeps = {
    repo,
    bus,
    ...(sharedKey ? { sharedKey } : {}),
  };
  return createHandler(deps);
}

export async function handler(event: HttpEvent): Promise<HttpResponse> {
  return (await defaultHandler())(event);
}

export type { HttpEvent, HttpResponse };
