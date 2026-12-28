import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { afterEach, describe, expect, it } from "vitest";
import type { TenantStatusBody } from "@meterhold/core";
import { formatStatusText, normalizeStatus, status } from "../src/commands/status.js";
import { dynamoOperator } from "../src/operator.js";
import { main } from "../src/index.js";

const originalFetch = globalThis.fetch;
const originalAccessKey = process.env.AWS_ACCESS_KEY_ID;
const originalSecretKey = process.env.AWS_SECRET_ACCESS_KEY;
const originalSessionToken = process.env.AWS_SESSION_TOKEN;
const originalAwsRegion = process.env.AWS_REGION;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalAccessKey === undefined) delete process.env.AWS_ACCESS_KEY_ID;
  else process.env.AWS_ACCESS_KEY_ID = originalAccessKey;
  if (originalSecretKey === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
  else process.env.AWS_SECRET_ACCESS_KEY = originalSecretKey;
  if (originalSessionToken === undefined) delete process.env.AWS_SESSION_TOKEN;
  else process.env.AWS_SESSION_TOKEN = originalSessionToken;
  if (originalAwsRegion === undefined) delete process.env.AWS_REGION;
  else process.env.AWS_REGION = originalAwsRegion;
});

describe("meterhold status", () => {
  it("preserves GAAP cost category buckets and denial telemetry in normalizeStatus and formatStatusText", () => {
    const normalized = normalizeStatus({
      tenantId: "acme",
      period: "2026-12",
      hardCapMicroUsd: 100_000_000,
      spentMicroUsd: 45_000_000,
      reservedMicroUsd: 5_000_000,
      remainingMicroUsd: 50_000_000,
      status: "THROTTLED",
      fallbackModel: "claude-haiku-4-5",
      preventedMicroUsd: 12_000_000,
      blockedBurstMicroUsd: 8_000_000,
      deniedRequestsCount: 4,
      cogsSpentMicroUsd: 30_000_000,
      rndSpentMicroUsd: 10_000_000,
      evalSpentMicroUsd: 3_000_000,
      unclassifiedSpentMicroUsd: 2_000_000,
      ignoredUnknownField: "drop-me",
    });

    expect(normalized).toEqual({
      tenantId: "acme",
      period: "2026-12",
      hardCapMicroUsd: 100_000_000,
      spentMicroUsd: 45_000_000,
      reservedMicroUsd: 5_000_000,
      remainingMicroUsd: 50_000_000,
      status: "THROTTLED",
      fallbackModel: "claude-haiku-4-5",
      preventedMicroUsd: 12_000_000,
      blockedBurstMicroUsd: 8_000_000,
      deniedRequestsCount: 4,
      cogsSpentMicroUsd: 30_000_000,
      rndSpentMicroUsd: 10_000_000,
      evalSpentMicroUsd: 3_000_000,
      unclassifiedSpentMicroUsd: 2_000_000,
    });

    const text = formatStatusText(normalized as TenantStatusBody);
    expect(text).toContain("COGS $30.00");
    expect(text).toContain("R&D $10.00");
    expect(text).toContain("Eval $3.00");
    expect(text).toContain("Unclassified $2.00");
  });

  it("scales long-context cliff in operator.simulateHold using totalContextInputTokens including prompt cache", async () => {
    const op = dynamoOperator({ table: "meterhold-test", region: "us-east-1" });
    const quoted = await op.simulateHold({
      model: "claude-sonnet-4-5",
      inputTokens: 50_000,
      cacheReadTokens: 180_000,
      cacheWriteTokens: 0,
      outputTokens: 2_000,
    });
    expect(quoted).toEqual({
      model: "claude-sonnet-4-5",
      estMicroUsd: 453_000,
    });
  });

  it("auto-infers region us-west-2 and service lambda for status --sigv4 when --region is omitted", async () => {
    process.env.AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
    process.env.AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    delete process.env.AWS_SESSION_TOKEN;
    process.env.AWS_REGION = "us-east-1";

    let capturedAuthHeader = "";
    let capturedShaHeader = "";

    globalThis.fetch = (async (_input, init) => {
      const headers = new Headers(init?.headers);
      capturedAuthHeader = headers.get("authorization") ?? "";
      capturedShaHeader = headers.get("x-amz-content-sha256") ?? "";
      return new Response(
        JSON.stringify({
          tenantId: "acme",
          period: "2026-12",
          hardCapMicroUsd: 10_000_000,
          spentMicroUsd: 2_000_000,
          reservedMicroUsd: 0,
          remainingMicroUsd: 8_000_000,
          status: "ACTIVE",
          cogsSpentMicroUsd: 2_000_000,
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    let stdout = "";
    const exitCode = await main(
      [
        "status",
        "--tenant",
        "acme",
        "--period",
        "2026-12",
        "--endpoint",
        "https://xyz.lambda-url.us-west-2.on.aws",
        "--sigv4",
      ],
      {
        stdout: (text) => {
          stdout += text;
        },
        stderr: () => undefined,
      },
    );

    expect(exitCode).toBe(0);
    expect(capturedAuthHeader).toContain("/us-west-2/lambda/aws4_request");
    expect(capturedShaHeader.length).toBe(64);
    expect(stdout).toContain('"cogsSpentMicroUsd": 2000000');
  });

  it("preserves SHADOW status and renders wouldBlockMicroUsd, shadowDeniedCount, and shadowDowngradedCount over both --endpoint and --table", async () => {
    const endpointRes = await status({
      tenant: "acme",
      period: "2026-12",
      endpoint: "https://gate.example",
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            tenantId: "acme",
            period: "2026-12",
            hardCapMicroUsd: 10_000_000,
            spentMicroUsd: 12_500_000,
            reservedMicroUsd: 0,
            remainingMicroUsd: -2_500_000,
            status: "SHADOW",
            preventedMicroUsd: 0,
            wouldBlockMicroUsd: 12_500_000,
            shadowDeniedCount: 3,
            shadowDowngradedCount: 2,
          }),
          { status: 200 },
        ),
    });
    expect(endpointRes.exitCode).toBe(0);
    expect(endpointRes.text).toContain('"status": "SHADOW"');
    expect(endpointRes.text).toContain('"wouldBlockMicroUsd": 12500000');
    expect(endpointRes.text).toContain('"shadowDeniedCount": 3');
    expect(endpointRes.text).toContain('"shadowDowngradedCount": 2');
    expect(endpointRes.text).toContain("State: SHADOW");
    expect(endpointRes.text).toContain(
      "Shadow Counterfactual: Would-Block $12.50 (3 would-deny | 2 would-downgrade)",
    );

    const ddbMock = mockClient(DynamoDBDocumentClient);
    try {
      ddbMock.reset();
      ddbMock.on(GetCommand).resolves({
        Item: {
          PK: "TENANT#acme",
          SK: "CAP#2026-12",
          tenantId: "acme",
          period: "2026-12",
          hardCapMicroUsd: 10_000_000,
          spentMicroUsd: 12_500_000,
          reservedMicroUsd: 0,
          headroomMicroUsd: -2_500_000,
          status: "SHADOW",
          wouldBlockMicroUsd: 12_500_000,
          shadowDeniedCount: 3,
          shadowDowngradedCount: 2,
        },
      });

      let tableOut = "";
      const code = await main(
        ["status", "--tenant", "acme", "--period", "2026-12", "--table", "meterhold-test"],
        {
          stdout: (text) => {
            tableOut += text;
          },
          stderr: () => undefined,
        },
      );
      expect(code).toBe(0);
      expect(tableOut).toContain('"status": "SHADOW"');
      expect(tableOut).toContain('"remainingMicroUsd": -2500000');
      expect(tableOut).toContain('"wouldBlockMicroUsd": 12500000');
      expect(tableOut).toContain(
        "Shadow Counterfactual: Would-Block $12.50 (3 would-deny | 2 would-downgrade)",
      );
    } finally {
      ddbMock.restore();
    }
  });
});
