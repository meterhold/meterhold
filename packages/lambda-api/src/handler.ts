import { createHash, timingSafeEqual } from "node:crypto";
import {
  IDENTIFIER_PATTERN,
  PERIOD_PATTERN,
  resolveReserveBaggage,
  type BudgetRepositoryPort,
  type DomainEvent,
  type EventBusPort,
  type ReserveSuccess,
  type ShadowReason,
} from "@meterhold/core";
import { header, route, type HttpEvent } from "./router.js";

export const SERVICE_VERSION = "0.6.0";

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
  shadowReason?: ShadowReason;
  suggestedModel?: string;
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
    const log = deps.logger ?? defaultLogger;
    let response: HandlerResponse;
    try {
      response = await dispatch(deps, event, log);
    } catch (err) {
      log({
        level: "error",
        event: "internal_error",
        statusCode: 500,
        error: "INTERNAL",
        method: event.requestContext?.http?.method?.toUpperCase() ?? "",
        path: event.rawPath ?? "",
        message: err instanceof Error ? err.message : "unexpected error",
      });
      response = json(500, { error: "INTERNAL" });
    }
    return {
      ...response,
      headers: {
        ...response.headers,
        "server-timing": `meterhold;dur=${(performance.now() - started).toFixed(1)}`,
      },
    };
  };
}

async function dispatch(
  deps: HandlerDeps,
  event: HttpEvent,
  log: (entry: HandlerLogEntry) => void,
): Promise<HandlerResponse> {
  const method = event.requestContext?.http?.method?.toUpperCase() ?? "";
  const path = event.rawPath ?? "";
  if (!isHealth(event) && deps.sharedKey) {
    const presented = header(event, "x-meterhold-key");
    if (!presented || !sharedKeysMatch(presented, deps.sharedKey)) {
      log({
        level: "warn",
        event: "auth_denied",
        statusCode: 401,
        error: "UNAUTHORIZED",
        method,
        path,
        reason: presented ? "invalid_key" : "missing_key",
      });
      return json(401, { error: "UNAUTHORIZED" });
    }
  }
  const routed = route(event);
  if (routed.kind === "error") {
    const error = typeof routed.body.error === "string" ? routed.body.error : "VALIDATION_ERROR";
    log({
      level: "warn",
      event: "request_rejected",
      statusCode: routed.status,
      error,
      method,
      path,
    });
    return json(routed.status, routed.body);
  }
  if (routed.kind === "health") {
    return json(200, { ok: true, service: "meterhold", version: SERVICE_VERSION });
  }
  if (routed.kind === "status") {
    const period = routed.period ?? periodOf(deps.now?.() ?? new Date());
    const status = await deps.repo.getStatus(routed.tenantId, period);
    if (!status.ok) {
      if (status.httpStatus === 400) {
        log({
          level: "warn",
          event: "request_rejected",
          statusCode: 400,
          error: status.error,
          method,
          path,
          tenantId: routed.tenantId,
        });
      } else if (status.httpStatus >= 500) {
        log({
          level: "error",
          event: "internal_error",
          statusCode: status.httpStatus,
          error: status.error,
          method,
          path,
          tenantId: routed.tenantId,
        });
      }
    }
    return json(status.httpStatus, status.body);
  }
  if (routed.kind === "reserve") {
    const baggageResolved = resolveReserveBaggage(routed.body, header(event, "baggage"), {
      trustBaggageHeaders: deps.trustBaggageHeaders === true,
    });
    if (!baggageResolved.ok) {
      const tenantId = safeId(routed.body, "tenantId");
      log({
        level: "warn",
        event: "request_rejected",
        statusCode: 400,
        error: "VALIDATION_ERROR",
        method,
        path,
        ...(tenantId === undefined ? {} : { tenantId }),
      });
      return json(400, { error: "VALIDATION_ERROR", message: baggageResolved.issue });
    }
    const result = await deps.repo.reserve(baggageResolved.body);
    await publish(deps.bus, result.events, log);
    if (!result.ok) {
      const tenantId = safeId(result.body, "tenantId") ?? safeId(baggageResolved.body, "tenantId");
      const period =
        typeof result.body.period === "string" && PERIOD_PATTERN.test(result.body.period)
          ? result.body.period
          : undefined;
      if (result.httpStatus === 400) {
        log({
          level: "warn",
          event: "request_rejected",
          statusCode: 400,
          error: result.error,
          method,
          path,
          ...(tenantId === undefined ? {} : { tenantId }),
        });
      } else if (result.httpStatus === 429) {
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
          event: "internal_error",
          statusCode: result.httpStatus,
          error: result.error,
          method,
          path,
          ...(tenantId === undefined ? {} : { tenantId }),
        });
      }
      return json(result.httpStatus, result.body);
    }
    if (!result.idempotent && result.shadowDecision === "WOULD_DENY") {
      log({
        level: "warn",
        event: "shadow_would_deny",
        statusCode: 200,
        tenantId: result.tenantId,
        reservationId: result.reservationId,
        ...(result.shadowReason === undefined ? {} : { shadowReason: result.shadowReason }),
        ...(result.suggestedModel === undefined ? {} : { suggestedModel: result.suggestedModel }),
      });
    } else if (!result.idempotent && result.shadowDecision === "WOULD_DOWNGRADE") {
      log({
        level: "info",
        event: "shadow_would_downgrade",
        statusCode: 200,
        tenantId: result.tenantId,
        reservationId: result.reservationId,
        ...(result.shadowReason === undefined ? {} : { shadowReason: result.shadowReason }),
        ...(result.suggestedModel === undefined ? {} : { suggestedModel: result.suggestedModel }),
      });
    }
    return json(200, reservePayload(result));
  }
  const settled = await deps.repo.settle(routed.body);
  if (!settled.ok) {
    const reservationId = safeId(settled.body, "reservationId") ?? safeId(routed.body, "reservationId");
    if (settled.httpStatus === 400) {
      log({
        level: "warn",
        event: "request_rejected",
        statusCode: 400,
        error: settled.error,
        method,
        path,
        ...(reservationId === undefined ? {} : { reservationId }),
      });
    } else if (settled.httpStatus >= 500) {
      log({
        level: "error",
        event: "internal_error",
        statusCode: settled.httpStatus,
        error: settled.error,
        method,
        path,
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

function safeId(record: unknown, field: "tenantId" | "reservationId"): string | undefined {
  if (typeof record !== "object" || record === null || Array.isArray(record)) return undefined;
  const value = (record as Record<string, unknown>)[field];
  return typeof value === "string" && IDENTIFIER_PATTERN.test(value) ? value : undefined;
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
    ...(result.shadowMode === undefined ? {} : { shadowMode: result.shadowMode }),
    ...(result.shadowDecision === undefined ? {} : { shadowDecision: result.shadowDecision }),
    ...(result.shadowReason === undefined ? {} : { shadowReason: result.shadowReason }),
    ...(result.suggestedModel === undefined ? {} : { suggestedModel: result.suggestedModel }),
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
