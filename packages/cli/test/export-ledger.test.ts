import { readFileSync } from "node:fs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { describe, expect, it, vi } from "vitest";
import {
  DynamoLedgerQueryAdapter,
  FormulaSafeCsvLedgerFormatter,
  JsonLedgerFormatter,
  exportLedger,
  main,
  type ExportLedgerReport,
  type LedgerQueryPort,
} from "../src/index.js";

const EXPECTED_CSV_HEADER =
  "settledAt,reservationId,tenantId,period,outcome,costCategory,requestedModel,approvedModel,inputTokens,outputTokens,cacheReadTokens,cacheWriteTokens,reasoningTokens,estMicroUsd,actualMicroUsd,preventedMicroUsd,settledAfterExpiry";

describe("meterhold export-ledger", () => {
  it("paginates LedgerQueryPort / QueryCommand on LEDGER PK (zero Scan) and reconciles full period and --category filtered exports against matching CAP buckets", async () => {
    const source = readFileSync(new URL("../src/commands/export-ledger.ts", import.meta.url), "utf8");
    expect(source).not.toContain("ScanCommand");
    expect(source).not.toMatch(/\bScan\b/);

    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
    const mock = mockClient(doc);

    const page1Items = [
      {
        PK: "TENANT#acme#LEDGER#2026-12",
        SK: "TX#2026-12-01T10:00:00.000Z#res_1",
        reservationId: "res_1",
        tenantId: "acme",
        period: "2026-12",
        requestedModel: "claude-opus-4-5",
        approvedModel: "claude-haiku-4-5",
        inputTokens: 2000,
        outputTokens: 500,
        cacheReadTokens: 100,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        estMicroUsd: 400_000,
        actualMicroUsd: 120_000,
        preventedMicroUsd: 250_000,
        outcome: "COMPLETED",
        createdAt: "2026-12-01T10:00:00.000Z",
        costCategory: "COGS",
      },
      {
        PK: "TENANT#acme#LEDGER#2026-12",
        SK: "TX#2026-12-02T11:00:00.000Z#res_2",
        reservationId: "res_2",
        tenantId: "acme",
        period: "2026-12",
        requestedModel: "gpt-5.2",
        approvedModel: "gpt-5.2",
        inputTokens: 1000,
        outputTokens: 250,
        cacheReadTokens: 0,
        cacheWriteTokens: 50,
        reasoningTokens: 100,
        estMicroUsd: 90_000,
        actualMicroUsd: 80_000,
        // Pre-v0.6.0 row without preventedMicroUsd -> defaults to 0
        outcome: "COMPLETED",
        createdAt: "2026-12-02T11:00:00.000Z",
        costCategory: "R_AND_D",
        settledAfterExpiry: true,
      },
    ];

    const page2Items = [
      {
        PK: "TENANT#acme#LEDGER#2026-12",
        SK: "TX#2026-12-03T12:00:00.000Z#res_3",
        reservationId: "res_3",
        tenantId: "acme",
        period: "2026-12",
        requestedModel: "gpt-5.2-mini",
        approvedModel: "gpt-5.2-mini",
        inputTokens: 500,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        estMicroUsd: 35_000,
        actualMicroUsd: 30_000,
        outcome: "COMPLETED",
        createdAt: "2026-12-03T12:00:00.000Z",
        costCategory: "EVAL",
      },
      {
        PK: "TENANT#acme#LEDGER#2026-12",
        SK: "TX#2026-12-04T13:00:00.000Z#res_4",
        reservationId: "res_4",
        tenantId: "acme",
        period: "2026-12",
        requestedModel: "gpt-5.2-mini",
        approvedModel: "gpt-5.2-mini",
        inputTokens: 400,
        outputTokens: 80,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        estMicroUsd: 25_000,
        actualMicroUsd: 20_000,
        outcome: "COMPLETED",
        createdAt: "2026-12-04T13:00:00.000Z",
        // Unclassified row (no costCategory)
      },
      {
        PK: "TENANT#acme#LEDGER#2026-12",
        SK: "TX#2026-12-05T14:00:00.000Z#res_5",
        reservationId: "res_5",
        tenantId: "acme",
        period: "2026-12",
        requestedModel: "gpt-5.2",
        approvedModel: "gpt-5.2",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        estMicroUsd: 100_000,
        actualMicroUsd: 0,
        preventedMicroUsd: 50_000,
        outcome: "CANCELLED",
        createdAt: "2026-12-05T14:00:00.000Z",
        costCategory: "COGS",
      },
    ];

    const capItem = {
      PK: "TENANT#acme",
      SK: "CAP#2026-12",
      tenantId: "acme",
      period: "2026-12",
      hardCapMicroUsd: 1_000_000,
      spentMicroUsd: 250_000,
      reservedMicroUsd: 0,
      headroomMicroUsd: 750_000,
      preventedMicroUsd: 450_000,
      cogsSpentMicroUsd: 120_000,
      rndSpentMicroUsd: 80_000,
      evalSpentMicroUsd: 30_000,
      unclassifiedSpentMicroUsd: 20_000,
      status: "ACTIVE",
    };

    mock.on(QueryCommand).callsFake((input) => {
      if (!input.ExclusiveStartKey) {
        return {
          Items: page1Items,
          LastEvaluatedKey: {
            PK: "TENANT#acme#LEDGER#2026-12",
            SK: "TX#2026-12-02T11:00:00.000Z#res_2",
          },
        };
      }
      return { Items: page2Items };
    });
    mock.on(GetCommand).resolves({ Item: capItem });

    const adapter = new DynamoLedgerQueryAdapter(doc, "meterhold-ledger");
    const full = await exportLedger({
      tenant: "acme",
      period: "2026-12",
      format: "json",
      port: adapter,
    });

    expect(full.exitCode).toBe(0);
    const queryCalls = mock.commandCalls(QueryCommand);
    expect(queryCalls).toHaveLength(2);
    expect(queryCalls[0]?.args[0]?.input).toMatchObject({
      TableName: "meterhold-ledger",
      KeyConditionExpression: "PK = :pk",
      ExpressionAttributeValues: { ":pk": "TENANT#acme#LEDGER#2026-12" },
      ScanIndexForward: true,
    });
    expect(queryCalls[1]?.args[0]?.input.ExclusiveStartKey).toEqual({
      PK: "TENANT#acme#LEDGER#2026-12",
      SK: "TX#2026-12-02T11:00:00.000Z#res_2",
    });

    const getCalls = mock.commandCalls(GetCommand);
    expect(getCalls).toHaveLength(1);
    expect(getCalls[0]?.args[0]?.input).toEqual({
      TableName: "meterhold-ledger",
      Key: { PK: "TENANT#acme", SK: "CAP#2026-12" },
      ConsistentRead: true,
    });

    const parsedFull = JSON.parse(full.text) as ExportLedgerReport;
    expect(parsedFull.tenantId).toBe("acme");
    expect(parsedFull.period).toBe("2026-12");
    expect(parsedFull.categoryFilter).toBeNull();
    expect(parsedFull.recordCount).toBe(5);
    expect(parsedFull.totals).toEqual({
      actualMicroUsd: 250_000,
      ledgerPreventedMicroUsd: 300_000,
      cogsMicroUsd: 120_000,
      rndMicroUsd: 80_000,
      evalMicroUsd: 30_000,
      unclassifiedMicroUsd: 20_000,
    });
    expect(parsedFull.reconciliation).toEqual({
      capFound: true,
      reconciledAgainst: "spentMicroUsd",
      capSpentMicroUsd: 250_000,
      ledgerSpentMicroUsd: 250_000,
      deltaMicroUsd: 0,
      capPreventedMicroUsd: 450_000,
      reconciled: true,
    });
    expect(parsedFull.records[1]?.preventedMicroUsd).toBe(0);
    expect(parsedFull.records[1]?.settledAfterExpiry).toBe(true);
    expect(parsedFull.records[3]?.costCategory).toBe("UNCLASSIFIED");

    // Verify each --category filter reconciles against its matching CAP bucket
    const expectedBuckets = [
      { category: "COGS", attr: "cogsSpentMicroUsd", spend: 120_000, count: 2, prevented: 300_000 },
      { category: "R_AND_D", attr: "rndSpentMicroUsd", spend: 80_000, count: 1, prevented: 0 },
      { category: "EVAL", attr: "evalSpentMicroUsd", spend: 30_000, count: 1, prevented: 0 },
      { category: "UNCLASSIFIED", attr: "unclassifiedSpentMicroUsd", spend: 20_000, count: 1, prevented: 0 },
    ] as const;

    for (const bucket of expectedBuckets) {
      const scoped = await exportLedger({
        tenant: "acme",
        period: "2026-12",
        table: "meterhold-ledger",
        doc,
        format: "json",
        category: bucket.category,
      });
      expect(scoped.exitCode).toBe(0);
      const report = JSON.parse(scoped.text) as ExportLedgerReport;
      expect(report.categoryFilter).toBe(bucket.category);
      expect(report.recordCount).toBe(bucket.count);
      expect(report.totals.actualMicroUsd).toBe(bucket.spend);
      expect(report.totals.ledgerPreventedMicroUsd).toBe(bucket.prevented);
      expect(report.reconciliation).toEqual({
        capFound: true,
        reconciledAgainst: bucket.attr,
        capSpentMicroUsd: bucket.spend,
        ledgerSpentMicroUsd: bucket.spend,
        deltaMicroUsd: 0,
        capPreventedMicroUsd: 450_000,
        reconciled: true,
      });
    }

    // Verify capFound === false semantics via ISP port double
    const missingCapPort: LedgerQueryPort = {
      async queryLedgerPage() {
        return { items: [page1Items[0]!] };
      },
      async getCapItem() {
        return undefined;
      },
    };
    const missingCapRes = await exportLedger({
      tenant: "acme",
      period: "2026-12",
      format: "json",
      port: missingCapPort,
    });
    expect(missingCapRes.report?.reconciliation).toEqual({
      capFound: false,
      reconciledAgainst: "spentMicroUsd",
      capSpentMicroUsd: 0,
      ledgerSpentMicroUsd: 120_000,
      deltaMicroUsd: 120_000,
      capPreventedMicroUsd: 0,
      reconciled: false,
    });

    // Empty period with no CAP item yet reconciles cleanly at 0
    const emptyMissingCapRes = await exportLedger({
      tenant: "acme",
      period: "2026-12",
      format: "json",
      port: {
        async queryLedgerPage() {
          return { items: [] };
        },
        async getCapItem() {
          return undefined;
        },
      },
    });
    expect(emptyMissingCapRes.report?.reconciliation).toEqual({
      capFound: false,
      reconciledAgainst: "spentMicroUsd",
      capSpentMicroUsd: 0,
      ledgerSpentMicroUsd: 0,
      deltaMicroUsd: 0,
      capPreventedMicroUsd: 0,
      reconciled: true,
    });

    // End-to-end CLI main("export-ledger", ...) execution
    const globalMock = mockClient(DynamoDBDocumentClient);
    try {
      globalMock.reset();
      globalMock.on(QueryCommand).resolves({ Items: [page1Items[0]!] });
      globalMock.on(GetCommand).resolves({
        Item: { ...capItem, cogsSpentMicroUsd: 120_000 },
      });
      let cliOut = "";
      const cliCode = await main(
        [
          "export-ledger",
          "--tenant",
          "acme",
          "--period",
          "2026-12",
          "--table",
          "meterhold-ledger",
          "--format",
          "csv",
          "--category",
          "COGS",
        ],
        {
          stdout: (text) => {
            cliOut += text;
          },
          stderr: () => undefined,
        },
      );
      expect(cliCode).toBe(0);
      expect(cliOut.trim().split("\n")[0]).toBe(EXPECTED_CSV_HEADER);
      expect(cliOut.trim().split("\n")).toHaveLength(2);
    } finally {
      globalMock.restore();
    }
  });

  it("FormulaSafeCsvLedgerFormatter neutralizes spreadsheet formula prefixes (=, +, -, @, tab, CR) and escapes RFC 4180 quotes/commas", () => {
    const formatter = new FormulaSafeCsvLedgerFormatter();
    const jsonFormatter = new JsonLedgerFormatter();
    const report: ExportLedgerReport = {
      tenantId: "acme",
      period: "2026-12",
      categoryFilter: null,
      recordCount: 3,
      totals: {
        actualMicroUsd: 150,
        ledgerPreventedMicroUsd: 25,
        cogsMicroUsd: 150,
        rndMicroUsd: 0,
        evalMicroUsd: 0,
        unclassifiedMicroUsd: 0,
      },
      reconciliation: {
        capFound: true,
        reconciledAgainst: "spentMicroUsd",
        capSpentMicroUsd: 150,
        ledgerSpentMicroUsd: 150,
        deltaMicroUsd: 0,
        capPreventedMicroUsd: 25,
        reconciled: true,
      },
      records: [
        {
          settledAt: "=2026-12-01T00:00:00.000Z",
          reservationId: "+res_plus",
          tenantId: "-tenant_minus",
          period: "@2026-12",
          outcome: "COMPLETED",
          costCategory: "COGS",
          requestedModel: '=HYPERLINK("http://evil.example","click,me")',
          approvedModel: "\tcmd",
          inputTokens: 100,
          outputTokens: 50,
          cacheReadTokens: 10,
          cacheWriteTokens: 5,
          reasoningTokens: 0,
          estMicroUsd: 175,
          actualMicroUsd: 150,
          preventedMicroUsd: 25,
          settledAfterExpiry: false,
        },
        {
          settledAt: "\r2026-12-02T00:00:00.000Z",
          reservationId: "  =leading_ws_formula",
          tenantId: "acme, inc.",
          period: "2026-12",
          outcome: "CANCELLED",
          costCategory: "UNCLASSIFIED",
          requestedModel: 'model-"quoted"',
          approvedModel: "gpt-5.2-mini",
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          estMicroUsd: 50,
          actualMicroUsd: 0,
          preventedMicroUsd: 0,
          settledAfterExpiry: true,
        },
        {
          settledAt: "2026-12-03T00:00:00.000Z",
          reservationId: "res_clean",
          tenantId: "acme",
          period: "2026-12",
          outcome: "COMPLETED",
          costCategory: "COGS",
          requestedModel: "claude-sonnet-4-5",
          approvedModel: "claude-haiku-4-5",
          inputTokens: 10,
          outputTokens: 20,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          estMicroUsd: 30,
          actualMicroUsd: 0,
          preventedMicroUsd: 0,
          settledAfterExpiry: false,
        },
      ],
    };

    const csv = formatter.format(report);
    const lines = csv.split("\n");
    expect(lines[0]).toBe(EXPECTED_CSV_HEADER);
    expect(lines[1]).toBe(
      [
        '"\'=2026-12-01T00:00:00.000Z"',
        '"\'+res_plus"',
        '"\'-tenant_minus"',
        '"\'@2026-12"',
        "COMPLETED",
        "COGS",
        '"\'=HYPERLINK(""http://evil.example"",""click,me"")"',
        '"\'\tcmd"',
        "100",
        "50",
        "10",
        "5",
        "0",
        "175",
        "150",
        "25",
        "false",
      ].join(","),
    );
    expect(lines[2]).toBe(
      [
        '"\'\r2026-12-02T00:00:00.000Z"',
        '"\'  =leading_ws_formula"',
        '"acme, inc."',
        "2026-12",
        "CANCELLED",
        "UNCLASSIFIED",
        '"model-""quoted"""',
        "gpt-5.2-mini",
        "0",
        "0",
        "0",
        "0",
        "0",
        "50",
        "0",
        "0",
        "true",
      ].join(","),
    );
    expect(lines[3]).toBe(
      "2026-12-03T00:00:00.000Z,res_clean,acme,2026-12,COMPLETED,COGS,claude-sonnet-4-5,claude-haiku-4-5,10,20,0,0,0,30,0,0,false",
    );

    expect(JSON.parse(jsonFormatter.format(report))).toEqual(report);
  });

  it("rejects invalid tenantId, period, format, or category with exitCode 1 without querying LedgerQueryPort", async () => {
    const querySpy = vi.fn(async () => ({ items: [] }));
    const capSpy = vi.fn(async () => undefined);
    const port: LedgerQueryPort = {
      queryLedgerPage: querySpy,
      getCapItem: capSpy,
    };

    const badCases = [
      { tenant: "../bad-tenant", period: "2026-12", format: "csv", port },
      { tenant: "acme", period: "2026/12", format: "csv", port },
      { tenant: "acme", period: "2026-12", format: "xml", port },
      { tenant: "acme", period: "2026-12", format: "json", category: "SALES", port },
      { tenant: "acme", period: "2026-12", format: "csv" }, // missing table & port
    ];

    for (const bad of badCases) {
      const res = await exportLedger(bad);
      expect(res.exitCode).toBe(1);
    }
    expect(querySpy).not.toHaveBeenCalled();
    expect(capSpy).not.toHaveBeenCalled();

    let stderr = "";
    const cliExit = await main(
      ["export-ledger", "--tenant", "acme", "--table", "t", "--format", "parquet"],
      {
        stdout: () => undefined,
        stderr: (text) => {
          stderr += text;
        },
      },
    );
    expect(cliExit).toBe(1);
    expect(stderr).toContain("format");
  });
});
