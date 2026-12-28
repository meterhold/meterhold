import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { capSk, ledgerPk, tenantPk } from "@meterhold/aws";
import {
  IDENTIFIER_PATTERN,
  PERIOD_PATTERN,
  costBucketAttr,
  periodOf,
  type CostBucketAttr,
  type CostCategory,
  type SettlementOutcome,
} from "@meterhold/core";

export type ExportLedgerFormat = "csv" | "json";
export type ExportLedgerCategoryFilter = CostCategory | "UNCLASSIFIED";
export type ReconciledCapAttribute = "spentMicroUsd" | CostBucketAttr;

export interface LedgerQueryPort {
  queryLedgerPage(params: {
    tenantId: string;
    period: string;
    exclusiveStartKey?: Record<string, unknown>;
  }): Promise<{ items: Record<string, unknown>[]; lastEvaluatedKey?: Record<string, unknown> }>;
  getCapItem(params: { tenantId: string; period: string }): Promise<Record<string, unknown> | undefined>;
}

export class DynamoLedgerQueryAdapter implements LedgerQueryPort {
  readonly #doc: DynamoDBDocumentClient;
  readonly #tableName: string;

  constructor(doc: DynamoDBDocumentClient, tableName: string) {
    this.#doc = doc;
    this.#tableName = tableName;
  }

  async queryLedgerPage(params: {
    tenantId: string;
    period: string;
    exclusiveStartKey?: Record<string, unknown>;
  }): Promise<{ items: Record<string, unknown>[]; lastEvaluatedKey?: Record<string, unknown> }> {
    const response = await this.#doc.send(
      new QueryCommand({
        TableName: this.#tableName,
        KeyConditionExpression: "PK = :pk",
        ExpressionAttributeValues: { ":pk": ledgerPk(params.tenantId, params.period) },
        ScanIndexForward: true,
        ...(params.exclusiveStartKey === undefined ? {} : { ExclusiveStartKey: params.exclusiveStartKey }),
      }),
    );
    return {
      items: (response.Items ?? []) as Record<string, unknown>[],
      ...(response.LastEvaluatedKey === undefined
        ? {}
        : { lastEvaluatedKey: response.LastEvaluatedKey as Record<string, unknown> }),
    };
  }

  async getCapItem(params: {
    tenantId: string;
    period: string;
  }): Promise<Record<string, unknown> | undefined> {
    const response = await this.#doc.send(
      new GetCommand({
        TableName: this.#tableName,
        Key: { PK: tenantPk(params.tenantId), SK: capSk(params.period) },
        ConsistentRead: true,
      }),
    );
    return response.Item as Record<string, unknown> | undefined;
  }
}

export interface ExportLedgerRecord {
  settledAt: string;
  reservationId: string;
  tenantId: string;
  period: string;
  outcome: SettlementOutcome | string;
  costCategory: ExportLedgerCategoryFilter;
  requestedModel: string;
  approvedModel: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  estMicroUsd: number;
  actualMicroUsd: number;
  preventedMicroUsd: number;
  settledAfterExpiry: boolean;
}

export interface ExportLedgerTotals {
  actualMicroUsd: number;
  ledgerPreventedMicroUsd: number;
  cogsMicroUsd: number;
  rndMicroUsd: number;
  evalMicroUsd: number;
  unclassifiedMicroUsd: number;
}

export interface ExportLedgerReconciliation {
  capFound: boolean;
  reconciledAgainst: ReconciledCapAttribute;
  capSpentMicroUsd: number;
  ledgerSpentMicroUsd: number;
  deltaMicroUsd: number;
  capPreventedMicroUsd: number;
  reconciled: boolean;
}

export interface ExportLedgerReport {
  tenantId: string;
  period: string;
  categoryFilter: ExportLedgerCategoryFilter | null;
  recordCount: number;
  totals: ExportLedgerTotals;
  reconciliation: ExportLedgerReconciliation;
  records: ExportLedgerRecord[];
}

export interface LedgerOutputFormatter {
  format(report: ExportLedgerReport): string;
}

export class JsonLedgerFormatter implements LedgerOutputFormatter {
  format(report: ExportLedgerReport): string {
    return JSON.stringify(report, null, 2);
  }
}

const CSV_HEADER =
  "settledAt,reservationId,tenantId,period,outcome,costCategory,requestedModel,approvedModel,inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,reasoningTokens,estMicroUsd,actualMicroUsd,preventedMicroUsd,settledAfterExpiry";

const FORMULA_PREFIX_PATTERN = /^(?:[=+\-@\t\r]|\s+[=+\-@])/;

function escapeFormulaSafeCell(value: string): string {
  if (value.length === 0) return "";
  const safe = FORMULA_PREFIX_PATTERN.test(value) ? `'${value}` : value;
  if (safe.startsWith("'") || /[,"\n\r]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

export class FormulaSafeCsvLedgerFormatter implements LedgerOutputFormatter {
  format(report: ExportLedgerReport): string {
    const rows = report.records.map((rec) =>
      [
        escapeFormulaSafeCell(rec.settledAt),
        escapeFormulaSafeCell(rec.reservationId),
        escapeFormulaSafeCell(rec.tenantId),
        escapeFormulaSafeCell(rec.period),
        escapeFormulaSafeCell(rec.outcome),
        escapeFormulaSafeCell(rec.costCategory),
        escapeFormulaSafeCell(rec.requestedModel),
        escapeFormulaSafeCell(rec.approvedModel),
        String(rec.inputTokens),
        String(rec.outputTokens),
        String(rec.cacheReadTokens),
        String(rec.cacheWriteTokens),
        String(rec.reasoningTokens),
        String(rec.estMicroUsd),
        String(rec.actualMicroUsd),
        String(rec.preventedMicroUsd),
        rec.settledAfterExpiry ? "true" : "false",
      ].join(","),
    );
    return [CSV_HEADER, ...rows].join("\n");
  }
}

export interface ExportLedgerOptions {
  tenant?: string;
  tenantId?: string;
  period?: string;
  table?: string;
  region?: string;
  format?: string;
  category?: string;
  port?: LedgerQueryPort;
  doc?: DynamoDBDocumentClient;
  formatter?: LedgerOutputFormatter;
}

export interface ExportLedgerResult {
  exitCode: number;
  text: string;
  report?: ExportLedgerReport;
}

function parseCategoryFilter(
  raw: string | undefined,
): { ok: true; value: ExportLedgerCategoryFilter | null } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: null };
  if (raw === "COGS" || raw === "R_AND_D" || raw === "EVAL" || raw === "UNCLASSIFIED") {
    return { ok: true, value: raw };
  }
  return {
    ok: false,
    error: "VALIDATION_ERROR: category must be COGS, R_AND_D, EVAL, or UNCLASSIFIED",
  };
}

function parseFormat(
  raw: string | undefined,
): { ok: true; value: ExportLedgerFormat } | { ok: false; error: string } {
  const resolved = raw ?? "csv";
  if (resolved === "csv" || resolved === "json") {
    return { ok: true, value: resolved };
  }
  return { ok: false, error: "VALIDATION_ERROR: format must be csv or json" };
}

function numField(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function strField(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function extractSettledAt(item: Record<string, unknown>): string {
  if (typeof item.settledAt === "string") return item.settledAt;
  if (typeof item.createdAt === "string") return item.createdAt;
  if (typeof item.SK === "string" && item.SK.startsWith("TX#")) {
    const secondHash = item.SK.indexOf("#", 3);
    if (secondHash > 3) return item.SK.slice(3, secondHash);
  }
  return "";
}

function normalizeCostCategory(value: unknown): ExportLedgerCategoryFilter {
  if (value === "COGS" || value === "R_AND_D" || value === "EVAL") return value;
  return "UNCLASSIFIED";
}

function normalizeLedgerItem(
  item: Record<string, unknown>,
  fallbackTenantId: string,
  fallbackPeriod: string,
): ExportLedgerRecord {
  return {
    settledAt: extractSettledAt(item),
    reservationId: strField(item.reservationId),
    tenantId: strField(item.tenantId, fallbackTenantId),
    period: strField(item.period, fallbackPeriod),
    outcome: strField(item.outcome, "COMPLETED"),
    costCategory: normalizeCostCategory(item.costCategory),
    requestedModel: strField(item.requestedModel),
    approvedModel: strField(item.approvedModel),
    inputTokens: numField(item.inputTokens),
    outputTokens: numField(item.outputTokens),
    cacheReadTokens: numField(item.cacheReadTokens),
    cacheWriteTokens: numField(item.cacheWriteTokens),
    reasoningTokens: numField(item.reasoningTokens),
    estMicroUsd: numField(item.estMicroUsd),
    actualMicroUsd: numField(item.actualMicroUsd),
    preventedMicroUsd: numField(item.preventedMicroUsd),
    settledAfterExpiry: item.settledAfterExpiry === true,
  };
}

function computeTotals(records: readonly ExportLedgerRecord[]): ExportLedgerTotals {
  let actualMicroUsd = 0;
  let ledgerPreventedMicroUsd = 0;
  let cogsMicroUsd = 0;
  let rndMicroUsd = 0;
  let evalMicroUsd = 0;
  let unclassifiedMicroUsd = 0;

  for (const rec of records) {
    ledgerPreventedMicroUsd += rec.preventedMicroUsd;
    if (rec.outcome !== "COMPLETED") continue;
    actualMicroUsd += rec.actualMicroUsd;
    switch (rec.costCategory) {
      case "COGS":
        cogsMicroUsd += rec.actualMicroUsd;
        break;
      case "R_AND_D":
        rndMicroUsd += rec.actualMicroUsd;
        break;
      case "EVAL":
        evalMicroUsd += rec.actualMicroUsd;
        break;
      case "UNCLASSIFIED":
        unclassifiedMicroUsd += rec.actualMicroUsd;
        break;
    }
  }

  return {
    actualMicroUsd,
    ledgerPreventedMicroUsd,
    cogsMicroUsd,
    rndMicroUsd,
    evalMicroUsd,
    unclassifiedMicroUsd,
  };
}

function reconciledAttributeFor(filter: ExportLedgerCategoryFilter | null): ReconciledCapAttribute {
  if (filter === null) return "spentMicroUsd";
  if (filter === "UNCLASSIFIED") return costBucketAttr(undefined);
  return costBucketAttr(filter);
}

export async function exportLedger(options: ExportLedgerOptions): Promise<ExportLedgerResult> {
  const tenantId = options.tenantId ?? options.tenant ?? "";
  if (!IDENTIFIER_PATTERN.test(tenantId)) {
    return { exitCode: 1, text: "VALIDATION_ERROR: invalid tenantId" };
  }
  const period = options.period ?? periodOf(new Date());
  if (!PERIOD_PATTERN.test(period)) {
    return { exitCode: 1, text: "VALIDATION_ERROR: invalid period" };
  }
  const format = parseFormat(options.format);
  if (!format.ok) {
    return { exitCode: 1, text: format.error };
  }
  const category = parseCategoryFilter(options.category);
  if (!category.ok) {
    return { exitCode: 1, text: category.error };
  }
  if (!options.port && (!options.table || options.table.trim().length === 0)) {
    return { exitCode: 1, text: "export-ledger requires --table" };
  }

  const region = options.region ?? process.env.AWS_REGION ?? "us-east-1";
  const port =
    options.port ??
    new DynamoLedgerQueryAdapter(
      options.doc ?? DynamoDBDocumentClient.from(new DynamoDBClient({ region })),
      options.table ?? "",
    );

  const rawItems: Record<string, unknown>[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await port.queryLedgerPage({
      tenantId,
      period,
      ...(exclusiveStartKey === undefined ? {} : { exclusiveStartKey }),
    });
    rawItems.push(...page.items);
    exclusiveStartKey = page.lastEvaluatedKey;
  } while (exclusiveStartKey !== undefined);

  const normalized = rawItems.map((item) => normalizeLedgerItem(item, tenantId, period));
  const records =
    category.value === null
      ? normalized
      : normalized.filter((rec) => rec.costCategory === category.value);
  const totals = computeTotals(records);

  const capItem = await port.getCapItem({ tenantId, period });
  const capFound = capItem !== undefined;
  const reconciledAgainst = reconciledAttributeFor(category.value);
  const ledgerSpentMicroUsd = totals.actualMicroUsd;
  const capSpentMicroUsd = capFound ? numField(capItem[reconciledAgainst]) : 0;
  const capPreventedMicroUsd = capFound ? numField(capItem.preventedMicroUsd) : 0;
  const deltaMicroUsd = capFound ? ledgerSpentMicroUsd - capSpentMicroUsd : ledgerSpentMicroUsd;
  const reconciled = capFound ? deltaMicroUsd === 0 : ledgerSpentMicroUsd === 0;

  const report: ExportLedgerReport = {
    tenantId,
    period,
    categoryFilter: category.value,
    recordCount: records.length,
    totals,
    reconciliation: {
      capFound,
      reconciledAgainst,
      capSpentMicroUsd,
      ledgerSpentMicroUsd,
      deltaMicroUsd,
      capPreventedMicroUsd,
      reconciled,
    },
    records,
  };

  const formatter =
    options.formatter ??
    (format.value === "json" ? new JsonLedgerFormatter() : new FormulaSafeCsvLedgerFormatter());

  return {
    exitCode: 0,
    text: formatter.format(report),
    report,
  };
}
