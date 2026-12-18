import { mkdtemp, readFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { RateCardSchema } from "@meterhold/core";
import { describe, expect, it } from "vitest";
import { init } from "../src/commands/init.js";
import { main } from "../src/index.js";

describe("meterhold init", () => {
  it("writes a schema-valid config and tfvars", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-init-"));
    await init({ dir });
    const config = JSON.parse(await readFile(path.join(dir, "meterhold.config.json"), "utf8")) as {
      defaultHardCapMicroUsd: number;
      tenants: Record<string, unknown>;
      rateCard: unknown;
    };
    expect(config.defaultHardCapMicroUsd).toBe(500_000_000);
    expect(config.tenants).toEqual({});
    expect(RateCardSchema.safeParse(config.rateCard).success).toBe(true);
    const tfvars = JSON.parse(await readFile(path.join(dir, "meterhold.auto.tfvars.json"), "utf8")) as {
      environment: string;
      default_hard_cap_usd: number;
      ingress_type: string;
      control_plane_event_bus_arn: string | null;
      shared_key_secret_arn: string | null;
    };
    expect(tfvars.environment).toBe("dev");
    expect(tfvars.default_hard_cap_usd).toBe(500);
    expect(tfvars.ingress_type).toBe("http_api");
    expect(tfvars.control_plane_event_bus_arn).toBeNull();
    expect(tfvars.shared_key_secret_arn).toBeNull();
    await expect(access(path.join(dir, ".cursor", "rules", "meterhold.mdc"))).rejects.toThrow();
  });

  it("writes a Cursor rule and an ESLint snippet when --cursor is set", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-init-"));
    let stdout = "";
    const code = await main(["init", "--dir", dir, "--cursor"], {
      stdout: (text) => {
        stdout += text;
      },
      stderr: () => undefined,
    });
    expect(code).toBe(0);
    expect(stdout).toContain("meterhold.config.json");
    const rule = await readFile(path.join(dir, ".cursor", "rules", "meterhold.mdc"), "utf8");
    const snippet = await readFile(path.join(dir, "meterhold.eslint.config.snippet.mjs"), "utf8");
    expect(rule).toContain("withCap");
    expect(rule).toContain("meterholdMiddleware");
    expect(snippet).toContain("no-restricted-imports");
    expect(snippet).toContain("@aws-sdk/client-bedrock-runtime");
    const mcp = JSON.parse(await readFile(path.join(dir, ".cursor", "mcp.json"), "utf8")) as {
      mcpServers: { meterhold: { command: string; args: string[] } };
    };
    expect(mcp.mcpServers.meterhold.args).toEqual(["-y", "meterhold", "mcp"]);
    expect(mcp.mcpServers.meterhold.args.join(" ")).not.toContain("--allow-write");
    await expect(access(path.join(dir, ".mcp.json"))).rejects.toThrow();
    expect(snippet).not.toContain("eslint-plugin");
  });

  it("writes a workspace-root MCP file for Claude when --mcp is set", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-init-"));
    const code = await main(["init", "--dir", dir, "--mcp"], {
      stdout: () => undefined,
      stderr: () => undefined,
    });
    expect(code).toBe(0);
    await expect(access(path.join(dir, ".mcp.json"))).resolves.toBeUndefined();
  });

  it("writes a workspace-root MCP file for Claude when --claude is set", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "meterhold-init-"));
    await init({ dir, claude: true });
    const mcp = JSON.parse(await readFile(path.join(dir, ".mcp.json"), "utf8")) as {
      mcpServers: { meterhold: { args: string[] } };
    };
    expect(mcp.mcpServers.meterhold.args).toEqual(["-y", "meterhold", "mcp"]);
    await expect(access(path.join(dir, ".cursor", "mcp.json"))).rejects.toThrow();
  });
});
