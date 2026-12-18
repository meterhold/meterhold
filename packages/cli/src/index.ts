#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { audit } from "./commands/audit.js";
import { runDemo } from "./commands/demo.js";
import { startDevServer } from "./commands/dev.js";
import { init } from "./commands/init.js";
import { resolveApiKey, status } from "./commands/status.js";

export const PACKAGE_NAME = "meterhold";

export const USAGE = `meterhold <command>

Commands:
  init [--dir .] [--cursor]
  dev [--port 8787]
  demo
  status --tenant <id> [--period YYYY-MM] [--endpoint <url> | --table <name>] [--api-key <key>]
  audit [--region us-east-1] [--json]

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
        port: { type: "string" },
        region: { type: "string", default: "us-east-1" },
        json: { type: "boolean", default: false },
        tenant: { type: "string" },
        period: { type: "string" },
        endpoint: { type: "string" },
        table: { type: "string" },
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
      await init({ dir: parsed.values.dir ?? ".", cursor: parsed.values.cursor ?? false });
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

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(path.resolve(entry)).href) {
  process.exitCode = await main(process.argv.slice(2));
}
