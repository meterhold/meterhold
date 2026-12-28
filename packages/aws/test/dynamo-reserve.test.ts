import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DEFAULT_RATE_CARD, epochSeconds, requestFingerprint } from "@meterhold/core";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { DynamoBudgetRepository } from "../src/dynamo-budget-repo.js";
import { isRootRunCancellation } from "../src/repo/types.js";
import { canceled, conditional, harness, pair } from "./support.js";

const raw = {
  tenantId: "acme",
  model: "flagship",
  maxOutputTokens: 0,
  estimatedInputTokens: 100,
  idempotencyKey: "order-1",
};

const fingerprint = requestFingerprint({
  tenantId: "acme",
  model: "flagship",
  maxOutputTokens: 0,
  estimatedInputTokens: 100,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  maxIdenticalStepRepeats: 3,
});

describe("DynamoBudgetRepository reserve", () => {
  const { mock, repo } = harness();

  beforeEach(() => {
    mock.reset();
    mock.on(UpdateCommand).rejects(conditional());
  });

  it("returns 200 when a downgraded reservation is retried with the same raw fingerprint", async () => {
    mock.on(TransactWriteCommand).rejects(
      canceled([
        { Code: "ConditionalCheckFailed" },
        { Code: "ConditionalCheckFailed" },
        { Code: "None" },
      ]),
    );
    mock.on(GetCommand).resolves({
      Item: {
        status: "OPEN",
        requestFingerprint: fingerprint,
        estMicroUsd: 10,
        approvedModel: "cheap",
        requestedModel: "flagship",
        period: "2026-12",
        expiresAtEpoch: 1_800_000_000,
      },
    });
    const result = await repo.reserve(raw);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.idempotent).toBe(true);
    expect(result.httpStatus).toBe(200);
    expect(result.approvedModel).toBe("cheap");
    expect(result.estMicroUsd).toBe(10);
    expect(result.events).toEqual([]);
  });

  it("returns 409 when the fingerprint mismatches or the reservation is terminal", async () => {
    mock.on(TransactWriteCommand).rejects(canceled([{ Code: "None" }, { Code: "ConditionalCheckFailed" }]));
    mock.on(GetCommand).resolves({
      Item: { status: "OPEN", requestFingerprint: "different", estMicroUsd: 10, approvedModel: "flagship", requestedModel: "flagship", period: "2026-12", expiresAtEpoch: 1 },
    });
    const mismatch = await repo.reserve(raw);
    expect(mismatch.ok).toBe(false);
    if (mismatch.ok) return;
    expect(mismatch.error).toBe("IDEMPOTENCY_CONFLICT");

    mock.reset();
    mock.on(UpdateCommand).rejects(conditional());
    mock.on(TransactWriteCommand).rejects(canceled([{ Code: "None" }, { Code: "ConditionalCheckFailed" }]));
    mock.on(GetCommand).resolves({
      Item: { status: "SETTLED", requestFingerprint: fingerprint, estMicroUsd: 10, approvedModel: "cheap", requestedModel: "flagship", period: "2026-12", expiresAtEpoch: 1 },
    });
    const terminal = await repo.reserve(raw);
    expect(terminal.ok).toBe(false);
    if (terminal.ok) return;
    expect(terminal.error).toBe("IDEMPOTENCY_CONFLICT");
  });

  it("returns 429 RUN_BUDGET_EXCEEDED without a tenant alert", async () => {
    mock.on(TransactWriteCommand).rejects(
      canceled([{ Code: "None" }, { Code: "None" }, { Code: "ConditionalCheckFailed" }]),
    );
    mock.on(QueryCommand).resolves({ Items: [] });
    mock.on(GetCommand).resolves({
      Item: { hardCapMicroUsd: 5, spentMicroUsd: 2, reservedMicroUsd: 3 },
    });
    const result = await repo.reserve({
      ...raw,
      runId: "run-1",
      runHardCapMicroUsd: 5,
      estMicroUsd: 100,
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("RUN_BUDGET_EXCEEDED");
    expect(result.body.spentMicroUsd).toBe(2);
    expect(result.body.reservedMicroUsd).toBe(3);
    expect(result.events).toEqual([]);
    expect(mock.commandCalls(UpdateCommand)).toHaveLength(0);
    expect(mock.commandCalls(QueryCommand)).toHaveLength(1);
  });

  it("reclaims, retries once, then downgrades or denies", async () => {
    let transacts = 0;
    mock.on(TransactWriteCommand).callsFake(() => {
      transacts += 1;
      if (transacts === 1 || transacts === 3) {
        throw canceled([{ Code: "ConditionalCheckFailed" }, { Code: "None" }]);
      }
      if (transacts === 2) throw conditional();
      return {};
    });
    mock.on(QueryCommand).resolves({
      Items: [{ reservationId: "res_old", estMicroUsd: 40, tenantId: "acme", period: "2026-12", status: "OPEN" }],
    });
    mock.on(GetCommand).resolves({
      Item: {
        status: "ACTIVE",
        hardCapMicroUsd: 50,
        spentMicroUsd: 0,
        reservedMicroUsd: 40,
        softWarnPct: 80,
      },
    });
    const downgraded = await repo.reserve(raw);
    expect(downgraded.ok).toBe(true);
    if (!downgraded.ok) return;
    expect(downgraded.downgraded).toBe(true);
    expect(downgraded.approvedModel).toBe("cheap");
    expect(downgraded.estMicroUsd).toBe(10);
    const puts = mock.commandCalls(TransactWriteCommand);
    const fallbackPut = puts[3]?.args[0]?.input.TransactItems?.[1]?.Put?.Item;
    expect(fallbackPut?.requestFingerprint).toBe(fingerprint);
    expect(fallbackPut?.approvedModel).toBe("cheap");
    expect(fallbackPut?.estMicroUsd).toBe(10);
    expect(pair.flagship?.fallbackModel).toBe("cheap");

    transacts = 0;
    mock.reset();
    mock.on(UpdateCommand).resolves({
      Attributes: { hardCapMicroUsd: 5, spentMicroUsd: 0, reservedMicroUsd: 0, softWarnPct: 80 },
    });
    mock.on(TransactWriteCommand).callsFake(() => {
      transacts += 1;
      if (transacts === 2) throw conditional();
      throw canceled([{ Code: "ConditionalCheckFailed" }, { Code: "None" }]);
    });
    mock.on(QueryCommand).resolves({
      Items: [{ reservationId: "res_old", estMicroUsd: 1, status: "OPEN" }],
    });
    mock.on(GetCommand).resolves({
      Item: { status: "ACTIVE", hardCapMicroUsd: 5, spentMicroUsd: 0, reservedMicroUsd: 0 },
    });
    const denied = await repo.reserve({ ...raw, estimatedInputTokens: 1_000_000 });
    expect(denied.ok).toBe(false);
    if (denied.ok) return;
    expect(denied.error).toBe("BUDGET_EXCEEDED");
    expect(denied.events.map((event) => event.detailType)).toEqual(["BudgetBreached"]);
  });

  it("seeds a zero-spend cap and alerts when the first call of the month cannot fit", async () => {
    mock.on(TransactWriteCommand).rejects(canceled([{ Code: "ConditionalCheckFailed" }, { Code: "None" }]));
    mock.on(QueryCommand).resolves({ Items: [] });
    mock.on(GetCommand).resolves({});
    const updates: string[] = [];
    mock.on(UpdateCommand).callsFake((input) => {
      updates.push(String(input.ConditionExpression));
      return {
        Attributes: {
          hardCapMicroUsd: 50,
          spentMicroUsd: 0,
          reservedMicroUsd: 0,
          softWarnPct: 80,
        },
      };
    });
    const denied = await repo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 1_000_000,
    });
    expect(denied.ok).toBe(false);
    if (denied.ok) return;
    expect(denied.error).toBe("BUDGET_EXCEEDED");
    expect(denied.events.map((event) => event.detailType)).toEqual(["BudgetBreached"]);
    expect(updates[0]).toBe("attribute_not_exists(PK)");
    expect(updates.some((expression) => expression.includes("lastBreachAlertEpoch"))).toBe(true);
  });

  it("rejects an unknown model before writing", async () => {
    const result = await repo.reserve({ tenantId: "acme", model: "missing-model", maxOutputTokens: 10 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBe("UNKNOWN_MODEL");
    expect(mock.commandCalls(TransactWriteCommand)).toHaveLength(0);
  });

  it("prices a regional Bedrock id without treating the prefix as part of the card key", async () => {
    mock.on(TransactWriteCommand).resolves({});
    const result = await repo.reserve({
      tenantId: "acme",
      model: "us.flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 100,
      idempotencyKey: "bedrock-1",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.approvedModel).toBe("us.flagship");
    expect(result.estMicroUsd).toBe(100);

    mock.reset();
    const unknown = await repo.reserve({ tenantId: "acme", model: "jp.flagship", maxOutputTokens: 10 });
    expect(unknown.ok).toBe(false);
    if (unknown.ok) return;
    expect(unknown.error).toBe("UNKNOWN_MODEL");
  });

  it("scales >200K total context (30K input + 180K cacheRead) and stores costCategory on RESERVATION", async () => {
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
    const sonnetMock = mockClient(doc);
    sonnetMock.on(TransactWriteCommand).resolves({});
    sonnetMock.on(UpdateCommand).rejects(conditional());
    const sonnetRepo = new DynamoBudgetRepository({
      doc,
      tableName: "caps",
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: { newReservationId: () => "res_ctx" },
      rateCard: DEFAULT_RATE_CARD,
      defaultHardCapMicroUsd: 10_000_000,
    });

    const result = await sonnetRepo.reserve({
      tenantId: "acme",
      model: "claude-sonnet-4-5",
      estimatedInputTokens: 30_000,
      cacheReadTokens: 180_000,
      maxOutputTokens: 10_000,
      costCategory: "COGS",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.estMicroUsd).toBe(513_000);
    expect(result.tenantStatus).toBe("ACTIVE");

    const resPut = sonnetMock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems?.[1]?.Put?.Item;
    expect(resPut?.costCategory).toBe("COGS");
  });

  it("sets GSI1SK and expiresAtEpoch from leaseTtlSeconds: 120 without affecting dedupePut leaseTtlSeconds: 15", async () => {
    const now = new Date("2026-12-17T00:00:00.000Z");
    const nowEpoch = epochSeconds(now);
    mock.on(GetCommand).resolves({});
    mock.on(TransactWriteCommand).resolves({});

    const result = await repo.reserve({
      tenantId: "acme",
      kind: "action",
      actionName: "stripe.charge",
      estMicroUsd: 25,
      leaseTtlSeconds: 120,
      rootRunId: "root-1",
      maxRootRunMicroUsd: 100,
      actionId: "act-1",
      idempotency: { mode: "step", stepKey: "s1", leaseTtlSeconds: 15 },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.expiresAt).toBe(new Date((nowEpoch + 120) * 1000).toISOString());

    const items = mock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems ?? [];
    const resPut = items[1]?.Put?.Item;
    expect(resPut?.expiresAtEpoch).toBe(nowEpoch + 120);
    expect(resPut?.GSI1SK).toBe(nowEpoch + 120);

    const dedupeItem = items[items.length - 1]?.Put?.Item;
    expect(dedupeItem?.leaseExpiresAtEpoch).toBe(nowEpoch + 15);
    expect(dedupeItem?.ttl).toBe(nowEpoch + 15);
  });

  it("admits terminal cheap and kind: action on THROTTLED caps while returning tenantStatus: THROTTLED", async () => {
    mock.on(GetCommand).resolves({
      Item: {
        status: "THROTTLED",
        hardCapMicroUsd: 50,
        spentMicroUsd: 0,
        reservedMicroUsd: 0,
        headroomMicroUsd: 50,
      },
    });
    mock.on(TransactWriteCommand).resolves({});

    const cheapResult = await repo.reserve({
      tenantId: "acme",
      model: "cheap",
      maxOutputTokens: 0,
      estimatedInputTokens: 100,
    });
    expect(cheapResult.ok).toBe(true);
    if (!cheapResult.ok) return;
    expect(cheapResult.approvedModel).toBe("cheap");
    expect(cheapResult.downgraded).toBe(false);
    expect(cheapResult.tenantStatus).toBe("THROTTLED");
    const cheapCapClause = mock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems?.[0]?.Update;
    expect(cheapCapClause?.ConditionExpression).toContain("(#status = :active OR #status = :throttled)");

    // Action hold with fallbackModel configured on both seed and CapRecord must still admit action directly
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
    const actionMock = mockClient(doc);
    actionMock.on(UpdateCommand).rejects(conditional());
    actionMock.on(GetCommand).resolves({
      Item: {
        status: "THROTTLED",
        fallbackModel: "cheap",
        hardCapMicroUsd: 50,
        spentMicroUsd: 0,
        reservedMicroUsd: 0,
        headroomMicroUsd: 50,
      },
    });
    actionMock.on(TransactWriteCommand).resolves({});
    const actionRepo = new DynamoBudgetRepository({
      doc,
      tableName: "caps",
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: { newReservationId: () => "res_act" },
      rateCard: pair,
      tenantCaps: { acme: { hardCapMicroUsd: 50, fallbackModel: "cheap" } },
      sleep: async () => undefined,
    });

    const actionResult = await actionRepo.reserve({
      tenantId: "acme",
      kind: "action",
      actionName: "exa.search",
      estMicroUsd: 15,
    });
    expect(actionResult.ok).toBe(true);
    if (!actionResult.ok) return;
    expect(actionResult.approvedModel).toBe("action:exa.search");
    expect(actionResult.estMicroUsd).toBe(15);
    expect(actionResult.downgraded).toBe(false);
    expect(actionResult.tenantStatus).toBe("THROTTLED");

    // Over-budget action hold must deny with BUDGET_EXCEEDED rather than downgrading to 0-token cheap LLM
    actionMock.reset();
    actionMock.on(UpdateCommand).rejects(conditional());
    actionMock.on(QueryCommand).resolves({ Items: [] });
    actionMock.on(GetCommand).resolves({
      Item: {
        status: "THROTTLED",
        fallbackModel: "cheap",
        hardCapMicroUsd: 50,
        spentMicroUsd: 45,
        reservedMicroUsd: 0,
        headroomMicroUsd: 5,
      },
    });
    actionMock.on(TransactWriteCommand).rejects(
      canceled([{ Code: "ConditionalCheckFailed" }, { Code: "None" }]),
    );
    const overBudgetAction = await actionRepo.reserve({
      tenantId: "acme",
      kind: "action",
      actionName: "exa.search",
      estMicroUsd: 15,
    });
    expect(overBudgetAction.ok).toBe(false);
    if (overBudgetAction.ok) return;
    expect(overBudgetAction.error).toBe("BUDGET_EXCEEDED");
  });

  it("returns reconciling costCategory buckets, blockedBurstMicroUsd, and deniedRequestsCount from getStatus", async () => {
    mock.on(GetCommand).resolves({
      Item: {
        hardCapMicroUsd: 1_000,
        spentMicroUsd: 350,
        reservedMicroUsd: 50,
        status: "THROTTLED",
        fallbackModel: "cheap",
        preventedMicroUsd: 90,
        blockedBurstMicroUsd: 400,
        deniedRequestsCount: 3,
        cogsSpentMicroUsd: 200,
        rndSpentMicroUsd: 80,
        evalSpentMicroUsd: 50,
        unclassifiedSpentMicroUsd: 20,
      },
    });

    const status = await repo.getStatus("acme", "2026-12");
    expect(status.ok).toBe(true);
    if (!status.ok) return;
    expect(status.body).toEqual({
      tenantId: "acme",
      period: "2026-12",
      hardCapMicroUsd: 1_000,
      spentMicroUsd: 350,
      reservedMicroUsd: 50,
      remainingMicroUsd: 600,
      status: "THROTTLED",
      fallbackModel: "cheap",
      preventedMicroUsd: 90,
      blockedBurstMicroUsd: 400,
      deniedRequestsCount: 3,
      cogsSpentMicroUsd: 200,
      rndSpentMicroUsd: 80,
      evalSpentMicroUsd: 50,
      unclassifiedSpentMicroUsd: 20,
    });
  });

  it("attributes writeFallback root_run cancellations to scope: root_run instead of child run", async () => {
    // 1) Both child runId (index 2) and rootRunId (index 3) present; primary fails on monthly cap (index 0),
    // fallback fits monthly cap and child run, but fails only at index 3 (root_run).
    let transacts = 0;
    mock.on(TransactWriteCommand).callsFake(() => {
      transacts += 1;
      if (transacts === 1) {
        throw canceled([
          { Code: "ConditionalCheckFailed" },
          { Code: "None" },
          { Code: "None" },
          { Code: "None" },
        ]);
      }
      throw canceled([
        { Code: "None" },
        { Code: "None" },
        { Code: "None" },
        { Code: "ConditionalCheckFailed" },
      ]);
    });
    mock.on(QueryCommand).resolves({ Items: [] });
    mock.on(GetCommand).callsFake((input) => {
      const pk = String(input.Key?.PK ?? "");
      if (pk === "TENANT#acme") {
        return {
          Item: {
            status: "ACTIVE",
            hardCapMicroUsd: 50,
            spentMicroUsd: 0,
            reservedMicroUsd: 0,
          },
        };
      }
      if (pk === "TENANT#acme#RUN#root-1") {
        return {
          Item: {
            hardCapMicroUsd: 15,
            spentMicroUsd: 10,
            reservedMicroUsd: 0,
          },
        };
      }
      return {};
    });

    const deniedWithChild = await repo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 100, // flagship = 100 > 50 cap; fallback cheap = 10 <= 50 cap
      runId: "child-1",
      runHardCapMicroUsd: 50,
      rootRunId: "root-1",
      maxRootRunMicroUsd: 15,
    });
    expect(deniedWithChild.ok).toBe(false);
    if (!deniedWithChild.ok) {
      expect(deniedWithChild.httpStatus).toBe(429);
      expect(deniedWithChild.error).toBe("RUN_BUDGET_EXCEEDED");
      expect(deniedWithChild.body).toMatchObject({
        error: "RUN_BUDGET_EXCEEDED",
        tenantId: "acme",
        runId: "child-1",
        scope: "root_run",
        rootRunId: "root-1",
        hardCapMicroUsd: 15,
        spentMicroUsd: 10,
        reservedMicroUsd: 0,
        requestedMicroUsd: 10,
      });
    }

    // 2) Only rootRunId present (no child runId -> rootIndex = 2)
    transacts = 0;
    mock.on(TransactWriteCommand).callsFake(() => {
      transacts += 1;
      if (transacts === 1) {
        throw canceled([{ Code: "ConditionalCheckFailed" }, { Code: "None" }, { Code: "None" }]);
      }
      throw canceled([{ Code: "None" }, { Code: "None" }, { Code: "ConditionalCheckFailed" }]);
    });

    const deniedRootOnly = await repo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 100,
      rootRunId: "root-1",
      maxRootRunMicroUsd: 15,
    });
    expect(deniedRootOnly.ok).toBe(false);
    if (!deniedRootOnly.ok) {
      expect(deniedRootOnly.error).toBe("RUN_BUDGET_EXCEEDED");
      expect(deniedRootOnly.body).toMatchObject({
        scope: "root_run",
        rootRunId: "root-1",
        hardCapMicroUsd: 15,
        requestedMicroUsd: 10,
      });
    }
  });

  it("re-reads the reservation period cap in resolveDuplicate when knownCap is from a newer billing period", async () => {
    const janDoc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
    const janMock = mockClient(janDoc);
    janMock.on(UpdateCommand).rejects(conditional());
    const janRepo = new DynamoBudgetRepository({
      doc: janDoc,
      tableName: "caps",
      clock: { now: () => new Date("2027-01-01T00:01:00.000Z") },
      ids: { newReservationId: () => "res_jan" },
      rateCard: pair,
      defaultHardCapMicroUsd: 50,
      sleep: async () => undefined,
    });

    const cheapFp = requestFingerprint({
      tenantId: "acme",
      model: "cheap",
      maxOutputTokens: 0,
      estimatedInputTokens: 100,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      maxIdenticalStepRepeats: 3,
    });

    janMock.on(TransactWriteCommand).rejects(
      canceled([{ Code: "None" }, { Code: "ConditionalCheckFailed" }]),
    );
    janMock.on(GetCommand).callsFake((input) => {
      const pk = String(input.Key?.PK ?? "");
      const sk = String(input.Key?.SK ?? "");
      if (pk === "TENANT#acme" && sk === "CAP#2027-01") {
        return {
          Item: {
            period: "2027-01",
            status: "ACTIVE",
            hardCapMicroUsd: 50,
            spentMicroUsd: 0,
            reservedMicroUsd: 0,
          },
        };
      }
      if (pk === "TENANT#acme" && sk === "CAP#2026-12") {
        return {
          Item: {
            period: "2026-12",
            status: "THROTTLED",
            hardCapMicroUsd: 50,
            spentMicroUsd: 45,
            reservedMicroUsd: 0,
          },
        };
      }
      if (pk.startsWith("RES#")) {
        return {
          Item: {
            status: "OPEN",
            requestFingerprint: cheapFp,
            estMicroUsd: 10,
            approvedModel: "cheap",
            requestedModel: "cheap",
            period: "2026-12",
            expiresAtEpoch: 1_800_000_000,
          },
        };
      }
      return {};
    });

    const duplicate = await janRepo.reserve({
      tenantId: "acme",
      model: "cheap",
      maxOutputTokens: 0,
      estimatedInputTokens: 100,
      idempotencyKey: "cross-month-1",
    });
    expect(duplicate.ok).toBe(true);
    if (!duplicate.ok) return;
    expect(duplicate.idempotent).toBe(true);
    expect(duplicate.period).toBe("2026-12");
    expect(duplicate.tenantStatus).toBe("THROTTLED");
  });

  it("rejects terminal cheap and kind: action with 429 TENANT_FROZEN when the monthly cap is FROZEN", async () => {
    mock.on(QueryCommand).resolves({ Items: [] });
    mock.on(GetCommand).resolves({
      Item: {
        status: "FROZEN",
        hardCapMicroUsd: 50,
        spentMicroUsd: 0,
        reservedMicroUsd: 0,
        headroomMicroUsd: 50,
      },
    });
    mock.on(TransactWriteCommand).rejects(
      canceled([{ Code: "ConditionalCheckFailed" }, { Code: "None" }]),
    );

    const frozenCheap = await repo.reserve({
      tenantId: "acme",
      model: "cheap",
      maxOutputTokens: 0,
      estimatedInputTokens: 100,
    });
    expect(frozenCheap.ok).toBe(false);
    if (!frozenCheap.ok) {
      expect(frozenCheap.httpStatus).toBe(429);
      expect(frozenCheap.error).toBe("TENANT_FROZEN");
      expect(frozenCheap.events).toEqual([]);
    }

    const frozenAction = await repo.reserve({
      tenantId: "acme",
      kind: "action",
      actionName: "exa.search",
      estMicroUsd: 15,
    });
    expect(frozenAction.ok).toBe(false);
    if (!frozenAction.ok) {
      expect(frozenAction.httpStatus).toBe(429);
      expect(frozenAction.error).toBe("TENANT_FROZEN");
      expect(frozenAction.events).toEqual([]);
    }
  });

  it("rejects model: constructor with 400 UNKNOWN_MODEL and seeds tenantId: constructor safely", async () => {
    const protoModel = await repo.reserve({
      tenantId: "acme",
      model: "constructor",
      maxOutputTokens: 10,
    });
    expect(protoModel.ok).toBe(false);
    if (!protoModel.ok) {
      expect(protoModel.httpStatus).toBe(400);
      expect(protoModel.error).toBe("UNKNOWN_MODEL");
    }

    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
    const protoMock = mockClient(doc);
    protoMock.on(UpdateCommand).rejects(conditional());
    protoMock.on(TransactWriteCommand).resolves({});
    const protoRepo = new DynamoBudgetRepository({
      doc,
      tableName: "caps",
      clock: { now: () => new Date("2026-12-17T00:00:00.000Z") },
      ids: { newReservationId: () => "res_proto" },
      rateCard: pair,
      defaultHardCapMicroUsd: 500,
      tenantCaps: { acme: { hardCapMicroUsd: 50, fallbackModel: "cheap" } },
      sleep: async () => undefined,
    });

    const protoTenant = await protoRepo.reserve({
      tenantId: "constructor",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 100,
    });
    expect(protoTenant.ok).toBe(true);
    const capValues =
      protoMock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems?.[0]?.Update
        ?.ExpressionAttributeValues;
    expect(capValues?.[":seedCap"]).toBe(500);
  });

  it("scopes DEDUPE partition key by tenantId and retries cleanly on transient dedupe slot race instead of misclassifying as RUN_BUDGET_EXCEEDED", async () => {
    let transacts = 0;
    mock.on(TransactWriteCommand).callsFake(() => {
      transacts += 1;
      if (transacts === 1) {
        throw canceled([
          { Code: "None" },
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
        ]);
      }
      return {};
    });
    mock.on(GetCommand).callsFake((input) => {
      const pk = String(input.Key?.PK ?? "");
      if (pk.includes("DEDUPE#")) {
        // Released or absent on re-check after transient slot race
        return transacts === 0
          ? {}
          : {
              Item: {
                PK: pk,
                SK: "META",
                dedupeKey: pk.split("#DEDUPE#")[1] ?? "k",
                tenantId: "acme",
                status: "RELEASED",
                leaseExpiresAtEpoch: 0,
                ttl: 1_800_000_000,
                holdMicroUsd: 20,
                receiptTtlSeconds: 86_400,
              },
            };
      }
      return {};
    });

    const result = await repo.reserve({
      tenantId: "acme",
      kind: "action",
      actionName: "stripe.charge",
      estMicroUsd: 20,
      actionId: "act-1",
      idempotency: { mode: "run" },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.httpStatus).toBe(200);
    expect(transacts).toBe(2);

    const firstTxItems = mock.commandCalls(TransactWriteCommand)[0]?.args[0]?.input.TransactItems ?? [];
    expect(firstTxItems).toHaveLength(3);
    const dedupePutItem = firstTxItems[2]?.Put?.Item;
    expect(String(dedupePutItem?.PK ?? "")).toMatch(/^TENANT#acme#DEDUPE#[0-9a-f]{64}$/);

    // Persistent dedupe slot failure across both attempts fails closed with 409 IN_FLIGHT_CONFLICT (not 429 RUN_BUDGET_EXCEEDED)
    mock.reset();
    mock.on(UpdateCommand).rejects(conditional());
    mock.on(GetCommand).resolves({});
    mock.on(TransactWriteCommand).rejects(
      canceled([
        { Code: "None" },
        { Code: "None" },
        { Code: "None" },
        { Code: "ConditionalCheckFailed" },
      ]),
    );
    const persistentConflict = await repo.reserve({
      tenantId: "acme",
      kind: "action",
      actionName: "stripe.charge",
      estMicroUsd: 20,
      rootRunId: "root-1",
      maxRootRunMicroUsd: 100,
      actionId: "act-1",
      idempotency: { mode: "run" },
    });
    expect(persistentConflict.ok).toBe(false);
    if (!persistentConflict.ok) {
      expect(persistentConflict.httpStatus).toBe(409);
      expect(persistentConflict.error).toBe("IN_FLIGHT_CONFLICT");
    }
  });

  it("isRootRunCancellation returns true when rootIndex and dedupeIndex fail simultaneously without runIndex failing", () => {
    const withBothRunsAndDedupe = {
      tenantId: "acme",
      model: "action:stripe.charge",
      kind: "action" as const,
      actionName: "stripe.charge",
      maxOutputTokens: 0,
      estimatedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      maxIdenticalStepRepeats: 3,
      estMicroUsd: 50,
      runId: "child-1",
      runHardCapMicroUsd: 500,
      rootRunId: "root-1",
      maxRootRunMicroUsd: 100,
      dedupeKey: "dk_1",
    };
    const fullLayout = { runIndex: 2, rootIndex: 3, dedupeIndex: 4 };

    expect(
      isRootRunCancellation(
        withBothRunsAndDedupe,
        [
          { Code: "None" },
          { Code: "None" },
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
          { Code: "ConditionalCheckFailed" },
        ],
        fullLayout,
      ),
    ).toBe(true);

    expect(
      isRootRunCancellation(
        withBothRunsAndDedupe,
        [
          { Code: "None" },
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
          { Code: "ConditionalCheckFailed" },
          { Code: "ConditionalCheckFailed" },
        ],
        fullLayout,
      ),
    ).toBe(false);

    expect(
      isRootRunCancellation(
        withBothRunsAndDedupe,
        [
          { Code: "ConditionalCheckFailed" },
          { Code: "None" },
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
          { Code: "None" },
        ],
        fullLayout,
      ),
    ).toBe(false);

    const rootAndDedupeOnly = {
      tenantId: "acme",
      model: "action:stripe.charge",
      kind: "action" as const,
      actionName: "stripe.charge",
      maxOutputTokens: 0,
      estimatedInputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      maxIdenticalStepRepeats: 3,
      estMicroUsd: 50,
      rootRunId: "root-1",
      maxRootRunMicroUsd: 100,
      dedupeKey: "dk_1",
    };
    expect(
      isRootRunCancellation(
        rootAndDedupeOnly,
        [
          { Code: "None" },
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
          { Code: "ConditionalCheckFailed" },
        ],
        { rootIndex: 2, dedupeIndex: 3 },
      ),
    ).toBe(true);
  });

  it("shadow mode (global and per-tenant SHADOW) delegates to core classifyShadowVerdict, returns shadowMode: true, admits over-cap/frozen/run-cap/loop/downgrade requests with negative-headroom write, preserves paid-action dedupe, replays shadow metadata on idempotency, and enforces immediately on cutover", async () => {
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
    const liveMock = mockClient(doc);
    let currentNow = new Date("2026-12-17T00:00:00.000Z");
    let idSeq = 0;

    const makeRepo = (extra: Partial<ConstructorParameters<typeof DynamoBudgetRepository>[0]>) =>
      new DynamoBudgetRepository({
        doc,
        tableName: "caps",
        clock: { now: () => currentNow },
        ids: {
          newReservationId: () => {
            idSeq += 1;
            return `res_sh_${idSeq}`;
          },
        },
        rateCard: pair,
        defaultHardCapMicroUsd: 100,
        softWarnPct: 80,
        autoThrottleOnSoftWarn: true,
        sleep: async () => undefined,
        ...extra,
      });

    const store = new Map<string, Record<string, unknown>>();
    const keyOf = (key: Record<string, unknown> | undefined): string =>
      `${String(key?.PK ?? "")}::${String(key?.SK ?? "")}`;

    const applyCapUpdate = (
      prev: Record<string, unknown>,
      upd: string,
      vals: Record<string, unknown>,
    ): Record<string, unknown> => {
      const hard = Number(prev.hardCapMicroUsd ?? vals[":seedCap"] ?? 100);
      let reserved = Number(prev.reservedMicroUsd ?? 0);
      let spent = Number(prev.spentMicroUsd ?? 0);
      let headroom = Number(prev.headroomMicroUsd ?? hard);
      let wouldBlock = prev.wouldBlockMicroUsd === undefined ? undefined : Number(prev.wouldBlockMicroUsd);
      let shadowDenied = prev.shadowDeniedCount === undefined ? undefined : Number(prev.shadowDeniedCount);
      let shadowDowngraded =
        prev.shadowDowngradedCount === undefined ? undefined : Number(prev.shadowDowngradedCount);
      let prevented = prev.preventedMicroUsd === undefined ? undefined : Number(prev.preventedMicroUsd);

      if (upd.includes("reservedMicroUsd = reservedMicroUsd - :est")) {
        reserved -= Number(vals[":est"] ?? 0);
      } else if (upd.includes("reservedMicroUsd") && upd.includes("+ :est")) {
        reserved += Number(vals[":est"] ?? 0);
      }
      if (upd.includes("spentMicroUsd = spentMicroUsd + :actual")) {
        spent += Number(vals[":actual"] ?? 0);
      }
      if (upd.includes("headroomMicroUsd = headroomMicroUsd + :refund")) {
        headroom += Number(vals[":refund"] ?? 0);
      } else if (upd.includes("headroomMicroUsd = headroomMicroUsd + :est")) {
        headroom += Number(vals[":est"] ?? 0);
      } else if (upd.includes("headroomMicroUsd = headroomMicroUsd - :actual")) {
        headroom -= Number(vals[":actual"] ?? 0);
      } else if (upd.includes("headroomMicroUsd") && upd.includes("- :est")) {
        headroom -= Number(vals[":est"] ?? 0);
      }
      if (upd.includes("wouldBlockMicroUsd")) {
        wouldBlock = (wouldBlock ?? 0) + Number(vals[":est"] ?? 0);
      }
      if (upd.includes("shadowDeniedCount")) {
        shadowDenied = (shadowDenied ?? 0) + Number(vals[":one"] ?? 1);
      }
      if (upd.includes("shadowDowngradedCount")) {
        shadowDowngraded = (shadowDowngraded ?? 0) + Number(vals[":one"] ?? 1);
      }
      if (upd.includes("preventedMicroUsd")) {
        prevented = (prevented ?? 0) + Number(vals[":inc"] ?? vals[":prevented"] ?? 0);
      }
      const next: Record<string, unknown> = {
        ...prev,
        hardCapMicroUsd: hard,
        spentMicroUsd: spent,
        reservedMicroUsd: reserved,
        headroomMicroUsd: headroom,
        status: (prev.status as string | undefined) ?? (vals[":active"] as string | undefined) ?? "ACTIVE",
        softWarnPct: Number(prev.softWarnPct ?? vals[":softWarn"] ?? 80),
        ...(prev.softWarnHeadroomMicroUsd !== undefined || vals[":warnAt"] !== undefined
          ? { softWarnHeadroomMicroUsd: Number(prev.softWarnHeadroomMicroUsd ?? vals[":warnAt"]) }
          : {}),
        ...(wouldBlock === undefined ? {} : { wouldBlockMicroUsd: wouldBlock }),
        ...(shadowDenied === undefined ? {} : { shadowDeniedCount: shadowDenied }),
        ...(shadowDowngraded === undefined ? {} : { shadowDowngradedCount: shadowDowngraded }),
        ...(prevented === undefined ? {} : { preventedMicroUsd: prevented }),
      };
      return next;
    };

    liveMock.on(GetCommand).callsFake((input) => {
      const found = store.get(keyOf(input.Key));
      return found ? { Item: { ...found } } : {};
    });

    liveMock.on(QueryCommand).callsFake((input) => {
      const gsiPk = input.ExpressionAttributeValues?.[":pk"];
      const nowEpochVal = Number(input.ExpressionAttributeValues?.[":now"] ?? 0);
      const matches: Record<string, unknown>[] = [];
      for (const item of store.values()) {
        if (item.GSI1PK === gsiPk && typeof item.GSI1SK === "number" && item.GSI1SK <= nowEpochVal) {
          matches.push({ ...item });
        }
      }
      return { Items: matches };
    });

    liveMock.on(UpdateCommand).callsFake((input) => {
      const k = keyOf(input.Key);
      const existing = store.get(k);
      const cond = String(input.ConditionExpression ?? "");
      const upd = String(input.UpdateExpression ?? "");
      const vals = input.ExpressionAttributeValues ?? {};

      if (cond.includes("attribute_exists(PK)") && !existing) {
        throw conditional();
      }
      if (cond.includes("attribute_not_exists(PK)") && existing) {
        throw conditional();
      }
      if (cond.includes("attribute_not_exists(lastWarnAlertEpoch)")) {
        if (
          !existing ||
          existing.lastWarnAlertEpoch !== undefined ||
          existing.softWarnHeadroomMicroUsd === undefined ||
          Number(existing.headroomMicroUsd) > Number(existing.softWarnHeadroomMicroUsd)
        ) {
          throw Object.assign(conditional(), existing ? { Item: { ...existing } } : {});
        }
        if (cond.includes("#status = :active") && existing.status !== "ACTIVE") {
          throw Object.assign(conditional(), { Item: { ...existing } });
        }
        const next = {
          ...existing,
          lastWarnAlertEpoch: vals[":now"],
          ...(upd.includes("#status = :throttled") ? { status: "THROTTLED" } : {}),
        };
        store.set(k, next);
        return { Attributes: { ...next } };
      }
      if (cond.includes("lastBreachAlertEpoch")) {
        if (
          !existing ||
          (existing.lastBreachAlertEpoch !== undefined &&
            Number(existing.lastBreachAlertEpoch) > Number(vals[":cutoff"]))
        ) {
          throw conditional();
        }
        const next = { ...existing, lastBreachAlertEpoch: vals[":now"] };
        store.set(k, next);
        return { Attributes: { ...next } };
      }
      if (upd.includes("preventedMicroUsd")) {
        if (!existing) throw conditional();
        const next = applyCapUpdate(existing, upd, vals);
        store.set(k, next);
        return { Attributes: { ...next } };
      }
      if (cond.includes("reservedMicroUsd >= :est")) {
        const est = Number(vals[":est"] ?? 0);
        if (!existing || Number(existing.reservedMicroUsd ?? 0) < est) throw conditional();
        store.set(k, {
          ...existing,
          reservedMicroUsd: Number(existing.reservedMicroUsd ?? 0) - est,
          headroomMicroUsd: Number(existing.headroomMicroUsd ?? 0) + est,
        });
        return {};
      }
      if (cond === "attribute_not_exists(PK)" && upd.includes("hardCapMicroUsd = :seed")) {
        const seeded = {
          PK: input.Key?.PK,
          SK: input.Key?.SK,
          tenantId: vals[":tenant"],
          period: vals[":period"],
          hardCapMicroUsd: vals[":seed"],
          spentMicroUsd: 0,
          reservedMicroUsd: 0,
          headroomMicroUsd: vals[":seed"],
          status: "ACTIVE",
          softWarnPct: vals[":pct"],
          updatedAt: vals[":now"],
        };
        store.set(k, seeded);
        return { Attributes: seeded };
      }
      return {};
    });

    liveMock.on(TransactWriteCommand).callsFake((input) => {
      const txItems = input.TransactItems ?? [];
      const reasons: { Code: string }[] = [];
      let failed = false;

      for (const entry of txItems) {
        if (entry.Put) {
          const k = keyOf(entry.Put.Item);
          const existing = store.get(k);
          const cond = String(entry.Put.ConditionExpression ?? "");
          const vals = entry.Put.ExpressionAttributeValues ?? {};
          let ok = true;
          if (cond === "attribute_not_exists(PK)" && existing !== undefined) {
            ok = false;
          } else if (cond.includes("leaseExpiresAtEpoch") && existing !== undefined) {
            const st = existing.status;
            const nowVal = Number(vals[":now"] ?? 0);
            const canOverwrite =
              st === "RELEASED" ||
              (st === "IN_FLIGHT" && Number(existing.leaseExpiresAtEpoch ?? 0) <= nowVal) ||
              (st === "COMMITTED" && Number(existing.ttl ?? 0) <= nowVal);
            if (!canOverwrite) ok = false;
          }
          reasons.push({ Code: ok ? "None" : "ConditionalCheckFailed" });
          if (!ok) failed = true;
          continue;
        }
        if (entry.Update) {
          const k = keyOf(entry.Update.Key);
          const existing = store.get(k);
          const cond = String(entry.Update.ConditionExpression ?? "");
          const vals = entry.Update.ExpressionAttributeValues ?? {};
          let ok = true;
          if (cond === "attribute_exists(PK)" && !existing) {
            ok = false;
          } else if (cond.includes("headroomMicroUsd >= :est")) {
            const est = Number(vals[":est"] ?? 0);
            const allowThrottled = cond.includes(":throttled");
            if (!existing) {
              if (!cond.includes("attribute_not_exists(PK)")) {
                ok = false;
              } else if (cond.includes(":est <= :seedCap") && est > Number(vals[":seedCap"] ?? 0)) {
                ok = false;
              }
            } else {
              if (cond.includes("#status = :active")) {
                const statusOk =
                  existing.status === "ACTIVE" || (allowThrottled && existing.status === "THROTTLED");
                if (!statusOk) ok = false;
              }
              if (Number(existing.headroomMicroUsd ?? 0) < est) ok = false;
            }
          } else if (cond.includes("#status = :open")) {
            if (existing?.status !== "OPEN") ok = false;
            if (
              cond.includes("expiresAtEpoch <= :nowEpoch") &&
              Number(existing?.expiresAtEpoch ?? 0) > Number(vals[":nowEpoch"] ?? 0)
            ) {
              ok = false;
            }
          } else if (cond.includes("reservedMicroUsd >= :est")) {
            if (!existing || Number(existing.reservedMicroUsd ?? 0) < Number(vals[":est"] ?? 0)) {
              ok = false;
            }
          } else if (cond.includes("reservationId = :resId")) {
            if (existing?.reservationId !== vals[":resId"]) ok = false;
          }
          reasons.push({ Code: ok ? "None" : "ConditionalCheckFailed" });
          if (!ok) failed = true;
          continue;
        }
        reasons.push({ Code: "None" });
      }
      if (failed) throw canceled(reasons);

      for (const entry of txItems) {
        if (entry.Put?.Item) {
          store.set(keyOf(entry.Put.Item), { ...entry.Put.Item });
          continue;
        }
        if (!entry.Update) continue;
        const k = keyOf(entry.Update.Key);
        const pk = String(entry.Update.Key?.PK ?? "");
        const sk = String(entry.Update.Key?.SK ?? "");
        const vals = entry.Update.ExpressionAttributeValues ?? {};
        const upd = String(entry.Update.UpdateExpression ?? "");
        const prev = store.get(k) ?? { PK: pk, SK: sk };

        if (pk.startsWith("RES#")) {
          const nextStatus = (vals[":next"] ?? vals[":expired"] ?? prev.status) as string;
          const next: Record<string, unknown> = {
            ...prev,
            status: nextStatus,
            ...(vals[":actual"] !== undefined ? { actualMicroUsd: vals[":actual"] } : {}),
            ...(vals[":now"] !== undefined ? { settledAt: vals[":now"] } : {}),
          };
          if (upd.includes("REMOVE GSI1PK, GSI1SK")) {
            delete next.GSI1PK;
            delete next.GSI1SK;
          }
          store.set(k, next);
        } else if (sk.startsWith("CAP#")) {
          store.set(k, applyCapUpdate(prev, upd, vals));
        } else if (pk.includes("#RUN#")) {
          const hard = Number(prev.hardCapMicroUsd ?? vals[":runCap"] ?? 100);
          let reserved = Number(prev.reservedMicroUsd ?? 0);
          let spent = Number(prev.spentMicroUsd ?? 0);
          let headroom = Number(prev.headroomMicroUsd ?? hard);
          if (upd.includes("reservedMicroUsd = reservedMicroUsd - :est")) {
            reserved -= Number(vals[":est"] ?? 0);
          } else if (upd.includes("+ :est")) {
            reserved += Number(vals[":est"] ?? 0);
            headroom -= Number(vals[":est"] ?? 0);
          }
          if (upd.includes("spentMicroUsd = spentMicroUsd + :actual")) {
            spent += Number(vals[":actual"] ?? 0);
          }
          if (upd.includes("headroomMicroUsd = headroomMicroUsd + :refund")) {
            headroom += Number(vals[":refund"] ?? 0);
          }
          store.set(k, {
            ...prev,
            hardCapMicroUsd: hard,
            reservedMicroUsd: reserved,
            spentMicroUsd: spent,
            headroomMicroUsd: headroom,
            ...(vals[":window"] === undefined ? {} : { recentFingerprints: vals[":window"] }),
          });
        } else if (pk.includes("#DEDUPE#")) {
          store.set(k, {
            ...prev,
            ...(vals[":committed"] !== undefined && upd.includes(":committed")
              ? { status: "COMMITTED", cachedReceipt: vals[":cached"], receiptSummary: vals[":summary"] }
              : { status: "RELEASED" }),
            ttl: vals[":ttl"],
          });
        }
      }
      return {};
    });

    // 1. Missing cap with seedCap = 0 is NEVER shadowed (404 TENANT_CAP_NOT_FOUND)
    const noSeedShadowRepo = makeRepo({ enforcementMode: "shadow", defaultHardCapMicroUsd: 0 });
    const missingCap = await noSeedShadowRepo.reserve({
      tenantId: "unseeded",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 10,
    });
    expect(missingCap.ok).toBe(false);
    if (!missingCap.ok) {
      expect(missingCap.httpStatus).toBe(404);
      expect(missingCap.error).toBe("TENANT_CAP_NOT_FOUND");
    }

    // 2. Global shadow mode: normal within-budget request, soft-warn throttled downgrade, cap-overflow downgrade, over-cap + reclaim, idempotency replay, frozen, run-cap, loop, and paid-action dedupe
    const globalShadowRepo = makeRepo({ enforcementMode: "shadow", defaultHardCapMicroUsd: 100 });

    // 2a. Within budget (85 micro-USD crosses 80% soft warn, emits BudgetThresholdReached WITHOUT mutating CAP.status to THROTTLED)
    const within = await globalShadowRepo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 85,
      leaseTtlSeconds: 60,
    });
    expect(within.ok).toBe(true);
    if (!within.ok) return;
    expect(within.shadowMode).toBe(true);
    expect(within.shadowDecision).toBeUndefined();
    expect(within.approvedModel).toBe("flagship");
    expect(within.downgraded).toBe(false);
    expect(within.tenantStatus).toBe("ACTIVE");
    expect(within.events.map((e) => e.detailType)).toEqual(["BudgetThresholdReached"]);
    expect(store.get("TENANT#acme::CAP#2026-12")?.status).toBe("ACTIVE");

    // 2b. Soft-warn crossed in global shadow with autoThrottleOnSoftWarn: 10 micro-USD flagship fits remaining 15, cheap=1 fits -> WOULD_DOWNGRADE / THROTTLED_DOWNGRADE
    const softWarnTierDown = await globalShadowRepo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 10,
    });
    expect(softWarnTierDown.ok).toBe(true);
    if (!softWarnTierDown.ok) return;
    expect(softWarnTierDown.shadowMode).toBe(true);
    expect(softWarnTierDown.shadowDecision).toBe("WOULD_DOWNGRADE");
    expect(softWarnTierDown.shadowReason).toBe("THROTTLED_DOWNGRADE");
    expect(softWarnTierDown.suggestedModel).toBe("cheap");
    expect(softWarnTierDown.approvedModel).toBe("flagship");
    expect(softWarnTierDown.downgraded).toBe(false);
    await globalShadowRepo.settle({
      reservationId: softWarnTierDown.reservationId,
      actualMicroUsd: 10,
      outcome: "COMPLETED",
    });

    // 2c. Lazy reclaim before over-cap classification: advance past 60s so `within` (85 micro-USD) is expired!
    // Without reclaim, 85 reserved + 10 spent + 50 primary = 145 > 100 would falsely record WOULD_DENY!
    // With reclaim, 85 is reclaimed -> 10 spent + 50 primary = 60 <= 100 -> clean shadow admission with NO shadowDecision!
    currentNow = new Date("2026-12-17T00:02:00.000Z");
    const afterReclaim = await globalShadowRepo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 50,
    });
    expect(afterReclaim.ok).toBe(true);
    if (!afterReclaim.ok) return;
    expect(afterReclaim.shadowMode).toBe(true);
    expect(afterReclaim.shadowDecision).toBeUndefined();
    expect(store.get("TENANT#acme::CAP#2026-12")?.wouldBlockMicroUsd).toBeUndefined();

    // 2d. Cap overflow where rescue cheap (8) fits remaining 40 (spent=10, reserved=50, cap=100), flagship (80) overflows -> WOULD_DOWNGRADE / CAP_OVERFLOW_DOWNGRADE + negative headroom (-40)
    const overflowDowngrade = await globalShadowRepo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 80,
    });
    expect(overflowDowngrade.ok).toBe(true);
    if (!overflowDowngrade.ok) return;
    expect(overflowDowngrade.shadowMode).toBe(true);
    expect(overflowDowngrade.shadowDecision).toBe("WOULD_DOWNGRADE");
    expect(overflowDowngrade.shadowReason).toBe("CAP_OVERFLOW_DOWNGRADE");
    expect(overflowDowngrade.suggestedModel).toBe("cheap");
    expect(overflowDowngrade.approvedModel).toBe("flagship");
    expect(overflowDowngrade.estMicroUsd).toBe(80);
    expect(store.get("TENANT#acme::CAP#2026-12")?.headroomMicroUsd).toBe(-40);
    expect(store.get("TENANT#acme::CAP#2026-12")?.shadowDowngradedCount).toBe(2);

    // Settle overflowDowngrade at 70 -> spent = 80, reserved = 50, headroom = -30 (80 + 50 + (-30) === 100!)
    const settledOverflow = await globalShadowRepo.settle({
      reservationId: overflowDowngrade.reservationId,
      actualMicroUsd: 70,
      outcome: "COMPLETED",
    });
    expect(settledOverflow.ok).toBe(true);
    expect(store.get("TENANT#acme::CAP#2026-12")).toMatchObject({
      hardCapMicroUsd: 100,
      spentMicroUsd: 80,
      reservedMicroUsd: 50,
      headroomMicroUsd: -30,
    });

    // 2e. Genuinely over cap (spent=80, reserved=50 -> neither flagship=100 nor cheap=10 fits) -> WOULD_DENY / BUDGET_EXCEEDED + BudgetBreached + idempotency replay
    const overCap = await globalShadowRepo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 100,
      idempotencyKey: "shadow-idem-1",
    });
    expect(overCap.ok).toBe(true);
    if (!overCap.ok) return;
    expect(overCap.shadowMode).toBe(true);
    expect(overCap.shadowDecision).toBe("WOULD_DENY");
    expect(overCap.shadowReason).toBe("BUDGET_EXCEEDED");
    expect(overCap.tenantStatus).toBe("ACTIVE");
    expect(overCap.events.map((e) => e.detailType)).toEqual(["BudgetBreached"]);
    expect(store.get("TENANT#acme::CAP#2026-12")).toMatchObject({
      wouldBlockMicroUsd: 100,
      shadowDeniedCount: 1,
      headroomMicroUsd: -130,
    });

    const overCapReplay = await globalShadowRepo.reserve({
      tenantId: "acme",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 100,
      idempotencyKey: "shadow-idem-1",
    });
    expect(overCapReplay.ok).toBe(true);
    if (!overCapReplay.ok) return;
    expect(overCapReplay.idempotent).toBe(true);
    expect(overCapReplay.reservationId).toBe(overCap.reservationId);
    expect(overCapReplay.shadowMode).toBe(true);
    expect(overCapReplay.shadowDecision).toBe("WOULD_DENY");
    expect(overCapReplay.shadowReason).toBe("BUDGET_EXCEEDED");
    expect(overCapReplay.tenantStatus).toBe("ACTIVE");
    expect(overCapReplay.events).toEqual([]);
    expect(store.get("TENANT#acme::CAP#2026-12")?.shadowDeniedCount).toBe(1);
    expect(store.get("TENANT#acme::CAP#2026-12")?.wouldBlockMicroUsd).toBe(100);

    // 2f. FROZEN tenant under global shadow mode omits tenantStatus and keeps FROZEN intact
    store.set("TENANT#frozen-co::CAP#2026-12", {
      PK: "TENANT#frozen-co",
      SK: "CAP#2026-12",
      tenantId: "frozen-co",
      period: "2026-12",
      hardCapMicroUsd: 500,
      spentMicroUsd: 0,
      reservedMicroUsd: 0,
      headroomMicroUsd: 500,
      status: "FROZEN",
      softWarnPct: 80,
      softWarnHeadroomMicroUsd: 100,
    });
    const frozenShadow = await globalShadowRepo.reserve({
      tenantId: "frozen-co",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 20,
      idempotencyKey: "frozen-idem-1",
    });
    expect(frozenShadow.ok).toBe(true);
    if (!frozenShadow.ok) return;
    expect(frozenShadow.shadowMode).toBe(true);
    expect(frozenShadow.shadowDecision).toBe("WOULD_DENY");
    expect(frozenShadow.shadowReason).toBe("TENANT_FROZEN");
    expect(frozenShadow.tenantStatus).toBeUndefined();
    expect(store.get("TENANT#frozen-co::CAP#2026-12")?.status).toBe("FROZEN");

    const frozenReplay = await globalShadowRepo.reserve({
      tenantId: "frozen-co",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 20,
      idempotencyKey: "frozen-idem-1",
    });
    expect(frozenReplay.ok).toBe(true);
    if (!frozenReplay.ok) return;
    expect(frozenReplay.idempotent).toBe(true);
    expect(frozenReplay.shadowMode).toBe(true);
    expect(frozenReplay.shadowDecision).toBe("WOULD_DENY");
    expect(frozenReplay.shadowReason).toBe("TENANT_FROZEN");
    expect(frozenReplay.tenantStatus).toBeUndefined();

    // 2g. Run budget exceeded in shadow mode -> WOULD_DENY / RUN_BUDGET_EXCEEDED with negative RUN headroom
    const runExceeded = await globalShadowRepo.reserve({
      tenantId: "run-co",
      model: "flagship",
      maxOutputTokens: 0,
      estimatedInputTokens: 60,
      runId: "r-over",
      runHardCapMicroUsd: 25,
    });
    expect(runExceeded.ok).toBe(true);
    if (!runExceeded.ok) return;
    expect(runExceeded.shadowMode).toBe(true);
    expect(runExceeded.shadowDecision).toBe("WOULD_DENY");
    expect(runExceeded.shadowReason).toBe("RUN_BUDGET_EXCEEDED");
    expect(store.get("TENANT#run-co#RUN#r-over::META")?.headroomMicroUsd).toBe(-35);

    // 2h. Paid-action dedupe is NEVER bypassed in shadow mode (IN_FLIGHT_CONFLICT + DEDUPED_REPLAY)
    const actionReq = {
      tenantId: "run-co",
      kind: "action" as const,
      actionName: "stripe.charge",
      estMicroUsd: 15,
      runId: "r-act",
      runHardCapMicroUsd: 100,
      actionId: "charge-99",
      idempotency: { mode: "run" as const },
    };
    const act1 = await globalShadowRepo.reserve(actionReq);
    expect(act1.ok).toBe(true);
    if (!act1.ok) return;
    expect(act1.shadowMode).toBe(true);

    const actConflict = await globalShadowRepo.reserve(actionReq);
    expect(actConflict.ok).toBe(false);
    if (!actConflict.ok) {
      expect(actConflict.httpStatus).toBe(409);
      expect(actConflict.error).toBe("IN_FLIGHT_CONFLICT");
    }

    await globalShadowRepo.settle({
      reservationId: act1.reservationId,
      actualMicroUsd: 15,
      outcome: "COMPLETED",
      receiptSummary: "charged-once",
    });
    const actReplay = await globalShadowRepo.reserve(actionReq);
    expect(actReplay.ok).toBe(true);
    if (!actReplay.ok) return;
    expect(actReplay.decision).toBe("DEDUPED_REPLAY");
    expect(actReplay.preventedMicroUsd).toBe(15);

    // 3. Per-tenant SHADOW status under global enforcementMode: "enforce" (including 3-turn loop + over-cap + getStatus)
    const enforceRepo = makeRepo({ enforcementMode: "enforce", defaultHardCapMicroUsd: 100 });
    store.set("TENANT#pilot::CAP#2026-12", {
      PK: "TENANT#pilot",
      SK: "CAP#2026-12",
      tenantId: "pilot",
      period: "2026-12",
      hardCapMicroUsd: 50,
      spentMicroUsd: 0,
      reservedMicroUsd: 0,
      headroomMicroUsd: 50,
      status: "SHADOW",
      softWarnPct: 80,
      softWarnHeadroomMicroUsd: 10,
    });

    const stepFp = "ab".repeat(8);
    for (let turn = 1; turn <= 3; turn += 1) {
      const turnRes = await enforceRepo.reserve({
        tenantId: "pilot",
        model: "flagship",
        maxOutputTokens: 0,
        estimatedInputTokens: 10,
        runId: "loop-run",
        runHardCapMicroUsd: 200,
        stepFingerprint: stepFp,
        idempotencyKey: `pilot-turn-${turn}`,
      });
      expect(turnRes.ok).toBe(true);
      if (!turnRes.ok) return;
      expect(turnRes.shadowMode).toBe(true);
      expect(turnRes.tenantStatus).toBe("SHADOW");
      if (turn === 3) {
        expect(turnRes.shadowDecision).toBe("WOULD_DENY");
        expect(turnRes.shadowReason).toBe("LOOP_DETECTED");
        expect(turnRes.suggestedModel).toBe("cheap");
      }
    }

    // Over-cap terminal cheap model on per-tenant SHADOW cap (preReadCap branch)
    const pilotOver = await enforceRepo.reserve({
      tenantId: "pilot",
      model: "cheap",
      maxOutputTokens: 0,
      estimatedInputTokens: 500, // est = 50 > remaining 20
    });
    expect(pilotOver.ok).toBe(true);
    if (!pilotOver.ok) return;
    expect(pilotOver.shadowMode).toBe(true);
    expect(pilotOver.tenantStatus).toBe("SHADOW");
    expect(pilotOver.shadowDecision).toBe("WOULD_DENY");
    expect(pilotOver.shadowReason).toBe("BUDGET_EXCEEDED");

    const pilotStatus = await enforceRepo.getStatus("pilot", "2026-12");
    expect(pilotStatus.ok).toBe(true);
    if (!pilotStatus.ok) return;
    expect(pilotStatus.body).toMatchObject({
      tenantId: "pilot",
      period: "2026-12",
      status: "SHADOW",
      hardCapMicroUsd: 50,
      reservedMicroUsd: 80,
      remainingMicroUsd: -30,
      wouldBlockMicroUsd: 60,
      shadowDeniedCount: 2,
    });

    // 4. Cutover: flip pilot CAP.status from SHADOW -> ACTIVE; negative headroom (-30) immediately enforces 429 BUDGET_EXCEEDED
    const pilotCap = store.get("TENANT#pilot::CAP#2026-12");
    store.set("TENANT#pilot::CAP#2026-12", { ...pilotCap, status: "ACTIVE" });

    const enforcedAfterCutover = await enforceRepo.reserve({
      tenantId: "pilot",
      model: "cheap",
      maxOutputTokens: 0,
      estimatedInputTokens: 10,
    });
    expect(enforcedAfterCutover.ok).toBe(false);
    if (!enforcedAfterCutover.ok) {
      expect(enforcedAfterCutover.httpStatus).toBe(429);
      expect(enforcedAfterCutover.error).toBe("BUDGET_EXCEEDED");
    }
  });
});
