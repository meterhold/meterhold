export interface McpOperator {
  status(tenantId: string): Promise<Record<string, unknown>>;
  setCap(tenantId: string, hardCapMicroUsd: number): Promise<Record<string, unknown>>;
  setState(tenantId: string, state: "ACTIVE" | "THROTTLED" | "FROZEN"): Promise<Record<string, unknown>>;
  recentReceipts(tenantId: string): Promise<Record<string, unknown>>;
  simulateHold(input: Record<string, unknown>): Promise<Record<string, unknown>>;
}

const TOOLS = [
  { name: "meterhold_tenant_status", description: "Monthly spend, holds, headroom, and preventedMicroUsd." },
  { name: "meterhold_set_tenant_cap", description: "Set a tenant hard cap in micro-USD." },
  { name: "meterhold_set_tenant_state", description: "Set ACTIVE, THROTTLED, or FROZEN." },
  { name: "meterhold_recent_receipts", description: "Recent settlement receipts for a tenant." },
  { name: "meterhold_simulate_hold", description: "Dry-run a hold estimate." },
];

export async function handleMcpMessage(raw: unknown, operator: McpOperator): Promise<unknown> {
  const message = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const id = message.id ?? null;
  const method = typeof message.method === "string" ? message.method : "";
  if (method === "initialize") {
    return { jsonrpc: "2.0", id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "meterhold", version: "0.3.0" }, capabilities: { tools: {} } } };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }
  if (method === "tools/call") {
    const params = typeof message.params === "object" && message.params !== null ? (message.params as Record<string, unknown>) : {};
    const name = typeof params.name === "string" ? params.name : "";
    const args = typeof params.arguments === "object" && params.arguments !== null ? (params.arguments as Record<string, unknown>) : {};
    const tenantId = typeof args.tenantId === "string" ? args.tenantId : "";
    const result =
      name === "meterhold_tenant_status"
        ? await operator.status(tenantId)
        : name === "meterhold_set_tenant_cap"
          ? await operator.setCap(tenantId, Number(args.hardCapMicroUsd ?? 0))
          : name === "meterhold_set_tenant_state"
            ? await operator.setState(tenantId, args.state === "FROZEN" || args.state === "THROTTLED" ? args.state : "ACTIVE")
            : name === "meterhold_recent_receipts"
              ? await operator.recentReceipts(tenantId)
              : name === "meterhold_simulate_hold"
                ? await operator.simulateHold(args)
                : { error: "UNKNOWN_TOOL" };
    return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } };
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
}
