import { createHash, timingSafeEqual } from "node:crypto";
import {
  resolveReserveBaggage,
  type BudgetRepositoryPort,
  type DomainEvent,
  type EventBusPort,
  type ReserveSuccess,
} from "@meterhold/core";
import { header, route, type HttpEvent } from "./router.js";

export const SERVICE_VERSION = "0.5.1";

export interface HandlerResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

export interface HandlerLogEntry {
  level: "info" | "warn" | "error";
  event: string;
  statusCode?: number;
  error?: string;
  tenantId?: string;
  period?: string;
  reservationId?: string;
  detailType?: DomainEvent["detailType"];
  settledAfterExpiry?: boolean;
  actualMicroUsd?: number;
  idempotent?: boolean;
  method?: string;
  path?: string;
  reason?: string;
  message?: string;
}

export interface HandlerDeps {
  repo: BudgetRepositoryPort;
  bus?: EventBusPort;
  sharedKey?: string;
  trustBaggageHeaders?: boolean;
  now?: () => Date;
  logger?: (entry: HandlerLogEntry) => void;
}

function defaultLogger(entry: HandlerLogEntry): void {
  console.log(JSON.stringify({ service: "meterhold", version: SERVICE_VERSION, ...entry }));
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
  const log = deps.logger ?? defaultLogger;
  if (!isHealth(event) && deps.sharedKey) {
    const presented = header(event, "x-meterhold-key");
    if (!presented || !sharedKeysMatch(presented, deps.sharedKey)) {
      log({
        level: "warn",
        event: "auth_denied",
        statusCode: 401,
        error: "UNAUTHORIZED",
        method: event.requestContext?.http?.method?.toUpperCase() ?? "",
        path: event.rawPath ?? "",
        reason: presented ? "invalid_key" : "missing_key",
      });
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
    await publish(deps.bus, result.events, log);
    if (!result.ok) {
      if (result.httpStatus === 429) {
        const tenantId = typeof result.body.tenantId === "string" ? result.body.tenantId : undefined;
        const period = typeof result.body.period === "string" ? result.body.period : undefined;
        log({
          level: "warn",
          event: "budget_denied",
          statusCode: 429,
          error: result.error,
          ...(tenantId === undefined ? {} : { tenantId }),
          ...(period === undefined ? {} : { period }),
        });
      } else if (result.httpStatus >= 500) {
        log({
          level: "error",
          event: "reserve_failed",
          statusCode: result.httpStatus,
          error: result.error,
        });
      }
      return json(result.httpStatus, result.body);
    }
    return json(200, reservePayload(result));
  }
  const settled = await deps.repo.settle(routed.body);
  if (!settled.ok) {
    if (settled.httpStatus >= 500) {
      const reservationId =
        typeof settled.body.reservationId === "string" ? settled.body.reservationId : undefined;
      log({
        level: "error",
        event: "settle_failed",
        statusCode: settled.httpStatus,
        error: settled.error,
        ...(reservationId === undefined ? {} : { reservationId }),
      });
    }
    return json(settled.httpStatus, settled.body);
  }
  if (settled.receipt.settledAfterExpiry === true) {
    log({
      level: "warn",
      event: "late_settlement",
      statusCode: 200,
      tenantId: settled.receipt.tenantId,
      period: settled.receipt.period,
      reservationId: settled.receipt.reservationId,
      actualMicroUsd: settled.receipt.actualMicroUsd,
      idempotent: settled.idempotent,
      settledAfterExpiry: true,
    });
  }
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

async function publish(
  bus: EventBusPort | undefined,
  events: DomainEvent[],
  log: (entry: HandlerLogEntry) => void,
): Promise<void> {
  if (!bus) return;
  for (const domainEvent of events) {
    try {
      await bus.publish(domainEvent);
    } catch (err) {
      // Alert delivery never changes the HTTP decision.
      const tenantId =
        typeof domainEvent.detail.tenantId === "string" ? domainEvent.detail.tenantId : undefined;
      log({
        level: "error",
        event: "event_publish_failed",
        detailType: domainEvent.detailType,
        ...(tenantId === undefined ? {} : { tenantId }),
        message: err instanceof Error ? err.message : "event publish failed",
      });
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
