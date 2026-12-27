import { existsSync, readdirSync, readFileSync } from "node:fs";
import { DEFAULT_RATE_CARD, ReserveRequestSchema, SettleRequestSchema } from "@meterhold/core";
import { describe, expect, it } from "vitest";
import {
  buildReserveTransact,
  buildSettleTransact,
  reserveTransactLayout,
  settleClauseIndices,
} from "../src/repo/clauses.js";

function loadRepoSources(): { facade: string; combined: string } {
  const facadeUrl = new URL("../src/dynamo-budget-repo.ts", import.meta.url);
  const facade = readFileSync(facadeUrl, "utf8");
  const repoDir = new URL("../src/repo/", import.meta.url);
  const parts = [facade];
  if (existsSync(repoDir)) {
    for (const entry of readdirSync(repoDir)) {
      if (entry.endsWith(".ts")) {
        parts.push(readFileSync(new URL(entry, repoDir), "utf8"));
      }
    }
  }
  return { facade, combined: parts.join("\n") };
}

function assertExactDynamoExpressionTokens(items: NonNullable<ReturnType<typeof buildSettleTransact>["TransactItems"]>): void {
  for (const entry of items) {
    const op = entry.Update ?? entry.Put;
    if (!op) continue;
    const text = [
      entry.Update?.ConditionExpression ?? "",
      entry.Update?.UpdateExpression ?? "",
      entry.Put?.ConditionExpression ?? "",
    ].join(" ");
    const names = op.ExpressionAttributeNames;
    const values = op.ExpressionAttributeValues;

    if (names !== undefined) {
      expect(Object.keys(names).length).toBeGreaterThan(0);
      for (const nameToken of Object.keys(names)) {
        expect(text).toContain(nameToken);
      }
    }
    if (values !== undefined) {
      expect(Object.keys(values).length).toBeGreaterThan(0);
      for (const valueToken of Object.keys(values)) {
        expect(text).toContain(valueToken);
      }
    }
    for (const match of text.matchAll(/#[a-zA-Z0-9_]+/g)) {
      expect(names).toHaveProperty(match[0]);
    }
    for (const match of text.matchAll(/:[a-zA-Z0-9_]+/g)) {
      expect(values).toHaveProperty(match[0]);
    }
  }
}

describe("DynamoDB ConditionExpression safety & repo decomposition", () => {
  it("uses headroom comparisons instead of arithmetic conditions and keeps dynamo-budget-repo.ts < 450 lines", () => {
    const { facade, combined: source } = loadRepoSources();
    expect(facade.split(/\r?\n/).length).toBeLessThan(450);
    expect(source).not.toContain("ScanCommand");
    expect(source).toContain("attribute_not_exists(PK)");
    expect(source).toContain("headroomMicroUsd");
    expect(source).toContain("#ttl");
    expect(source).toContain("softWarnHeadroomMicroUsd");
    expect(source).not.toMatch(/spentMicroUsd,\s*:zero\)\s*\+/);
    expect(source).not.toMatch(/spentMicroUsd\s*\+\s*reservedMicroUsd/);
    expect(source).not.toMatch(/\*\s*:hundred/);
    expect(source).not.toMatch(/hardCapMicroUsd\s*\*\s*softWarnPct/);
    const conditionOnly = [...source.matchAll(/ConditionExpression:\s*(?:([a-zA-Z]+)|`([^`]+)`|"([^"]+)")/g)].map(
      (match) => match[1] ?? match[2] ?? match[3] ?? "",
    );
    for (const expression of conditionOnly) {
      if (!expression.includes(" ") && !expression.includes(":")) continue; // variable reference
      expect(expression).not.toContain("if_not_exists");
      expect(expression).not.toContain(" + ");
      expect(expression).not.toContain(" * ");
    }
  });

  it("never emits unused or empty ExpressionAttributeNames/Values across reserve and settle branches", () => {
    const now = new Date("2026-12-21T00:00:00.000Z");
    const prepared = ReserveRequestSchema.parse({
      tenantId: "acme",
      kind: "action",
      actionName: "stripe.charge",
      estMicroUsd: 50,
      costCategory: "COGS",
      leaseTtlSeconds: 120,
      runId: "run-1",
      runHardCapMicroUsd: 500,
      rootRunId: "root-1",
      maxRootRunMicroUsd: 1_000,
      actionId: "act-1",
      idempotency: { mode: "step", stepKey: "s1", leaseTtlSeconds: 15 },
    });
    for (const allowThrottled of [false, true]) {
      for (const seedCap of [0, 1_000]) {
        const reserveTx = buildReserveTransact("caps", {
          ctx: {
            now,
            period: "2026-12",
            nowEpoch: 1_797_811_200,
            rateCard: DEFAULT_RATE_CARD,
            seedCap,
            seedFallback: "claude-haiku-4-5",
            cooldown: 300,
            softWarnPct: 80,
          },
          prepared,
          reservationId: "res_1",
          fingerprint: "fp_1",
          approvedModel: prepared.model,
          est: 50,
          allowThrottled,
          window: ["ab".repeat(8)],
          warnAt: seedCap > 0 ? 200 : undefined,
        });
        assertExactDynamoExpressionTokens(reserveTx.TransactItems ?? []);
        const layout = reserveTransactLayout(prepared);
        expect(layout).toEqual({ runIndex: 2, rootIndex: 3, dedupeIndex: 4 });
        const dedupeItem = reserveTx.TransactItems?.[layout.dedupeIndex ?? 0]?.Put?.Item;
        expect(dedupeItem?.PK).toBe(`TENANT#acme#DEDUPE#${String(prepared.dedupeKey)}`);
      }
    }

    const cases = [
      { status: "OPEN", costCategory: "COGS", outcome: "COMPLETED" as const, actual: 25, prevented: 10, receiptSummary: "ok" },
      { status: "OPEN", costCategory: "R_AND_D", outcome: "CANCELLED" as const, actual: 0, prevented: 0, receiptSummary: undefined },
      { status: "OPEN", costCategory: undefined, outcome: "COMPLETED" as const, actual: 0, prevented: 0, receiptSummary: undefined },
      { status: "EXPIRED", costCategory: "EVAL", outcome: "COMPLETED" as const, actual: 15, prevented: 5, receiptSummary: "late" },
      { status: "EXPIRED", costCategory: undefined, outcome: "CANCELLED" as const, actual: 0, prevented: 0, receiptSummary: undefined },
    ];
    for (const c of cases) {
      const settleTx = buildSettleTransact({
        tableName: "caps",
        item: {
          reservationId: "res_1",
          tenantId: "acme",
          period: "2026-12",
          requestedModel: "claude-sonnet-4-5",
          approvedModel: "claude-haiku-4-5",
          estMicroUsd: 50,
          status: c.status,
          runId: "run-1",
          rootRunId: "root-1",
          dedupeKey: "dk_1",
          ...(c.costCategory === undefined ? {} : { costCategory: c.costCategory }),
        },
        request: SettleRequestSchema.parse({
          reservationId: "res_1",
          outcome: c.outcome,
          actualMicroUsd: c.actual,
          ...(c.receiptSummary === undefined ? {} : { receiptSummary: c.receiptSummary }),
        }),
        actual: c.actual,
        settledAt: "2026-12-21T00:01:00.000Z",
        nowEpoch: 1_797_811_260,
        includeRun: true,
        prevented: {
          fallbackSavingsMicroUsd: c.prevented,
          estimatedLoopSavingsMicroUsd: 0,
          preventedMicroUsd: c.prevented,
        },
      });
      assertExactDynamoExpressionTokens(settleTx.TransactItems ?? []);
      const indices = settleClauseIndices(
        { tenantId: "acme", runId: "run-1", rootRunId: "root-1", dedupeKey: "dk_1" },
        true,
        true,
      );
      expect(indices).toEqual({ runIndices: [3, 4], dedupeIndex: 5 });
      const settleDedupe = settleTx.TransactItems?.[indices.dedupeIndex ?? 0]?.Update;
      expect(settleDedupe?.Key).toEqual({ PK: "TENANT#acme#DEDUPE#dk_1", SK: "META" });
      expect(settleDedupe?.ConditionExpression).toContain("reservationId = :resId");

      const withoutDedupeTx = buildSettleTransact({
        tableName: "caps",
        item: {
          reservationId: "res_1",
          tenantId: "acme",
          period: "2026-12",
          requestedModel: "claude-sonnet-4-5",
          approvedModel: "claude-haiku-4-5",
          estMicroUsd: 50,
          status: c.status,
          runId: "run-1",
          rootRunId: "root-1",
          dedupeKey: "dk_1",
          ...(c.costCategory === undefined ? {} : { costCategory: c.costCategory }),
        },
        request: SettleRequestSchema.parse({
          reservationId: "res_1",
          outcome: c.outcome,
          actualMicroUsd: c.actual,
          ...(c.receiptSummary === undefined ? {} : { receiptSummary: c.receiptSummary }),
        }),
        actual: c.actual,
        settledAt: "2026-12-21T00:01:00.000Z",
        nowEpoch: 1_797_811_260,
        includeRun: true,
        includeDedupe: false,
        prevented: {
          fallbackSavingsMicroUsd: c.prevented,
          estimatedLoopSavingsMicroUsd: 0,
          preventedMicroUsd: c.prevented,
        },
      });
      expect(withoutDedupeTx.TransactItems).toHaveLength(5);
      assertExactDynamoExpressionTokens(withoutDedupeTx.TransactItems ?? []);
    }
  });
});
