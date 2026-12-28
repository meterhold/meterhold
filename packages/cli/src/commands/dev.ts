import { readFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import {
  DEFAULT_RATE_CARD,
  IDENTIFIER_PATTERN,
  InMemoryBudgetRepository,
  PERIOD_PATTERN,
  periodOf,
  resolveReserveBaggage,
  type EnforcementMode,
  type RateCard,
  type ReserveSuccess,
  type TenantCapSeed,
} from "@meterhold/core";

export interface DevServer {
  port: number;
  repo: InMemoryBudgetRepository;
  close: () => Promise<void>;
}

export interface DevServerOptions {
  port?: number;
  hardCapMicroUsd?: number;
  defaultHardCapMicroUsd?: number;
  softWarnPct?: number;
  tenantCaps?: Record<string, TenantCapSeed>;
  rateCard?: RateCard;
  dir?: string;
  trustBaggageHeaders?: boolean;
  autoThrottleOnSoftWarn?: boolean;
  enforcementMode?: EnforcementMode;
}

export async function startDevServer(options: DevServerOptions = {}): Promise<DevServer> {
  const config = await loadDevConfig(options.dir ?? process.cwd());
  const trustBaggageHeaders = options.trustBaggageHeaders === true;
  const autoThrottleOnSoftWarn = (options.autoThrottleOnSoftWarn ?? config.autoThrottleOnSoftWarn) === true;
  const enforcementMode: EnforcementMode = options.enforcementMode ?? config.enforcementMode ?? "enforce";
  const resolvedTenantCaps = options.tenantCaps ?? config.tenantCaps;
  const resolvedSoftWarnPct = options.softWarnPct ?? config.softWarnPct;
  const repo = new InMemoryBudgetRepository({
    defaultHardCapMicroUsd:
      options.defaultHardCapMicroUsd ??
      options.hardCapMicroUsd ??
      config.defaultHardCapMicroUsd ??
      500_000_000,
    rateCard: options.rateCard ?? config.rateCard ?? DEFAULT_RATE_CARD,
    autoThrottleOnSoftWarn,
    enforcementMode,
    ...(resolvedSoftWarnPct !== undefined ? { softWarnPct: resolvedSoftWarnPct } : {}),
    ...(resolvedTenantCaps ? { tenantCaps: resolvedTenantCaps } : {}),
    ids: {
      newReservationId: () => `res_dev_${crypto.randomUUID().replaceAll("-", "")}`,
    },
  });
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const rawBaggage = req.headers.baggage;
      const baggageHeader = Array.isArray(rawBaggage) ? rawBaggage.join(", ") : rawBaggage;
      const outcome = await routeDev(
        repo,
        req.method ?? "GET",
        url,
        baggageHeader,
        trustBaggageHeaders,
        () => readBody(req),
      );
      send(res, outcome.status, outcome.body);
    } catch {
      send(res, 400, { error: "VALIDATION_ERROR" });
    }
  });
  await new Promise<void>((resolve) => {
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("dev server did not bind a port");
  return {
    port: address.port,
    repo,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function routeDev(
  repo: InMemoryBudgetRepository,
  method: string,
  url: URL,
  baggageHeader: string | undefined,
  trustBaggageHeaders: boolean,
  read: () => Promise<string>,
): Promise<{ status: number; body: unknown }> {
  if (method === "GET" && url.pathname === "/health") {
    return { status: 200, body: { ok: true, service: "meterhold", version: "0.5.1" } };
  }
  const statusMatch = /^\/v1\/tenants\/([^/]+)\/status$/.exec(url.pathname);
  const encodedTenant = statusMatch?.[1];
  if (method === "GET" && encodedTenant) {
    const tenantId = decodeTenant(encodedTenant);
    const period = url.searchParams.get("period") ?? periodOf(new Date());
    if (
      tenantId === undefined ||
      !IDENTIFIER_PATTERN.test(tenantId) ||
      !PERIOD_PATTERN.test(period)
    ) {
      return { status: 400, body: { error: "VALIDATION_ERROR" } };
    }
    const status = await repo.getStatus(tenantId, period);
    return { status: status.httpStatus, body: status.body };
  }
  if (method === "POST" && (url.pathname === "/v1/reserve" || url.pathname === "/v1/settle")) {
    return writeDev(
      repo,
      url.pathname,
      await read(),
      baggageHeader,
      trustBaggageHeaders,
    );
  }
  return { status: 404, body: { error: "NOT_FOUND" } };
}

async function writeDev(
  repo: InMemoryBudgetRepository,
  pathname: string,
  raw: string,
  baggageHeader: string | undefined,
  trustBaggageHeaders: boolean,
): Promise<{ status: number; body: unknown }> {
  const parsed: unknown = raw.length > 0 ? (JSON.parse(raw) as unknown) : {};
  if (pathname === "/v1/reserve") {
    const resolved = resolveReserveBaggage(parsed, baggageHeader, { trustBaggageHeaders });
    if (!resolved.ok) {
      return { status: 400, body: { error: "VALIDATION_ERROR", message: resolved.issue } };
    }
    const result = await repo.reserve(resolved.body);
    if (!result.ok) {
      return { status: result.httpStatus, body: result.body };
    }
    return { status: result.httpStatus, body: publicReserve(result) };
  }
  const settled = await repo.settle(parsed);
  const body = settled.ok
    ? { status: settled.status, idempotent: settled.idempotent, receipt: settled.receipt }
    : settled.body;
  return { status: settled.httpStatus, body };
}

function publicReserve(result: ReserveSuccess): Record<string, unknown> {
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

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
}

async function loadDevConfig(dir: string): Promise<{
  defaultHardCapMicroUsd?: number;
  softWarnPct?: number;
  autoThrottleOnSoftWarn?: boolean;
  enforcementMode?: EnforcementMode;
  rateCard?: RateCard;
  tenantCaps?: Record<string, TenantCapSeed>;
}> {
  try {
    const raw = await readFile(path.join(dir, "meterhold.config.json"), "utf8");
    const parsed = JSON.parse(raw) as {
      defaultHardCapMicroUsd?: unknown;
      softWarnPct?: unknown;
      autoThrottleOnSoftWarn?: unknown;
      enforcementMode?: unknown;
      rateCard?: RateCard;
      tenants?: Record<string, TenantCapSeed>;
    };
    if (
      parsed.enforcementMode !== undefined &&
      parsed.enforcementMode !== "enforce" &&
      parsed.enforcementMode !== "shadow"
    ) {
      throw new Error('Invalid enforcementMode in meterhold.config.json: expected "enforce" or "shadow"');
    }
    return {
      ...(typeof parsed.defaultHardCapMicroUsd === "number"
        ? { defaultHardCapMicroUsd: parsed.defaultHardCapMicroUsd }
        : {}),
      ...(typeof parsed.softWarnPct === "number" ? { softWarnPct: parsed.softWarnPct } : {}),
      ...(typeof parsed.autoThrottleOnSoftWarn === "boolean"
        ? { autoThrottleOnSoftWarn: parsed.autoThrottleOnSoftWarn }
        : {}),
      ...(parsed.enforcementMode === "enforce" || parsed.enforcementMode === "shadow"
        ? { enforcementMode: parsed.enforcementMode }
        : {}),
      ...(parsed.rateCard ? { rateCard: parsed.rateCard } : {}),
      ...(parsed.tenants ? { tenantCaps: parsed.tenants } : {}),
    };
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return {};
    throw error;
  }
}

function decodeTenant(value: string): string | undefined {
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
