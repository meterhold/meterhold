export interface McpOperator {
  status(tenantId: string): Promise<Record<string, unknown>>;
  setCap(tenantId: string, hardCapMicroUsd: number): Promise<Record<string, unknown>>;
  setState(tenantId: string, state: "ACTIVE" | "THROTTLED" | "FROZEN"): Promise<Record<string, unknown>>;
  recentReceipts(tenantId: string): Promise<Record<string, unknown>>;
  simulateHold(input: Record<string, unknown>): Promise<Record<string, unknown>>;
}

const READ_TOOLS = [
  { name: "meterhold_tenant_status", description: "Monthly spend, holds, headroom, and preventedMicroUsd." },
  { name: "meterhold_recent_receipts", description: "Recent settlement receipts for a tenant." },
  { name: "meterhold_simulate_hold", description: "Dry-run a hold estimate." },
];

const WRITE_TOOLS = [
  { name: "meterhold_set_tenant_cap", description: "Set a tenant hard cap in micro-USD." },
  { name: "meterhold_set_tenant_state", description: "Set ACTIVE, THROTTLED, or FROZEN." },
];

const WRITE_NAMES = new Set(WRITE_TOOLS.map((tool) => tool.name));

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function tenantState(value: unknown): "ACTIVE" | "THROTTLED" | "FROZEN" {
  if (value === "FROZEN" || value === "THROTTLED") return value;
  return "ACTIVE";
}

async function callTool(name: string, args: Record<string, unknown>, operator: McpOperator, allowWrite: boolean): Promise<Record<string, unknown>> {
  if (WRITE_NAMES.has(name) && !allowWrite) {
    return { error: "WRITE_DISABLED_PASS_ALLOW_WRITE", message: "Pass --allow-write to change a cap or tenant state." };
  }
  const tenantId = typeof args.tenantId === "string" ? args.tenantId : "";
  if (name === "meterhold_tenant_status") return operator.status(tenantId);
  if (name === "meterhold_recent_receipts") return operator.recentReceipts(tenantId);
  if (name === "meterhold_simulate_hold") return operator.simulateHold(args);
  if (name === "meterhold_set_tenant_cap") return operator.setCap(tenantId, Number(args.hardCapMicroUsd ?? 0));
  if (name === "meterhold_set_tenant_state") return operator.setState(tenantId, tenantState(args.state));
  return { error: "UNKNOWN_TOOL" };
}

export async function handleMcpMessage(
  raw: unknown,
  operator: McpOperator,
  options: { allowWrite?: boolean } = {},
): Promise<unknown> {
  const message = asRecord(raw);
  const id = message.id ?? null;
  const method = typeof message.method === "string" ? message.method : "";
  const allowWrite = options.allowWrite === true;
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        serverInfo: { name: "meterhold", version: "0.5.0" },
        capabilities: { tools: {} },
      },
    };
  }
  if (method === "tools/list") {
    const tools = allowWrite ? [...READ_TOOLS, ...WRITE_TOOLS] : READ_TOOLS;
    return { jsonrpc: "2.0", id, result: { tools } };
  }
  if (method === "tools/call") {
    const params = asRecord(message.params);
    const name = typeof params.name === "string" ? params.name : "";
    const args = asRecord(params.arguments);
    const result = await callTool(name, args, operator, allowWrite);
    return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }], isError: "error" in result } };
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
}
