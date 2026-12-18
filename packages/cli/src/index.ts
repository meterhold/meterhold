#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { audit } from "./commands/audit.js";
import { handleMcpMessage, type McpOperator } from "./mcp.js";
import { runDemo } from "./commands/demo.js";
import { startDevServer } from "./commands/dev.js";
import { init } from "./commands/init.js";
import { dynamoOperator } from "./operator.js";
import { resolveApiKey, status } from "./commands/status.js";

export const PACKAGE_NAME = "meterhold";

export const USAGE = `meterhold <command>

Commands:
  init [--dir .] [--cursor] [--claude]
  dev [--port 8787]
  demo
  status --tenant <id> [--period YYYY-MM] [--endpoint <url> | --table <name>] [--api-key <key>]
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
        region: { type: "string", default: "us-east-1" },
        json: { type: "boolean", default: false },
        tenant: { type: "string" },
        period: { type: "string" },
        endpoint: { type: "string" },
        table: { type: "string" },
        usd: { type: "string" },
        state: { type: "string" },
        "api-key": { type: "string" },
        help: { type: "boolean", default: false },
      },
    });
    return dispatch(parsed.positionals[0], parsed.values, io);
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
  command: string | undefined,
  values: {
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
  },
  io: Io,
): Promise<number> {
  if (values.help || !command) {
    io.stdout(USAGE);
    return command ? 0 : 1;
  }
  if (command === "init") return writeInit(values, io);
  if (command === "dev") return runDev(values, io);
  if (command === "demo") return runDemoCommand(io);
  if (command === "status") return runStatus(values, io);
  if (command === "set-cap" || command === "freeze" || command === "unfreeze") return govern(command, values, io);
  if (command === "mcp") {
    await runMcp(io, {
      table: values.table,
      region: values.region ?? "us-east-1",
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

async function runDev(values: { port?: string }, io: Io): Promise<number> {
  const port = Number(values.port ?? "8787");
  const server = await startDevServer({ port });
  io.stdout(`meterhold dev listening on http://127.0.0.1:${server.port}\n`);
  await new Promise(() => undefined);
  return 0;
}

async function runDemoCommand(io: Io): Promise<number> {
  const demo = await runDemo();
  io.stdout(`${demo.text}\n`);
  return 0;
}

async function runStatus(
  values: { tenant?: string; period?: string; endpoint?: string; table?: string; region?: string; "api-key"?: string },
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
  });
  io.stdout(`${result.text}\n`);
  return result.exitCode;
}

async function runAudit(values: { region?: string; json?: boolean; mcp?: boolean; claude?: boolean; "allow-write"?: boolean }, io: Io): Promise<number> {
  if (values.mcp || values.claude || values["allow-write"]) {
    io.stderr(USAGE);
    return 1;
  }
  const result = await audit({ region: values.region ?? "us-east-1", json: values.json ?? false });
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
    region: values.region ?? "us-east-1",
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
    const response = await handleMcpMessage(JSON.parse(line) as unknown, operator, { allowWrite: options.allowWrite });
    io.stdout(`${JSON.stringify(response)}\n`);
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  process.exitCode = await main(process.argv.slice(2));
}
