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
      newReservationId: () => `res_dev_${crypto.randomUUID().replace(/-/g, "")}`,
    },
  });
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = req.method ?? "GET";
      if (method === "GET" && url.pathname === "/health") {
        send(res, 200, { ok: true, service: "spendgate", version: "0.2.0" });
        return;
      }
      const statusMatch = /^\/v1\/tenants\/([^/]+)\/status$/.exec(url.pathname);
      if (method === "GET" && statusMatch?.[1]) {
        const period = url.searchParams.get("period") ?? periodOf(new Date());
        const status = await repo.getStatus(statusMatch[1], period);
        send(res, status.httpStatus, status.body);
        return;
      }
      if (method === "POST" && (url.pathname === "/v1/reserve" || url.pathname === "/v1/settle")) {
        const raw = await readBody(req);
        let parsed: unknown = {};
        if (raw.length > 0) parsed = JSON.parse(raw) as unknown;
        if (url.pathname === "/v1/reserve") {
          const result = await repo.reserve(parsed);
          send(res, result.httpStatus, result.ok ? publicReserve(result) : result.body);
          return;
        }
        const settled = await repo.settle(parsed);
        send(
          res,
          settled.httpStatus,
          settled.ok
            ? { status: settled.status, idempotent: settled.idempotent, receipt: settled.receipt }
            : settled.body,
        );
        return;
      }
      send(res, 404, { error: "NOT_FOUND" });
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
