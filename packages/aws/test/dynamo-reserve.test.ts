import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { DEFAULT_RATE_CARD, epochSeconds, requestFingerprint } from "@meterhold/core";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { DynamoBudgetRepository } from "../src/dynamo-budget-repo.js";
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
});
