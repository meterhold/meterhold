/**
 * Deterministic 60-record B2B SaaS multi-format replay sample covering:
 * 1. `acme-enterprise` (10 OpenAI records): healthy customer COGS seat (~96% margin)
 * 2. `globex-rag` (16 Anthropic records): >200K long-context cliff bleeder on `claude-sonnet-4-5` flipping seat margin negative
 * 3. `initech-agents` (14 Langfuse observation records): 3-turn identical-retry + ping-pong runaway agent loops on `claude-opus-4-5`
 * 4. `umbrella-power` (12 LiteLLM/MeterHold records): crosses 80% soft-warn threshold and tiers down `gpt-5.2 -> gpt-5.2-mini`
 * 5. `internal-labs` (8 MeterHold records): internal `R_AND_D` and `EVAL` spend isolated from customer gross margin
 */
export function buildSampleReplayRecords(): string[] {
  const lines: string[] = [];

  // 1) acme-enterprise: 10 healthy OpenAI Chat Completions calls (inclusive prompt_tokens=120k with 40k cached -> 80k uncached + 40k cached)
  for (let i = 0; i < 10; i += 1) {
    const day = String(2 + i).padStart(2, "0");
    lines.push(
      JSON.stringify({
        timestamp: `2026-12-${day}T09:15:00Z`,
        project_id: "acme-enterprise",
        model: "gpt-5.2-2026-12-01",
        prompt_tokens: 120_000,
        prompt_tokens_details: { cached_tokens: 40_000 },
        completion_tokens: 15_000,
        cost_category: "COGS",
      }),
    );
  }

  // 2) globex-rag: 16 Anthropic Usage records exceeding the 200K context cliff (700k + 200k + 80k = 980k total context)
  for (let i = 0; i < 16; i += 1) {
    const day = String(3 + Math.floor(i / 2)).padStart(2, "0");
    const hour = String(10 + (i % 8)).padStart(2, "0");
    lines.push(
      JSON.stringify({
        bucket_start_time: `2026-12-${day}T${hour}:00:00Z`,
        workspace_id: "globex-rag",
        model: "claude-sonnet-4-5-20250929",
        input_tokens: 700_000,
        cache_read_input_tokens: 200_000,
        cache_creation_input_tokens: 80_000,
        output_tokens: 60_000,
        reasoning_tokens: 40_000,
        cost_category: "COGS",
      }),
    );
  }

  // 3a) initech-agents: 7-turn identical-retry loop in Langfuse observation format
  for (let turn = 1; turn <= 7; turn += 1) {
    const min = String(turn * 2).padStart(2, "0");
    lines.push(
      JSON.stringify({
        observationId: `obs_initech_retry_${turn}`,
        traceId: "run-initech-retry-01",
        type: "TOOL",
        name: "execute_warehouse_sql",
        userId: "initech-agents",
        startTime: `2026-12-12T14:${min}:00Z`,
        model: "claude-opus-4-5",
        usageDetails: {
          input: 180_000,
          output: 60_000,
          reasoningTokens: 40_000,
        },
        metadata: { costCategory: "COGS" },
      }),
    );
  }

  // 3b) initech-agents: 7-turn ping-pong loop (A -> B -> A -> B -> A ...) in Langfuse observation format
  for (let turn = 1; turn <= 7; turn += 1) {
    const min = String(20 + turn * 2).padStart(2, "0");
    const stepName = turn % 2 === 1 ? "planner_delegate_subtask" : "critic_reject_plan";
    lines.push(
      JSON.stringify({
        observationId: `obs_initech_pingpong_${turn}`,
        traceId: "run-initech-pingpong-02",
        type: "GENERATION",
        name: stepName,
        userId: "initech-agents",
        startTime: `2026-12-14T16:${min}:00Z`,
        model: "claude-opus-4-5",
        usageDetails: {
          input: 180_000,
          output: 60_000,
          reasoningTokens: 40_000,
        },
        metadata: { costCategory: "COGS" },
      }),
    );
  }

  // 4) umbrella-power: 12 heavy gpt-5.2 requests crossing 80% soft-warn ($79.20 of $99 cap) and tiering down to gpt-5.2-mini
  for (let i = 0; i < 12; i += 1) {
    const day = String(15 + Math.floor(i / 2)).padStart(2, "0");
    const hour = String(8 + (i % 6)).padStart(2, "0");
    lines.push(
      JSON.stringify({
        timestamp: `2026-12-${day}T${hour}:30:00Z`,
        tenantId: "umbrella-power",
        model: "gpt-5.2",
        inputTokens: 900_000,
        outputTokens: 120_000,
        reasoningTokens: 530_000,
        costCategory: "COGS",
      }),
    );
  }

  // 5) internal-labs: 8 internal R_AND_D and EVAL benchmark runs excluded from customer gross margin
  for (let i = 0; i < 8; i += 1) {
    const day = String(20 + i).padStart(2, "0");
    lines.push(
      JSON.stringify({
        timestamp: `2026-12-${day}T18:00:00Z`,
        tenantId: "internal-labs",
        model: "claude-opus-4-5",
        inputTokens: 150_000,
        outputTokens: 40_000,
        reasoningTokens: 20_000,
        costCategory: i % 2 === 0 ? "R_AND_D" : "EVAL",
      }),
    );
  }

  return lines;
}
