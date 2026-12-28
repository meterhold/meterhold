import { describe, expect, it } from "vitest";
import {
  MeterHoldClient,
  MeterHoldDeniedError,
  NullContextProvider,
  getDefaultContextProvider,
  nullContextProvider,
  registerDefaultContextProvider,
  type MeterHoldContextProvider,
} from "../src/index.js";
import {
  AsyncLocalContextProvider,
  createMeterHoldMiddleware,
  getNodeMeterHoldContext,
  nodeContextProvider,
  withMeterHoldContext,
  withRequestContext,
} from "../src/node/index.js";
import { formatMeterHoldBaggage } from "../src/baggage.js";
import { clientWith, jsonResponse, receipt, reserveOk } from "./support.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("DIP MeterHoldContext & @meterhold/sdk/node", () => {
  it("AsyncLocalContextProvider isolates concurrent scopes, freezes context snapshots, clears keys only on explicit null (preserving parent keys on undefined), supports per-client injection + Symbol.for fallback, and fails closed on tenantId mismatch", async () => {
    expect(new NullContextProvider().getContext()).toBeUndefined();
    expect(nullContextProvider.getContext()).toBeUndefined();
    expect(getDefaultContextProvider()).toBe(nodeContextProvider);

    // Concurrent isolation across interleaved async tasks
    const tenants = ["acme", "beta", "gamma", "delta"];
    const results = await Promise.all(
      tenants.map((tenantId, index) =>
        withMeterHoldContext(
          {
            tenantId,
            runId: `run-${index}`,
            costCategory: "COGS",
          },
          async () => {
            await delay(5 * ((tenants.length - index) % 3));
            const snap = getNodeMeterHoldContext();
            expect(snap).toBeDefined();
            expect(Object.isFrozen(snap)).toBe(true);
            expect(() => {
              (snap as { tenantId?: string }).tenantId = "mutated";
            }).toThrow(TypeError);
            return `${snap?.tenantId}:${snap?.runId}:${snap?.costCategory}`;
          },
        ),
      ),
    );
    expect(results).toEqual([
      "acme:run-0:COGS",
      "beta:run-1:COGS",
      "gamma:run-2:COGS",
      "delta:run-3:COGS",
    ]);
    expect(getNodeMeterHoldContext()).toBeUndefined();

    // Explicit null clears inherited key; undefined preserves parent key
    withMeterHoldContext(
      {
        tenantId: "acme",
        runId: "run-parent",
        rootRunId: "root-parent",
        maxRootRunMicroUsd: 250_000,
        costCategory: "R_AND_D",
        fallbackModel: "cheap",
      },
      () => {
        withMeterHoldContext(
          {
            runId: undefined,
            costCategory: null,
            fallbackModel: "ultra-cheap",
          },
          () => {
            const child = getNodeMeterHoldContext();
            expect(child).toEqual({
              tenantId: "acme",
              runId: "run-parent",
              rootRunId: "root-parent",
              maxRootRunMicroUsd: 250_000,
              fallbackModel: "ultra-cheap",
            });
            expect("costCategory" in (child ?? {})).toBe(false);
          },
        );
      },
    );

    // Ambient hydration via Symbol.for default registry + salvage fallbackModel hydration
    let reserveAttempt = 0;
    const { client, calls } = clientWith(async (input) => {
      if (String(input).endsWith("/v1/settle")) return jsonResponse(200, { receipt });
      reserveAttempt += 1;
      if (reserveAttempt === 2) {
        return jsonResponse(429, { error: "LOOP_DETECTED" });
      }
      return jsonResponse(200, reserveOk);
    });

    // Missing tenantId outside context fails closed with 400 VALIDATION_ERROR
    await expect(client.reserve({ model: "flagship", maxOutputTokens: 100 })).rejects.toMatchObject({
      name: "MeterHoldDeniedError",
      code: "VALIDATION_ERROR",
      status: 400,
      body: { error: "VALIDATION_ERROR", message: "tenantId is required" },
    });

    await withMeterHoldContext(
      {
        tenantId: "acme",
        runId: "run-ambient",
        rootRunId: "root-ambient",
        maxRootRunMicroUsd: 500_000,
        costCategory: "COGS",
        fallbackModel: "cheap",
      },
      async () => {
        await client.reserve({ model: "flagship", maxOutputTokens: 100, runHardCapMicroUsd: 50_000 });
        expect(calls[0]?.body).toMatchObject({
          tenantId: "acme",
          runId: "run-ambient",
          runHardCapMicroUsd: 50_000,
          rootRunId: "root-ambient",
          maxRootRunMicroUsd: 500_000,
          costCategory: "COGS",
          model: "flagship",
        });

        // withCap hydrates context fallbackModel on salvage and strips runId/rootRunId on salvage turn
        const salvaged = await client.withCap(
          {
            model: "flagship",
            maxOutputTokens: 1000,
            runHardCapMicroUsd: 50_000,
            onLoopOrRunCap: "salvage-final-answer",
          },
          async (view) => {
            expect(view.isSalvageTurn).toBe(true);
            return { output: "salvaged-ok", inputTokens: 10, outputTokens: 5 };
          },
        );
        expect(salvaged.output).toBe("salvaged-ok");
        expect(calls[2]?.body).toMatchObject({
          tenantId: "acme",
          model: "cheap",
          maxOutputTokens: 512,
          costCategory: "COGS",
        });
        expect(calls[2]?.body.runId).toBeUndefined();
        expect(calls[2]?.body.rootRunId).toBeUndefined();

        // holdAction hydrates omitted tenantId & runId
        const held = await client.holdAction(
          {
            action: "exa.search",
            estMicroUsd: 5_000,
          },
          async () => "search-ok",
        );
        expect(held.decision).toBe("HELD");
        const actionReserve = calls.find((c) => c.body.actionName === "exa.search");
        expect(actionReserve?.body).toMatchObject({
          tenantId: "acme",
          runId: "run-ambient",
          rootRunId: "root-ambient",
          maxRootRunMicroUsd: 500_000,
          costCategory: "COGS",
        });

        // Conflicting explicit tenantId fails closed
        await expect(
          client.reserve({ tenantId: "other-tenant", model: "flagship", maxOutputTokens: 100 }),
        ).rejects.toMatchObject({
          name: "MeterHoldDeniedError",
          code: "VALIDATION_ERROR",
          status: 400,
          body: {
            error: "VALIDATION_ERROR",
            message: "tenantId conflicts with active MeterHold context",
          },
        });

        await expect(
          client.holdAction(
            { tenantId: "other-tenant", runId: "r1", action: "exa.search", estMicroUsd: 1_000 },
            async () => "never",
          ),
        ).rejects.toBeInstanceOf(MeterHoldDeniedError);
      },
    );

    // Per-client contextProvider injection overrides global Symbol.for provider
    const customProvider = new AsyncLocalContextProvider();
    const injectedCalls: Record<string, unknown>[] = [];
    const injectedClient = new MeterHoldClient({
      contextProvider: customProvider,
      transport: {
        async reserve(body) {
          injectedCalls.push({ ...body });
          return { ok: true, value: { ...reserveOk, tenantId: body.tenantId ?? "" } };
        },
        async settle() {
          return { ok: true, value: receipt };
        },
      },
    });

    await withMeterHoldContext({ tenantId: "global-tenant" }, async () => {
      await customProvider.run({ tenantId: "injected-tenant" }, async () => {
        await injectedClient.reserve({ model: "flagship", maxOutputTokens: 50 });
      });
    });
    expect(injectedCalls[0]?.tenantId).toBe("injected-tenant");

    // Symbol.for cross-realm default registry fallback
    const prevDefault = getDefaultContextProvider();
    try {
      const staticProvider: MeterHoldContextProvider = {
        getContext: () => Object.freeze({ tenantId: "registry-tenant", costCategory: "EVAL" as const }),
      };
      registerDefaultContextProvider(staticProvider);
      const beforeReg = calls.length;
      await client.reserve({ model: "flagship", maxOutputTokens: 50 });
      expect(calls[beforeReg]?.body).toMatchObject({
        tenantId: "registry-tenant",
        costCategory: "EVAL",
      });
    } finally {
      registerDefaultContextProvider(prevDefault);
    }
  });

  it("createMeterHoldMiddleware and withRequestContext pass through when extractTenant returns undefined (never hydrating baggage tenant), bind context + rootRun baggage when authenticated, and short-circuit HTTP 400 on baggage tenant mismatch", async () => {
    const middleware = createMeterHoldMiddleware({
      extractTenant: (req) => {
        const raw = req.headers?.["x-auth-tenant"];
        return typeof raw === "string" ? raw : undefined;
      },
      costCategory: "COGS",
    });

    // 1. Unauthenticated pass-through: ignores spoofed baggage completely
    let seenUnauthContext: unknown = "unset";
    let unauthStatus = 200;
    await middleware(
      {
        headers: {
          baggage: formatMeterHoldBaggage({
            tenantId: "spoofed-tenant",
            rootRunId: "root-spoof",
            maxRootRunMicroUsd: 999_999,
          }),
        },
      },
      {
        set statusCode(code: number) {
          unauthStatus = code;
        },
        setHeader() {},
        end() {},
      },
      () => {
        seenUnauthContext = getNodeMeterHoldContext();
      },
    );
    expect(unauthStatus).toBe(200);
    expect(seenUnauthContext).toBeUndefined();

    // 2. Authenticated + valid W3C baggage hydrates tenantId + rootRunId + maxRootRunMicroUsd
    let seenAuthContext: unknown;
    await middleware(
      {
        headers: {
          "x-auth-tenant": "acme",
          baggage: formatMeterHoldBaggage({
            tenantId: "acme",
            rootRunId: "root-77",
            maxRootRunMicroUsd: 120_000,
          }),
        },
      },
      {
        statusCode: 200,
        setHeader() {},
        end() {},
      },
      () => {
        seenAuthContext = getNodeMeterHoldContext();
      },
    );
    expect(seenAuthContext).toEqual({
      tenantId: "acme",
      rootRunId: "root-77",
      maxRootRunMicroUsd: 120_000,
      costCategory: "COGS",
    });

    // 3. Authenticated + mismatched baggage meterhold-tenant short-circuits HTTP 400
    let mismatchNextCalled = false;
    let mismatchStatus = 200;
    let mismatchBody = "";
    const mismatchHeaders: Record<string, string> = {};
    await middleware(
      {
        headers: {
          "x-auth-tenant": "acme",
          baggage: formatMeterHoldBaggage({
            tenantId: "other-tenant",
            rootRunId: "root-77",
            maxRootRunMicroUsd: 120_000,
          }),
        },
      },
      {
        get statusCode() {
          return mismatchStatus;
        },
        set statusCode(code: number) {
          mismatchStatus = code;
        },
        setHeader(name: string, value: string) {
          mismatchHeaders[name.toLowerCase()] = value;
        },
        end(chunk?: string) {
          mismatchBody = chunk ?? "";
        },
      },
      () => {
        mismatchNextCalled = true;
      },
    );
    expect(mismatchNextCalled).toBe(false);
    expect(mismatchStatus).toBe(400);
    expect(mismatchHeaders["content-type"]).toContain("application/json");
    expect(JSON.parse(mismatchBody)).toMatchObject({ error: "VALIDATION_ERROR" });

    // 4. Fetch-style withRequestContext: pass-through, authenticated baggage hydration, and 400 mismatch
    const fetchHandler = withRequestContext(
      {
        extractTenant: (req: Request) => req.headers.get("x-auth-tenant") ?? undefined,
        costCategory: "COGS",
      },
      async () => Response.json({ ctx: getNodeMeterHoldContext() ?? null }),
    );

    const passRes = await fetchHandler(
      new Request("https://app.test/api/chat", {
        headers: {
          baggage: "meterhold-tenant=spoofed,meterhold-root-run=r1,meterhold-root-cap=50000",
        },
      }),
    );
    expect(passRes.status).toBe(200);
    expect(await passRes.json()).toEqual({ ctx: null });

    const okRes = await fetchHandler(
      new Request("https://app.test/api/chat", {
        headers: {
          "x-auth-tenant": "acme",
          baggage: "meterhold-tenant=acme,meterhold-root-run=root-fetch,meterhold-root-cap=80000",
        },
      }),
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ctx: {
        tenantId: "acme",
        rootRunId: "root-fetch",
        maxRootRunMicroUsd: 80_000,
        costCategory: "COGS",
      },
    });

    const badBaggageRes = await withRequestContext(
      new Request("https://app.test/api/chat", {
        headers: {
          "x-auth-tenant": "acme",
          baggage: "meterhold-tenant=wrong-tenant,meterhold-root-run=root-fetch,meterhold-root-cap=80000",
        },
      }),
      {
        extractTenant: (req: Request) => req.headers.get("x-auth-tenant") ?? undefined,
      },
      async () => Response.json({ ok: true }),
    );
    expect(badBaggageRes.status).toBe(400);
    expect(await badBaggageRes.json()).toMatchObject({ error: "VALIDATION_ERROR" });
  });
});
