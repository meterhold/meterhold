import { DescribeLogGroupsCommand } from "@aws-sdk/client-cloudwatch-logs";
import { DescribeNatGatewaysCommand, DescribeVpcEndpointsCommand } from "@aws-sdk/client-ec2";
import { ListWebACLsCommand } from "@aws-sdk/client-wafv2";
import { mockClient } from "aws-sdk-client-mock";
import { CloudWatchLogsClient } from "@aws-sdk/client-cloudwatch-logs";
import { EC2Client } from "@aws-sdk/client-ec2";
import { WAFV2Client } from "@aws-sdk/client-wafv2";
import { beforeEach, describe, expect, it } from "vitest";
import { audit } from "../src/commands/audit.js";
import { USAGE, main } from "../src/index.js";

const waf = mockClient(WAFV2Client);
const ec2 = mockClient(EC2Client);
const logs = mockClient(CloudWatchLogsClient);

describe("spendgate audit", () => {
  beforeEach(() => {
    waf.reset();
    ec2.reset();
    logs.reset();
    waf.on(ListWebACLsCommand).resolves({
      WebACLs: [{ Name: "amplify-extra", ARN: "arn:aws:wafv2:us-east-1:1:regional/webacl/amplify-extra/id" }],
    });
    ec2.on(DescribeNatGatewaysCommand).resolves({ NatGateways: [{ NatGatewayId: "nat-123" }] });
    ec2.on(DescribeVpcEndpointsCommand).resolves({ VpcEndpoints: [] });
    logs.on(DescribeLogGroupsCommand).resolves({ logGroups: [{ logGroupName: "/aws/lambda/app" }] });
  });

  it("flags WAF, NAT without gateway endpoints, and never-expire logs", async () => {
    const result = await audit({ region: "us-east-1", json: true });
    const types = result.findings.map((finding) => finding.type);
    expect(types).toContain("REDUNDANT_WAF");
    expect(types).toContain("NAT_GATEWAY");
    expect(types).toContain("MISSING_S3_GATEWAY_ENDPOINT");
    expect(types).toContain("MISSING_DYNAMODB_GATEWAY_ENDPOINT");
    expect(types).toContain("LOG_GROUP_NO_RETENTION");
    const parsed = JSON.parse(result.text) as { type: string }[];
    expect(parsed.some((finding) => finding.type === "REDUNDANT_WAF")).toBe(true);
  });

  it("rejects mcp and owasp flags", async () => {
    expect(USAGE).not.toContain("--mcp");
    expect(USAGE).not.toContain("--owasp");
    const io = { stdout: () => undefined, stderr: () => undefined };
    expect(await main(["audit", "--mcp"], io)).toBe(1);
    expect(await main(["audit", "--owasp"], io)).toBe(1);
  });
});
