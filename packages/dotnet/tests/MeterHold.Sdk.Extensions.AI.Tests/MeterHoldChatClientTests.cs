using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using MeterHold.Sdk;
using MeterHold.Sdk.Extensions.AI;
using Microsoft.Extensions.AI;
using Xunit;

namespace MeterHold.Sdk.Extensions.AI.Tests;

public sealed class MeterHoldChatClientTests
{
    [Fact]
    public async Task GetResponseAsync_Reserves_SwapsDowngradedModel_AndSettlesExactUsageDetails()
    {
        ReserveRequest? capturedReserve = null;
        SettleRequest? capturedSettle = null;
        string? innerModelUsed = null;

        var transport = new StubTransport
        {
            OnReserve = (req, _) =>
            {
                capturedReserve = req;
                return Task.FromResult(TransportResult.Success(new ReserveResponse
                {
                    ReservationId = "res_ai_1",
                    TenantId = req.TenantId ?? "t1",
                    Period = "2026-12",
                    RequestedModel = req.Model ?? "",
                    ApprovedModel = "gpt-5.2-mini",
                    EstMicroUsd = 5_000,
                    Downgraded = true,
                    ExpiresAt = "2026-12-30T13:00:00Z",
                }));
            },
            OnSettle = (req, _) =>
            {
                capturedSettle = req;
                return Task.FromResult(TransportResult.Success(new SettlementReceipt
                {
                    ReservationId = req.ReservationId,
                    TenantId = "t1",
                    Period = "2026-12",
                    RequestedModel = "gpt-5.2",
                    ApprovedModel = "gpt-5.2-mini",
                    ActualMicroUsd = 450,
                    SettledAt = "2026-12-30T12:01:00Z",
                    CostCategory = CostCategory.Cogs,
                }));
            },
        };

        var inner = new FakeChatClient
        {
            OnGetResponse = (_, options, _) =>
            {
                innerModelUsed = options?.ModelId;
                var usage = new UsageDetails
                {
                    InputTokenCount = 400,
                    OutputTokenCount = 120,
                    AdditionalCounts = new AdditionalPropertiesDictionary<long>
                    {
                        ["CachedInputTokenCount"] = 100,
                        ["ReasoningTokenCount"] = 25,
                    },
                };
                return Task.FromResult(new ChatResponse(new ChatMessage(ChatRole.Assistant, "Downgraded answer"))
                {
                    ModelId = options?.ModelId,
                    Usage = usage,
                });
            },
        };

        using var mhClient = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
        using var chatClient = new ChatClientBuilder(inner)
            .UseMeterHold(mhClient, new MeterHoldChatClientOptions { DefaultCostCategory = CostCategory.Cogs })
            .Build();

        using (MeterHoldContext.Push(new MeterHoldContext { TenantId = "tenant-ai" }))
        {
            var options = new ChatOptions { ModelId = "gpt-5.2", MaxOutputTokens = 500 };
            var response = await chatClient.GetResponseAsync(
                new[] { new ChatMessage(ChatRole.User, "Summarize Q4 AI margins.") },
                options);

            Assert.Equal("Downgraded answer", response.Text);
            // Original ChatOptions must not be mutated
            Assert.Equal("gpt-5.2", options.ModelId);
        }

        Assert.Equal("gpt-5.2-mini", innerModelUsed);
        Assert.Equal("tenant-ai", capturedReserve?.TenantId);
        Assert.Equal(CostCategory.Cogs, capturedReserve?.CostCategory);
        Assert.NotNull(capturedSettle);
        // Inclusive CachedInputTokenCount (100) and ReasoningTokenCount (25) MUST be subtracted from InputTokenCount (400) / OutputTokenCount (120)
        // so MeterHold's additive 5-bucket pricing never double-bills cached or reasoning tokens!
        Assert.Equal(300L, capturedSettle!.InputTokens);
        Assert.Equal(95L, capturedSettle.OutputTokens);
        Assert.Equal(100L, capturedSettle.CacheReadTokens);
        Assert.Equal(25L, capturedSettle.ReasoningTokens);
    }

    [Fact]
    public async Task GetResponseAsync_SalvageTurn_DisablesToolsAndCapsMaxOutputTokens()
    {
        var reserveCount = 0;
        ChatOptions? seenOptions = null;

        var transport = new StubTransport
        {
            OnReserve = (req, _) =>
            {
                reserveCount++;
                if (reserveCount == 1)
                {
                    var body = new Dictionary<string, JsonElement>
                    {
                        ["error"] = JsonSerializer.SerializeToElement("LOOP_DETECTED"),
                        ["suggestedRescueModel"] = JsonSerializer.SerializeToElement("gpt-5.2-mini"),
                    };
                    return Task.FromResult(TransportResult.Failure<ReserveResponse>("LOOP_DETECTED", 429, body));
                }

                return Task.FromResult(TransportResult.Success(new ReserveResponse
                {
                    ReservationId = "res_salvage_ai",
                    TenantId = req.TenantId ?? "t1",
                    Period = "2026-12",
                    RequestedModel = req.Model ?? "",
                    ApprovedModel = req.Model ?? "",
                    EstMicroUsd = 1_000,
                    ExpiresAt = "2026-12-30T13:00:00Z",
                }));
            },
            OnSettle = (req, _) => Task.FromResult(TransportResult.Success(new SettlementReceipt
            {
                ReservationId = req.ReservationId,
                TenantId = "t1",
                Period = "2026-12",
                RequestedModel = "gpt-5.2-mini",
                ApprovedModel = "gpt-5.2-mini",
                ActualMicroUsd = 200,
                SettledAt = "2026-12-30T12:01:00Z",
            })),
        };

        var inner = new FakeChatClient
        {
            OnGetResponse = (_, options, _) =>
            {
                seenOptions = options;
                return Task.FromResult(new ChatResponse(new ChatMessage(ChatRole.Assistant, "Final salvage summary"))
                {
                    Usage = new UsageDetails { InputTokenCount = 200, OutputTokenCount = 40 },
                });
            },
        };

        using var mhClient = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
        using var chatClient = new MeterHoldChatClient(inner, mhClient);

        var chatOpts = new ChatOptions
        {
            ModelId = "gpt-5.2",
            MaxOutputTokens = 2_000,
            Tools = new List<AITool> { AIFunctionFactory.Create(() => "tool") },
            ToolMode = ChatToolMode.RequireAny,
        }.WithMeterHold(new MeterHoldChatRequestMetadata
        {
            TenantId = "t1",
            RunId = "run-ai-loop",
            OnLoopOrRunCap = LoopPolicy.SalvageFinalAnswer,
        });

        var resp = await chatClient.GetResponseAsync(new[] { new ChatMessage(ChatRole.User, "Keep searching") }, chatOpts);
        Assert.Equal("Final salvage summary", resp.Text);
        Assert.Equal("gpt-5.2-mini", seenOptions?.ModelId);
        Assert.Null(seenOptions?.Tools);
        Assert.Null(seenOptions?.ToolMode);
        Assert.Equal(512, seenOptions?.MaxOutputTokens);
    }

    [Fact]
    public async Task GetStreamingResponseAsync_SettlesFullUsageOnComplete_AndPartialEstimateOnEarlyBreak()
    {
        var settles = new List<SettleRequest>();
        var resSeq = 0;

        var transport = new StubTransport
        {
            OnReserve = (req, _) => Task.FromResult(TransportResult.Success(new ReserveResponse
            {
                ReservationId = $"res_stream_{++resSeq}",
                TenantId = req.TenantId ?? "t1",
                Period = "2026-12",
                RequestedModel = req.Model ?? "",
                ApprovedModel = req.Model ?? "",
                EstMicroUsd = 4_000,
                ExpiresAt = "2026-12-30T13:00:00Z",
            })),
            OnSettle = (req, _) =>
            {
                settles.Add(req);
                return Task.FromResult(TransportResult.Success(new SettlementReceipt
                {
                    ReservationId = req.ReservationId,
                    TenantId = "t1",
                    Period = "2026-12",
                    RequestedModel = "gpt-5.2-mini",
                    ApprovedModel = "gpt-5.2-mini",
                    ActualMicroUsd = 300,
                    SettledAt = "2026-12-30T12:01:00Z",
                }));
            },
        };

        var inner = new FakeChatClient
        {
            OnGetStreamingResponse = (_, _, ct) => StreamUpdatesAsync(ct),
        };

        using var mhClient = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
        using var chatClient = new MeterHoldChatClient(inner, mhClient);

        var opts = new ChatOptions { ModelId = "gpt-5.2-mini", MaxOutputTokens = 256 }
            .WithMeterHold(new MeterHoldChatRequestMetadata { TenantId = "t1", EstimatedInputTokens = 320 });

        // 1. Full stream consumes UsageContent
        var fullText = string.Empty;
        await foreach (var update in chatClient.GetStreamingResponseAsync(new[] { new ChatMessage(ChatRole.User, "hi") }, opts))
        {
            fullText += update.Text;
        }

        Assert.Equal("First 20 chars chunkSecond chunk!", fullText);
        Assert.Single(settles);
        Assert.Equal(320L, settles[0].InputTokens);
        Assert.Equal(88L, settles[0].OutputTokens);

        // 2. Early break after first chunk settles partial text estimate (never leaks hold)
        await foreach (var update in chatClient.GetStreamingResponseAsync(new[] { new ChatMessage(ChatRole.User, "hi") }, opts))
        {
            if (!string.IsNullOrEmpty(update.Text))
            {
                break;
            }
        }

        Assert.Equal(2, settles.Count);
        Assert.Equal(SettlementOutcome.Completed, settles[1].Outcome);
        Assert.Equal(320L, settles[1].InputTokens);
        Assert.Equal(5L, settles[1].OutputTokens); // 20 chars / 4 = 5
    }

    [Fact]
    public async Task GetResponseAsync_LogsDowngradeAndSalvage_AndCancelsLeaseWhenInnerThrows()
    {
        var settleOutcomes = new List<SettlementOutcome>();
        var reserveCall = 0;
        var transport = new StubTransport
        {
            OnReserve = (req, _) =>
            {
                reserveCall++;
                if (reserveCall == 1)
                {
                    return Task.FromResult(TransportResult.Success(new ReserveResponse
                    {
                        ReservationId = "res_log_down",
                        TenantId = req.TenantId ?? "t1",
                        Period = "2026-12",
                        RequestedModel = "gpt-5.2",
                        ApprovedModel = "gpt-5.2-mini",
                        EstMicroUsd = 1_000,
                        Downgraded = true,
                        ExpiresAt = "2026-12-30T13:00:00Z",
                    }));
                }

                if (reserveCall == 2)
                {
                    var body = new Dictionary<string, JsonElement>
                    {
                        ["error"] = JsonSerializer.SerializeToElement("LOOP_DETECTED"),
                        ["suggestedRescueModel"] = JsonSerializer.SerializeToElement("gpt-5.2-mini"),
                    };
                    return Task.FromResult(TransportResult.Failure<ReserveResponse>("LOOP_DETECTED", 429, body));
                }

                return Task.FromResult(TransportResult.Success(new ReserveResponse
                {
                    ReservationId = "res_log_salvage",
                    TenantId = req.TenantId ?? "t1",
                    Period = "2026-12",
                    RequestedModel = "gpt-5.2-mini",
                    ApprovedModel = "gpt-5.2-mini",
                    EstMicroUsd = 500,
                    ExpiresAt = "2026-12-30T13:00:00Z",
                }));
            },
            OnSettle = (req, _) =>
            {
                settleOutcomes.Add(req.Outcome);
                return Task.FromResult(TransportResult.Success(new SettlementReceipt
                {
                    ReservationId = req.ReservationId,
                    TenantId = "t1",
                    Period = "2026-12",
                    RequestedModel = "gpt-5.2",
                    ApprovedModel = "gpt-5.2-mini",
                    ActualMicroUsd = 0,
                    SettledAt = "2026-12-30T12:01:00Z",
                }));
            },
        };

        var logger = new CapturingLogger<MeterHoldChatClient>();
        var innerCall = 0;
        var inner = new FakeChatClient
        {
            OnGetResponse = (_, _, _) =>
            {
                innerCall++;
                if (innerCall == 1)
                {
                    throw new InvalidOperationException("provider 500");
                }

                return Task.FromResult(new ChatResponse(new ChatMessage(ChatRole.Assistant, "rescued")));
            },
        };

        using var mhClient = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
        using var chatClient = new MeterHoldChatClient(inner, mhClient, new MeterHoldChatClientOptions
        {
            DefaultModel = "gpt-5.2",
            DefaultLoopPolicy = LoopPolicy.SalvageFinalAnswer,
            DefaultFallbackModel = "gpt-5.2-mini",
        }, logger);

        using (MeterHoldContext.Push(new MeterHoldContext { TenantId = "t1" }))
        {
            // 1. Inner throws -> logs downgrade + cancels lease cleanly
            await Assert.ThrowsAsync<InvalidOperationException>(() =>
                chatClient.GetResponseAsync(new[] { new ChatMessage(ChatRole.User, "boom") }));

            // 2. Loop detected -> logs salvage + completes
            var ok = await chatClient.GetResponseAsync(new[] { new ChatMessage(ChatRole.User, "loop") });
            Assert.Equal("rescued", ok.Text);
        }

        Assert.Equal(new[] { SettlementOutcome.Cancelled, SettlementOutcome.Completed }, settleOutcomes);
        Assert.Contains(logger.Messages, m => m.Contains("downgraded", StringComparison.OrdinalIgnoreCase));
        Assert.Contains(logger.Messages, m => m.Contains("salvage", StringComparison.OrdinalIgnoreCase));
    }

    [Fact]
    public async Task GetStreamingResponseAsync_CancelsLeaseOnSynchronousInnerThrow_AndMergesMultipleUsageContents_AndPreservesAnthropicExclusiveCache()
    {
        var settles = new List<SettleRequest>();
        var seq = 0;
        var transport = new StubTransport
        {
            OnReserve = (req, _) => Task.FromResult(TransportResult.Success(new ReserveResponse
            {
                ReservationId = $"res_p0_{++seq}",
                TenantId = req.TenantId ?? "t1",
                Period = "2026-12",
                RequestedModel = req.Model ?? "",
                ApprovedModel = req.Model ?? "",
                EstMicroUsd = 1_000,
                ExpiresAt = "2026-12-30T13:00:00Z",
            })),
            OnSettle = (req, _) =>
            {
                settles.Add(req);
                return Task.FromResult(TransportResult.Success(new SettlementReceipt
                {
                    ReservationId = req.ReservationId,
                    TenantId = "t1",
                    Period = "2026-12",
                    RequestedModel = "claude-haiku-4-5",
                    ApprovedModel = "claude-haiku-4-5",
                    ActualMicroUsd = 100,
                    SettledAt = "2026-12-30T12:01:00Z",
                }));
            },
        };

        // 1. Synchronous throw when starting GetStreamingResponseAsync cancels lease cleanly
        var throwingInner = new FakeChatClient
        {
            OnGetStreamingResponse = (_, _, _) => throw new InvalidOperationException("sync stream start boom"),
        };
        using var mhClient = new MeterHoldClient(new MeterHoldClientOptions { Transport = transport });
        using var throwChat = new MeterHoldChatClient(throwingInner, mhClient);
        var opts = new ChatOptions { ModelId = "claude-haiku-4-5" }.WithMeterHold(new MeterHoldChatRequestMetadata { TenantId = "t1" });

        await Assert.ThrowsAsync<InvalidOperationException>(async () =>
        {
            await foreach (var _ in throwChat.GetStreamingResponseAsync(new[] { new ChatMessage(ChatRole.User, "hi") }, opts))
            {
            }
        });
        Assert.Single(settles);
        Assert.Equal(SettlementOutcome.Cancelled, settles[0].Outcome);

        // 2. Multiple UsageContent items in one update + Anthropic-exclusive cache_read_input_tokens NOT subtracted from InputTokenCount
        var multiUsageInner = new FakeChatClient
        {
            OnGetStreamingResponse = (_, _, ct) => MultiUsageStreamAsync(ct),
        };
        using var multiChat = new MeterHoldChatClient(multiUsageInner, mhClient);
        await foreach (var _ in multiChat.GetStreamingResponseAsync(new[] { new ChatMessage(ChatRole.User, "hi") }, opts))
        {
        }

        Assert.Equal(2, settles.Count);
        Assert.Equal(500L, settles[1].InputTokens);
        Assert.Equal(200L, settles[1].CacheReadTokens);
        Assert.Equal(80L, settles[1].OutputTokens);
    }

    private static async IAsyncEnumerable<ChatResponseUpdate> MultiUsageStreamAsync(
        [EnumeratorCancellation] CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        await Task.Yield();
        yield return new ChatResponseUpdate
        {
            Contents = new List<AIContent>
            {
                new UsageContent(new UsageDetails
                {
                    InputTokenCount = 500,
                    AdditionalCounts = new AdditionalPropertiesDictionary<long>
                    {
                        ["cache_read_input_tokens"] = 200,
                    },
                }),
                new UsageContent(new UsageDetails
                {
                    OutputTokenCount = 80,
                }),
            },
        };
    }

    private sealed class CapturingLogger<T> : Microsoft.Extensions.Logging.ILogger<T>
    {
        public List<string> Messages { get; } = new();
        public IDisposable? BeginScope<TState>(TState state) where TState : notnull => null;
        public bool IsEnabled(Microsoft.Extensions.Logging.LogLevel logLevel) => true;
        public void Log<TState>(
            Microsoft.Extensions.Logging.LogLevel logLevel,
            Microsoft.Extensions.Logging.EventId eventId,
            TState state,
            Exception? exception,
            Func<TState, Exception?, string> formatter) => Messages.Add(formatter(state, exception));
    }

    private static async IAsyncEnumerable<ChatResponseUpdate> StreamUpdatesAsync(
        [EnumeratorCancellation] CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        await Task.Yield();
        yield return new ChatResponseUpdate(ChatRole.Assistant, "First 20 chars chunk");
        await Task.Yield();
        yield return new ChatResponseUpdate(ChatRole.Assistant, "Second chunk!");
        await Task.Yield();
        yield return new ChatResponseUpdate
        {
            Contents = new List<AIContent>
            {
                new UsageContent(new UsageDetails { InputTokenCount = 320, OutputTokenCount = 88 }),
            },
        };
    }

    internal sealed class StubTransport : IMeterHoldTransport
    {
        public Func<ReserveRequest, CancellationToken, Task<TransportResult<ReserveResponse>>>? OnReserve { get; set; }
        public Func<SettleRequest, CancellationToken, Task<TransportResult<SettlementReceipt>>>? OnSettle { get; set; }
        public Func<string, CancellationToken, Task<TransportResult<TenantStatus>>>? OnGetStatus { get; set; }

        public Task<TransportResult<ReserveResponse>> ReserveAsync(ReserveRequest request, CancellationToken cancellationToken = default) =>
            OnReserve!(request, cancellationToken);

        public Task<TransportResult<SettlementReceipt>> SettleAsync(SettleRequest request, CancellationToken cancellationToken = default) =>
            OnSettle!(request, cancellationToken);

        public Task<TransportResult<TenantStatus>> GetStatusAsync(string tenantId, CancellationToken cancellationToken = default) =>
            OnGetStatus!(tenantId, cancellationToken);
    }

    internal sealed class FakeChatClient : IChatClient
    {
        public Func<IEnumerable<ChatMessage>, ChatOptions?, CancellationToken, Task<ChatResponse>>? OnGetResponse { get; set; }
        public Func<IEnumerable<ChatMessage>, ChatOptions?, CancellationToken, IAsyncEnumerable<ChatResponseUpdate>>? OnGetStreamingResponse { get; set; }

        public Task<ChatResponse> GetResponseAsync(IEnumerable<ChatMessage> messages, ChatOptions? options = null, CancellationToken cancellationToken = default) =>
            OnGetResponse!(messages, options, cancellationToken);

        public IAsyncEnumerable<ChatResponseUpdate> GetStreamingResponseAsync(IEnumerable<ChatMessage> messages, ChatOptions? options = null, CancellationToken cancellationToken = default) =>
            OnGetStreamingResponse!(messages, options, cancellationToken);

        public object? GetService(Type serviceType, object? serviceKey = null) => null;

        public void Dispose()
        {
        }
    }
}
