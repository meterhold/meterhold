import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { describe, expect, it } from "vitest";
import { dynamoOperator } from "../src/operator.js";

function conditionalFailure(): Error {
  const err = new Error("The conditional request failed");
  err.name = "ConditionalCheckFailedException";
  return err;
}

function makeOperator() {
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" }));
  const mock = mockClient(doc);
  const operator = dynamoOperator({
    table: "meterhold-test",
    region: "us-east-1",
    period: "2026-12",
    doc,
  });
  return { doc, mock, operator };
}

describe("dynamoOperator", () => {
  it("setCap uses atomic delta UpdateExpression with optimistic-concurrency retry and clears lastWarnAlertEpoch only when headroom rises above new softWarn line", async () => {
    // Scenario A: existing cap 100_000 -> 200_000 with 1 concurrent edit causing ConditionalCheckFailedException
    {
      const { mock, operator } = makeOperator();
      let getCalls = 0;
      mock.on(GetCommand).callsFake(() => {
        getCalls += 1;
        if (getCalls === 1) {
          return {
            Item: {
              PK: "TENANT#acme",
              SK: "CAP#2026-12",
              tenantId: "acme",
              period: "2026-12",
              hardCapMicroUsd: 100_000,
              spentMicroUsd: 85_000,
              reservedMicroUsd: 0,
              headroomMicroUsd: 15_000,
              softWarnPct: 80,
              softWarnHeadroomMicroUsd: 20_000,
              lastWarnAlertEpoch: 1_700_000_000,
              status: "ACTIVE",
            },
          };
        }
        // Concurrent update bumped hardCap to 120_000 and spent to 90_000 (headroom 30_000)
        return {
          Item: {
            PK: "TENANT#acme",
            SK: "CAP#2026-12",
            tenantId: "acme",
            period: "2026-12",
            hardCapMicroUsd: 120_000,
            spentMicroUsd: 90_000,
            reservedMicroUsd: 0,
            headroomMicroUsd: 30_000,
            softWarnPct: 80,
            softWarnHeadroomMicroUsd: 24_000,
            lastWarnAlertEpoch: 1_700_000_000,
            status: "ACTIVE",
          },
        };
      });

      let updateCalls = 0;
      mock.on(UpdateCommand).callsFake(() => {
        updateCalls += 1;
        if (updateCalls === 1) {
          throw conditionalFailure();
        }
        return {
          Attributes: {
            hardCapMicroUsd: 200_000,
            headroomMicroUsd: 110_000,
          },
        };
      });

      const res = await operator.setCap("acme", 200_000);
      expect(res).toEqual({
        tenantId: "acme",
        period: "2026-12",
        hardCapMicroUsd: 200_000,
        headroomMicroUsd: 110_000,
      });

      const updates = mock.commandCalls(UpdateCommand);
      expect(updates).toHaveLength(2);

      const firstInput = updates[0]?.args[0]?.input;
      expect(firstInput?.ConditionExpression).toBe("attribute_exists(PK) AND hardCapMicroUsd = :oldHard");
      expect(firstInput?.UpdateExpression).toContain("headroomMicroUsd = headroomMicroUsd + :delta");
      expect(firstInput?.UpdateExpression).not.toContain(":head");
      expect(firstInput?.UpdateExpression).toContain("REMOVE lastWarnAlertEpoch");
      expect(firstInput?.ExpressionAttributeValues).toMatchObject({
        ":oldHard": 100_000,
        ":hard": 200_000,
        ":delta": 100_000,
        ":warnAt": 40_000,
      });

      const secondInput = updates[1]?.args[0]?.input;
      expect(secondInput?.ConditionExpression).toBe("attribute_exists(PK) AND hardCapMicroUsd = :oldHard");
      expect(secondInput?.UpdateExpression).toContain("headroomMicroUsd = headroomMicroUsd + :delta");
      expect(secondInput?.UpdateExpression).toContain("REMOVE lastWarnAlertEpoch");
      expect(secondInput?.ExpressionAttributeValues).toMatchObject({
        ":oldHard": 120_000,
        ":hard": 200_000,
        ":delta": 80_000,
        ":warnAt": 40_000,
      });
    }

    // Scenario B1: lowering cap does NOT emit REMOVE lastWarnAlertEpoch
    {
      const { mock, operator } = makeOperator();
      mock.on(GetCommand).resolves({
        Item: {
          PK: "TENANT#acme",
          SK: "CAP#2026-12",
          tenantId: "acme",
          period: "2026-12",
          hardCapMicroUsd: 200_000,
          spentMicroUsd: 10_000,
          reservedMicroUsd: 0,
          headroomMicroUsd: 190_000,
          softWarnPct: 80,
          status: "ACTIVE",
        },
      });
      mock.on(UpdateCommand).resolves({
        Attributes: { hardCapMicroUsd: 100_000, headroomMicroUsd: 90_000 },
      });

      await operator.setCap("acme", 100_000);
      const input = mock.commandCalls(UpdateCommand)[0]?.args[0]?.input;
      expect(input?.UpdateExpression).toContain("headroomMicroUsd = headroomMicroUsd + :delta");
      expect(input?.UpdateExpression).not.toContain("REMOVE lastWarnAlertEpoch");
      expect(input?.ExpressionAttributeValues?.[":delta"]).toBe(-100_000);
    }

    // Scenario B2: raising cap while still at or below new softWarn headroom line does NOT emit REMOVE lastWarnAlertEpoch
    {
      const { mock, operator } = makeOperator();
      mock.on(GetCommand).resolves({
        Item: {
          PK: "TENANT#acme",
          SK: "CAP#2026-12",
          tenantId: "acme",
          period: "2026-12",
          hardCapMicroUsd: 100_000,
          spentMicroUsd: 95_000,
          reservedMicroUsd: 0,
          headroomMicroUsd: 5_000,
          softWarnPct: 80,
          lastWarnAlertEpoch: 1_700_000_000,
          status: "THROTTLED",
        },
      });
      mock.on(UpdateCommand).resolves({
        Attributes: { hardCapMicroUsd: 110_000, headroomMicroUsd: 15_000 },
      });

      // warnAt for 110_000 at 80% is 22_000; prevHeadroom (5_000) + delta (10_000) = 15_000 <= 22_000
      await operator.setCap("acme", 110_000);
      const input = mock.commandCalls(UpdateCommand)[0]?.args[0]?.input;
      expect(input?.UpdateExpression).not.toContain("REMOVE lastWarnAlertEpoch");
      expect(input?.ExpressionAttributeValues).toMatchObject({
        ":oldHard": 100_000,
        ":hard": 110_000,
        ":delta": 10_000,
        ":warnAt": 22_000,
      });
    }

    // Scenario C: missing cap seeds initial cap with ConditionExpression attribute_not_exists(PK), softWarnHeadroomMicroUsd, and softWarnPct = 80
    {
      const { mock, operator } = makeOperator();
      mock.on(GetCommand).resolves({});
      mock.on(UpdateCommand).resolves({});

      const seeded = await operator.setCap("acme", 500_000);
      expect(seeded).toEqual({
        tenantId: "acme",
        period: "2026-12",
        hardCapMicroUsd: 500_000,
        headroomMicroUsd: 500_000,
      });
      const input = mock.commandCalls(UpdateCommand)[0]?.args[0]?.input;
      expect(input?.ConditionExpression).toBe("attribute_not_exists(PK)");
      expect(input?.UpdateExpression).toContain("softWarnHeadroomMicroUsd");
      expect(input?.UpdateExpression).toContain("softWarnPct");
      expect(input?.ExpressionAttributeValues).toMatchObject({
        ":hard": 500_000,
        ":warnAt": 100_000,
        ":pct": 80,
        ":active": "ACTIVE",
      });
    }

    // Scenario D: invalid tenantId or negative/NaN/fractional hardCapMicroUsd rejects cleanly without calling DynamoDB
    {
      const { mock, operator } = makeOperator();
      await expect(operator.setCap("../bad-tenant", 100_000)).rejects.toThrow(/VALIDATION_ERROR/);
      await expect(operator.setCap("acme#inject", 100_000)).rejects.toThrow(/VALIDATION_ERROR/);
      await expect(operator.setCap("acme", -1)).rejects.toThrow(/VALIDATION_ERROR/);
      await expect(operator.setCap("acme", Number.NaN)).rejects.toThrow(/VALIDATION_ERROR/);
      await expect(operator.setCap("acme", 12.5)).rejects.toThrow(/VALIDATION_ERROR/);
      await expect(operator.setState("../bad-tenant", "FROZEN")).rejects.toThrow(/VALIDATION_ERROR/);
      expect(mock.calls()).toHaveLength(0);
    }
  });

  it("asserts ConsistentRead: true on GetCommand, exhausts after 3 retries on ConditionalCheckFailedException, and supports setState SHADOW", async () => {
    const { mock, operator } = makeOperator();
    mock.on(GetCommand).resolves({
      Item: {
        PK: "TENANT#acme",
        SK: "CAP#2026-12",
        tenantId: "acme",
        period: "2026-12",
        hardCapMicroUsd: 100_000,
        spentMicroUsd: 10_000,
        reservedMicroUsd: 0,
        headroomMicroUsd: 90_000,
        softWarnPct: 80,
        status: "ACTIVE",
      },
    });
    mock.on(UpdateCommand).rejects(conditionalFailure());

    await expect(operator.setCap("acme", 200_000)).rejects.toMatchObject({
      name: "ConditionalCheckFailedException",
    });

    const gets = mock.commandCalls(GetCommand);
    const updates = mock.commandCalls(UpdateCommand);
    // 1 initial attempt + 3 retries = 4 total attempts
    expect(gets).toHaveLength(4);
    expect(updates).toHaveLength(4);
    for (const getCall of gets) {
      expect(getCall.args[0]?.input.ConsistentRead).toBe(true);
    }

    mock.reset();
    mock.on(UpdateCommand).resolves({});
    const shadowRes = await operator.setState("acme", "SHADOW");
    expect(shadowRes).toEqual({
      tenantId: "acme",
      period: "2026-12",
      state: "SHADOW",
    });
    const stateUpdate = mock.commandCalls(UpdateCommand)[0]?.args[0]?.input;
    expect(stateUpdate?.ConditionExpression).toBe("attribute_exists(PK)");
    expect(stateUpdate?.ExpressionAttributeValues).toMatchObject({
      ":state": "SHADOW",
    });
  });
});
