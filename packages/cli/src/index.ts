#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { audit } from "./commands/audit.js";
import { handleMcpLine, type McpOperator } from "./mcp.js";
import { runDemo } from "./commands/demo.js";
import { startDevServer, type DevServerOptions } from "./commands/dev.js";
import { init } from "./commands/init.js";
import { replay, type ReplayOptions, type ReplayReport, type ReplayResult } from "./commands/replay.js";
import { dynamoOperator } from "./operator.js";
import { resolveApiKey, status } from "./commands/status.js";

export { replay };
export type { ReplayOptions, ReplayReport, ReplayResult };

export const PACKAGE_NAME = "meterhold";

export const USAGE = `meterhold <command>

Commands:
  init [--dir .] [--cursor] [--claude]
  dev [--port 8787] [--trust-baggage] [--auto-throttle-on-soft-warn]
  demo
  replay <file> [--unit-revenue-usd <n>] [--seat-usd <n>] [--revenue-map <csv>] [--cap-usd <n>] [--fallback <model>] [--soft-warn-pct <n>] [--json]
  status --tenant <id> [--period YYYY-MM] [--endpoint <url> | --table <name>] [--api-key <key>] [--sigv4] [--region <region>]
  set-cap --tenant <id> --usd <number> [--state ACTIVE|THROTTLED|FROZEN] [--period YYYY-MM] --table <name>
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
  "api-key"?: string;
  sigv4?: boolean;
  "trust-baggage"?: boolean;
  "auto-throttle-on-soft-warn"?: boolean;
  "unit-revenue-usd"?: string;
  "seat-usd"?: string;
  "revenue-map"?: string;
  "cap-usd"?: string;
  fallback?: string;
  "soft-warn-pct"?: string;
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
        "api-key": { type: "string" },
        sigv4: { type: "boolean", default: false },
        "trust-baggage": { type: "boolean", default: false },
        "auto-throttle-on-soft-warn": { type: "boolean", default: false },
        "unit-revenue-usd": { type: "string" },
        "seat-usd": { type: "string" },
        "revenue-map": { type: "string" },
        "cap-usd": { type: "string" },
        fallback: { type: "string" },
        "soft-warn-pct": { type: "string" },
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
  const caps = new Map<string, { hardCapMicroUsd: number; state: "ACTIVE" | "THROTTLED" | "FROZEN" }>();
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
  if (command === "replay") return runReplay(positionals[1], values, io);
  if (command === "status") return runStatus(values, io);
  if (command === "set-cap" || command === "freeze" || command === "unfreeze") return govern(command, values, io);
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

export function buildDevOptions(values: {
  port?: string;
  "trust-baggage"?: boolean;
  "auto-throttle-on-soft-warn"?: boolean;
}): DevServerOptions {
  return {
    port: Number(values.port ?? "8787"),
    trustBaggageHeaders: values["trust-baggage"] ?? false,
    ...(values["auto-throttle-on-soft-warn"] ? { autoThrottleOnSoftWarn: true } : {}),
  };
}

async function runDev(
  values: { port?: string; "trust-baggage"?: boolean; "auto-throttle-on-soft-warn"?: boolean },
  io: Io,
): Promise<number> {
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

async function runReplay(file: string | undefined, values: ParsedCliValues, io: Io): Promise<number> {
  if (!file) {
    io.stderr("replay requires a log file path\n");
    return 1;
  }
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
    file,
    ...(unitRev.value === undefined ? {} : { unitRevenueUsd: unitRev.value }),
    ...(seatRev.value === undefined ? {} : { seatUsd: seatRev.value }),
    ...(values["revenue-map"] === undefined ? {} : { revenueMapPath: values["revenue-map"] }),
    ...(cap.value === undefined ? {} : { capUsd: cap.value }),
    ...(values.fallback === undefined ? {} : { fallbackModel: values.fallback }),
    ...(softWarn.value === undefined ? {} : { softWarnPct: softWarn.value }),
    json: values.json ?? false,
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

async function govern(
  command: "set-cap" | "freeze" | "unfreeze",
  values: { tenant?: string; table?: string; region?: string; usd?: string; state?: string; period?: string },
  io: Io,
): Promise<number> {
  if (!values.tenant || !values.table) {
    io.stderr(`${command} requires --tenant and --table\n`);
    return 1;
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
  const usd = Number(values.usd);
  if (!Number.isFinite(usd) || usd < 0) {
    io.stderr("set-cap requires --usd\n");
    return 1;
  }
  const capped = await operator.setCap(values.tenant, Math.round(usd * 1_000_000));
  if (values.state === "THROTTLED" || values.state === "FROZEN" || values.state === "ACTIVE") {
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
