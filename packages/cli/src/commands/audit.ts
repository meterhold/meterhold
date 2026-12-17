import {
  CloudWatchLogsClient,
  DescribeLogGroupsCommand,
} from "@aws-sdk/client-cloudwatch-logs";
import {
  DescribeNatGatewaysCommand,
  DescribeVpcEndpointsCommand,
  EC2Client,
} from "@aws-sdk/client-ec2";
import { ListWebACLsCommand, WAFV2Client } from "@aws-sdk/client-wafv2";

export interface Finding {
  type:
    | "REDUNDANT_WAF"
    | "NAT_GATEWAY"
    | "MISSING_S3_GATEWAY_ENDPOINT"
    | "MISSING_DYNAMODB_GATEWAY_ENDPOINT"
    | "LOG_GROUP_NO_RETENTION";
  name: string;
  detail: string;
  monthlyUsd?: number;
}

export function wafClientRegion(scope: "REGIONAL" | "CLOUDFRONT", region: string): string {
  return scope === "CLOUDFRONT" ? "us-east-1" : region;
}

export async function audit(options: {
  region: string;
  json: boolean;
  clients?: {
    waf?: WAFV2Client;
    wafCloudFront?: WAFV2Client;
    ec2: EC2Client;
    logs: CloudWatchLogsClient;
  };
}): Promise<{ exitCode: number; text: string; findings: Finding[] }> {
  const regional =
    options.clients?.waf ?? new WAFV2Client({ region: wafClientRegion("REGIONAL", options.region) });
  const cloudfront =
    options.clients?.wafCloudFront ??
    options.clients?.waf ??
    new WAFV2Client({ region: wafClientRegion("CLOUDFRONT", options.region) });
  const ec2 = options.clients?.ec2 ?? new EC2Client({ region: options.region });
  const logs = options.clients?.logs ?? new CloudWatchLogsClient({ region: options.region });
  const findings: Finding[] = [];

  for (const scope of ["REGIONAL", "CLOUDFRONT"] as const) {
    const waf = scope === "CLOUDFRONT" ? cloudfront : regional;
    const listed = await waf.send(new ListWebACLsCommand({ Scope: scope, Limit: 100 }));
    for (const acl of listed.WebACLs ?? []) {
      findings.push({
        type: "REDUNDANT_WAF",
        name: acl.Name ?? acl.ARN ?? "web-acl",
        detail: `${scope} WAFv2 WebACL fixed cost`,
        monthlyUsd: 24.75,
      });
    }
  }

  const nats = await ec2.send(new DescribeNatGatewaysCommand({ Filter: [{ Name: "state", Values: ["available"] }] }));
  const natCount = nats.NatGateways?.length ?? 0;
  for (const nat of nats.NatGateways ?? []) {
    findings.push({
      type: "NAT_GATEWAY",
      name: nat.NatGatewayId ?? "nat",
      detail: "NAT gateway hourly floor before data processing",
      monthlyUsd: 32.85,
    });
  }

  if (natCount > 0) {
    const endpoints = await ec2.send(
      new DescribeVpcEndpointsCommand({
        Filters: [{ Name: "vpc-endpoint-type", Values: ["Gateway"] }],
      }),
    );
    const names = (endpoints.VpcEndpoints ?? []).map((endpoint) => endpoint.ServiceName ?? "");
    if (!names.some((name) => name.endsWith(".s3"))) {
      findings.push({
        type: "MISSING_S3_GATEWAY_ENDPOINT",
        name: options.region,
        detail: "NAT is present without an S3 gateway endpoint",
      });
    }
    if (!names.some((name) => name.endsWith(".dynamodb"))) {
      findings.push({
        type: "MISSING_DYNAMODB_GATEWAY_ENDPOINT",
        name: options.region,
        detail: "NAT is present without a DynamoDB gateway endpoint",
      });
    }
  }

  let nextToken: string | undefined;
  do {
    const groups = await logs.send(new DescribeLogGroupsCommand({ limit: 50, nextToken }));
    for (const group of groups.logGroups ?? []) {
      if (group.retentionInDays === undefined) {
        findings.push({
          type: "LOG_GROUP_NO_RETENTION",
          name: group.logGroupName ?? "log-group",
          detail: "CloudWatch log group has no retention",
        });
      }
    }
    nextToken = groups.nextToken;
  } while (nextToken);

  const text = options.json
    ? JSON.stringify(findings, null, 2)
    : findings.map((finding) => `${finding.type}\t${finding.name}\t${finding.detail}`).join("\n");
  return { exitCode: 0, text, findings };
}
