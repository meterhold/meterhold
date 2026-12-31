// Runnable MeterHold .NET 8 / .NET 10 RunTranche demo against `meterhold dev`.
//
// Usage:
//   1. Build workspace: pnpm run build
//   2. Start local server: node packages/cli/dist/index.js dev --port 8787 --trust-baggage
//   3. Run: dotnet run --project examples/dotnet-tranche-demo

using System;
using System.Threading.Tasks;
using MeterHold.Sdk;

namespace MeterHold.Examples.TrancheDemo;

internal static class Program
{
    public static async Task<int> Main()
    {
        var endpoint = Environment.GetEnvironmentVariable("METERHOLD_ENDPOINT") ?? "http://127.0.0.1:8787";
        const string tenantId = "example-dotnet-tenant";

        using var gate = new MeterHoldClient(new MeterHoldClientOptions
        {
            Endpoint = endpoint,
            OnUnavailable = UnavailablePolicy.FailClosed,
        });

        await using (var tranche = gate.OpenTranche(new TrancheOptions
        {
            TenantId = tenantId,
            RunId = "demo-dotnet-run-1",
            RunHardCapMicroUsd = 1_000_000, // $1.00 hard cap
            TrancheMicroUsd = 250_000,      // $0.25 coarse server block
            CostCategory = CostCategory.Cogs,
        }))
        {
            var step = await tranche.WithStepAsync(
                new TrancheStepRequest
                {
                    Model = "gpt-5.2",
                    EstimatedInputTokens = 2_000,
                    MaxOutputTokens = 1_000,
                    StepFingerprint = StepHasher.HashStep("billing.audit", """{"quarter":"2026-Q4"}"""),
                    OnLoopOrRunCap = LoopPolicy.SalvageFinalAnswer,
                },
                (view, _) => Task.FromResult(new CapResult<string>(
                    $"Completed on {view.ApprovedModel} (downgraded={view.Downgraded}, salvage={view.IsSalvageTurn})",
                    new Usage { InputTokens = 1_650, OutputTokens = 290 })));

            Console.WriteLine($"Step result: {step.Output} | actual={step.Receipt.ActualMicroUsd} micro-USD");

            var action = await tranche.HoldActionAsync(
                new TrancheHoldActionRequest
                {
                    Action = "exa.search",
                    EstMicroUsd = 10_000,
                },
                _ => Task.FromResult(new { Hits = 5 }));

            Console.WriteLine($"Action result: {action.Decision} | hits={action.Value.Hits} | charged={action.ChargedMicroUsd} micro-USD");

            // Bridge the same local tranche transparently into any MeterHoldClient / IChatClient pipeline
            using var bridgedClient = new MeterHoldClient(new MeterHoldClientOptions
            {
                Transport = tranche.AsTransport(),
            });
            var bridgedStep = await bridgedClient.WithCapAsync(
                new CapRequest
                {
                    TenantId = tenantId,
                    Model = "gpt-5.2-mini",
                    EstimatedInputTokens = 600,
                    MaxOutputTokens = 200,
                },
                (view, _) => Task.FromResult(new CapResult<string>(
                    $"Bridged sub-lease on {view.ApprovedModel}",
                    new Usage { InputTokens = 520, OutputTokens = 110 })));

            Console.WriteLine($"Bridged result: {bridgedStep.Output} | actual={bridgedStep.Receipt.ActualMicroUsd} micro-USD");

            var receipts = await tranche.CloseAsync();
            Console.WriteLine($"Closed tranche with {receipts.Count} server block receipt(s).");
        }

        var status = await gate.GetStatusAsync(tenantId);
        Console.WriteLine(
            $"Reconciled tenant status: status={status.Status}, spent={status.SpentMicroUsd} micro-USD " +
            $"(COGS={status.CogsSpentMicroUsd ?? 0}), reserved={status.ReservedMicroUsd}, remaining={status.RemainingMicroUsd}");

        return 0;
    }
}
