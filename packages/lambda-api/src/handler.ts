import { createHash, timingSafeEqual } from "node:crypto";
import {
  resolveReserveBaggage,
  type BudgetRepositoryPort,
  type DomainEvent,
  type EventBusPort,
  type ReserveSuccess,
} from "@meterhold/core";
import { header, route, type HttpEvent } from "./router.js";

export const SERVICE_VERSION = "0.4.0";

export interface HandlerResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

export interface HandlerDeps {
  repo: BudgetRepositoryPort;
  bus?: EventBusPort;
  sharedKey?: string;
  trustBaggageHeaders?: boolean;
  now?: () => Date;
}

export function sharedKeysMatch(presented: string, expected: string): boolean {
  const left = createHash("sha256").update(presented).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}

function isHealth(event: HttpEvent): boolean {
  const method = event.requestContext?.http?.method?.toUpperCase() ?? "";
  return method === "GET" && (event.rawPath ?? "") === "/health";
}

export function createHandler(deps: HandlerDeps) {
  return async function handle(event: HttpEvent): Promise<HandlerResponse> {
    const started = performance.now();
    const response = await dispatch(deps, event);
    return {
      ...response,
      headers: {
        ...response.headers,
        "server-timing": `meterhold;dur=${(performance.now() - started).toFixed(1)}`,
      },
    };
  };
}

async function dispatch(deps: HandlerDeps, event: HttpEvent): Promise<HandlerResponse> {
  if (!isHealth(event) && deps.sharedKey) {
    const presented = header(event, "x-meterhold-key");
    if (!presented || !sharedKeysMatch(presented, deps.sharedKey)) {
      return json(401, { error: "UNAUTHORIZED" });
    }
  }
  const routed = route(event);
  if (routed.kind === "error") return json(routed.status, routed.body);
  if (routed.kind === "health") {
    return json(200, { ok: true, service: "meterhold", version: SERVICE_VERSION });
  }
  if (routed.kind === "status") {
    const period = routed.period ?? periodOf(deps.now?.() ?? new Date());
    const status = await deps.repo.getStatus(routed.tenantId, period);
    return json(status.httpStatus, status.body);
  }
  if (routed.kind === "reserve") {
    const baggageResolved = resolveReserveBaggage(routed.body, header(event, "baggage"), {
      trustBaggageHeaders: deps.trustBaggageHeaders === true,
    });
    if (!baggageResolved.ok) {
      return json(400, { error: "VALIDATION_ERROR", message: baggageResolved.issue });
    }
    const result = await deps.repo.reserve(baggageResolved.body);
    await publish(deps.bus, result.events);
    if (!result.ok) return json(result.httpStatus, result.body);
    return json(200, reservePayload(result));
  }
  const settled = await deps.repo.settle(routed.body);
  if (!settled.ok) return json(settled.httpStatus, settled.body);
  return json(200, { status: settled.status, idempotent: settled.idempotent, receipt: settled.receipt });
}

function reservePayload(result: ReserveSuccess): Record<string, unknown> {
  return {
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
  };
}

async function publish(bus: EventBusPort | undefined, events: DomainEvent[]): Promise<void> {
  if (!bus) return;
  for (const event of events) {
    try {
      await bus.publish(event);
    } catch {
      // Alert delivery never changes the HTTP decision.
    }
  }
}

function periodOf(date: Date): string {
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
}

function json(statusCode: number, body: unknown): HandlerResponse {
  return {
    statusCode,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}
