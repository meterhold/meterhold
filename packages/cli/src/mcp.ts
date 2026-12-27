import { IDENTIFIER_PATTERN } from "@meterhold/core";

export interface McpOperator {
  status(tenantId: string): Promise<Record<string, unknown>>;
  setCap(tenantId: string, hardCapMicroUsd: number): Promise<Record<string, unknown>>;
  setState(tenantId: string, state: "ACTIVE" | "THROTTLED" | "FROZEN"): Promise<Record<string, unknown>>;
  recentReceipts(tenantId: string): Promise<Record<string, unknown>>;
  simulateHold(input: Record<string, unknown>): Promise<Record<string, unknown>>;
}

const TENANT_ID_PROPERTY = {
  type: "string",
  pattern: IDENTIFIER_PATTERN.source,
  description: "Tenant identifier.",
} as const;

const READ_TOOLS = [
  {
    name: "meterhold_tenant_status",
    description: "Monthly spend, holds, headroom, and preventedMicroUsd.",
    inputSchema: {
      type: "object",
      properties: {
        tenantId: TENANT_ID_PROPERTY,
      },
      required: ["tenantId"],
      additionalProperties: false,
    },
  },
  {
    name: "meterhold_recent_receipts",
    description: "Recent settlement receipts for a tenant.",
    inputSchema: {
      type: "object",
      properties: {
        tenantId: TENANT_ID_PROPERTY,
      },
      required: ["tenantId"],
      additionalProperties: false,
    },
  },
  {
    name: "meterhold_simulate_hold",
    description: "Dry-run a hold estimate.",
    inputSchema: {
      type: "object",
      properties: {
        model: { type: "string", description: "Model identifier from the rate card." },
        estMicroUsd: { type: "integer", minimum: 0, description: "Explicit micro-USD estimate override." },
        inputTokens: { type: "integer", minimum: 0 },
        outputTokens: { type: "integer", minimum: 0 },
        cacheReadTokens: { type: "integer", minimum: 0 },
        cacheWriteTokens: { type: "integer", minimum: 0 },
        reasoningTokens: { type: "integer", minimum: 0 },
      },
      required: ["model"],
      additionalProperties: false,
    },
  },
];

const WRITE_TOOLS = [
  {
    name: "meterhold_set_tenant_cap",
    description: "Set a tenant hard cap in micro-USD.",
    inputSchema: {
      type: "object",
      properties: {
        tenantId: TENANT_ID_PROPERTY,
        hardCapMicroUsd: {
          type: "integer",
          minimum: 0,
          description: "Monthly hard cap in micro-USD (non-negative safe integer).",
        },
      },
      required: ["tenantId", "hardCapMicroUsd"],
      additionalProperties: false,
    },
  },
  {
    name: "meterhold_set_tenant_state",
    description: "Set ACTIVE, THROTTLED, or FROZEN.",
    inputSchema: {
      type: "object",
      properties: {
        tenantId: TENANT_ID_PROPERTY,
        state: {
          type: "string",
          enum: ["ACTIVE", "THROTTLED", "FROZEN"],
          description: "Target governance state for the tenant.",
        },
      },
      required: ["tenantId", "state"],
      additionalProperties: false,
    },
  },
];

const WRITE_NAMES = new Set(WRITE_TOOLS.map((tool) => tool.name));

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function parseTenantId(value: unknown): string | undefined {
  if (typeof value === "string" && IDENTIFIER_PATTERN.test(value)) return value;
  return undefined;
}

function parseTenantState(value: unknown): "ACTIVE" | "THROTTLED" | "FROZEN" | undefined {
  if (value === "ACTIVE" || value === "THROTTLED" || value === "FROZEN") return value;
  return undefined;
}

async function callTool(
  name: string,
  args: Record<string, unknown>,
  operator: McpOperator,
  allowWrite: boolean,
): Promise<Record<string, unknown>> {
  if (WRITE_NAMES.has(name) && !allowWrite) {
    return {
      error: "WRITE_DISABLED_PASS_ALLOW_WRITE",
      message: "Pass --allow-write to change a cap or tenant state.",
    };
  }
  try {
    if (name === "meterhold_tenant_status") {
      const tenantId = parseTenantId(args.tenantId);
      if (!tenantId) return { error: "VALIDATION_ERROR", message: "Invalid tenantId." };
      return await operator.status(tenantId);
    }
    if (name === "meterhold_recent_receipts") {
      const tenantId = parseTenantId(args.tenantId);
      if (!tenantId) return { error: "VALIDATION_ERROR", message: "Invalid tenantId." };
      return await operator.recentReceipts(tenantId);
    }
    if (name === "meterhold_simulate_hold") {
      return await operator.simulateHold(args);
    }
    if (name === "meterhold_set_tenant_cap") {
      const tenantId = parseTenantId(args.tenantId);
      if (!tenantId) return { error: "VALIDATION_ERROR", message: "Invalid tenantId." };
      const cap = args.hardCapMicroUsd;
      if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 0) {
        return {
          error: "VALIDATION_ERROR",
          message: "hardCapMicroUsd must be a non-negative safe integer.",
        };
      }
      return await operator.setCap(tenantId, cap);
    }
    if (name === "meterhold_set_tenant_state") {
      const tenantId = parseTenantId(args.tenantId);
      if (!tenantId) return { error: "VALIDATION_ERROR", message: "Invalid tenantId." };
      const state = parseTenantState(args.state);
      if (!state) {
        return {
          error: "VALIDATION_ERROR",
          message: "state must be ACTIVE, THROTTLED, or FROZEN.",
        };
      }
      return await operator.setState(tenantId, state);
    }
    return { error: "UNKNOWN_TOOL" };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Tool execution failed.";
    if (message.startsWith("VALIDATION_ERROR")) {
      return { error: "VALIDATION_ERROR", message };
    }
    return { error: "OPERATOR_ERROR", message };
  }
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
    return {
      jsonrpc: "2.0",
      id,
      result: { content: [{ type: "text", text: JSON.stringify(result) }], isError: "error" in result },
    };
  }
  return { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } };
}

export async function handleMcpLine(
  line: string,
  operator: McpOperator,
  options: { allowWrite?: boolean } = {},
): Promise<unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    };
  }
  return handleMcpMessage(parsed, operator, options);
}
