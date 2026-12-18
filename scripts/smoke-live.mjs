import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REGION = "us-east-1";
const ACCOUNT = "452202271544";
const PROFILE = "composite-logic-admin";
const SAMPLES = 20;
const BURST_CAP_MICRO_USD = 1_000_000;
const BURST_HOLD_MICRO_USD = 100_000;
const BURST_WIDTH = 20;
const SIGNAL_CAP_MICRO_USD = 100;
const SIGNAL_HOLD_MICRO_USD = 40;
const STEADY_CAP_MICRO_USD = 100_000_000;
const STEADY_HOLD_MICRO_USD = 10_000;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tfDir = path.join(repoRoot, "infra", "terraform");
const smokeId = randomBytes(4).toString("hex");
const namePrefix = `smoke-${smokeId}`;
const environment = "live";
const resourceName = `${namePrefix}-${environment}`;
const workDir = path.join(tmpdir(), `meterhold-${resourceName}`);
const statePath = path.join(workDir, "terraform.tfstate");
const varFile = path.join(workDir, "smoke.auto.tfvars");
const activePath = path.join(tmpdir(), "meterhold-smoke-active.json");

const tenantCaps = {
  steady: { hardCapMicroUsd: STEADY_CAP_MICRO_USD },
  burst: { hardCapMicroUsd: BURST_CAP_MICRO_USD },
  signals: { hardCapMicroUsd: SIGNAL_CAP_MICRO_USD },
  downgrade: { hardCapMicroUsd: 10 },
  idem: { hardCapMicroUsd: BURST_CAP_MICRO_USD },
  loop: { hardCapMicroUsd: 5_000_000 },
  tree: { hardCapMicroUsd: 5_000_000 },
  tools: { hardCapMicroUsd: 1_000_000 },
};

const checks = [];
const metrics = {
  smokeId,
  resourceName,
  region: REGION,
  account: ACCOUNT,
  samples: SAMPLES,
  percentile: "nearest-rank ceil(p/100*n)-1",
  httpApi: null,
  functionUrl: null,
  inProcess: null,
  burst: null,
  warn: null,
  breach: null,
  fallback: null,
  idempotency: null,
  salvage: null,
  destroy: null,
};

let armed = false;
let destroyed = false;
let ingress = "http_api";
let queueUrl = "";

process.env.AWS_PROFILE = PROFILE;
process.env.AWS_REGION = REGION;
process.env.AWS_DEFAULT_REGION = REGION;
process.env.AWS_SDK_LOAD_CONFIG = "1";
process.env.AWS_PAGER = "";
process.env.TF_IN_AUTOMATION = "1";
process.env.TF_DATA_DIR = path.join(workDir, "tfdata");

function log(message) {
  console.log(`[smoke] ${new Date().toISOString()} ${message}`);
}

function record(name, ok, detail) {
  checks.push({ name, ok, detail });
  log(`${ok ? "PASS" : "FAIL"} ${name}`);
  return ok;
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function roundMs(value) {
  if (value === null || value === undefined || Number.isNaN(value)) return null;
  return Math.round(value * 10) / 10;
}

function parseJson(text) {
  const clean = text.replace(/^\uFEFF/, "").trim();
  if (clean.length === 0) return {};
  return JSON.parse(clean);
}

function asRecord(value) {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value;
  return {};
}

function run(bin, args, { capture = false, allowFail = false, cwd = repoRoot } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env: process.env,
      windowsHide: true,
      shell: process.platform === "win32",
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    let stdout = "";
    let stderr = "";
    if (capture) {
      child.stdout?.on("data", (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr?.on("data", (chunk) => {
        stderr += chunk.toString();
      });
    }
    child.on("error", reject);
    child.on("close", (code) => {
      const result = { code: code ?? 1, stdout, stderr };
      if ((code ?? 1) !== 0 && !allowFail) {
        const error = new Error(`${bin} exited ${code}\n${stderr.slice(-4000)}\n${stdout.slice(-2000)}`);
        reject(error);
        return;
      }
      resolve(result);
    });
  });
}

function aws(args, options = {}) {
  return run("aws", ["--output", "json", ...args], { capture: true, ...options });
}

function terraform(args, options = {}) {
  return run("terraform", [`-chdir=${tfDir}`, ...args], options);
}

async function identity() {
  const result = await aws(["sts", "get-caller-identity"]);
  const body = parseJson(result.stdout);
  if (body.Account !== ACCOUNT) {
    throw new Error(`expected account ${ACCOUNT}, got ${body.Account ?? "unknown"}`);
  }
  log(`identity ${body.Arn}`);
  return body;
}

async function buildArtifacts() {
  log("building packages and the lambda bundle");
  await run("pnpm", ["-r", "build"]);
}

async function writeConfig() {
  await mkdir(workDir, { recursive: true });
  const tfvars = [
    `aws_region = ${JSON.stringify(REGION)}`,
    `environment = ${JSON.stringify(environment)}`,
    `name_prefix = ${JSON.stringify(namePrefix)}`,
    "default_hard_cap_usd = 1",
    `api_auth_mode = "AWS_IAM"`,
    `tenant_caps_json = ${JSON.stringify(JSON.stringify(tenantCaps))}`,
    "",
  ].join("\n");
  await writeFile(varFile, tfvars);
  await writeFile(
    activePath,
    JSON.stringify(
      {
        smokeId,
        resourceName,
        statePath,
        varFile,
        region: REGION,
        profile: PROFILE,
        workDir,
      },
      null,
      2,
    ),
  );
}

function applyArgs() {
  return [
    "apply",
    "-input=false",
    "-no-color",
    "-auto-approve",
    `-state=${statePath}`,
    `-var-file=${varFile}`,
    `-var=ingress_type=${ingress}`,
  ];
}

async function applyStack() {
  log(`terraform apply ingress_type=${ingress}`);
  await terraform(applyArgs());
}

async function outputs() {
  const result = await terraform(
    ["output", "-json", "-no-color", `-state=${statePath}`],
    { capture: true },
  );
  const raw = parseJson(result.stdout);
  const value = (name) => {
    const entry = asRecord(raw[name]);
    return entry.value ?? null;
  };
  return {
    apiEndpoint: typeof value("api_endpoint") === "string" ? value("api_endpoint") : null,
    functionUrl: typeof value("function_url") === "string" ? value("function_url") : null,
    functionName: typeof value("function_name") === "string" ? value("function_name") : resourceName,
    tableName: typeof value("table_name") === "string" ? value("table_name") : resourceName,
    eventBusName: typeof value("event_bus_name") === "string" ? value("event_bus_name") : resourceName,
  };
}

function sha256(value) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function signedFetch(awsMod, mode) {
  const base = awsMod.createSigV4Fetch({
    region: REGION,
    service: mode.service,
    credentials: awsMod.defaultAwsCredentials,
  });
  return async (input, init) => {
    const headers = new Headers(init?.headers ?? {});
    const body = typeof init?.body === "string" ? init.body : undefined;
    if (mode.hashBody && body !== undefined) headers.set("x-amz-content-sha256", sha256(body));
    return base(input, { ...init, headers });
  };
}

async function readBody(response) {
  const text = await response.text();
  if (text.length === 0) return {};
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) return parsed;
    return { value: parsed };
  } catch {
    return { raw: text.slice(0, 500) };
  }
}

async function postJson(fetchImpl, endpoint, pathName, body) {
  const started = performance.now();
  const response = await fetchImpl(`${endpoint}${pathName}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await readBody(response);
  return { status: response.status, payload, ms: performance.now() - started, serverMs: serverTimingMs(response) };
}

function serverTimingMs(response) {
  const header = response.headers.get("server-timing");
  if (!header) return null;
  const match = /(?:^|,)\s*meterhold;dur=(\d+(?:\.\d+)?)/.exec(header);
  if (!match?.[1]) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : null;
}

async function getJson(fetchImpl, endpoint, pathName) {
  const response = await fetchImpl(`${endpoint}${pathName}`, { method: "GET" });
  const payload = await readBody(response);
  return { status: response.status, payload };
}

function steadyBody(key) {
  return {
    tenantId: "steady",
    model: "claude-haiku-4-5",
    maxOutputTokens: 8,
    estimatedInputTokens: 0,
    estMicroUsd: STEADY_HOLD_MICRO_USD,
    idempotencyKey: key,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function probeOnce(awsMod, endpoint, mode, idempotencyKey) {
  const fetchImpl = signedFetch(awsMod, mode);
  try {
    const result = await postJson(fetchImpl, endpoint, "/v1/reserve", steadyBody(idempotencyKey));
    return {
      fetchImpl,
      attempt: {
        mode,
        status: result.status,
        ms: roundMs(result.ms),
        error: result.payload.error ?? null,
        raw: result.payload.raw ?? result.payload.message ?? result.payload.Message ?? null,
      },
      coldMs: result.ms,
      coldServerMs: result.serverMs,
    };
  } catch (error) {
    return {
      fetchImpl,
      attempt: { mode, status: 0, ms: null, error: error instanceof Error ? error.message : "probe failed", raw: null },
      coldMs: null,
      coldServerMs: null,
    };
  }
}

async function probeModes(awsMod, endpoint, modes, label) {
  const attempts = [];
  const started = Date.now();
  let round = 0;
  while (Date.now() - started <= 45_000) {
    const roundResult = await probeRound(awsMod, endpoint, modes, label, round, attempts);
    if (roundResult.done) return roundResult.done;
    if (roundResult.permanent || Date.now() - started > 40_000) break;
    log(`${label} waiting for IAM (${attempts.at(-1)?.status ?? "none"})`);
    await sleep(3000);
    round += 1;
  }
  return { fetchImpl: null, mode: null, coldMs: null, coldServerMs: null, attempts };
}

async function probeRound(awsMod, endpoint, modes, label, round, attempts) {
  let permanent = false;
  for (const mode of modes) {
    const hashLabel = mode.hashBody ? "hash" : "plain";
    const probed = await probeOnce(awsMod, endpoint, mode, `${label}-cold-${mode.service}-${hashLabel}-${round}`);
    attempts.push(probed.attempt);
    if (probed.attempt.status === 200) {
      return {
        done: { fetchImpl: probed.fetchImpl, mode, coldMs: probed.coldMs, coldServerMs: probed.coldServerMs, attempts },
        permanent,
      };
    }
    if (probed.attempt.status !== 403 && probed.attempt.status !== 404 && probed.attempt.status !== 0) permanent = true;
  }
  return { done: null, permanent };
}

function briefLatency(summary) {
  if (!summary) return null;
  return {
    coldMs: summary.coldMs ?? null,
    coldServerMs: summary.coldServerMs ?? null,
    clientP50Ms: summary.client?.p50Ms ?? null,
    clientP95Ms: summary.client?.p95Ms ?? null,
    serverP50Ms: summary.serverTiming?.p50Ms ?? null,
    serverP95Ms: summary.serverTiming?.p95Ms ?? null,
  };
}

function series(samples) {
  return {
    p50Ms: roundMs(percentile(samples, 50)),
    p95Ms: roundMs(percentile(samples, 95)),
    n: samples.length,
    minMs: roundMs(samples.length === 0 ? null : Math.min(...samples)),
    maxMs: roundMs(samples.length === 0 ? null : Math.max(...samples)),
    samplesMs: samples.map(roundMs),
  };
}

async function measureSigned(awsMod, endpoint, label, modes) {
  const probed = await probeModes(awsMod, endpoint, modes, label);
  if (!probed.fetchImpl || !probed.mode) {
    record(`${label} signed reserve`, false, { attempts: probed.attempts });
    return null;
  }
  const failures = [];
  for (let index = 0; index < 2; index += 1) {
    const warm = await postJson(probed.fetchImpl, endpoint, "/v1/reserve", steadyBody(`${label}-warm-${index}`));
    if (warm.status !== 200) failures.push({ phase: "warmup", status: warm.status, error: warm.payload.error ?? null });
  }
  const clientSamples = [];
  const serverSamples = [];
  for (let index = 0; index < SAMPLES; index += 1) {
    const result = await postJson(probed.fetchImpl, endpoint, "/v1/reserve", steadyBody(`${label}-${index}`));
    if (result.status !== 200) {
      failures.push({ phase: "sample", status: result.status, error: result.payload.error ?? null, raw: result.payload.raw ?? result.payload.message ?? null });
      continue;
    }
    clientSamples.push(result.ms);
    if (result.serverMs === null) failures.push({ phase: "sample", status: 200, error: "missing server-timing" });
    else serverSamples.push(result.serverMs);
  }
  const summary = {
    coldMs: roundMs(probed.coldMs),
    coldServerMs: roundMs(probed.coldServerMs),
    client: series(clientSamples),
    serverTiming: series(serverSamples),
    service: probed.mode.service,
    signedContentHash: probed.mode.hashBody,
    failures,
  };
  const ok =
    failures.length === 0 &&
    clientSamples.length === SAMPLES &&
    serverSamples.length === SAMPLES &&
    summary.client.p50Ms !== null &&
    summary.serverTiming.p50Ms !== null;
  if (!ok) log(`${label} latency failed ${JSON.stringify(failures[0] ?? probed.attempts.at(-1) ?? {})}`);
  record(`${label} signed reserve`, ok, summary);
  return { fetchImpl: probed.fetchImpl, summary };
}

async function tenantStatus(fetchImpl, endpoint, tenantId) {
  return getJson(fetchImpl, endpoint, `/v1/tenants/${tenantId}/status`);
}

async function runBurst(fetchImpl, endpoint) {
  const bodies = Array.from({ length: BURST_WIDTH }, (_unused, index) => ({
    tenantId: "burst",
    model: "claude-haiku-4-5",
    maxOutputTokens: 8,
    estimatedInputTokens: 0,
    estMicroUsd: BURST_HOLD_MICRO_USD,
    idempotencyKey: `burst-${index}`,
  }));
  const results = await Promise.all(
    bodies.map(async (body) => {
      try {
        return await postJson(fetchImpl, endpoint, "/v1/reserve", body);
      } catch (error) {
        return { status: 0, payload: { error: error instanceof Error ? error.message : "request failed" }, ms: 0 };
      }
    }),
  );
  const admitted = results.filter((result) => result.status === 200);
  const denied = results.filter((result) => result.status === 429 && result.payload.error === "BUDGET_EXCEEDED");
  const other = results
    .filter((result) => !(result.status === 200 || (result.status === 429 && result.payload.error === "BUDGET_EXCEEDED")))
    .map((result) => ({ status: result.status, error: result.payload.error ?? result.payload.raw ?? result.payload.message ?? null }));
  const admittedMicroUsd = admitted.reduce((sum, result) => sum + (typeof result.payload.estMicroUsd === "number" ? result.payload.estMicroUsd : 0), 0);
  const status = await tenantStatus(fetchImpl, endpoint, "burst");
  const hard = typeof status.payload.hardCapMicroUsd === "number" ? status.payload.hardCapMicroUsd : null;
  const spent = typeof status.payload.spentMicroUsd === "number" ? status.payload.spentMicroUsd : null;
  const reserved = typeof status.payload.reservedMicroUsd === "number" ? status.payload.reservedMicroUsd : null;
  const used = spent === null || reserved === null ? null : spent + reserved;
  const overshootMicroUsd = used === null || hard === null ? null : Math.max(0, used - hard);
  const detail = {
    admitted: admitted.length,
    denied: denied.length,
    other,
    admittedMicroUsd,
    hardCapMicroUsd: hard,
    spentMicroUsd: spent,
    reservedMicroUsd: reserved,
    overshootMicroUsd,
    statusCode: status.status,
  };
  metrics.burst = detail;
  const ok =
    admitted.length === 10 &&
    denied.length === 10 &&
    other.length === 0 &&
    admittedMicroUsd === BURST_CAP_MICRO_USD &&
    used === BURST_CAP_MICRO_USD &&
    overshootMicroUsd === 0;
  record("burst 20 parallel", ok, detail);
}

async function wireQueue(accountId, busName) {
  const queueName = `${resourceName}-obs`;
  const created = parseJson((await aws(["sqs", "create-queue", "--queue-name", queueName])).stdout);
  queueUrl = typeof created.QueueUrl === "string" ? created.QueueUrl : "";
  if (queueUrl.length === 0) throw new Error("SQS create-queue returned no QueueUrl");
  const attributes = parseJson(
    (await aws(["sqs", "get-queue-attributes", "--queue-url", queueUrl, "--attribute-names", "QueueArn"])).stdout,
  );
  const queueArn = attributes.Attributes?.QueueArn;
  if (typeof queueArn !== "string") throw new Error("SQS queue has no QueueArn");
  const policy = {
    Version: "2012-10-17",
    Statement: [
      {
        Sid: "AllowMeterHoldRules",
        Effect: "Allow",
        Principal: { Service: "events.amazonaws.com" },
        Action: "sqs:SendMessage",
        Resource: queueArn,
        Condition: {
          ArnLike: { "aws:SourceArn": `arn:aws:events:${REGION}:${accountId}:rule/${busName}/*` },
        },
      },
    ],
  };
  const attrFile = path.join(workDir, "sqs-attributes.json");
  await writeFile(attrFile, JSON.stringify({ Policy: JSON.stringify(policy) }));
  const fileUri = `file://${attrFile.replace(/\\/g, "/")}`;
  await aws(["sqs", "set-queue-attributes", "--queue-url", queueUrl, "--attributes", fileUri]);
  for (const rule of [`${busName}-budget-threshold`, `${busName}-budget-breached`]) {
    const targeted = parseJson(
      (
        await aws([
          "events",
          "put-targets",
          "--event-bus-name",
          busName,
          "--rule",
          rule,
          "--targets",
          `Id=obs,Arn=${queueArn}`,
        ])
      ).stdout,
    );
    if (targeted.FailedEntryCount) throw new Error(`put-targets failed for ${rule}`);
  }
  log(`observing ${busName} through ${queueName}`);
}

async function safe(name, fn) {
  try {
    await fn();
  } catch (error) {
    const message = error instanceof Error ? error.message : "step failed";
    log(`${name} threw: ${message}`);
    if (!checks.some((check) => check.name === name)) record(name, false, { error: message });
  }
}

function sawSignal(events, detailType) {
  return events.some(
    (event) => event.detailType === detailType && event.source === "compositelogic.meterhold" && event.tenantId === "signals",
  );
}

async function drainEvents(waitMs) {
  const found = [];
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const views = found.map(eventView);
    if (sawSignal(views, "BudgetThresholdReached") && sawSignal(views, "BudgetBreached")) break;
    const remaining = Math.max(1, Math.ceil((deadline - Date.now()) / 1000));
    const result = await aws([
      "sqs",
      "receive-message",
      "--queue-url",
      queueUrl,
      "--max-number-of-messages",
      "10",
      "--wait-time-seconds",
      String(Math.min(10, remaining)),
    ]);
    const body = parseJson(result.stdout);
    const messages = Array.isArray(body.Messages) ? body.Messages : [];
    if (messages.length === 0) continue;
    await collectMessages(found, messages);
  }
  return found;
}

async function collectMessages(found, messages) {
  for (const message of messages) {
    const recordBody = asRecord(message);
    found.push(eventBody(recordBody.Body));
    if (typeof recordBody.ReceiptHandle === "string") {
      await aws(["sqs", "delete-message", "--queue-url", queueUrl, "--receipt-handle", recordBody.ReceiptHandle]);
    }
  }
}

function eventBody(raw) {
  if (typeof raw !== "string") return { raw: raw ?? null };
  try {
    return parseJson(raw);
  } catch {
    return { raw };
  }
}

function eventView(event) {
  const body = asRecord(event);
  const detail = asRecord(body.detail);
  return {
    source: typeof body.source === "string" ? body.source : null,
    detailType: typeof body["detail-type"] === "string" ? body["detail-type"] : null,
    tenantId: typeof detail.tenantId === "string" ? detail.tenantId : null,
  };
}

async function runSignals(fetchImpl, endpoint) {
  const calls = [];
  for (let index = 1; index <= 3; index += 1) {
    calls.push(
      await postJson(fetchImpl, endpoint, "/v1/reserve", {
        tenantId: "signals",
        model: "claude-haiku-4-5",
        maxOutputTokens: 8,
        estimatedInputTokens: 0,
        estMicroUsd: SIGNAL_HOLD_MICRO_USD,
        idempotencyKey: `signals-${index}`,
      }),
    );
  }
  const events = (await drainEvents(45_000)).map(eventView);
  const warn = events.filter((event) => event.detailType === "BudgetThresholdReached" && event.source === "compositelogic.meterhold" && event.tenantId === "signals");
  const breach = events.filter((event) => event.detailType === "BudgetBreached" && event.source === "compositelogic.meterhold" && event.tenantId === "signals");
  metrics.warn = { observed: warn.length, calls: calls.map((call) => ({ status: call.status, error: call.payload.error ?? null })) };
  metrics.breach = { observed: breach.length, events };
  record("80% BudgetThresholdReached", warn.length >= 1 && calls[0]?.status === 200 && calls[1]?.status === 200, metrics.warn);
  record("monthly BudgetBreached", breach.length >= 1 && calls[2]?.status === 429 && calls[2]?.payload.error === "BUDGET_EXCEEDED", {
    observed: breach.length,
    thirdStatus: calls[2]?.status ?? null,
    thirdError: calls[2]?.payload.error ?? null,
  });
}

async function runFallback(fetchImpl, endpoint) {
  const result = await postJson(fetchImpl, endpoint, "/v1/reserve", {
    tenantId: "downgrade",
    model: "claude-sonnet-4-5",
    maxOutputTokens: 1,
    estimatedInputTokens: 0,
    idempotencyKey: "down-1",
  });
  const detail = {
    status: result.status,
    approvedModel: result.payload.approvedModel ?? null,
    downgraded: result.payload.downgraded ?? null,
    estMicroUsd: result.payload.estMicroUsd ?? null,
    error: result.payload.error ?? null,
  };
  metrics.fallback = detail;
  record(
    "fallback downgrade",
    result.status === 200 && result.payload.downgraded === true && result.payload.approvedModel === "claude-haiku-4-5" && result.payload.estMicroUsd === 5,
    detail,
  );
}

async function runIdempotency(fetchImpl, endpoint) {
  const body = {
    tenantId: "idem",
    model: "claude-haiku-4-5",
    maxOutputTokens: 8,
    estimatedInputTokens: 0,
    estMicroUsd: 10,
    idempotencyKey: "idem-1",
  };
  const first = await postJson(fetchImpl, endpoint, "/v1/reserve", body);
  const second = await postJson(fetchImpl, endpoint, "/v1/reserve", body);
  const detail = {
    firstStatus: first.status,
    secondStatus: second.status,
    firstId: first.payload.reservationId ?? null,
    secondId: second.payload.reservationId ?? null,
    firstIdempotent: first.payload.idempotent ?? null,
    secondIdempotent: second.payload.idempotent ?? null,
  };
  metrics.idempotency = detail;
  record(
    "idempotent retry",
    first.status === 200 &&
      second.status === 200 &&
      first.payload.idempotent === false &&
      second.payload.idempotent === true &&
      first.payload.reservationId === second.payload.reservationId,
    detail,
  );
}

async function runSalvage(MeterHoldClient, fetchImpl, endpoint) {
  const seen = [];
  const countingFetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/v1/reserve") && typeof init?.body === "string") seen.push(JSON.parse(init.body));
    return fetchImpl(input, init);
  };
  const client = new MeterHoldClient({ endpoint, fetchImpl: countingFetch, timeoutMs: 20_000 });
  const fingerprint = "ab".repeat(32);
  const flags = [];
  let loopSavings = null;
  for (let index = 1; index <= 3; index += 1) {
    const before = seen.length;
    const turnFlags = [];
    try {
      const done = await client.withCap(
        {
          tenantId: "loop",
          model: "claude-sonnet-4-5",
          maxOutputTokens: 32,
          estimatedInputTokens: 1,
          runId: "loop-run",
          runHardCapMicroUsd: 5_000_000,
          stepFingerprint: fingerprint,
          fallbackModel: "claude-haiku-4-5",
          onLoopOrRunCap: "salvage-final-answer",
          idempotencyKey: `loop-${index}`,
        },
        async (view) => {
          turnFlags.push({ isSalvageTurn: view.isSalvageTurn, approvedModel: view.approvedModel, disableTools: view.disableTools });
          return { output: view.isSalvageTurn ? "salvage" : "ok", inputTokens: 1, outputTokens: 1 };
        },
      );
      if (index === 3) loopSavings = done.receipt?.estimatedLoopSavingsMicroUsd ?? null;
      flags.push({ index, ok: true, reserves: seen.slice(before), turns: turnFlags });
    } catch (error) {
      flags.push({
        index,
        ok: false,
        error: error instanceof Error ? error.message : "salvage failed",
        reserves: seen.slice(before),
        turns: turnFlags,
      });
    }
  }
  const third = flags[2];
  const salvageReserve = third?.reserves?.[1];
  const detail = {
    turns: flags.map((turn) => ({
      index: turn.index,
      ok: turn.ok,
      error: turn.error ?? null,
      reserveCount: turn.reserves.length,
      models: turn.reserves.map((body) => body.model),
      salvageTurn: turn.turns.some((view) => view.isSalvageTurn === true),
    })),
    salvageHasRunId: salvageReserve ? Object.hasOwn(salvageReserve, "runId") : null,
    salvageHasFingerprint: salvageReserve ? Object.hasOwn(salvageReserve, "stepFingerprint") : null,
    salvageModel: salvageReserve?.model ?? null,
    salvageMaxOutputTokens: salvageReserve?.maxOutputTokens ?? null,
    estimatedLoopSavingsMicroUsd: loopSavings,
  };
  metrics.salvage = detail;
  const normalTurn = (turn) =>
    turn?.ok === true && turn.reserves.length === 1 && turn.turns.length === 1 && turn.turns[0]?.isSalvageTurn === false;
  const firstTwo = normalTurn(flags[0]) && normalTurn(flags[1]);
  const oneSalvage =
    third?.ok === true &&
    third.reserves.length === 2 &&
    third.turns.length === 1 &&
    third.turns[0]?.isSalvageTurn === true &&
    third.turns[0]?.disableTools === true &&
    salvageReserve?.runId === undefined &&
    salvageReserve?.stepFingerprint === undefined &&
    typeof salvageReserve?.maxOutputTokens === "number" &&
    salvageReserve.maxOutputTokens <= 512;
  record("salvage once", firstTwo && oneSalvage && typeof loopSavings === "number" && loopSavings > 0, detail);
}

async function runRootFanout(fetchImpl, endpoint) {
  const calls = [];
  for (let index = 1; index <= 5; index += 1) {
    calls.push(
      await postJson(fetchImpl, endpoint, "/v1/reserve", {
        tenantId: "tree",
        model: "claude-haiku-4-5",
        maxOutputTokens: 8,
        estimatedInputTokens: 0,
        estMicroUsd: 10_000,
        runId: `child-${index}`,
        runHardCapMicroUsd: 1_000_000,
        rootRunId: "tree-root",
        maxRootRunMicroUsd: 20_000,
        idempotencyKey: `tree-${index}`,
      }),
    );
  }
  const admitted = calls.filter((call) => call.status === 200).length;
  const denied = calls.filter((call) => call.status === 429 && call.payload.error === "RUN_BUDGET_EXCEEDED" && call.payload.scope === "root_run").length;
  const detail = { admitted, denied, calls: calls.map((call) => ({ status: call.status, error: call.payload.error ?? null, scope: call.payload.scope ?? null })) };
  metrics.rootFanout = detail;
  record("root run fan-out", admitted === 2 && denied === 3, detail);
}

async function runHoldAndSavings(MeterHoldClient, fetchImpl, endpoint) {
  const client = new MeterHoldClient({ endpoint, fetchImpl, timeoutMs: 20_000 });
  const held = await client.holdAction(
    { tenantId: "tools", runId: "tool-run", action: "exa.search", estMicroUsd: 15_000, maxRunMicroUsd: 100_000, idempotencyKey: "tool-1" },
    async () => "searched",
  );
  const reserved = await postJson(fetchImpl, endpoint, "/v1/reserve", {
    tenantId: "downgrade",
    model: "claude-sonnet-4-5",
    maxOutputTokens: 1,
    estimatedInputTokens: 0,
    idempotencyKey: "down-settle",
  });
  const settled = await postJson(fetchImpl, endpoint, "/v1/settle", {
    reservationId: reserved.payload.reservationId,
    outputTokens: 1,
    outcome: "COMPLETED",
  });
  const status = await getJson(fetchImpl, endpoint, "/v1/tenants/downgrade/status");
  const prevented = status.payload.preventedMicroUsd;
  const detail = {
    hold: held.value,
    downgradeStatus: reserved.status,
    settleStatus: settled.status,
    preventedMicroUsd: prevented ?? null,
    receiptPrevented: settled.payload.receipt?.preventedMicroUsd ?? settled.payload.preventedMicroUsd ?? null,
  };
  metrics.savings = detail;
  record(
    "holdAction and preventedMicroUsd",
    held.value === "searched" && reserved.status === 200 && typeof prevented === "number" && prevented > 0,
    detail,
  );
}

async function measureInProcess(awsMod) {
  const { repo } = awsMod.createMeterHold({
    tableName: resourceName,
    eventBusName: resourceName,
    region: REGION,
    defaultHardCapMicroUsd: BURST_CAP_MICRO_USD,
    tenantCaps,
    softWarnPct: 80,
  });
  const transport = awsMod.inProcessTransport(repo);
  const failures = [];
  const coldStarted = performance.now();
  const cold = await transport.reserve(steadyBody("in-process-cold"));
  const coldMs = performance.now() - coldStarted;
  if (!cold.ok) failures.push({ phase: "cold", code: cold.code, status: cold.status });
  for (let index = 0; index < 2; index += 1) {
    const warm = await transport.reserve(steadyBody(`in-process-warm-${index}`));
    if (!warm.ok) failures.push({ phase: "warmup", code: warm.code, status: warm.status });
  }
  const samples = [];
  for (let index = 0; index < SAMPLES; index += 1) {
    const started = performance.now();
    const result = await transport.reserve(steadyBody(`in-process-${index}`));
    const elapsed = performance.now() - started;
    if (result.ok) samples.push(elapsed);
    else failures.push({ phase: "sample", code: result.code, status: result.status });
  }
  const summary = { coldMs: roundMs(coldMs), client: series(samples), failures };
  metrics.inProcess = summary;
  record(
    "in-process reserve",
    failures.length === 0 && samples.length === SAMPLES && summary.client.p50Ms !== null,
    summary,
  );
}

async function deleteQueue() {
  if (queueUrl.length === 0) return;
  await aws(["sqs", "delete-queue", "--queue-url", queueUrl], { allowFail: true });
  queueUrl = "";
}

async function removeObservation() {
  for (const rule of [`${resourceName}-budget-threshold`, `${resourceName}-budget-breached`]) {
    await aws(
      ["events", "remove-targets", "--event-bus-name", resourceName, "--rule", rule, "--ids", "obs"],
      { allowFail: true },
    );
  }
  await deleteQueue();
}

async function expectMissing(args, label) {
  let last = { label, missing: false, code: 1, text: "" };
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const result = await aws(args, { allowFail: true });
    const text = `${result.stderr}\n${result.stdout}`.slice(0, 500);
    const missing = result.code !== 0 && /NotFound|does not exist|ResourceNotFound/i.test(text);
    last = { label, missing, code: result.code, text };
    if (missing) return last;
    await new Promise((resolve) => setTimeout(resolve, 5000));
  }
  return last;
}

async function verifyGone() {
  const functionCheck = await expectMissing(["lambda", "get-function", "--function-name", resourceName], "function");
  const tableCheck = await expectMissing(["dynamodb", "describe-table", "--table-name", resourceName], "table");
  const busCheck = await expectMissing(["events", "describe-event-bus", "--name", resourceName], "bus");
  const queueCheck = await expectMissing(["sqs", "get-queue-url", "--queue-name", `${resourceName}-obs`], "queue");
  const ok = functionCheck.missing && tableCheck.missing && busCheck.missing && queueCheck.missing;
  metrics.destroy = {
    completed: destroyed && ok,
    function: functionCheck,
    table: tableCheck,
    bus: busCheck,
    queue: queueCheck,
  };
  record("destroy removed function table bus and queue", ok, metrics.destroy);
}

async function destroyStack(reason) {
  if (!armed || destroyed) return;
  destroyed = true;
  log(`terraform destroy (${reason})`);
  try {
    await removeObservation();
  } catch (error) {
    log(`observation cleanup failed: ${error instanceof Error ? error.message : "unknown"}`);
  }
  try {
    await terraform([
      "destroy",
      "-input=false",
      "-no-color",
      "-auto-approve",
      `-state=${statePath}`,
      `-var-file=${varFile}`,
      `-var=ingress_type=${ingress}`,
    ]);
  } catch (error) {
    log(`destroy failed: ${error instanceof Error ? error.message : "unknown"}`);
    record("terraform destroy", false, { reason, error: error instanceof Error ? error.message : "destroy failed" });
  }
}

async function main() {
  if (process.env.CONFIRM_LIVE_AWS !== "1") {
    console.error("Refusing to touch AWS. Set CONFIRM_LIVE_AWS=1 to run the live smoke.");
    process.exitCode = 2;
    return;
  }
  log(`smoke ${resourceName} in ${REGION}`);
  await identity();
  await writeConfig();
  log(`state ${statePath}`);
  await buildArtifacts();
  await terraform(["init", "-input=false", "-no-color", "-backend=false"]);
  armed = true;
  ingress = "http_api";
  await applyStack();
  const httpOutputs = await outputs();
  if (!httpOutputs.apiEndpoint) throw new Error("HTTP API endpoint was not created");
  await wireQueue(ACCOUNT, httpOutputs.eventBusName);
  const awsMod = await import("../packages/aws/dist/index.js");
  const sdk = await import("../packages/sdk/dist/index.js");
  const http = await measureSigned(awsMod, httpOutputs.apiEndpoint, "http-api", [
    { service: "execute-api", hashBody: false },
    { service: "execute-api", hashBody: true },
  ]);
  metrics.httpApi = http?.summary ?? null;
  if (http?.fetchImpl) {
    const endpoint = httpOutputs.apiEndpoint;
    const fetchImpl = http.fetchImpl;
    await safe("80% BudgetThresholdReached", () => runSignals(fetchImpl, endpoint));
    await safe("fallback downgrade", () => runFallback(fetchImpl, endpoint));
    await safe("idempotent retry", () => runIdempotency(fetchImpl, endpoint));
    await safe("salvage once", () => runSalvage(sdk.MeterHoldClient, fetchImpl, endpoint));
    await safe("root run fan-out", () => runRootFanout(fetchImpl, endpoint));
    await safe("holdAction and preventedMicroUsd", () => runHoldAndSavings(sdk.MeterHoldClient, fetchImpl, endpoint));
    await safe("burst 20 parallel", () => runBurst(fetchImpl, endpoint));
  } else {
    record("80% BudgetThresholdReached", false, { skipped: "HTTP API auth failed" });
    record("monthly BudgetBreached", false, { skipped: "HTTP API auth failed" });
    record("fallback downgrade", false, { skipped: "HTTP API auth failed" });
    record("idempotent retry", false, { skipped: "HTTP API auth failed" });
    record("salvage once", false, { skipped: "HTTP API auth failed" });
    record("root run fan-out", false, { skipped: "HTTP API auth failed" });
    record("holdAction and preventedMicroUsd", false, { skipped: "HTTP API auth failed" });
    record("burst 20 parallel", false, { skipped: "HTTP API auth failed" });
  }
  await safe("in-process reserve", () => measureInProcess(awsMod));
  try {
    ingress = "function_url";
    await applyStack();
    const urlOutputs = await outputs();
    if (!urlOutputs.functionUrl) {
      record("function url signed reserve", false, { functionUrl: null });
    } else {
      const url = await measureSigned(awsMod, urlOutputs.functionUrl.replace(/\/$/, ""), "function-url", [
        { service: "lambda", hashBody: true },
        { service: "lambda", hashBody: false },
        { service: "execute-api", hashBody: true },
      ]);
      metrics.functionUrl = url?.summary ?? null;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "function url apply failed";
    log(message);
    if (!checks.some((check) => check.name === "function url signed reserve")) {
      record("function url signed reserve", false, { error: message });
    }
  }
}

try {
  process.on("SIGINT", () => {
    void destroyStack("SIGINT").finally(() => process.exit(130));
  });
  process.on("SIGTERM", () => {
    void destroyStack("SIGTERM").finally(() => process.exit(143));
  });
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : "smoke failed";
  log(message);
  record("harness", false, { error: message });
} finally {
  if (armed) {
    await destroyStack("finally");
    await verifyGone();
  }
  const resultsPath = path.join(workDir, "results.json");
  const payload = { ok: checks.every((check) => check.ok), checks, metrics };
  await mkdir(workDir, { recursive: true });
  await writeFile(resultsPath, JSON.stringify(payload, null, 2));
  console.log(`[smoke-results] ${resultsPath}`);
  console.log(JSON.stringify({ ok: payload.ok, checks: checks.map((check) => ({ name: check.name, ok: check.ok })), metrics: {
    httpApi: briefLatency(metrics.httpApi),
    functionUrl: briefLatency(metrics.functionUrl),
    inProcess: metrics.inProcess
      ? { coldMs: metrics.inProcess.coldMs, p50Ms: metrics.inProcess.client?.p50Ms ?? null, p95Ms: metrics.inProcess.client?.p95Ms ?? null }
      : null,
    burst: metrics.burst,
    warn: metrics.warn,
    breach: metrics.breach ? { observed: metrics.breach.observed } : null,
    fallback: metrics.fallback,
    idempotency: metrics.idempotency,
    salvage: metrics.salvage ? { turns: metrics.salvage.turns } : null,
    destroy: metrics.destroy,
  } }, null, 2));
  if (!payload.ok) process.exitCode = 1;
}
