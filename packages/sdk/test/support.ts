import { SpendGateClient } from "../src/client.js";

export interface RecordedCall {
  url: string;
  body: Record<string, unknown>;
}

export function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export const reserveOk = {
  reservationId: "res_1",
  tenantId: "acme",
  period: "2026-12",
  requestedModel: "flagship",
  approvedModel: "flagship",
  estMicroUsd: 10,
  downgraded: false,
  expiresAt: "2026-12-17T00:15:00.000Z",
  idempotent: false,
};

export const receipt = {
  reservationId: "res_1",
  tenantId: "acme",
  period: "2026-12",
  requestedModel: "flagship",
  approvedModel: "flagship",
  actualMicroUsd: 4,
  settledAt: "2026-12-17T00:01:00.000Z",
};

export function clientWith(fetchImpl: typeof fetch, extra: { timeoutMs?: number; onUnavailable?: SpendGateClient["onUnavailable"]; onDegraded?: (error: Error) => void } = {}) {
  const calls: RecordedCall[] = [];
  const wrapped: typeof fetch = async (input, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    calls.push({ url: String(input), body });
    return fetchImpl(input, init);
  };
  const client = new SpendGateClient({
    endpoint: "https://gate.test",
    fetchImpl: wrapped,
    timeoutMs: extra.timeoutMs,
    onUnavailable: extra.onUnavailable,
    onDegraded: extra.onDegraded,
  });
  return { client, calls };
}
