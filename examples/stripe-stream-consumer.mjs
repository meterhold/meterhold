/**
 * Reference DynamoDB Streams consumer converting MeterHold LEDGER rows
 * (including `meterhold.tranche.v1` receiptSummary) into Stripe Billing Meter payloads.
 *
 * Run locally: node examples/stripe-stream-consumer.mjs
 */

export function toBillableMeterEvents(records) {
  const meterEvents = [];

  for (const record of records) {
    if (record.eventName !== "INSERT") continue;
    const img = record.dynamodb?.NewImage;
    if (!img) continue;

    const pk = img.PK?.S ?? "";
    if (!pk.includes("#LEDGER#")) continue;

    const outcome = img.outcome?.S;
    const actualMicroUsd = Number(img.actualMicroUsd?.N ?? "0");
    if (outcome !== "COMPLETED" || actualMicroUsd <= 0) continue;

    // Exclude internal engineering and eval traffic from customer billing
    const costCategory = img.costCategory?.S;
    if (costCategory === "R_AND_D" || costCategory === "EVAL") continue;

    const rawSummary = img.receiptSummary?.S;
    const parsedSummary = rawSummary ? JSON.parse(rawSummary) : undefined;

    meterEvents.push({
      event_name: "ai_compute_micro_usd",
      identifier: img.reservationId.S,
      timestamp: Math.floor(Date.parse(img.createdAt.S) / 1000),
      payload: {
        stripe_customer_id: img.tenantId.S,
        value: String(actualMicroUsd),
        cost_category: costCategory ?? "UNCLASSIFIED",
        tranche_steps: parsedSummary?.kind === "meterhold.tranche.v1" ? parsedSummary.stepsCompleted : 1,
      },
    });
  }

  return meterEvents;
}

const sampleStreamEvent = {
  Records: [
    {
      eventName: "INSERT",
      dynamodb: {
        NewImage: {
          PK: { S: "TENANT#acme-corp#LEDGER#2026-12" },
          SK: { S: "TX#2026-12-22T16:30:12.400Z#res_01jdemo" },
          reservationId: { S: "res_01jdemo" },
          tenantId: { S: "acme-corp" },
          outcome: { S: "COMPLETED" },
          actualMicroUsd: { N: "62700" },
          costCategory: { S: "COGS" },
          createdAt: { S: "2026-12-22T16:30:12.400Z" },
          receiptSummary: {
            S: JSON.stringify({
              kind: "meterhold.tranche.v1",
              stepsCompleted: 7,
              downgradedSteps: 2,
              salvaged: false,
              models: { "gpt-5.2": { calls: 5, inputTokens: 8000, outputTokens: 1600, microUsd: 42700 } },
            }),
          },
        },
      },
    },
    {
      eventName: "INSERT",
      dynamodb: {
        NewImage: {
          PK: { S: "TENANT#internal-eval#LEDGER#2026-12" },
          SK: { S: "TX#2026-12-22T16:31:00.000Z#res_01jeval" },
          reservationId: { S: "res_01jeval" },
          tenantId: { S: "internal-eval" },
          outcome: { S: "COMPLETED" },
          actualMicroUsd: { N: "15000" },
          costCategory: { S: "EVAL" },
          createdAt: { S: "2026-12-22T16:31:00.000Z" },
        },
      },
    },
  ],
};

console.log(JSON.stringify(toBillableMeterEvents(sampleStreamEvent.Records), null, 2));
