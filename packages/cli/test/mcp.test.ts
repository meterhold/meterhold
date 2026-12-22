import { describe, expect, it } from "vitest";
import { handleMcpMessage, type McpOperator } from "../src/mcp.js";

const operator: McpOperator = {
  async status(tenantId) {
    return { tenantId, preventedMicroUsd: 12 };
  },
  async setCap(tenantId, hardCapMicroUsd) {
    return { tenantId, hardCapMicroUsd };
  },
  async setState(tenantId, state) {
    return { tenantId, state };
  },
  async recentReceipts(tenantId) {
    return { tenantId, receipts: [] };
  },
  async simulateHold() {
    return { estMicroUsd: 10 };
  },
};

describe("meterhold mcp", () => {
  it("lists tools and returns a tenant status", async () => {
    const initRes = await handleMcpMessage({ jsonrpc: "2.0", id: 0, method: "initialize" }, operator);
    expect(JSON.stringify(initRes)).toContain('"version":"0.5.0"');
    const listed = await handleMcpMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" }, operator);
    expect(JSON.stringify(listed)).toContain("meterhold_tenant_status");
    const called = await handleMcpMessage(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "meterhold_tenant_status", arguments: { tenantId: "acme" } } },
      operator,
    );
    expect(JSON.stringify(called)).toContain("preventedMicroUsd");
    const listedText = JSON.stringify(listed);
    expect(listedText).not.toContain("meterhold_set_tenant_cap");
    const denied = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "meterhold_set_tenant_state", arguments: { tenantId: "acme", state: "ACTIVE" } } },
      operator,
    );
    expect(JSON.stringify(denied)).toContain("WRITE_DISABLED_PASS_ALLOW_WRITE");
  });
});