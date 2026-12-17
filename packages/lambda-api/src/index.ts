import { createSpendGate } from "@spendgate/aws";
import { rateCardFromJson, tenantCapsFromJson } from "@spendgate/core";
import { createHandler, type HandlerDeps } from "./handler.js";
import type { HttpEvent, HttpResponse } from "./types.js";

export const PACKAGE_NAME = "@spendgate/lambda-api";
export { createHandler, sharedKeysMatch, SERVICE_VERSION } from "./handler.js";
export { route, MAX_BODY_BYTES } from "./router.js";

let cached: ReturnType<typeof createHandler> | undefined;

/** Cached for the life of the execution environment. Key and cap env changes apply on the next cold start. */
function defaultHandler(): ReturnType<typeof createHandler> {
  if (cached) return cached;
  const controlPlane =
    process.env.CONTROL_PLANE_EVENT_BUS_ARN || process.env.CONTROL_PLANE_EVENT_BUS_NAME || undefined;
  const { repo, bus } = createSpendGate({
    tableName: process.env.TABLE_NAME ?? "spendgate",
    eventBusName: process.env.EVENT_BUS_NAME ?? "spendgate",
    region: process.env.AWS_REGION ?? "us-east-1",
    ...(controlPlane ? { controlPlaneBusName: controlPlane } : {}),
    defaultHardCapMicroUsd: Number(process.env.DEFAULT_HARD_CAP_MICRO_USD ?? "0"),
    rateCard: rateCardFromJson(process.env.RATE_CARD_JSON),
    tenantCaps: tenantCapsFromJson(process.env.TENANT_CAPS_JSON),
    breachAlertCooldownSeconds: Number(process.env.BREACH_ALERT_COOLDOWN_SECONDS ?? "300"),
  });
  const deps: HandlerDeps = {
    repo,
    bus,
    ...(process.env.SPENDGATE_SHARED_KEY ? { sharedKey: process.env.SPENDGATE_SHARED_KEY } : {}),
  };
  cached = createHandler(deps);
  return cached;
}

export async function handler(event: HttpEvent): Promise<HttpResponse> {
  return defaultHandler()(event);
}

export type { HttpEvent, HttpResponse };
