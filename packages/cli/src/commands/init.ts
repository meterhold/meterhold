import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_RATE_CARD } from "@meterhold/core";

const CURSOR_RULE = `---
description: Hold every model call with MeterHold before it is sent
globs: "**/*.{ts,tsx,js,mjs}"
alwaysApply: false
---

Call a model only inside \`withCap\` from \`@meterhold/sdk\` or \`meterholdMiddleware\` from \`@meterhold/sdk/ai\`.

- Reserve before the provider call. Settle or cancel after it.
- Do not send prompts, completions, or provider keys to MeterHold.
- A loop or run-cap deny salvages once. Do not retry the salvage path.
- A missing rate-card id is \`400 UNKNOWN_MODEL\` unless \`estMicroUsd\` is set.
`;

const MCP_CONFIG = {
  mcpServers: {
    meterhold: {
      command: "npx",
      args: ["-y", "meterhold", "mcp"],
    },
  },
};

const ESLINT_SNIPPET = `// Paste into eslint.config.mjs. This file does not install a plugin.
export const meterholdProviderImportRule = {
  files: ["**/*.{ts,tsx,mjs,js}"],
  rules: {
    "no-restricted-imports": [
      "error",
      {
        paths: [
          "openai",
          "@anthropic-ai/sdk",
          "@aws-sdk/client-bedrock-runtime",
          "@google/generative-ai",
        ].map((name) => ({
          name,
          message: "Wrap the call with meterhold withCap or meterholdMiddleware.",
        })),
      },
    ],
  },
};
`;

export async function init(options: { dir: string; cursor?: boolean; claude?: boolean }): Promise<void> {
  await mkdir(options.dir, { recursive: true });
  const config = {
    defaultHardCapMicroUsd: 500_000_000,
    tenants: {},
    rateCard: DEFAULT_RATE_CARD,
  };
  const tfvars = {
    environment: "dev",
    default_hard_cap_usd: 500,
    ingress_type: "http_api",
    api_auth_mode: "AWS_IAM",
    alert_webhook_sns_arn: null,
    control_plane_event_bus_arn: null,
    shared_key_secret_arn: null,
  };
  await writeFile(path.join(options.dir, "meterhold.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
  await writeFile(path.join(options.dir, "meterhold.auto.tfvars.json"), `${JSON.stringify(tfvars, null, 2)}\n`, "utf8");
  if (options.cursor) {
    const rulesDir = path.join(options.dir, ".cursor", "rules");
    await mkdir(rulesDir, { recursive: true });
    await writeFile(path.join(rulesDir, "meterhold.mdc"), CURSOR_RULE, "utf8");
    await writeFile(path.join(options.dir, "meterhold.eslint.config.snippet.mjs"), ESLINT_SNIPPET, "utf8");
    await writeFile(path.join(options.dir, ".cursor", "mcp.json"), `${JSON.stringify(MCP_CONFIG, null, 2)}\n`, "utf8");
  }
  if (options.claude) {
    await writeFile(path.join(options.dir, ".mcp.json"), `${JSON.stringify(MCP_CONFIG, null, 2)}\n`, "utf8");
  }
}
