import { InMemoryBudgetRepository } from "@meterhold/core";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createHandler, SERVICE_VERSION } from "../src/handler.js";

type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };
type YamlMap = { [key: string]: YamlValue };

interface LineToken {
  indent: number;
  text: string;
}

function tokenizeYaml(source: string): LineToken[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const tokens: LineToken[] = [];
  for (const raw of lines) {
    if (/^\s*(#.*)?$/.test(raw)) continue;
    const indent = raw.length - raw.trimStart().length;
    tokens.push({ indent, text: raw.trim() });
  }
  return tokens;
}

function parseScalar(raw: string): YamlValue {
  const trimmed = raw.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null" || trimmed === "~") return null;
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const inner = trimmed.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return inner.split(",").map((part) => parseScalar(part));
  }
  if (trimmed === "{}") return {};
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed);
  return trimmed;
}

function splitKeyValue(text: string): { key: string; rest: string } | undefined {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (ch === ":" && !inSingle && !inDouble) {
      const next = text[i + 1];
      if (next === undefined || next === " ") {
        const rawKey = text.slice(0, i).trim();
        const key =
          (rawKey.startsWith('"') && rawKey.endsWith('"')) || (rawKey.startsWith("'") && rawKey.endsWith("'"))
            ? rawKey.slice(1, -1)
            : rawKey;
        return { key, rest: text.slice(i + 1).trim() };
      }
    }
  }
  return undefined;
}

function parseBlock(tokens: LineToken[], start: number, minIndent: number): { value: YamlValue; next: number } {
  const first = tokens[start];
  if (!first) return { value: {}, next: start };
  if (first.text.startsWith("- ") || first.text === "-") {
    const arr: YamlValue[] = [];
    let idx = start;
    const listIndent = first.indent;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (!tok || tok.indent < listIndent) break;
      if (tok.indent > listIndent || (!tok.text.startsWith("- ") && tok.text !== "-")) break;
      const itemRest = tok.text === "-" ? "" : tok.text.slice(2).trim();
      if (itemRest.length === 0) {
        const child = parseBlock(tokens, idx + 1, listIndent + 1);
        arr.push(child.value);
        idx = child.next;
      } else {
        const kv = splitKeyValue(itemRest);
        if (kv) {
          const itemMap: YamlMap = {};
          const virtualIndent = listIndent + 2;
          if (kv.rest.length === 0) {
            const nested = parseBlock(tokens, idx + 1, virtualIndent + 1);
            itemMap[kv.key] = nested.value;
            idx = nested.next;
          } else {
            itemMap[kv.key] = parseScalar(kv.rest);
            idx += 1;
          }
          while (idx < tokens.length) {
            const sub = tokens[idx];
            if (!sub || sub.indent < virtualIndent) break;
            if (sub.indent !== virtualIndent) break;
            const subKv = splitKeyValue(sub.text);
            if (!subKv) break;
            if (subKv.rest === "|" || subKv.rest === ">") {
              const scalarLines: string[] = [];
              idx += 1;
              while (idx < tokens.length && (tokens[idx]?.indent ?? 0) > virtualIndent) {
                scalarLines.push(tokens[idx]?.text ?? "");
                idx += 1;
              }
              itemMap[subKv.key] = scalarLines.join(subKv.rest === "|" ? "\n" : " ");
            } else if (subKv.rest.length === 0) {
              const nested = parseBlock(tokens, idx + 1, virtualIndent + 1);
              itemMap[subKv.key] = nested.value;
              idx = nested.next;
            } else {
              itemMap[subKv.key] = parseScalar(subKv.rest);
              idx += 1;
            }
          }
          arr.push(itemMap);
        } else {
          arr.push(parseScalar(itemRest));
          idx += 1;
        }
      }
    }
    return { value: arr, next: idx };
  }

  const map: YamlMap = {};
  let idx = start;
  const mapIndent = first.indent;
  if (mapIndent < minIndent) return { value: map, next: start };
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok || tok.indent < mapIndent) break;
    if (tok.indent !== mapIndent) {
      throw new Error(`Unexpected indentation at token: ${tok.text}`);
    }
    const kv = splitKeyValue(tok.text);
    if (!kv) {
      throw new Error(`Expected key:value mapping at token: ${tok.text}`);
    }
    if (kv.rest === "|" || kv.rest === ">") {
      const scalarLines: string[] = [];
      idx += 1;
      while (idx < tokens.length && (tokens[idx]?.indent ?? 0) > mapIndent) {
        scalarLines.push(tokens[idx]?.text ?? "");
        idx += 1;
      }
      map[kv.key] = scalarLines.join(kv.rest === "|" ? "\n" : " ");
    } else if (kv.rest.length === 0) {
      const nextTok = tokens[idx + 1];
      if (!nextTok || nextTok.indent <= mapIndent) {
        map[kv.key] = {};
        idx += 1;
      } else {
        const child = parseBlock(tokens, idx + 1, mapIndent + 1);
        map[kv.key] = child.value;
        idx = child.next;
      }
    } else {
      map[kv.key] = parseScalar(kv.rest);
      idx += 1;
    }
  }
  return { value: map, next: idx };
}

function asMap(value: YamlValue | undefined, label: string): YamlMap {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Expected object at ${label}`);
  }
  return value;
}

function asArray(value: YamlValue | undefined, label: string): YamlValue[] {
  if (!Array.isArray(value)) {
    throw new Error(`Expected array at ${label}`);
  }
  return value;
}

function loadOpenApiSpec(): { raw: string; doc: YamlMap } {
  const specUrl = new URL("../../../openapi.yaml", import.meta.url);
  const raw = readFileSync(specUrl, "utf8");
  const tokens = tokenizeYaml(raw);
  const parsed = parseBlock(tokens, 0, 0);
  return { raw, doc: asMap(parsed.value, "root") };
}

describe("openapi.yaml 3.1.0 contract", () => {
  it("declares OpenAPI 3.1.0, version 0.6.0, required paths, status codes, security schemes, baggage header, and v0.6.0 shadow fields", () => {
    const { doc } = loadOpenApiSpec();

    expect(doc.openapi).toBe("3.1.0");
    const info = asMap(doc.info, "info");
    expect(info.version).toBe("0.6.0");
    expect(info.version).toBe(SERVICE_VERSION);

    const paths = asMap(doc.paths, "paths");
    const healthGet = asMap(asMap(paths["/health"], "/health").get, "GET /health");
    const statusGet = asMap(
      asMap(paths["/v1/tenants/{tenantId}/status"], "/v1/tenants/{tenantId}/status").get,
      "GET /v1/tenants/{tenantId}/status",
    );
    const reservePost = asMap(asMap(paths["/v1/reserve"], "/v1/reserve").post, "POST /v1/reserve");
    const settlePost = asMap(asMap(paths["/v1/settle"], "/v1/settle").post, "POST /v1/settle");

    const allStatusCodes = new Set<string>([
      ...Object.keys(asMap(healthGet.responses, "health.responses")),
      ...Object.keys(asMap(statusGet.responses, "status.responses")),
      ...Object.keys(asMap(reservePost.responses, "reserve.responses")),
      ...Object.keys(asMap(settlePost.responses, "settle.responses")),
    ]);
    for (const code of ["200", "400", "401", "404", "409", "413", "429", "500"]) {
      expect(allStatusCodes.has(code)).toBe(true);
    }

    const components = asMap(doc.components, "components");
    const securitySchemes = asMap(components.securitySchemes, "components.securitySchemes");
    const schemeValues = Object.values(securitySchemes).map((s) => asMap(s, "securityScheme"));
    expect(
      schemeValues.some((s) => s.type === "apiKey" && s.in === "header" && s.name === "x-meterhold-key"),
    ).toBe(true);
    expect(schemeValues.some((s) => s["x-amazon-apigateway-authtype"] === "awsSigv4")).toBe(true);

    const parameters = components.parameters ? asMap(components.parameters, "components.parameters") : {};
    const reserveParams = asArray(reservePost.parameters, "reserve.parameters").map((entry) => {
      const paramMap = asMap(entry, "parameter");
      if (typeof paramMap.$ref === "string" && paramMap.$ref.startsWith("#/components/parameters/")) {
        const refName = paramMap.$ref.replace("#/components/parameters/", "");
        return asMap(parameters[refName], `components.parameters.${refName}`);
      }
      return paramMap;
    });
    expect(reserveParams.some((p) => p.in === "header" && p.name === "baggage")).toBe(true);

    const schemas = asMap(components.schemas, "components.schemas");
    const reserveReqProps = asMap(asMap(schemas.ReserveRequest, "ReserveRequest").properties, "ReserveRequest.properties");
    expect(reserveReqProps.costCategory).toBeDefined();
    expect(reserveReqProps.leaseTtlSeconds).toBeDefined();

    const reserveResProps = asMap(
      asMap(schemas.ReserveResponse, "ReserveResponse").properties,
      "ReserveResponse.properties",
    );
    expect(reserveResProps.tenantStatus).toBeDefined();
    expect(reserveResProps.shadowMode).toBeDefined();
    expect(reserveResProps.shadowDecision).toBeDefined();
    expect(reserveResProps.shadowReason).toBeDefined();
    expect(reserveResProps.suggestedModel).toBeDefined();

    const tenantStatusEnum = asArray(asMap(schemas.TenantStatus, "TenantStatus").enum, "TenantStatus.enum");
    expect(tenantStatusEnum).toContain("SHADOW");
    const activeStatusEnum = asArray(
      asMap(schemas.ActiveTenantStatus, "ActiveTenantStatus").enum,
      "ActiveTenantStatus.enum",
    );
    expect(activeStatusEnum).toContain("SHADOW");

    const settleReqProps = asMap(asMap(schemas.SettleRequest, "SettleRequest").properties, "SettleRequest.properties");
    const receiptSummarySchema = asMap(
      settleReqProps.receiptSummary,
      "SettleRequest.properties.receiptSummary",
    );
    expect(String(receiptSummarySchema.description)).toContain("4,096 bytes");

    const receiptProps = asMap(
      asMap(schemas.SettlementReceipt, "SettlementReceipt").properties,
      "SettlementReceipt.properties",
    );
    expect(receiptProps.costCategory).toBeDefined();
    expect(receiptProps.settledAfterExpiry).toBeDefined();

    const statusResProps = asMap(
      asMap(schemas.TenantStatusResponse, "TenantStatusResponse").properties,
      "TenantStatusResponse.properties",
    );
    for (const field of [
      "cogsSpentMicroUsd",
      "rndSpentMicroUsd",
      "evalSpentMicroUsd",
      "unclassifiedSpentMicroUsd",
      "blockedBurstMicroUsd",
      "deniedRequestsCount",
      "wouldBlockMicroUsd",
      "shadowDeniedCount",
      "shadowDowngradedCount",
    ]) {
      expect(statusResProps[field]).toBeDefined();
    }
  });

  it("matches live handler 200 payload fields against documented response schemas", async () => {
    const { doc } = loadOpenApiSpec();
    const schemas = asMap(asMap(doc.components, "components").schemas, "components.schemas");

    const repo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 1_000_000,
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: { newReservationId: () => "res_contract_1" },
    });
    const handler = createHandler({ repo, now: () => new Date("2026-12-17T00:00:00.000Z") });

    const health = await handler({
      requestContext: { http: { method: "GET" } },
      rawPath: "/health",
    });
    expect(health.statusCode).toBe(200);
    const healthProps = asMap(asMap(schemas.HealthResponse, "HealthResponse").properties, "HealthResponse.properties");
    for (const key of Object.keys(JSON.parse(health.body) as Record<string, unknown>)) {
      expect(healthProps[key]).toBeDefined();
    }

    const reserve = await handler({
      requestContext: { http: { method: "POST" } },
      rawPath: "/v1/reserve",
      body: JSON.stringify({
        tenantId: "acme",
        model: "claude-sonnet-4-5",
        maxOutputTokens: 256,
        estimatedInputTokens: 512,
        costCategory: "COGS",
        leaseTtlSeconds: 120,
      }),
    });
    expect(reserve.statusCode).toBe(200);
    const reserveBody = JSON.parse(reserve.body) as Record<string, unknown>;
    expect(reserveBody.tenantStatus).toBe("ACTIVE");
    const reserveProps = asMap(
      asMap(schemas.ReserveResponse, "ReserveResponse").properties,
      "ReserveResponse.properties",
    );
    for (const key of Object.keys(reserveBody)) {
      expect(reserveProps[key]).toBeDefined();
    }

    const settle = await handler({
      requestContext: { http: { method: "POST" } },
      rawPath: "/v1/settle",
      body: JSON.stringify({
        reservationId: "res_contract_1",
        inputTokens: 512,
        outputTokens: 128,
        outcome: "COMPLETED",
        receiptSummary: "contract check",
      }),
    });
    expect(settle.statusCode).toBe(200);
    const settleBody = JSON.parse(settle.body) as { receipt: Record<string, unknown> };
    const settleProps = asMap(asMap(schemas.SettleResponse, "SettleResponse").properties, "SettleResponse.properties");
    for (const key of Object.keys(settleBody)) {
      expect(settleProps[key]).toBeDefined();
    }
    const receiptProps = asMap(
      asMap(schemas.SettlementReceipt, "SettlementReceipt").properties,
      "SettlementReceipt.properties",
    );
    for (const key of Object.keys(settleBody.receipt)) {
      expect(receiptProps[key]).toBeDefined();
    }

    const status = await handler({
      requestContext: { http: { method: "GET" } },
      rawPath: "/v1/tenants/acme/status",
    });
    expect(status.statusCode).toBe(200);
    const statusBody = JSON.parse(status.body) as Record<string, unknown>;
    expect(statusBody.cogsSpentMicroUsd).toBeGreaterThan(0);
    const statusProps = asMap(
      asMap(schemas.TenantStatusResponse, "TenantStatusResponse").properties,
      "TenantStatusResponse.properties",
    );
    for (const key of Object.keys(statusBody)) {
      expect(statusProps[key]).toBeDefined();
    }

    const shadowRepo = new InMemoryBudgetRepository({
      defaultHardCapMicroUsd: 1_000,
      enforcementMode: "shadow",
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: { newReservationId: () => "res_contract_shadow_1" },
    });
    const shadowHandler = createHandler({
      repo: shadowRepo,
      now: () => new Date("2026-12-17T00:00:00.000Z"),
    });
    const shadowReserve = await shadowHandler({
      requestContext: { http: { method: "POST" } },
      rawPath: "/v1/reserve",
      body: JSON.stringify({
        tenantId: "acme-shadow",
        model: "claude-sonnet-4-5",
        maxOutputTokens: 2048,
        estimatedInputTokens: 4096,
      }),
    });
    expect(shadowReserve.statusCode).toBe(200);
    const shadowReserveBody = JSON.parse(shadowReserve.body) as Record<string, unknown>;
    expect(shadowReserveBody.shadowMode).toBe(true);
    expect(shadowReserveBody.shadowDecision).toBe("WOULD_DENY");
    for (const key of Object.keys(shadowReserveBody)) {
      expect(reserveProps[key]).toBeDefined();
    }

    const shadowStatus = await shadowHandler({
      requestContext: { http: { method: "GET" } },
      rawPath: "/v1/tenants/acme-shadow/status",
    });
    expect(shadowStatus.statusCode).toBe(200);
    const shadowStatusBody = JSON.parse(shadowStatus.body) as Record<string, unknown>;
    expect(shadowStatusBody.wouldBlockMicroUsd).toBeGreaterThan(0);
    for (const key of Object.keys(shadowStatusBody)) {
      expect(statusProps[key]).toBeDefined();
    }
  });
});
