import { performance } from "node:perf_hooks";

const reserve = {
  tenantId: "acme-corp",
  model: "claude-sonnet-4-5",
  maxOutputTokens: 4096,
  estimatedInputTokens: 2000,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
};

const proxied = {
  ...reserve,
  stream: true,
  messages: [{ role: "user", content: "x".repeat(2048) }],
};

function ceilMicroUsd(tokens, rate) {
  return Number((BigInt(tokens) * BigInt(rate) + 999_999n) / 1_000_000n);
}

const samples = [];
for (let index = 0; index < 5000; index += 1) {
  const start = performance.now();
  ceilMicroUsd(reserve.estimatedInputTokens, 3_000_000);
  ceilMicroUsd(reserve.maxOutputTokens, 15_000_000);
  ceilMicroUsd(reserve.cacheReadTokens, 300_000);
  ceilMicroUsd(reserve.cacheWriteTokens, 3_750_000);
  ceilMicroUsd(0, 15_000_000);
  samples.push(performance.now() - start);
}
samples.sort((left, right) => left - right);
const p50 = samples[Math.floor(samples.length * 0.5)] ?? 0;

const reservePayloadBytes = Buffer.byteLength(JSON.stringify(reserve));
const proxyPayloadBytes = Buffer.byteLength(JSON.stringify(proxied));

console.log(
  JSON.stringify(
    {
      reservePayloadBytes,
      proxyPayloadBytes,
      payloadOverheadBytes: proxyPayloadBytes - reservePayloadBytes,
      ceilingMathP50Ms: Number(p50.toFixed(4)),
      note: "Local payload and ceiling-math cost only. An in-region reserve is one DynamoDB transaction; measure that deployed path before quoting a millisecond SLO.",
    },
    null,
    2,
  ),
);
