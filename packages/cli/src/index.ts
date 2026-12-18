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
    const command = parsed.positionals[0];
    if (parsed.values.help || !command) {
      io.stdout(USAGE);
      return command ? 0 : 1;
    }
    if (command === "init") {
      await init({
        dir: parsed.values.dir ?? ".",
        cursor: parsed.values.cursor ?? false,
        claude: Boolean(parsed.values.claude || parsed.values.mcp),
      });
      io.stdout("wrote meterhold.config.json and meterhold.auto.tfvars.json\n");
      return 0;
    }
    if (command === "dev") {
      const port = Number(parsed.values.port ?? "8787");
      const server = await startDevServer({ port });
      io.stdout(`meterhold dev listening on http://127.0.0.1:${server.port}\n`);
      await new Promise(() => undefined);
      return 0;
    }
    if (command === "demo") {
      const demo = await runDemo();
      io.stdout(`${demo.text}\n`);
      return 0;
    }
    if (command === "status") {
      if (!parsed.values.tenant) {
        io.stderr("status requires --tenant\n");
        return 1;
      }
      const result = await status({
        tenant: parsed.values.tenant,
        period: parsed.values.period,
        endpoint: parsed.values.endpoint,
        table: parsed.values.table,
        region: parsed.values.region,
        apiKey: resolveApiKey(parsed.values["api-key"]),
      });
      io.stdout(`${result.text}\n`);
      return result.exitCode;
    }
    if (command === "set-cap" || command === "freeze" || command === "unfreeze") {
      return govern(command, parsed.values, io);
    }
    if (command === "mcp") {
      await runMcp(io, {
        table: parsed.values.table,
        region: parsed.values.region ?? "us-east-1",
        allowWrite: parsed.values["allow-write"] ?? false,
      });
      return 0;
    }
    if (command === "audit" && (parsed.values.mcp || parsed.values.claude || parsed.values["allow-write"])) {
      io.stderr(USAGE);
      return 1;
    }
    if (command === "audit") {
      const result = await audit({ region: parsed.values.region ?? "us-east-1", json: parsed.values.json ?? false });
      io.stdout(`${result.text}\n`);
      return result.exitCode;
    }
    io.stderr(USAGE);
    return 1;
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
