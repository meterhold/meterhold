import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { createSigV4Fetch, defaultAwsCredentials } from "@meterhold/aws";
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
  sigv4?: boolean;
  fetchImpl?: typeof fetch;
  doc?: DynamoDBDocumentClient;
}): Promise<{ exitCode: number; text: string }> {
  const period = options.period ?? periodOf(new Date());
  if (options.endpoint) {
    const url = `${options.endpoint.replace(/\/$/, "")}/v1/tenants/${encodeURIComponent(options.tenant)}/status?period=${period}`;
    const headers: Record<string, string> = {};
    if (options.apiKey) headers["x-meterhold-key"] = options.apiKey;
    const fetcher = options.sigv4
      ? createSigV4Fetch({
          credentials: defaultAwsCredentials,
          ...(options.region ? { region: options.region } : {}),
          ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
        })
      : (options.fetchImpl ?? fetch);
    const response = await fetcher(url, { headers });
    const text = await response.text();
    return { exitCode: response.ok ? 0 : 1, text: renderStatus(text, response.ok) };
  }
  if (options.table) {
    const region = options.region ?? process.env.AWS_REGION ?? "us-east-1";
    const doc = options.doc ?? DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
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
  if (typeof record.blockedBurstMicroUsd === "number") body.blockedBurstMicroUsd = record.blockedBurstMicroUsd;
  if (typeof record.deniedRequestsCount === "number") body.deniedRequestsCount = record.deniedRequestsCount;
  if (typeof record.wouldBlockMicroUsd === "number") body.wouldBlockMicroUsd = record.wouldBlockMicroUsd;
  if (typeof record.shadowDeniedCount === "number") body.shadowDeniedCount = record.shadowDeniedCount;
  if (typeof record.shadowDowngradedCount === "number") {
    body.shadowDowngradedCount = record.shadowDowngradedCount;
  }
  if (typeof record.cogsSpentMicroUsd === "number") body.cogsSpentMicroUsd = record.cogsSpentMicroUsd;
  if (typeof record.rndSpentMicroUsd === "number") body.rndSpentMicroUsd = record.rndSpentMicroUsd;
  if (typeof record.evalSpentMicroUsd === "number") body.evalSpentMicroUsd = record.evalSpentMicroUsd;
  if (typeof record.unclassifiedSpentMicroUsd === "number") {
    body.unclassifiedSpentMicroUsd = record.unclassifiedSpentMicroUsd;
  }
  return body;
}

export function formatStatusText(body: TenantStatusBody): string {
  const usd = (micro: number) => (micro / 1_000_000).toFixed(2);
  const prevented = body.preventedMicroUsd ?? 0;
  const lines = [
    JSON.stringify(body, null, 2),
    `Settled Spend: $${usd(body.spentMicroUsd)} | In-Flight Reserved: $${usd(body.reservedMicroUsd)} | Remaining Headroom: $${usd(body.remainingMicroUsd)} | State: ${body.status} | Prevented Overspend: $${usd(prevented)}`,
  ];
  const hasCategories =
    body.cogsSpentMicroUsd !== undefined ||
    body.rndSpentMicroUsd !== undefined ||
    body.evalSpentMicroUsd !== undefined ||
    body.unclassifiedSpentMicroUsd !== undefined;
  if (hasCategories) {
    lines.push(
      `Categories: COGS $${usd(body.cogsSpentMicroUsd ?? 0)} | R&D $${usd(body.rndSpentMicroUsd ?? 0)} | Eval $${usd(body.evalSpentMicroUsd ?? 0)} | Unclassified $${usd(body.unclassifiedSpentMicroUsd ?? 0)}`,
    );
  }
  const hasShadow =
    body.status === "SHADOW" ||
    body.wouldBlockMicroUsd !== undefined ||
    body.shadowDeniedCount !== undefined ||
    body.shadowDowngradedCount !== undefined;
  if (hasShadow) {
    lines.push(
      `Shadow Counterfactual: Would-Block $${usd(body.wouldBlockMicroUsd ?? 0)} (${body.shadowDeniedCount ?? 0} would-deny | ${body.shadowDowngradedCount ?? 0} would-downgrade)`,
    );
  }
  return lines.join("\n");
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
    blockedBurstMicroUsd: item.blockedBurstMicroUsd,
    deniedRequestsCount: item.deniedRequestsCount,
    wouldBlockMicroUsd: item.wouldBlockMicroUsd,
    shadowDeniedCount: item.shadowDeniedCount,
    shadowDowngradedCount: item.shadowDowngradedCount,
    cogsSpentMicroUsd: item.cogsSpentMicroUsd,
    rndSpentMicroUsd: item.rndSpentMicroUsd,
    evalSpentMicroUsd: item.evalSpentMicroUsd,
    unclassifiedSpentMicroUsd: item.unclassifiedSpentMicroUsd,
  }) as TenantStatusBody;
}

function numberField(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

function statusField(value: unknown): TenantStatus {
  if (value === "THROTTLED" || value === "FROZEN" || value === "SHADOW" || value === "ACTIVE") return value;
  return "ACTIVE";
}
