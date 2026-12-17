import http from "node:http";
import {
  DEFAULT_RATE_CARD,
  InMemoryBudgetRepository,
  periodOf,
  type RateCard,
} from "@spendgate/core";

export interface DevServer {
  port: number;
  close: () => Promise<void>;
}

export async function startDevServer(options: {
  port?: number;
  hardCapMicroUsd?: number;
  rateCard?: RateCard;
} = {}): Promise<DevServer> {
  const repo = new InMemoryBudgetRepository({
    defaultHardCapMicroUsd: options.hardCapMicroUsd ?? 500_000_000,
    rateCard: options.rateCard ?? DEFAULT_RATE_CARD,
    ids: {
      newReservationId: () => `res_dev_${crypto.randomUUID().replaceAll("-", "")}`,
    },
  });
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const outcome = await routeDev(repo, req.method ?? "GET", url, () => readBody(req));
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
  read: () => Promise<string>,
): Promise<{ status: number; body: unknown }> {
  if (method === "GET" && url.pathname === "/health") {
    return { status: 200, body: { ok: true, service: "spendgate", version: "0.2.0" } };
  }
  const statusMatch = /^\/v1\/tenants\/([^/]+)\/status$/.exec(url.pathname);
  const tenantId = statusMatch?.[1];
  if (method === "GET" && tenantId) {
    const period = url.searchParams.get("period") ?? periodOf(new Date());
    const status = await repo.getStatus(tenantId, period);
    return { status: status.httpStatus, body: status.body };
  }
  if (method === "POST" && (url.pathname === "/v1/reserve" || url.pathname === "/v1/settle")) {
    return writeDev(repo, url.pathname, await read());
  }
  return { status: 404, body: { error: "NOT_FOUND" } };
}

async function writeDev(
  repo: InMemoryBudgetRepository,
  pathname: string,
  raw: string,
): Promise<{ status: number; body: unknown }> {
  const parsed: unknown = raw.length > 0 ? (JSON.parse(raw) as unknown) : {};
  if (pathname === "/v1/reserve") {
    const result = await repo.reserve(parsed);
    return { status: result.httpStatus, body: result.ok ? publicReserve(result) : result.body };
  }
  const settled = await repo.settle(parsed);
  const body = settled.ok
    ? { status: settled.status, idempotent: settled.idempotent, receipt: settled.receipt }
    : settled.body;
  return { status: settled.httpStatus, body };
}

function publicReserve(result: {
  reservationId: string;
  tenantId: string;
  period: string;
  requestedModel: string;
  approvedModel: string;
  estMicroUsd: number;
  downgraded: boolean;
  expiresAt: string;
  idempotent: boolean;
}): Record<string, unknown> {
  return {
    reservationId: result.reservationId,
    tenantId: result.tenantId,
    period: result.period,
    requestedModel: result.requestedModel,
    approvedModel: result.approvedModel,
    estMicroUsd: result.estMicroUsd,
    downgraded: result.downgraded,
    expiresAt: result.expiresAt,
    idempotent: result.idempotent,
  };
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(payload);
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
