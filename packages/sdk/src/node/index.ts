import { AsyncLocalStorage } from "node:async_hooks";
import { parseMeterHoldBaggage, type MeterHoldBaggage } from "../baggage.js";
import {
  mergeMeterHoldContext,
  registerDefaultContextProvider,
  type MeterHoldContext,
  type MeterHoldContextOverrides,
  type MeterHoldContextProvider,
} from "../context.js";
import type { CostCategory } from "../lease.js";

export class AsyncLocalContextProvider implements MeterHoldContextProvider {
  readonly #storage = new AsyncLocalStorage<Readonly<MeterHoldContext>>();

  getContext(): Readonly<MeterHoldContext> | undefined {
    return this.#storage.getStore();
  }

  run<T>(overrides: MeterHoldContextOverrides, fn: () => T): T {
    const merged = mergeMeterHoldContext(this.#storage.getStore(), overrides);
    return this.#storage.run(merged, fn);
  }
}

export const nodeContextProvider = new AsyncLocalContextProvider();

registerDefaultContextProvider(nodeContextProvider);

export function withMeterHoldContext<T>(overrides: MeterHoldContextOverrides, fn: () => T): T {
  return nodeContextProvider.run(overrides, fn);
}

export function getNodeMeterHoldContext(): Readonly<MeterHoldContext> | undefined {
  return nodeContextProvider.getContext();
}

export interface NodeHttpRequestLike {
  headers?: Record<string, string | string[] | undefined>;
}

export interface NodeHttpResponseLike {
  statusCode?: number;
  headersSent?: boolean;
  setHeader?: (name: string, value: string) => unknown;
  writeHead?: (statusCode: number, headers?: Record<string, string>) => unknown;
  end?: (chunk?: string) => unknown;
  status?: (code: number) => { json?: (body: unknown) => unknown };
}

export interface FetchHeadersLike {
  get(name: string): string | null;
}

export interface FetchRequestLike {
  headers: FetchHeadersLike | Record<string, string | string[] | undefined>;
}

export interface MeterHoldRequestContextOptions<Req> {
  extractTenant: (req: Req) => string | undefined | null | Promise<string | undefined | null>;
  extractContext?: (
    req: Req,
    tenantId: string,
  ) =>
    | Omit<MeterHoldContextOverrides, "tenantId">
    | undefined
    | Promise<Omit<MeterHoldContextOverrides, "tenantId"> | undefined>;
  costCategory?: CostCategory;
  fallbackModel?: string;
  parseBaggage?: boolean;
  contextProvider?: AsyncLocalContextProvider;
}

type BaggageValidationResult =
  | { ok: true; baggage: MeterHoldBaggage }
  | { ok: false; message: string };

function validateMeterHoldBaggage(headerValue: string | undefined): BaggageValidationResult {
  if (headerValue === undefined || headerValue.trim().length === 0) {
    return { ok: true, baggage: {} };
  }
  const seen: MeterHoldBaggage = {};
  for (const rawMember of headerValue.split(",")) {
    const trimmed = rawMember.trim();
    if (trimmed.length === 0) continue;
    const semi = trimmed.indexOf(";");
    const pair = (semi === -1 ? trimmed : trimmed.slice(0, semi)).trim();
    const eq = pair.indexOf("=");
    if (eq <= 0) {
      if (pair.startsWith("meterhold-")) {
        return { ok: false, message: `invalid baggage member: ${pair}` };
      }
      continue;
    }
    const key = pair.slice(0, eq).trim();
    const rawVal = pair.slice(eq + 1).trim();
    if (!key.startsWith("meterhold-")) continue;

    let decoded: string;
    try {
      decoded = decodeURIComponent(rawVal);
    } catch {
      return { ok: false, message: `invalid URI encoding in baggage key ${key}` };
    }

    if (key === "meterhold-tenant") {
      if (decoded.trim().length === 0) {
        return { ok: false, message: "baggage meterhold-tenant must not be empty" };
      }
      if (seen.tenantId !== undefined && seen.tenantId !== decoded) {
        return { ok: false, message: "conflicting duplicate meterhold-tenant in baggage" };
      }
      seen.tenantId = decoded;
    } else if (key === "meterhold-root-run") {
      if (decoded.trim().length === 0) {
        return { ok: false, message: "baggage meterhold-root-run must not be empty" };
      }
      if (seen.rootRunId !== undefined && seen.rootRunId !== decoded) {
        return { ok: false, message: "conflicting duplicate meterhold-root-run in baggage" };
      }
      seen.rootRunId = decoded;
    } else if (key === "meterhold-root-cap") {
      if (!/^\d+$/.test(decoded)) {
        return { ok: false, message: "baggage meterhold-root-cap must be a non-negative integer" };
      }
      const cap = Number(decoded);
      if (!Number.isSafeInteger(cap)) {
        return { ok: false, message: "baggage meterhold-root-cap must be a safe non-negative integer" };
      }
      if (seen.maxRootRunMicroUsd !== undefined && seen.maxRootRunMicroUsd !== cap) {
        return { ok: false, message: "conflicting duplicate meterhold-root-cap in baggage" };
      }
      seen.maxRootRunMicroUsd = cap;
    }
  }
  return { ok: true, baggage: parseMeterHoldBaggage(headerValue) };
}

function readHeader(
  headers: FetchHeadersLike | Record<string, string | string[] | undefined> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if ("get" in headers && typeof headers.get === "function") {
    return headers.get(name) ?? undefined;
  }
  const record = headers as Record<string, string | string[] | undefined>;
  const target = name.toLowerCase();
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === target) {
      const val = record[key];
      if (Array.isArray(val)) return val.join(",");
      return val;
    }
  }
  return undefined;
}

function sendNode400(res: NodeHttpResponseLike, message: string): void {
  if (res.headersSent === true) return;
  const payload = { error: "VALIDATION_ERROR", message };
  const body = JSON.stringify(payload);
  if (typeof res.setHeader === "function" && typeof res.end === "function") {
    res.statusCode = 400;
    res.setHeader("content-type", "application/json");
    res.end(body);
    return;
  }
  if (typeof res.writeHead === "function" && typeof res.end === "function") {
    res.writeHead(400, { "content-type": "application/json" });
    res.end(body);
    return;
  }
  if (typeof res.status === "function") {
    res.status(400).json?.(payload);
  }
}

async function buildRequestOverrides<Req>(
  req: Req,
  rawBaggageHeader: string | undefined,
  options: MeterHoldRequestContextOptions<Req>,
): Promise<
  | { kind: "passthrough" }
  | { kind: "invalid"; message: string }
  | { kind: "bound"; overrides: MeterHoldContextOverrides }
> {
  const rawTenant = await options.extractTenant(req);
  if (typeof rawTenant !== "string" || rawTenant.trim().length === 0) {
    return { kind: "passthrough" };
  }
  const tenantId = rawTenant.trim();
  const extra = (await options.extractContext?.(req, tenantId)) ?? {};
  const baseOverrides: MeterHoldContextOverrides = {
    ...(options.costCategory === undefined ? {} : { costCategory: options.costCategory }),
    ...(options.fallbackModel === undefined ? {} : { fallbackModel: options.fallbackModel }),
    ...extra,
    tenantId,
  };

  if (options.parseBaggage !== false) {
    const validated = validateMeterHoldBaggage(rawBaggageHeader);
    if (!validated.ok) {
      return { kind: "invalid", message: validated.message };
    }
    if (validated.baggage.tenantId !== undefined && validated.baggage.tenantId !== tenantId) {
      return {
        kind: "invalid",
        message: "baggage meterhold-tenant conflicts with authenticated tenantId",
      };
    }
    return {
      kind: "bound",
      overrides: {
        ...baseOverrides,
        ...(validated.baggage.rootRunId !== undefined && baseOverrides.rootRunId === undefined
          ? { rootRunId: validated.baggage.rootRunId }
          : {}),
        ...(validated.baggage.maxRootRunMicroUsd !== undefined &&
        baseOverrides.maxRootRunMicroUsd === undefined
          ? { maxRootRunMicroUsd: validated.baggage.maxRootRunMicroUsd }
          : {}),
      },
    };
  }

  return { kind: "bound", overrides: baseOverrides };
}

export function createMeterHoldMiddleware<
  Req extends NodeHttpRequestLike = NodeHttpRequestLike,
  Res extends NodeHttpResponseLike = NodeHttpResponseLike,
>(
  options: MeterHoldRequestContextOptions<Req>,
): (req: Req, res: Res, next: (error?: unknown) => unknown) => Promise<unknown> {
  const provider = options.contextProvider ?? nodeContextProvider;
  return async function meterHoldNodeMiddleware(
    req: Req,
    res: Res,
    next: (error?: unknown) => unknown,
  ): Promise<unknown> {
    let resolved: Awaited<ReturnType<typeof buildRequestOverrides<Req>>>;
    try {
      resolved = await buildRequestOverrides(req, readHeader(req.headers, "baggage"), options);
    } catch (error) {
      return next(error);
    }
    if (resolved.kind === "passthrough") {
      return next();
    }
    if (resolved.kind === "invalid") {
      sendNode400(res, resolved.message);
      return undefined;
    }
    return provider.run(resolved.overrides, () => next());
  };
}

export function withRequestContext<
  Req extends FetchRequestLike = Request,
  Args extends unknown[] = [],
>(
  options: MeterHoldRequestContextOptions<Req>,
  handler: (request: Req, ...args: Args) => Response | Promise<Response>,
): (request: Req, ...args: Args) => Promise<Response>;
export function withRequestContext<Req extends FetchRequestLike = Request>(
  request: Req,
  options: MeterHoldRequestContextOptions<Req>,
  fn: (request: Req) => Response | Promise<Response>,
): Promise<Response>;
export function withRequestContext<
  Req extends FetchRequestLike = Request,
  Args extends unknown[] = [],
>(
  requestOrOptions: Req | MeterHoldRequestContextOptions<Req>,
  optionsOrHandler:
    | MeterHoldRequestContextOptions<Req>
    | ((request: Req, ...args: Args) => Response | Promise<Response>),
  maybeFn?: (request: Req) => Response | Promise<Response>,
): Promise<Response> | ((request: Req, ...args: Args) => Promise<Response>) {
  if (typeof optionsOrHandler === "function") {
    const options = requestOrOptions as MeterHoldRequestContextOptions<Req>;
    const handler = optionsOrHandler;
    const provider = options.contextProvider ?? nodeContextProvider;
    return async (request: Req, ...args: Args): Promise<Response> => {
      const resolved = await buildRequestOverrides(
        request,
        readHeader(request.headers, "baggage"),
        options,
      );
      if (resolved.kind === "passthrough") {
        return await handler(request, ...args);
      }
      if (resolved.kind === "invalid") {
        return new Response(
          JSON.stringify({ error: "VALIDATION_ERROR", message: resolved.message }),
          {
            status: 400,
            headers: { "content-type": "application/json" },
          },
        );
      }
      return await provider.run(resolved.overrides, () => handler(request, ...args));
    };
  }

  const request = requestOrOptions as Req;
  const options = optionsOrHandler;
  const fn = maybeFn!;
  const provider = options.contextProvider ?? nodeContextProvider;
  return (async (): Promise<Response> => {
    const resolved = await buildRequestOverrides(
      request,
      readHeader(request.headers, "baggage"),
      options,
    );
    if (resolved.kind === "passthrough") {
      return await fn(request);
    }
    if (resolved.kind === "invalid") {
      return new Response(
        JSON.stringify({ error: "VALIDATION_ERROR", message: resolved.message }),
        {
          status: 400,
          headers: { "content-type": "application/json" },
        },
      );
    }
    return await provider.run(resolved.overrides, () => fn(request));
  })();
}
