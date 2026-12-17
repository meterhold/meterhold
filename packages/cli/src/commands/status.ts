import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";
import { periodOf } from "@spendgate/core";

export async function status(options: {
  tenant: string;
  period?: string;
  endpoint?: string;
  table?: string;
  region?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ exitCode: number; text: string }> {
  const period = options.period ?? periodOf(new Date());
  if (options.endpoint) {
    const url = `${options.endpoint.replace(/\/$/, "")}/v1/tenants/${encodeURIComponent(options.tenant)}/status?period=${period}`;
    const response = await (options.fetchImpl ?? fetch)(url);
    const text = await response.text();
    return { exitCode: response.ok ? 0 : 1, text };
  }
  if (options.table) {
    const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: options.region ?? "us-east-1" }));
    const item = await doc.send(
      new GetCommand({
        TableName: options.table,
        Key: { PK: `TENANT#${options.tenant}`, SK: `CAP#${period}` },
        ConsistentRead: true,
      }),
    );
    return { exitCode: item.Item ? 0 : 1, text: JSON.stringify(item.Item ?? { error: "TENANT_CAP_NOT_FOUND" }, null, 2) };
  }
  return { exitCode: 1, text: "status requires --endpoint or --table\n" };
}
