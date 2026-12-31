namespace MeterHold.Sdk.Extensions.AI;

/// <summary>
/// Middleware-level defaults for <see cref="MeterHoldChatClient"/>.
/// </summary>
public sealed class MeterHoldChatClientOptions
{
    /// <summary>Fallback model identifier used when <c>ChatOptions.ModelId</c> is null.</summary>
    public string? DefaultModel { get; set; }

    /// <summary>Default max output tokens budgeted when <c>ChatOptions.MaxOutputTokens</c> is null. Defaults to 1024.</summary>
    public int DefaultMaxOutputTokens { get; set; } = 1024;

    /// <summary>Optional default GAAP cost category applied when neither request metadata nor ambient context specifies one.</summary>
    public CostCategory? DefaultCostCategory { get; set; }

    /// <summary>Default loop/run-cap handling policy. Defaults to <see cref="LoopPolicy.Throw"/>.</summary>
    public LoopPolicy DefaultLoopPolicy { get; set; } = LoopPolicy.Throw;

    /// <summary>Optional default fallback model used during salvage turns.</summary>
    public string? DefaultFallbackModel { get; set; }

    /// <summary>
    /// When <see langword="true"/> (default), settles partial estimated usage when a streaming response is broken or canceled mid-stream.
    /// </summary>
    public bool SettlePartialOnAbort { get; set; } = true;
}
