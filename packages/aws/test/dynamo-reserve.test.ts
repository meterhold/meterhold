import { GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { requestFingerprint } from "@meterhold/core";
import { beforeEach, describe, expect, it } from "vitest";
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
    expect(mock.commandCalls(QueryCommand)).toHaveLength(0);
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
});
