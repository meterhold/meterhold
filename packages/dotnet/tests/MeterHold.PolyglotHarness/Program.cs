using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using MeterHold.Sdk;
using MeterHold.Sdk.Extensions.AI;
using Microsoft.Extensions.AI;

namespace MeterHold.PolyglotHarness;

internal static class Program
{
    public static async Task<int> Main()
    {
        var endpoint = RequireEnv("METERHOLD_ENDPOINT");
        var tenantId = RequireEnv("METERHOLD_TENANT");
        var shadowEndpoint = Environment.GetEnvironmentVariable("METERHOLD_SHADOW_ENDPOINT");
        var shadowTenant = Environment.GetEnvironmentVariable("METERHOLD_SHADOW_TENANT");
        var ctxTenant = Environment.GetEnvironmentVariable("METERHOLD_CTX_TENANT") ?? "ctx-dotnet-tenant";

        using var gate = new MeterHoldClient(new MeterHoldClientOptions
        {
            Endpoint = endpoint,
            Timeout = TimeSpan.FromSeconds(5),
        });

        // 1. Direct reserve/settle across GAAP buckets (COGS, R_AND_D, EVAL, unclassified) + GetStatusAsync
        var resCogs = await gate.ReserveAsync(new ReserveRequest
        {
            TenantId = tenantId,
            Model = "gpt-5.2",
            EstimatedInputTokens = 1_200,
            MaxOutputTokens = 500,
            CostCategory = CostCategory.Cogs,
        });
        SettlementReceipt receiptCogs;
        await using (var lease = gate.OpenLease(resCogs))
        {
            receiptCogs = await lease.SettleAsync(new Usage { InputTokens = 1_000, OutputTokens = 400 });
        }

        Assert(receiptCogs.CostCategory == CostCategory.Cogs, "expected COGS costCategory");
        Assert(receiptCogs.ActualMicroUsd > 0, "expected positive COGS actualMicroUsd");

        var bucketCases = new (CostCategory? Category, string Model)[]
        {
            (CostCategory.RAndD, "gpt-5.2-mini"),
            (CostCategory.Eval, "claude-haiku-4-5"),
            (null, "gpt-5.2-mini"),
        };

        foreach (var (category, model) in bucketCases)
        {
            var reserved = await gate.ReserveAsync(new ReserveRequest
            {
                TenantId = tenantId,
                Model = model,
                EstimatedInputTokens = 800,
                MaxOutputTokens = 200,
                CostCategory = category,
            });
            await using var lease = gate.OpenLease(reserved);
            await lease.SettleAsync(new Usage { InputTokens = 600, OutputTokens = 150 });
        }

        var midStatus = await gate.GetStatusAsync(tenantId);
        Assert(string.Equals(midStatus.TenantId, tenantId, StringComparison.Ordinal), "status tenant mismatch");
        Assert(midStatus.ReservedMicroUsd == 0, $"expected 0 reserved, got {midStatus.ReservedMicroUsd}");
        Assert((midStatus.CogsSpentMicroUsd ?? 0) > 0, "expected positive COGS spend");
        Assert((midStatus.RndSpentMicroUsd ?? 0) > 0, "expected positive R&D spend");
        Assert((midStatus.EvalSpentMicroUsd ?? 0) > 0, "expected positive EVAL spend");
        Assert((midStatus.UnclassifiedSpentMicroUsd ?? 0) > 0, "expected positive unclassified spend");

        // 2. W3C baggage cross-service root-run cap enforcement (50,000 micro-USD)
        var baggageHdr = MeterHoldBaggage.Format(tenantId, "root-wf-dotnet", 50_000);
        var baggageHeaders = new Dictionary<string, string>(StringComparer.Ordinal) { ["baggage"] = baggageHdr };
        var childOk = await gate.ReserveAsync(new ReserveRequest
        {
            TenantId = tenantId,
            Kind = "action",
            ActionName = "exa.search",
            EstMicroUsd = 35_000,
            MaxOutputTokens = 0,
            RunId = "dotnet-baggage-child-1",
            RunHardCapMicroUsd = 100_000,
            CostCategory = CostCategory.Cogs,
            Headers = baggageHeaders,
        });
        await gate.SettleAsync(new SettleRequest
        {
            ReservationId = childOk.ReservationId,
            ActualMicroUsd = 35_000,
            Outcome = SettlementOutcome.Completed,
        });

        string? rootDeniedCode = null;
        string? rootDeniedScope = null;
        try
        {
            await gate.ReserveAsync(new ReserveRequest
            {
                TenantId = tenantId,
                Kind = "action",
                ActionName = "exa.search",
                EstMicroUsd = 25_000,
                MaxOutputTokens = 0,
                RunId = "dotnet-baggage-child-2",
                RunHardCapMicroUsd = 100_000,
                CostCategory = CostCategory.Cogs,
                Headers = baggageHeaders,
            });
        }
        catch (MeterHoldDeniedException ex)
        {
            Assert(ex.StatusCode == 429, $"expected 429, got {ex.StatusCode}");
            rootDeniedCode = ex.Code;
            rootDeniedScope = ex.TryGetBodyString("scope");
            Assert(
                string.Equals(ex.TryGetBodyString("rootRunId"), "root-wf-dotnet", StringComparison.Ordinal),
                "expected rootRunId=root-wf-dotnet");
        }

        Assert(string.Equals(rootDeniedCode, "RUN_BUDGET_EXCEEDED", StringComparison.Ordinal), "expected RUN_BUDGET_EXCEEDED");
        Assert(string.Equals(rootDeniedScope, "root_run", StringComparison.Ordinal), "expected root_run scope");

        // 3. .NET RunTranche on THROTTLED tenant -> local downgrade + meterhold.tranche.v1 receiptSummary
        var approvedModels = new List<(string Model, bool Downgraded)>();
        await using (var dotnetTranche = gate.OpenTranche(new TrancheOptions
        {
            TenantId = tenantId,
            RunId = "dotnet-tranche-throttled",
            RunHardCapMicroUsd = 300_000,
            TrancheMicroUsd = 150_000,
            CostCategory = CostCategory.Cogs,
        }))
        {
            var s1 = await dotnetTranche.WithStepAsync(
                new TrancheStepRequest { Model = "gpt-5.2", EstimatedInputTokens = 2_000, MaxOutputTokens = 1_000 },
                (view, _) =>
                {
                    approvedModels.Add((view.ApprovedModel, view.Downgraded));
                    return Task.FromResult(new CapResult<string>("step-1", new Usage { InputTokens = 1_500, OutputTokens = 600 }));
                });
            Assert(string.Equals(s1.Output, "step-1", StringComparison.Ordinal), "expected step-1");

            var s2 = await dotnetTranche.WithStepAsync(
                new TrancheStepRequest { Model = "claude-sonnet-4-5", EstimatedInputTokens = 1_500, MaxOutputTokens = 800 },
                (view, _) =>
                {
                    approvedModels.Add((view.ApprovedModel, view.Downgraded));
                    return Task.FromResult(new CapResult<string>("step-2", new Usage { InputTokens = 1_200, OutputTokens = 500 }));
                });
            Assert(string.Equals(s2.Output, "step-2", StringComparison.Ordinal), "expected step-2");

            var act = await dotnetTranche.HoldActionAsync(
                new TrancheHoldActionRequest { Action = "crm.lookup", EstMicroUsd = 5_000, ActualMicroUsd = 4_000 },
                _ => Task.FromResult("acct-dotnet"));
            Assert(string.Equals(act.Value, "acct-dotnet", StringComparison.Ordinal), "expected acct-dotnet");

            await dotnetTranche.CloseAsync();
        }

        Assert(approvedModels.Count == 2, "expected 2 tranche steps");
        Assert(approvedModels[0] == ("gpt-5.2-mini", true), $"unexpected step 1 model: {approvedModels[0]}");
        Assert(approvedModels[1] == ("claude-haiku-4-5", true), $"unexpected step 2 model: {approvedModels[1]}");

        // 4. 3-turn LOOP_DETECTED + single-turn salvage using StepHasher.HashStep
        var loopFp = StepHasher.HashStep("crm.upsert", """{"id":42}""", "CONFLICT");
        for (var i = 0; i < 2; i++)
        {
            await gate.WithCapAsync(
                new CapRequest
                {
                    TenantId = tenantId,
                    Model = "gpt-5.2-mini",
                    EstimatedInputTokens = 400,
                    MaxOutputTokens = 200,
                    RunId = "dotnet-loop-salvage",
                    RunHardCapMicroUsd = 200_000,
                    StepFingerprint = loopFp,
                    CostCategory = CostCategory.Cogs,
                },
                (_, _) => Task.FromResult(new CapResult<int>(i, new Usage { InputTokens = 300, OutputTokens = 80 })));
        }

        var salvaged = await gate.WithCapAsync(
            new CapRequest
            {
                TenantId = tenantId,
                Model = "gpt-5.2-mini",
                EstimatedInputTokens = 400,
                MaxOutputTokens = 200,
                RunId = "dotnet-loop-salvage",
                RunHardCapMicroUsd = 200_000,
                StepFingerprint = loopFp,
                CostCategory = CostCategory.Cogs,
                FallbackModel = "gpt-5.2-mini",
                OnLoopOrRunCap = LoopPolicy.SalvageFinalAnswer,
            },
            (view, _) =>
            {
                Assert(view.IsSalvageTurn, "expected IsSalvageTurn=true on 3rd identical turn");
                Assert(view.DisableTools, "expected DisableTools=true on salvage turn");
                return Task.FromResult(new CapResult<string>("salvaged-ok", new Usage { InputTokens = 300, OutputTokens = 60 }));
            });
        Assert(string.Equals(salvaged.Output, "salvaged-ok", StringComparison.Ordinal), "expected salvaged-ok");

        // 5. MeterHoldChatClient (Microsoft.Extensions.AI) full stream + early-break partial settlement
        using var innerChat = new HarnessChatClient();
        using var governedChat = new MeterHoldChatClient(innerChat, gate, new MeterHoldChatClientOptions
        {
            DefaultCostCategory = CostCategory.Cogs,
        });

        var beforeFull = (await gate.GetStatusAsync(tenantId)).SpentMicroUsd;
        using (MeterHoldContext.Push(new MeterHoldContext { TenantId = tenantId, CostCategory = CostCategory.Cogs }))
        {
            await foreach (var _ in governedChat.GetStreamingResponseAsync(
                new[] { new ChatMessage(ChatRole.User, "Summarize Q4 AI margins") },
                new ChatOptions { ModelId = "gpt-5.2-mini", MaxOutputTokens = 256 }))
            {
            }
        }

        var afterFull = await gate.GetStatusAsync(tenantId);
        var fullDelta = afterFull.SpentMicroUsd - beforeFull;
        Assert(fullDelta > 0, $"expected positive full stream spend, got {fullDelta}");
        Assert(afterFull.ReservedMicroUsd == 0, "expected 0 reserved after full stream");

        var beforeAbort = afterFull.SpentMicroUsd;
        using (MeterHoldContext.Push(new MeterHoldContext { TenantId = tenantId, CostCategory = CostCategory.Cogs }))
        {
            await foreach (var update in governedChat.GetStreamingResponseAsync(
                new[] { new ChatMessage(ChatRole.User, "Draft report then abort early") },
                new ChatOptions { ModelId = "gpt-5.2-mini", MaxOutputTokens = 256 }))
            {
                if (!string.IsNullOrEmpty(update.Text))
                {
                    break;
                }
            }
        }

        var afterAbort = await gate.GetStatusAsync(tenantId);
        var abortDelta = afterAbort.SpentMicroUsd - beforeAbort;
        Assert(abortDelta > 0 && abortDelta < fullDelta, $"expected partial abort spend (0 < {abortDelta} < {fullDelta})");
        Assert(afterAbort.ReservedMicroUsd == 0, "expected 0 reserved after partial abort");

        // 6. Anti-spoofing MeterHoldContextResolver + AsyncLocal isolation
        var validCtx = MeterHoldContextResolver.FromInboundRequest(
            ctxTenant,
            $"meterhold-tenant={ctxTenant}, meterhold-root-run=wf-dotnet-ctx, meterhold-root-cap=250000",
            CostCategory.Cogs);
        Assert(validCtx is not null && string.Equals(validCtx.RootRunId, "wf-dotnet-ctx", StringComparison.Ordinal), "expected hydrated context");
        using (MeterHoldContext.Push(validCtx!))
        {
            var ctxRes = await gate.WithCapAsync(
                new CapRequest { Model = "gpt-5.2-mini", EstimatedInputTokens = 300, MaxOutputTokens = 128 },
                (_, _) => Task.FromResult(new CapResult<string>("ctx-ok", new Usage { InputTokens = 250, OutputTokens = 80 })));
            Assert(ctxRes.Receipt.ActualMicroUsd > 0, "expected positive contextual spend");
        }

        Assert(MeterHoldContextResolver.FromInboundRequest(null, "meterhold-tenant=spoofed") is null, "unauthenticated must stay null");
        var spoofBlocked = false;
        try
        {
            MeterHoldContextResolver.FromInboundRequest(ctxTenant, "meterhold-tenant=evil-other-tenant");
        }
        catch (MeterHoldDeniedException ex) when (ex.StatusCode == 400 && string.Equals(ex.Code, "VALIDATION_ERROR", StringComparison.Ordinal))
        {
            spoofBlocked = true;
        }

        Assert(spoofBlocked, "expected conflicting baggage to throw 400 VALIDATION_ERROR");

        // 7. Optional Shadow Mode parity checks when shadow server env vars are passed
        if (!string.IsNullOrWhiteSpace(shadowEndpoint) && !string.IsNullOrWhiteSpace(shadowTenant))
        {
            using var shadowGate = new MeterHoldClient(new MeterHoldClientOptions
            {
                Endpoint = shadowEndpoint,
                Timeout = TimeSpan.FromSeconds(5),
            });

            var over = await shadowGate.ReserveAsync(new ReserveRequest
            {
                TenantId = shadowTenant,
                Kind = "action",
                ActionName = "exa.deep_search",
                EstMicroUsd = 80_000,
                MaxOutputTokens = 0,
                CostCategory = CostCategory.Cogs,
            });
            Assert(over.ShadowMode == true, "expected shadowMode=true");
            Assert(over.ShadowDecision == ShadowDecision.WouldDeny, $"expected WouldDeny, got {over.ShadowDecision}");
            Assert(over.ShadowReason == ShadowReason.BudgetExceeded, $"expected BudgetExceeded, got {over.ShadowReason}");
            await shadowGate.SettleAsync(new SettleRequest
            {
                ReservationId = over.ReservationId,
                ActualMicroUsd = 80_000,
                Outcome = SettlementOutcome.Completed,
            });

            await using var shadowTranche = shadowGate.OpenTranche(new TrancheOptions
            {
                TenantId = shadowTenant,
                RunId = "dotnet-shadow-tranche-1",
                RunHardCapMicroUsd = 20_000,
                TrancheMicroUsd = 100_000,
                CostCategory = CostCategory.Cogs,
            });
            var shadowFp = new string('c', 16);
            for (var i = 0; i < 4; i++)
            {
                var idx = i;
                var step = await shadowTranche.WithStepAsync(
                    new TrancheStepRequest
                    {
                        Model = "gpt-5.2",
                        EstimatedInputTokens = 2_000,
                        MaxOutputTokens = 1_000,
                        StepFingerprint = shadowFp,
                    },
                    (view, _) =>
                    {
                        Assert(string.Equals(view.ApprovedModel, "gpt-5.2", StringComparison.Ordinal), "shadow must not downgrade");
                        Assert(!view.Downgraded, "shadow downgraded must be false");
                        return Task.FromResult(new CapResult<string>(
                            string.Create(CultureInfo.InvariantCulture, $"dotnet-shadow-{idx}"),
                            new Usage { InputTokens = 1_200, OutputTokens = 500 }));
                    });
                Assert(step.Output.StartsWith("dotnet-shadow-", StringComparison.Ordinal), "unexpected shadow output");
            }

            await shadowTranche.CloseAsync();
        }

        Console.WriteLine(string.Create(
            CultureInfo.InvariantCulture,
            $"{{\"ok\":true,\"fullStreamDelta\":{fullDelta},\"abortStreamDelta\":{abortDelta},\"finalSpentMicroUsd\":{afterAbort.SpentMicroUsd}}}"));
        return 0;
    }

    private static string RequireEnv(string name)
    {
        var value = Environment.GetEnvironmentVariable(name);
        if (string.IsNullOrWhiteSpace(value))
        {
            throw new InvalidOperationException($"Missing required environment variable '{name}'.");
        }

        return value;
    }

    private static void Assert(bool condition, string message)
    {
        if (!condition)
        {
            throw new InvalidOperationException($"Assertion failed: {message}");
        }
    }

    private sealed class HarnessChatClient : IChatClient
    {
        public Task<ChatResponse> GetResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            CancellationToken cancellationToken = default) =>
            Task.FromResult(new ChatResponse(new ChatMessage(ChatRole.Assistant, "Unary ok"))
            {
                Usage = new UsageDetails { InputTokenCount = 400, OutputTokenCount = 100 },
            });

        public async IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(
            IEnumerable<ChatMessage> messages,
            ChatOptions? options = null,
            [EnumeratorCancellation] CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            await Task.Yield();
            yield return new ChatResponseUpdate(ChatRole.Assistant, "First partial streamed chunk. ");
            await Task.Yield();
            yield return new ChatResponseUpdate(ChatRole.Assistant, "Second streamed chunk.");
            await Task.Yield();
            yield return new ChatResponseUpdate
            {
                Contents = new List<AIContent>
                {
                    new UsageContent(new UsageDetails
                    {
                        InputTokenCount = 400,
                        OutputTokenCount = 100,
                        AdditionalCounts = new AdditionalPropertiesDictionary<long>
                        {
                            ["CachedInputTokenCount"] = 100,
                            ["ReasoningTokenCount"] = 20,
                        },
                    }),
                },
            };
        }

        public object? GetService(Type serviceType, object? serviceKey = null) => null;
        public void Dispose() { }
    }
}
