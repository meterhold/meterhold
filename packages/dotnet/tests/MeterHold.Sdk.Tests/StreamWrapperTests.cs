using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using MeterHold.Sdk;
using Xunit;

namespace MeterHold.Sdk.Tests;

public sealed class StreamWrapperTests
{
    [Fact]
    public async Task WrapAsync_SettlesFullMergedUsageOnNormalCompletion()
    {
        SettleRequest? settled = null;
        using var client = CreateClient(req => settled = req);
        var lease = CreateLease(client, "res_stream_full");

        var chunks = new[]
        {
            new FakeChunk("Hello ", new Usage { InputTokens = 300, CacheReadTokens = 100 }),
            new FakeChunk("world!", new Usage { OutputTokens = 45, ReasoningTokens = 10 }),
        };

        var collected = new List<string>();
        await foreach (var chunk in StreamWrapper.WrapAsync(
            lease,
            ToAsyncEnumerable(chunks),
            new WrapStreamOptions<FakeChunk>
            {
                UsageExtractor = c => c.Usage,
                EstimateChunkOutputChars = c => c.Text.Length,
            }))
        {
            collected.Add(chunk.Text);
        }

        Assert.Equal(new[] { "Hello ", "world!" }, collected);
        Assert.NotNull(settled);
        Assert.Equal(SettlementOutcome.Completed, settled!.Outcome);
        Assert.Equal(300L, settled.InputTokens);
        Assert.Equal(45L, settled.OutputTokens);
        Assert.Equal(100L, settled.CacheReadTokens);
        Assert.Equal(10L, settled.ReasoningTokens);
    }

    [Fact]
    public async Task WrapAsync_SettlesPartialEstimatedUsageOnEarlyBreakNeverLeakingHold()
    {
        SettleRequest? settled = null;
        using var client = CreateClient(req => settled = req);
        var lease = CreateLease(client, "res_stream_break");

        var chunks = new[]
        {
            new FakeChunk("First partial response chunk of 40 chars", null),
            new FakeChunk("Unread second chunk", null),
            new FakeChunk("Unread third chunk", null),
        };

        await foreach (var chunk in StreamWrapper.WrapAsync(
            lease,
            ToAsyncEnumerable(chunks),
            new WrapStreamOptions<FakeChunk>
            {
                EstimatedInputTokens = 250,
                EstimateChunkOutputChars = c => c.Text.Length,
            }))
        {
            Assert.StartsWith("First", chunk.Text, StringComparison.Ordinal);
            break;
        }

        Assert.NotNull(settled);
        Assert.Equal(SettlementOutcome.Completed, settled!.Outcome);
        Assert.Equal(250L, settled.InputTokens);
        Assert.Equal(10L, settled.OutputTokens); // 40 chars / 4 = 10
    }

    [Fact]
    public async Task WrapAsync_CancelsHoldWhenZeroChunksYieldedBeforeCancel()
    {
        SettleRequest? settled = null;
        using var client = CreateClient(req => settled = req);
        var lease = CreateLease(client, "res_stream_zero");

        using var cts = new CancellationTokenSource();
        cts.Cancel();

        await Assert.ThrowsAnyAsync<OperationCanceledException>(async () =>
        {
            await foreach (var _ in StreamWrapper.WrapAsync(
                lease,
                ToAsyncEnumerable(new[] { new FakeChunk("never", null) }),
                new WrapStreamOptions<FakeChunk> { EstimatedInputTokens = 100 },
                cts.Token))
            {
            }
        });

        Assert.NotNull(settled);
        Assert.Equal(SettlementOutcome.Cancelled, settled!.Outcome);
    }

    private static MeterHoldClient CreateClient(Action<SettleRequest> capture)
    {
        var transport = new ClientAndLeaseTests.FakeTransport
        {
            OnSettle = (req, _) =>
            {
                capture(req);
                return Task.FromResult(TransportResult.Success(new SettlementReceipt
                {
                    ReservationId = req.ReservationId,
                    TenantId = "t1",
                    Period = "2026-12",
                    RequestedModel = "gpt-5.2-mini",
                    ApprovedModel = "gpt-5.2-mini",
                    ActualMicroUsd = 100,
                    SettledAt = "2026-12-30T12:00:00Z",
                }));
            },
        };
        return new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
    }

    private static ReservationLease CreateLease(MeterHoldClient client, string id) =>
        client.OpenLease(new ReserveResponse
        {
            ReservationId = id,
            TenantId = "t1",
            Period = "2026-12",
            RequestedModel = "gpt-5.2-mini",
            ApprovedModel = "gpt-5.2-mini",
            EstMicroUsd = 1_000,
            ExpiresAt = "2026-12-30T13:00:00Z",
        });

    private static async IAsyncEnumerable<T> ToAsyncEnumerable<T>(
        IEnumerable<T> items,
        [EnumeratorCancellation] CancellationToken ct = default)
    {
        foreach (var item in items)
        {
            ct.ThrowIfCancellationRequested();
            await Task.Yield();
            yield return item;
        }
    }

    private sealed record FakeChunk(string Text, Usage? Usage);
}
