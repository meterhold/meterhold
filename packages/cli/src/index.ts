#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { IDENTIFIER_PATTERN, PERIOD_PATTERN, type EnforcementMode, type TenantStatus } from "@meterhold/core";
import { audit } from "./commands/audit.js";
import { handleMcpLine, type McpOperator } from "./mcp.js";
import { runDemo } from "./commands/demo.js";
import { startDevServer, type DevServer, type DevServerOptions } from "./commands/dev.js";
import {
  DynamoLedgerQueryAdapter,
  FormulaSafeCsvLedgerFormatter,
  JsonLedgerFormatter,
  exportLedger,
  type ExportLedgerCategoryFilter,
  type ExportLedgerFormat,
  type ExportLedgerOptions,
  type ExportLedgerReconciliation,
  type ExportLedgerRecord,
  type ExportLedgerReport,
  type ExportLedgerResult,
  type ExportLedgerTotals,
  type LedgerOutputFormatter,
  type LedgerQueryPort,
  type ReconciledCapAttribute,
} from "./commands/export-ledger.js";
import { init } from "./commands/init.js";
import {
  AnthropicUsageParser,
  CsvRecordSource,
  GenericSpendLogParser,
  HtmlReplayRenderer,
  JsonArrayRecordSource,
  JsonReplayRenderer,
  JsonlRecordSource,
  LangfuseObservationParser,
  LogRecordNormalizerChain,
  MarkdownReplayRenderer,
  OpenAiUsageParser,
  SampleRecordSource,
  TextReplayRenderer,
  buildSampleReplayRecords,
  escapeHtml,
  normalizeModelId,
  parseUtcTimestamp,
  renderReplayHtml,
  renderReplayMarkdown,
  replay,
  type LogFormatParser,
  type NormalizedRecord,
  type ReplayOptions,
  type ReplayRecordSource,
  type ReplayReport,
  type ReplayReportRenderer,
  type ReplayResult,
  type ReplaySourceOutcome,
} from "./commands/replay.js";
import { dynamoOperator } from "./operator.js";
import { resolveApiKey, status } from "./commands/status.js";

export {
  AnthropicUsageParser,
  CsvRecordSource,
  DynamoLedgerQueryAdapter,
  FormulaSafeCsvLedgerFormatter,
  GenericSpendLogParser,
  HtmlReplayRenderer,
  JsonArrayRecordSource,
  JsonLedgerFormatter,
  JsonReplayRenderer,
  JsonlRecordSource,
  LangfuseObservationParser,
  LogRecordNormalizerChain,
  MarkdownReplayRenderer,
  OpenAiUsageParser,
  SampleRecordSource,
  TextReplayRenderer,
  buildSampleReplayRecords,
  escapeHtml,
  exportLedger,
  normalizeModelId,
  parseUtcTimestamp,
  renderReplayHtml,
  renderReplayMarkdown,
  replay,
  startDevServer,
};
export type {
  DevServer,
  DevServerOptions,
  ExportLedgerCategoryFilter,
  ExportLedgerFormat,
  ExportLedgerOptions,
  ExportLedgerReconciliation,
  ExportLedgerRecord,
  ExportLedgerReport,
  ExportLedgerResult,
  ExportLedgerTotals,
  LedgerOutputFormatter,
  LedgerQueryPort,
  LogFormatParser,
  NormalizedRecord,
  ReconciledCapAttribute,
  ReplayOptions,
  ReplayRecordSource,
  ReplayReport,
  ReplayReportRenderer,
  ReplayResult,
  ReplaySourceOutcome,
};

export const PACKAGE_NAME = "meterhold";

export const USAGE = `meterhold <command>

Commands:
  init [--dir .] [--cursor] [--claude]
  dev [--port 8787] [--trust-baggage] [--auto-throttle-on-soft-warn] [--enforcement-mode enforce|shadow]
  demo
  replay [<file> | --sample] [--html <path>] [--markdown] [--json] [--unit-revenue-usd <n>] [--seat-usd <n>] [--revenue-map <csv>] [--cap-usd <n>] [--fallback <model>] [--soft-warn-pct <n>]
  status --tenant <id> [--period YYYY-MM] [--endpoint <url> | --table <name>] [--api-key <key>] [--sigv4] [--region <region>]
  export-ledger --tenant <id> [--period YYYY-MM] --table <name> [--region <region>] [--format csv|json] [--category COGS|R_AND_D|EVAL|UNCLASSIFIED]
  set-cap --tenant <id> --usd <number> [--state ACTIVE|THROTTLED|FROZEN|SHADOW] [--period YYYY-MM] --table <name> [--region <region>]
  set-state --tenant <id> --state ACTIVE|THROTTLED|FROZEN|SHADOW [--period YYYY-MM] --table <name> [--region <region>]
  freeze --tenant <id> --table <name>
  unfreeze --tenant <id> --table <name>
  audit [--region us-east-1] [--json]
  mcp [--table <name>] [--region <region>] [--allow-write]

AWS FinOps audit only.
`;

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const defaultIo: Io = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

interface ParsedCliValues {
  help?: boolean;
  dir?: string;
  cursor?: boolean;
  claude?: boolean;
  mcp?: boolean;
  "allow-write"?: boolean;
  port?: string;
  region?: string;
  json?: boolean;
  tenant?: string;
  period?: string;
  endpoint?: string;
  table?: string;
  usd?: string;
  state?: string;
  format?: string;
  category?: string;
  "api-key"?: string;
  sigv4?: boolean;
  "trust-baggage"?: boolean;
  "auto-throttle-on-soft-warn"?: boolean;
  "enforcement-mode"?: string;
  "unit-revenue-usd"?: string;
  "seat-usd"?: string;
  "revenue-map"?: string;
  "cap-usd"?: string;
  fallback?: string;
  "soft-warn-pct"?: string;
  sample?: boolean;
  markdown?: boolean;
  html?: string;
}

function resolveRegion(region: string | undefined): string {
  return region ?? process.env.AWS_REGION ?? "us-east-1";
}

export async function main(argv: string[], io: Io = defaultIo): Promise<number> {
  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        dir: { type: "string", default: "." },
        cursor: { type: "boolean", default: false },
        claude: { type: "boolean", default: false },
        mcp: { type: "boolean", default: false },
        "allow-write": { type: "boolean", default: false },
        port: { type: "string" },
        region: { type: "string" },
        json: { type: "boolean", default: false },
        tenant: { type: "string" },
        period: { type: "string" },
        endpoint: { type: "string" },
        table: { type: "string" },
        usd: { type: "string" },
        state: { type: "string" },
        format: { type: "string" },
        category: { type: "string" },
        "api-key": { type: "string" },
        sigv4: { type: "boolean", default: false },
        "trust-baggage": { type: "boolean", default: false },
        "auto-throttle-on-soft-warn": { type: "boolean", default: false },
        "enforcement-mode": { type: "string" },
        "unit-revenue-usd": { type: "string" },
        "seat-usd": { type: "string" },
        "revenue-map": { type: "string" },
        "cap-usd": { type: "string" },
        fallback: { type: "string" },
        "soft-warn-pct": { type: "string" },
        sample: { type: "boolean", default: false },
        markdown: { type: "boolean", default: false },
        html: { type: "string" },
        help: { type: "boolean", default: false },
      },
    });
    return dispatch(parsed.positionals, parsed.values, io);
  } catch (error) {
    const message = error instanceof Error ? error.message : "invalid arguments";
    io.stderr(`${message}\n${USAGE}`);
    return 1;
  }
}

function memoryOperator(): McpOperator {
  const caps = new Map<string, { hardCapMicroUsd: number; state: TenantStatus }>();
  return {
    async status(tenantId) {
      const cap = caps.get(tenantId);
      return {
        tenantId,
        hardCapMicroUsd: cap?.hardCapMicroUsd ?? 0,
        state: cap?.state ?? "ACTIVE",
        preventedMicroUsd: 0,
      };
    },
    async setCap(tenantId, hardCapMicroUsd) {
      const current = caps.get(tenantId);
      caps.set(tenantId, { hardCapMicroUsd, state: current?.state ?? "ACTIVE" });
      return { tenantId, hardCapMicroUsd };
    },
    async setState(tenantId, state) {
      const current = caps.get(tenantId);
      caps.set(tenantId, { hardCapMicroUsd: current?.hardCapMicroUsd ?? 0, state });
      return { tenantId, state };
    },
    async recentReceipts(tenantId) {
      return { tenantId, receipts: [] };
    },
    async simulateHold(input) {
      return { estMicroUsd: typeof input.estMicroUsd === "number" ? input.estMicroUsd : 0 };
    },
  };
}

async function dispatch(
  positionals: string[],
  values: ParsedCliValues,
  io: Io,
): Promise<number> {
  const command = positionals[0];
  if (values.help || !command) {
    io.stdout(USAGE);
    return command ? 0 : 1;
  }
  if (command === "init") return writeInit(values, io);
  if (command === "dev") return runDev(values, io);
  if (command === "demo") return runDemoCommand(io);
  if (command === "replay") return runReplay(positionals.slice(1), values, io);
  if (command === "status") return runStatus(values, io);
  if (command === "export-ledger") return runExportLedger(values, io);
  if (
    command === "set-cap" ||
    command === "set-state" ||
    command === "freeze" ||
    command === "unfreeze"
  ) {
    return govern(command, values, io);
  }
  if (command === "mcp") {
    await runMcp(io, {
      table: values.table,
      region: resolveRegion(values.region),
      allowWrite: values["allow-write"] ?? false,
    });
    return 0;
  }
  if (command === "audit") return runAudit(values, io);
  io.stderr(USAGE);
  return 1;
}

async function writeInit(values: { dir?: string; cursor?: boolean; claude?: boolean; mcp?: boolean }, io: Io): Promise<number> {
  await init({
    dir: values.dir ?? ".",
    cursor: values.cursor ?? false,
    claude: Boolean(values.claude || values.mcp),
  });
  io.stdout("wrote meterhold.config.json and meterhold.auto.tfvars.json\n");
  return 0;
}

function parseEnforcementModeFlag(
  raw: string | undefined,
): { ok: true; value?: EnforcementMode } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (raw === "enforce" || raw === "shadow") return { ok: true, value: raw };
  return { ok: false, error: 'Invalid --enforcement-mode: expected "enforce" or "shadow"\n' };
}

export function buildDevOptions(values: {
  port?: string;
  "trust-baggage"?: boolean;
  "auto-throttle-on-soft-warn"?: boolean;
  "enforcement-mode"?: string;
}): DevServerOptions {
  const mode = parseEnforcementModeFlag(values["enforcement-mode"]);
  if (!mode.ok) {
    throw new Error(mode.error.trim());
  }
  return {
    port: Number(values.port ?? "8787"),
    trustBaggageHeaders: values["trust-baggage"] ?? false,
    ...(values["auto-throttle-on-soft-warn"] ? { autoThrottleOnSoftWarn: true } : {}),
    ...(mode.value !== undefined ? { enforcementMode: mode.value } : {}),
  };
}

async function runDev(
  values: {
    port?: string;
    "trust-baggage"?: boolean;
    "auto-throttle-on-soft-warn"?: boolean;
    "enforcement-mode"?: string;
  },
  io: Io,
): Promise<number> {
  const mode = parseEnforcementModeFlag(values["enforcement-mode"]);
  if (!mode.ok) {
    io.stderr(mode.error);
    return 1;
  }
  const server = await startDevServer(buildDevOptions(values));
  io.stdout(`meterhold dev listening on http://127.0.0.1:${server.port}\n`);
  await new Promise(() => undefined);
  return 0;
}

async function runDemoCommand(io: Io): Promise<number> {
  const demo = await runDemo();
  io.stdout(`${demo.text}\n`);
  return 0;
}

function parseNumericFlag(raw: string | undefined, flagName: string): { ok: true; value?: number } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (raw.trim().length === 0) return { ok: false, error: `Invalid ${flagName}: expected a number\n` };
  const num = Number(raw);
  if (!Number.isFinite(num)) return { ok: false, error: `Invalid ${flagName}: expected a finite number\n` };
  return { ok: true, value: num };
}

async function runReplay(
  replayPositionals: string[],
  values: ParsedCliValues,
  io: Io,
): Promise<number> {
  if (replayPositionals.length > 1) {
    io.stderr("replay accepts at most one <file> positional argument\n");
    return 1;
  }
  const file = replayPositionals[0];
  const unitRev = parseNumericFlag(values["unit-revenue-usd"], "--unit-revenue-usd");
  if (!unitRev.ok) {
    io.stderr(unitRev.error);
    return 1;
  }
  const seatRev = parseNumericFlag(values["seat-usd"], "--seat-usd");
  if (!seatRev.ok) {
    io.stderr(seatRev.error);
    return 1;
  }
  const cap = parseNumericFlag(values["cap-usd"], "--cap-usd");
  if (!cap.ok) {
    io.stderr(cap.error);
    return 1;
  }
  const softWarn = parseNumericFlag(values["soft-warn-pct"], "--soft-warn-pct");
  if (!softWarn.ok) {
    io.stderr(softWarn.error);
    return 1;
  }

  const result = await replay({
    ...(file === undefined ? {} : { file }),
    sample: values.sample ?? false,
    ...(unitRev.value === undefined ? {} : { unitRevenueUsd: unitRev.value }),
    ...(seatRev.value === undefined ? {} : { seatUsd: seatRev.value }),
    ...(values["revenue-map"] === undefined ? {} : { revenueMapPath: values["revenue-map"] }),
    ...(cap.value === undefined ? {} : { capUsd: cap.value }),
    ...(values.fallback === undefined ? {} : { fallbackModel: values.fallback }),
    ...(softWarn.value === undefined ? {} : { softWarnPct: softWarn.value }),
    json: values.json ?? false,
    markdown: values.markdown ?? false,
    ...(values.html === undefined ? {} : { htmlPath: values.html }),
  });

  if (result.exitCode !== 0) {
    io.stderr(result.text.endsWith("\n") ? result.text : `${result.text}\n`);
    return result.exitCode;
  }
  io.stdout(result.text.endsWith("\n") ? result.text : `${result.text}\n`);
  return 0;
}

async function runStatus(
  values: {
    tenant?: string;
    period?: string;
    endpoint?: string;
    table?: string;
    region?: string;
    "api-key"?: string;
    sigv4?: boolean;
  },
  io: Io,
): Promise<number> {
  if (!values.tenant) {
    io.stderr("status requires --tenant\n");
    return 1;
  }
  const result = await status({
    tenant: values.tenant,
    period: values.period,
    endpoint: values.endpoint,
    table: values.table,
    region: values.region,
    apiKey: resolveApiKey(values["api-key"]),
    sigv4: values.sigv4 ?? false,
  });
  io.stdout(`${result.text}\n`);
  return result.exitCode;
}

async function runAudit(values: { region?: string; json?: boolean; mcp?: boolean; claude?: boolean; "allow-write"?: boolean }, io: Io): Promise<number> {
  if (values.mcp || values.claude || values["allow-write"]) {
    io.stderr(USAGE);
    return 1;
  }
  const result = await audit({ region: resolveRegion(values.region), json: values.json ?? false });
  io.stdout(`${result.text}\n`);
  return result.exitCode;
}

async function runExportLedger(
  values: {
    tenant?: string;
    period?: string;
    table?: string;
    region?: string;
    format?: string;
    category?: string;
    json?: boolean;
  },
  io: Io,
): Promise<number> {
  if (!values.tenant || !values.table) {
    io.stderr("export-ledger requires --tenant and --table\n");
    return 1;
  }
  const format = values.format ?? (values.json ? "json" : undefined);
  const result = await exportLedger({
    tenant: values.tenant,
    ...(values.period === undefined ? {} : { period: values.period }),
    table: values.table,
    region: resolveRegion(values.region),
    ...(format === undefined ? {} : { format }),
    ...(values.category === undefined ? {} : { category: values.category }),
  });
  if (result.exitCode !== 0) {
    io.stderr(result.text.endsWith("\n") ? result.text : `${result.text}\n`);
    return result.exitCode;
  }
  io.stdout(result.text.endsWith("\n") ? result.text : `${result.text}\n`);
  return 0;
}

function isValidTenantStatus(value: string | undefined): value is TenantStatus {
  return value === "ACTIVE" || value === "THROTTLED" || value === "FROZEN" || value === "SHADOW";
}

async function govern(
  command: "set-cap" | "set-state" | "freeze" | "unfreeze",
  values: { tenant?: string; table?: string; region?: string; usd?: string; state?: string; period?: string },
  io: Io,
): Promise<number> {
  if (!values.tenant || !values.table) {
    io.stderr(`${command} requires --tenant and --table\n`);
    return 1;
  }
  if (!IDENTIFIER_PATTERN.test(values.tenant)) {
    io.stderr("VALIDATION_ERROR: invalid --tenant\n");
    return 1;
  }
  if (values.period !== undefined && !PERIOD_PATTERN.test(values.period)) {
    io.stderr("VALIDATION_ERROR: invalid --period\n");
    return 1;
  }
  if (command === "set-state" && !isValidTenantStatus(values.state)) {
    io.stderr("set-state requires --state ACTIVE|THROTTLED|FROZEN|SHADOW\n");
    return 1;
  }
  let usd = 0;
  if (command === "set-cap") {
    usd = Number(values.usd);
    if (values.usd === undefined || values.usd.trim().length === 0 || !Number.isFinite(usd) || usd < 0) {
      io.stderr("set-cap requires --usd\n");
      return 1;
    }
    if (values.state !== undefined && !isValidTenantStatus(values.state)) {
      io.stderr("Invalid --state: expected ACTIVE, THROTTLED, FROZEN, or SHADOW\n");
      return 1;
    }
  }
  const operator = dynamoOperator({
    table: values.table,
    region: resolveRegion(values.region),
    ...(values.period ? { period: values.period } : {}),
  });
  if (command === "freeze" || command === "unfreeze") {
    const result = await operator.setState(values.tenant, command === "freeze" ? "FROZEN" : "ACTIVE");
    io.stdout(`${JSON.stringify(result)}\n`);
    return 0;
  }
  if (command === "set-state") {
    if (!isValidTenantStatus(values.state)) return 1;
    const result = await operator.setState(values.tenant, values.state);
    io.stdout(`${JSON.stringify(result)}\n`);
    return 0;
  }
  const capped = await operator.setCap(values.tenant, Math.round(usd * 1_000_000));
  if (isValidTenantStatus(values.state)) {
    await operator.setState(values.tenant, values.state);
  }
  io.stdout(`${JSON.stringify(capped)}\n`);
  return 0;
}

async function runMcp(io: Io, options: { table?: string; region: string; allowWrite: boolean }): Promise<void> {
  const operator = options.table ? dynamoOperator({ table: options.table, region: options.region }) : memoryOperator();
  const { createInterface } = await import("node:readline");
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    if (line.trim().length === 0) continue;
    const response = await handleMcpLine(line, operator, { allowWrite: options.allowWrite });
    io.stdout(`${JSON.stringify(response)}\n`);
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  process.exitCode = await main(process.argv.slice(2));
}
