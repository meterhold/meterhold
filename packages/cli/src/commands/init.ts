import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_RATE_CARD } from "@spendgate/core";

export async function init(options: { dir: string }): Promise<void> {
  await mkdir(options.dir, { recursive: true });
  const config = {
    defaultHardCapMicroUsd: 500_000_000,
    tenants: {},
    rateCard: DEFAULT_RATE_CARD,
  };
  const tfvars = {
    environment: "dev",
    default_hard_cap_usd: 500,
    ingress_type: "http_api",
    api_auth_mode: "AWS_IAM",
    alert_webhook_sns_arn: null,
    control_plane_event_bus_arn: null,
    shared_key_secret_arn: null,
  };
  await writeFile(path.join(options.dir, "spendgate.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
  await writeFile(path.join(options.dir, "spendgate.auto.tfvars.json"), `${JSON.stringify(tfvars, null, 2)}\n`, "utf8");
}
