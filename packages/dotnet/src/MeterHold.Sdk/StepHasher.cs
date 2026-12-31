using System;
using System.Buffers;
using System.Globalization;
using System.Security.Cryptography;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace MeterHold.Sdk;

/// <summary>
/// Canonical step identity hashed into a deterministic 64-character SHA-256 loop fingerprint.
/// </summary>
/// <param name="ToolName">Tool or step name (must be non-empty).</param>
/// <param name="CanonicalArgs">Optional structured JSON arguments whose object keys are sorted lexicographically.</param>
/// <param name="ErrorCode">Optional normalized error code observed on the step.</param>
public sealed record StepIdentity(
    string ToolName,
    JsonElement? CanonicalArgs = null,
    string? ErrorCode = null);

/// <summary>
/// Deterministic cross-language SHA-256 step fingerprinter matching <c>@meterhold/sdk</c> and Python <c>meterhold</c> bit-for-bit.
/// </summary>
public static class StepHasher
{
    private static readonly JsonWriterOptions WriterOptions = new()
    {
        Indented = false,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    /// <summary>
    /// Computes the canonical lowercase 64-character SHA-256 hex digest of <paramref name="identity"/>.
    /// </summary>
    /// <param name="identity">Step identity to fingerprint.</param>
    /// <returns>Lowercase 64-character hexadecimal SHA-256 digest.</returns>
    public static string HashStep(StepIdentity identity)
    {
        ArgumentNullException.ThrowIfNull(identity);
        ArgumentException.ThrowIfNullOrWhiteSpace(identity.ToolName);

        var buffer = new ArrayBufferWriter<byte>(256);
        using (var writer = new Utf8JsonWriter(buffer, WriterOptions))
        {
            writer.WriteStartObject();
            writer.WritePropertyName("canonicalArgs");
            if (identity.CanonicalArgs.HasValue)
            {
                WriteCanonicalElement(writer, identity.CanonicalArgs.Value);
            }
            else
            {
                writer.WriteNullValue();
            }

            writer.WritePropertyName("errorCode");
            if (identity.ErrorCode is not null)
            {
                writer.WriteStringValue(identity.ErrorCode);
            }
            else
            {
                writer.WriteNullValue();
            }

            writer.WriteString("toolName", identity.ToolName);
            writer.WriteEndObject();
            writer.Flush();
        }

        Span<byte> digest = stackalloc byte[32];
        SHA256.HashData(buffer.WrittenSpan, digest);
        return ToLowerHex(digest);
    }

    /// <summary>
    /// Convenience overload hashing a step with optional raw JSON arguments string.
    /// </summary>
    /// <param name="toolName">Tool or step name.</param>
    /// <param name="canonicalArgsJson">Optional JSON string representing canonical arguments.</param>
    /// <param name="errorCode">Optional normalized error code.</param>
    /// <returns>Lowercase 64-character hexadecimal SHA-256 digest.</returns>
    public static string HashStep(string toolName, string? canonicalArgsJson = null, string? errorCode = null)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(toolName);
        if (canonicalArgsJson is null)
        {
            return HashStep(new StepIdentity(toolName, null, errorCode));
        }

        using var doc = JsonDocument.Parse(canonicalArgsJson);
        return HashStep(new StepIdentity(toolName, doc.RootElement, errorCode));
    }

    private static void WriteCanonicalElement(Utf8JsonWriter writer, JsonElement element)
    {
        switch (element.ValueKind)
        {
            case JsonValueKind.Object:
                {
                    var properties = Array.Empty<JsonProperty>();
                    var count = 0;
                    foreach (var _ in element.EnumerateObject())
                    {
                        count++;
                    }

                    if (count > 0)
                    {
                        properties = new JsonProperty[count];
                        var index = 0;
                        foreach (var prop in element.EnumerateObject())
                        {
                            properties[index++] = prop;
                        }

                        Array.Sort(properties, static (left, right) => string.CompareOrdinal(left.Name, right.Name));
                    }

                    writer.WriteStartObject();
                    foreach (var prop in properties)
                    {
                        writer.WritePropertyName(prop.Name);
                        WriteCanonicalElement(writer, prop.Value);
                    }

                    writer.WriteEndObject();
                    break;
                }
            case JsonValueKind.Array:
                writer.WriteStartArray();
                foreach (var item in element.EnumerateArray())
                {
                    WriteCanonicalElement(writer, item);
                }

                writer.WriteEndArray();
                break;
            case JsonValueKind.String:
                writer.WriteStringValue(element.GetString());
                break;
            case JsonValueKind.Number:
                writer.WriteRawValue(element.GetRawText(), skipInputValidation: true);
                break;
            case JsonValueKind.True:
                writer.WriteBooleanValue(true);
                break;
            case JsonValueKind.False:
                writer.WriteBooleanValue(false);
                break;
            case JsonValueKind.Null:
            case JsonValueKind.Undefined:
                writer.WriteNullValue();
                break;
            default:
                throw new InvalidOperationException(
                    string.Create(CultureInfo.InvariantCulture, $"Unsupported JsonValueKind: {element.ValueKind}"));
        }
    }

    internal static string ToLowerHex(ReadOnlySpan<byte> bytes)
    {
#if NET9_0_OR_GREATER
        return Convert.ToHexStringLower(bytes);
#else
        return string.Create(bytes.Length * 2, bytes.ToArray(), static (chars, data) =>
        {
            const string hex = "0123456789abcdef";
            for (var i = 0; i < data.Length; i++)
            {
                var b = data[i];
                chars[i * 2] = hex[b >> 4];
                chars[(i * 2) + 1] = hex[b & 0x0F];
            }
        });
#endif
    }
}
