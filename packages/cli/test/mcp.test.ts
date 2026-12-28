import { describe, expect, it, vi } from "vitest";
import { handleMcpLine, handleMcpMessage, type McpOperator } from "../src/mcp.js";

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
    expect(JSON.stringify(initRes)).toContain('"version":"0.6.0"');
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

  it("advertises MCP 2024-11-05 inputSchema on every tool", async () => {
    const readOnlyRes = (await handleMcpMessage(
      { jsonrpc: "2.0", id: 10, method: "tools/list" },
      operator,
    )) as { result: { tools: Array<{ name: string; inputSchema?: { type?: string; properties?: Record<string, unknown> } }> } };
    expect(readOnlyRes.result.tools).toHaveLength(3);
    for (const tool of readOnlyRes.result.tools) {
      expect(tool.inputSchema?.type).toBe("object");
      expect(tool.inputSchema?.properties).toBeDefined();
    }

    const writeRes = (await handleMcpMessage(
      { jsonrpc: "2.0", id: 11, method: "tools/list" },
      operator,
      { allowWrite: true },
    )) as { result: { tools: Array<{ name: string; inputSchema?: { type?: string; properties?: Record<string, unknown> } }> } };
    expect(writeRes.result.tools).toHaveLength(5);
    for (const tool of writeRes.result.tools) {
      expect(tool.inputSchema?.type).toBe("object");
      expect(tool.inputSchema?.properties).toBeDefined();
    }
  });

  it("validates tenantId, hardCapMicroUsd, and strict state enum and handles malformed JSON lines with -32700", async () => {
    const setCapSpy = vi.fn(async (tenantId: string, hardCapMicroUsd: number) => ({ tenantId, hardCapMicroUsd }));
    const setStateSpy = vi.fn(async (tenantId: string, state: "ACTIVE" | "THROTTLED" | "FROZEN") => ({
      tenantId,
      state,
    }));
    const spyOperator: McpOperator = {
      ...operator,
      setCap: setCapSpy,
      setState: setStateSpy,
    };

    for (const badArgs of [
      { tenantId: "acme", hardCapMicroUsd: "unlimited" },
      { tenantId: "acme", hardCapMicroUsd: -5 },
      { tenantId: "../bad", hardCapMicroUsd: 100 },
    ]) {
      const res = (await handleMcpMessage(
        {
          jsonrpc: "2.0",
          id: 20,
          method: "tools/call",
          params: { name: "meterhold_set_tenant_cap", arguments: badArgs },
        },
        spyOperator,
        { allowWrite: true },
      )) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(res.result.isError).toBe(true);
      expect(JSON.parse(res.result.content[0]?.text ?? "{}")).toMatchObject({
        error: "VALIDATION_ERROR",
      });
    }
    expect(setCapSpy).not.toHaveBeenCalled();

    const badState = (await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "meterhold_set_tenant_state", arguments: { tenantId: "acme", state: "PAUSED" } },
      },
      spyOperator,
      { allowWrite: true },
    )) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(badState.result.isError).toBe(true);
    expect(JSON.parse(badState.result.content[0]?.text ?? "{}")).toMatchObject({
      error: "VALIDATION_ERROR",
    });
    expect(setStateSpy).not.toHaveBeenCalled();

    const parseError = await handleMcpLine("{not json", spyOperator);
    expect(parseError).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
  });

  it("accepts SHADOW in meterhold_set_tenant_state and strictly validates model, estMicroUsd, and token counts in meterhold_simulate_hold", async () => {
    const setStateSpy = vi.fn(async (tenantId: string, state: string) => ({ tenantId, state }));
    const simulateSpy = vi.fn(async (input: Record<string, unknown>) => ({ estMicroUsd: 42, ...input }));
    const spyOperator: McpOperator = {
      ...operator,
      setState: setStateSpy as McpOperator["setState"],
      simulateHold: simulateSpy,
    };

    const writeToolsRes = (await handleMcpMessage(
      { jsonrpc: "2.0", id: 30, method: "tools/list" },
      spyOperator,
      { allowWrite: true },
    )) as {
      result: {
        tools: Array<{
          name: string;
          inputSchema?: { properties?: { state?: { enum?: string[] } } };
        }>;
      };
    };
    const stateTool = writeToolsRes.result.tools.find((t) => t.name === "meterhold_set_tenant_state");
    expect(stateTool?.inputSchema?.properties?.state?.enum).toContain("SHADOW");

    const shadowCall = (await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: { name: "meterhold_set_tenant_state", arguments: { tenantId: "acme", state: "SHADOW" } },
      },
      spyOperator,
      { allowWrite: true },
    )) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(shadowCall.result.isError).toBe(false);
    expect(setStateSpy).toHaveBeenCalledWith("acme", "SHADOW");

    for (const invalidSimArgs of [
      {},
      { model: "" },
      { model: "../invalid model" },
      { model: 123 },
      { model: "gpt-5.2", estMicroUsd: -1 },
      { model: "gpt-5.2", estMicroUsd: 1.5 },
      { model: "gpt-5.2", estMicroUsd: "100" },
      { model: "gpt-5.2", inputTokens: -10 },
      { model: "gpt-5.2", outputTokens: 3.14 },
      { model: "gpt-5.2", cacheReadTokens: "50" },
      { model: "gpt-5.2", cacheWriteTokens: -1 },
      { model: "gpt-5.2", reasoningTokens: 100_000_001 },
    ]) {
      const res = (await handleMcpMessage(
        {
          jsonrpc: "2.0",
          id: 32,
          method: "tools/call",
          params: { name: "meterhold_simulate_hold", arguments: invalidSimArgs },
        },
        spyOperator,
      )) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(res.result.isError).toBe(true);
      expect(JSON.parse(res.result.content[0]?.text ?? "{}")).toMatchObject({
        error: "VALIDATION_ERROR",
      });
    }
    expect(simulateSpy).not.toHaveBeenCalled();

    const validSim = (await handleMcpMessage(
      {
        jsonrpc: "2.0",
        id: 33,
        method: "tools/call",
        params: {
          name: "meterhold_simulate_hold",
          arguments: { model: "gpt-5.2", inputTokens: 1000, outputTokens: 200 },
        },
      },
      spyOperator,
    )) as { result: { isError: boolean } };
    expect(validSim.result.isError).toBe(false);
    expect(simulateSpy).toHaveBeenCalledTimes(1);
  });
});