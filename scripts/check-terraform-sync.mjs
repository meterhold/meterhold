import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const COMPANION_ONLY_VARIABLES = new Set(["lambda_zip_url", "lambda_zip_sha256"]);

function normalizeLf(text) {
  return text.replace(/\r\n/g, "\n").trim();
}

function readTf(dir, filename) {
  const fullPath = path.join(dir, filename);
  if (!existsSync(fullPath)) {
    throw new Error(`missing Terraform file: ${fullPath}`);
  }
  return normalizeLf(readFileSync(fullPath, "utf8"));
}

function parseVariableBlocks(source, label) {
  const blocks = new Map();
  const lines = source.split("\n");
  let index = 0;

  while (index < lines.length) {
    const line = lines[index].trim();
    if (line.length === 0 || line.startsWith("#")) {
      index += 1;
      continue;
    }
    const headerMatch = /^variable\s+"([^"]+)"\s*\{$/.exec(line);
    if (!headerMatch) {
      throw new Error(`unexpected top-level line in ${label} at line ${index + 1}: ${line}`);
    }
    const varName = headerMatch[1];
    if (blocks.has(varName)) {
      throw new Error(`duplicate variable "${varName}" in ${label}`);
    }
    let depth = 0;
    const collected = [];
    while (index < lines.length) {
      const current = lines[index];
      collected.push(current);
      for (const ch of current) {
        if (ch === "{") depth += 1;
        else if (ch === "}") depth -= 1;
      }
      index += 1;
      if (depth === 0) break;
    }
    if (depth !== 0) {
      throw new Error(`unclosed variable block "${varName}" in ${label}`);
    }
    blocks.set(varName, collected.join("\n").trim());
  }

  return blocks;
}

function parseLambdaEnvMap(source, label) {
  const match = /environment\s*\{\s*variables\s*=\s*\{([\s\S]*?)\}\s*\}/.exec(source);
  if (!match) {
    throw new Error(`missing environment.variables block in ${label}`);
  }
  const entries = new Map();
  for (const rawLine of match[1].split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error(`malformed Lambda env assignment in ${label}: ${trimmed}`);
    }
    const key = trimmed.slice(0, eqIdx).trim();
    const expr = trimmed.slice(eqIdx + 1).trim();
    entries.set(key, expr);
  }
  return entries;
}

function validatePrimaryTerraform(primaryDir) {
  const variablesTf = readTf(primaryDir, "variables.tf");
  const dynamodbTf = readTf(primaryDir, "dynamodb.tf");
  const lambdaTf = readTf(primaryDir, "lambda.tf");
  const outputsTf = readTf(primaryDir, "outputs.tf");
  const iamTf = readTf(primaryDir, "iam.tf");

  if (/dynamodb:Scan/i.test(iamTf)) {
    throw new Error("infra/terraform/iam.tf must never grant dynamodb:Scan");
  }

  const variables = parseVariableBlocks(variablesTf, "infra/terraform/variables.tf");
  for (const requiredVar of [
    "enable_ledger_stream",
    "trust_baggage_headers",
    "auto_throttle_on_soft_warn",
  ]) {
    const block = variables.get(requiredVar);
    if (!block) {
      throw new Error(`infra/terraform/variables.tf is missing variable "${requiredVar}"`);
    }
    if (!/type\s*=\s*bool/.test(block) || !/default\s*=\s*false/.test(block)) {
      throw new Error(`infra/terraform/variables.tf variable "${requiredVar}" must be type = bool with default = false`);
    }
  }

  for (const nullableStrVar of ["lambda_s3_bucket", "lambda_s3_key"]) {
    const block = variables.get(nullableStrVar);
    if (!block) {
      throw new Error(`infra/terraform/variables.tf is missing variable "${nullableStrVar}"`);
    }
    if (
      !/type\s*=\s*string/.test(block) ||
      !/default\s*=\s*null/.test(block) ||
      !/nullable\s*=\s*true/.test(block)
    ) {
      throw new Error(
        `infra/terraform/variables.tf variable "${nullableStrVar}" must be type = string with default = null and nullable = true`,
      );
    }
  }

  const gsi1Match =
    /global_secondary_index\s*\{[\s\S]*?name\s*=\s*"GSI1"[\s\S]*?non_key_attributes\s*=\s*\[([\s\S]*?)\]/.exec(
      dynamodbTf,
    );
  if (!gsi1Match || !/"rootRunId"/.test(gsi1Match[1])) {
    throw new Error('infra/terraform/dynamodb.tf GSI1 non_key_attributes must include "rootRunId"');
  }

  if (
    !/stream_enabled\s*=\s*var\.enable_ledger_stream/.test(dynamodbTf) ||
    !/stream_view_type\s*=\s*var\.enable_ledger_stream\s*\?\s*"NEW_AND_OLD_IMAGES"\s*:\s*null/.test(dynamodbTf)
  ) {
    throw new Error(
      'infra/terraform/dynamodb.tf must configure stream_enabled and stream_view_type ("NEW_AND_OLD_IMAGES") from var.enable_ledger_stream',
    );
  }

  const envMap = parseLambdaEnvMap(lambdaTf, "infra/terraform/lambda.tf");
  if (envMap.get("TRUST_BAGGAGE_HEADERS") !== 'var.trust_baggage_headers ? "true" : "false"') {
    throw new Error(
      'infra/terraform/lambda.tf must pass TRUST_BAGGAGE_HEADERS = var.trust_baggage_headers ? "true" : "false"',
    );
  }
  if (envMap.get("AUTO_THROTTLE_ON_SOFT_WARN") !== 'var.auto_throttle_on_soft_warn ? "true" : "false"') {
    throw new Error(
      'infra/terraform/lambda.tf must pass AUTO_THROTTLE_ON_SOFT_WARN = var.auto_throttle_on_soft_warn ? "true" : "false"',
    );
  }

  if (
    !/output\s+"table_stream_arn"\s*\{/.test(outputsTf) ||
    !/var\.enable_ledger_stream\s*\?\s*aws_dynamodb_table\.[a-zA-Z0-9_]+\.stream_arn\s*:\s*null/.test(outputsTf)
  ) {
    throw new Error('infra/terraform/outputs.tf must expose output "table_stream_arn" gated on var.enable_ledger_stream');
  }

  return { variablesTf, dynamodbTf, lambdaTf, outputsTf, variables, envMap };
}

function validateCompanionSync(primary, companionDir) {
  const companionVariablesTf = readTf(companionDir, "variables.tf");
  const companionDynamodbTf = readTf(companionDir, "dynamodb.tf");
  const companionLambdaTf = readTf(companionDir, "lambda.tf");
  const companionOutputsTf = readTf(companionDir, "outputs.tf");
  const companionIamTf = readTf(companionDir, "iam.tf");

  if (/dynamodb:Scan/i.test(companionIamTf)) {
    throw new Error("companion iam.tf must never grant dynamodb:Scan");
  }

  if (companionDynamodbTf !== primary.dynamodbTf) {
    throw new Error("Terraform drift: dynamodb.tf differs between infra/terraform and companion module");
  }

  if (companionOutputsTf !== primary.outputsTf) {
    throw new Error("Terraform drift: outputs.tf differs between infra/terraform and companion module");
  }

  const companionVariables = parseVariableBlocks(companionVariablesTf, `${companionDir}/variables.tf`);
  for (const [varName, primaryBlock] of primary.variables.entries()) {
    const companionBlock = companionVariables.get(varName);
    if (!companionBlock) {
      throw new Error(`Terraform drift: companion variables.tf is missing shared variable "${varName}"`);
    }
    if (companionBlock !== primaryBlock) {
      throw new Error(`Terraform drift: shared variable "${varName}" differs between infra/terraform and companion module`);
    }
  }
  for (const companionVarName of companionVariables.keys()) {
    if (!primary.variables.has(companionVarName) && !COMPANION_ONLY_VARIABLES.has(companionVarName)) {
      throw new Error(
        `Terraform drift: unexpected variable "${companionVarName}" in companion variables.tf not present in infra/terraform`,
      );
    }
  }

  const companionEnvMap = parseLambdaEnvMap(companionLambdaTf, `${companionDir}/lambda.tf`);
  for (const [envKey, primaryExpr] of primary.envMap.entries()) {
    if (!companionEnvMap.has(envKey)) {
      throw new Error(`Terraform drift: companion lambda.tf is missing environment variable "${envKey}"`);
    }
    if (companionEnvMap.get(envKey) !== primaryExpr) {
      throw new Error(
        `Terraform drift: Lambda environment variable "${envKey}" expression differs between infra/terraform and companion module`,
      );
    }
  }
  for (const companionKey of companionEnvMap.keys()) {
    if (!primary.envMap.has(companionKey)) {
      throw new Error(
        `Terraform drift: unexpected Lambda environment variable "${companionKey}" in companion lambda.tf`,
      );
    }
  }
}

const args = process.argv.slice(2);
const requireCompanion = args.includes("--require");
const unknownArgs = args.filter((arg) => arg !== "--require");
if (unknownArgs.length > 0) {
  console.error(`unknown argument(s): ${unknownArgs.join(" ")}`);
  process.exit(1);
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const primaryDir = path.join(repoRoot, "infra", "terraform");
const companionDir =
  process.env.TERRAFORM_MODULE_DIR ?? path.resolve(repoRoot, "../terraform-aws-meterhold");

try {
  const primary = validatePrimaryTerraform(primaryDir);

  if (!existsSync(companionDir)) {
    if (requireCompanion) {
      console.error(`Terraform sync error: required companion directory not found at ${companionDir}`);
      process.exit(1);
    }
    console.log(
      `infra/terraform validated; companion directory not present at ${companionDir} (skipping cross-repo parity check)`,
    );
    process.exit(0);
  }

  validateCompanionSync(primary, companionDir);
  console.log(`Terraform definitions in sync (${primaryDir} <-> ${companionDir})`);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
