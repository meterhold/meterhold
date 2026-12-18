import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { periodOf, type TenantStatus, type TenantStatusBody } from "@meterhold/core";

export function resolveApiKey(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  return flag ?? env.METERHOLD_SHARED_KEY;
}

export async function status(options: {
  tenant: string;
  period?: string;
  endpoint?: string;
  table?: string;
  region?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ exitCode: number; text: string }> {
  const period = options.period ?? periodOf(new Date());
  if (options.endpoint) {
    const url = `${options.endpoint.replace(/\/$/, "")}/v1/tenants/${encodeURIComponent(options.tenant)}/status?period=${period}`;
    const headers: Record<string, string> = {};
    if (options.apiKey) headers["x-meterhold-key"] = options.apiKey;
    const response = await (options.fetchImpl ?? fetch)(url, { headers });
    const text = await response.text();
    return { exitCode: response.ok ? 0 : 1, text: renderStatus(text, response.ok) };
  }
  if (options.table) {
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: options.region ?? "us-east-1" }));
    const item = await doc.send(
      new GetCommand({
        TableName: options.table,
        Key: { PK: `TENANT#${options.tenant}`, SK: `CAP#${period}` },
        ConsistentRead: true,
      }),
    );
    if (!item.Item) return { exitCode: 1, text: JSON.stringify({ error: "TENANT_CAP_NOT_FOUND" }, null, 2) };
    return { exitCode: 0, text: formatStatusText(statusFromItem(options.tenant, period, item.Item)) };
  }
  return { exitCode: 1, text: "status requires --endpoint or --table\n" };
}

function renderStatus(text: string, ok: boolean): string {
  try {
    const normalized = normalizeStatus(JSON.parse(text) as unknown);
    if (!ok || !("tenantId" in normalized) || typeof normalized.tenantId !== "string") {
      return JSON.stringify(normalized, null, 2);
    }
    return formatStatusText(normalized as TenantStatusBody);
  } catch {
    return text;
  }
}

export function normalizeStatus(payload: unknown): TenantStatusBody | Record<string, unknown> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return { error: "VALIDATION_ERROR" };
  const record = payload as Record<string, unknown>;
  if (typeof record.error === "string") return record;
  const body: TenantStatusBody = {
    tenantId: typeof record.tenantId === "string" ? record.tenantId : "",
    period: typeof record.period === "string" ? record.period : "",
    hardCapMicroUsd: numberField(record.hardCapMicroUsd),
    spentMicroUsd: numberField(record.spentMicroUsd),
    reservedMicroUsd: numberField(record.reservedMicroUsd),
    remainingMicroUsd: numberField(record.remainingMicroUsd),
    status: statusField(record.status),
  };
  if (typeof record.fallbackModel === "string") body.fallbackModel = record.fallbackModel;
  if (typeof record.preventedMicroUsd === "number") body.preventedMicroUsd = record.preventedMicroUsd;
  return body;
}

export function formatStatusText(body: TenantStatusBody): string {
  const usd = (micro: number) => (micro / 1_000_000).toFixed(2);
  const prevented = body.preventedMicroUsd ?? 0;
  return [
    JSON.stringify(body, null, 2),
    `Settled Spend: $${usd(body.spentMicroUsd)} | In-Flight Reserved: $${usd(body.reservedMicroUsd)} | Remaining Headroom: $${usd(body.remainingMicroUsd)} | State: ${body.status} | Prevented Overspend: $${usd(prevented)}`,
  ].join("\n");
}

function statusFromItem(tenantId: string, period: string, item: Record<string, unknown>): TenantStatusBody {
  const hard = numberField(item.hardCapMicroUsd);
  const spent = numberField(item.spentMicroUsd);
  const reserved = numberField(item.reservedMicroUsd);
  const remaining = typeof item.headroomMicroUsd === "number" ? item.headroomMicroUsd : hard - spent - reserved;
  return normalizeStatus({
    tenantId,
    period,
    hardCapMicroUsd: hard,
    spentMicroUsd: spent,
    reservedMicroUsd: reserved,
    remainingMicroUsd: remaining,
    status: item.status,
    fallbackModel: item.fallbackModel,
    preventedMicroUsd: item.preventedMicroUsd,
  }) as TenantStatusBody;
}

function numberField(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

function statusField(value: unknown): TenantStatus {
  if (value === "THROTTLED" || value === "FROZEN" || value === "ACTIVE") return value;
  return "ACTIVE";
}
