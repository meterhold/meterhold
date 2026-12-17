import { IDENTIFIER_PATTERN, PERIOD_PATTERN } from "@spendgate/core";

export const MAX_BODY_BYTES = 16_384;
/** Reject oversized base64 before Buffer.from. 16_384 bytes encodes to 21_848 characters. */
export const MAX_ENCODED_BODY_CHARS = 21_848;

export interface HttpEvent {
  rawPath?: string;
  routeKey?: string;
  body?: string | null;
  isBase64Encoded?: boolean;
  headers?: Record<string, string | undefined>;
  queryStringParameters?: Record<string, string | undefined> | null;
  requestContext?: { http?: { method?: string } };
}

export type Routed =
  | { kind: "health" }
  | { kind: "reserve"; body: unknown }
  | { kind: "settle"; body: unknown }
  | { kind: "status"; tenantId: string; period?: string }
  | { kind: "error"; status: number; body: Record<string, unknown> };

export function route(event: HttpEvent): Routed {
  const method = event.requestContext?.http?.method?.toUpperCase() ?? "";
  const path = event.rawPath ?? "";
  if (method === "GET" && path === "/health") return { kind: "health" };

  if (method === "GET") {
    const match = /^\/v1\/tenants\/([^/]+)\/status$/.exec(path);
    const encodedTenant = match?.[1];
    if (encodedTenant) {
      const tenantId = decodeTenant(encodedTenant);
      const period = event.queryStringParameters?.period;
      if (
        tenantId === undefined ||
        !IDENTIFIER_PATTERN.test(tenantId) ||
        (period !== undefined && !PERIOD_PATTERN.test(period))
      ) {
        return { kind: "error", status: 400, body: { error: "VALIDATION_ERROR" } };
      }
      return { kind: "status", tenantId, period };
    }
  }

  if (method === "POST" && (path === "/v1/reserve" || path === "/v1/settle")) {
    const decoded = decodeBody(event);
    if (!decoded.ok) return { kind: "error", status: 413, body: { error: "PAYLOAD_TOO_LARGE" } };
    let parsed: unknown;
    try {
      parsed = decoded.text.length === 0 ? {} : JSON.parse(decoded.text);
    } catch {
      return { kind: "error", status: 400, body: { error: "VALIDATION_ERROR" } };
    }
    return path === "/v1/reserve" ? { kind: "reserve", body: parsed } : { kind: "settle", body: parsed };
  }

  return { kind: "error", status: 404, body: { error: "NOT_FOUND" } };
}

function decodeBody(event: HttpEvent): { ok: true; text: string } | { ok: false } {
  const headers = lowerHeaders(event.headers);
  const advertised = Number(headers["content-length"] ?? "");
  if (!event.isBase64Encoded && Number.isFinite(advertised) && advertised > MAX_BODY_BYTES) {
    return { ok: false };
  }
  const raw = event.body ?? "";
  if (event.isBase64Encoded && raw.length > MAX_ENCODED_BODY_CHARS) return { ok: false };
  const text = event.isBase64Encoded ? Buffer.from(raw, "base64").toString("utf8") : raw;
  if (Buffer.byteLength(text, "utf8") > MAX_BODY_BYTES) return { ok: false };
  return { ok: true, text };
}

function decodeTenant(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

function lowerHeaders(headers: HttpEvent["headers"]): Record<string, string> {
  const lowered: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (value !== undefined) lowered[key.toLowerCase()] = value;
  }
  return lowered;
}

export function header(event: HttpEvent, name: string): string | undefined {
  return lowerHeaders(event.headers)[name.toLowerCase()];
}
