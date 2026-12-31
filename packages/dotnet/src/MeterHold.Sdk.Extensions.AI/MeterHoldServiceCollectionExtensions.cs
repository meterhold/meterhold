using System;
using System.Collections.Generic;
using System.Globalization;
using System.Net.Http;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Options;

namespace MeterHold.Sdk.Extensions.AI;

/// <summary>
/// Startup options validator ensuring misconfigured MeterHold endpoints, timeouts, or SigV4 settings fail fast at host boot.
/// </summary>
public sealed class MeterHoldClientOptionsValidator : IValidateOptions<MeterHoldClientOptions>
{
    /// <inheritdoc />
    public ValidateOptionsResult Validate(string? name, MeterHoldClientOptions options)
    {
        ArgumentNullException.ThrowIfNull(options);
        var errors = new List<string>();

        if (options.Transport is null)
        {
            if (string.IsNullOrWhiteSpace(options.Endpoint))
            {
                errors.Add("MeterHoldClientOptions.Endpoint is required when Transport is not provided.");
            }
            else if (!Uri.TryCreate(options.Endpoint.Trim(), UriKind.Absolute, out var uri) ||
                     (!string.Equals(uri.Scheme, "http", StringComparison.OrdinalIgnoreCase) &&
                      !string.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase)))
            {
                errors.Add($"MeterHoldClientOptions.Endpoint '{options.Endpoint}' must be an absolute http/https URI.");
            }
            else if (options.EnableAwsSigV4 || options.AwsCredentialsProvider is not null)
            {
                var (_, inferredRegion) = AwsSigV4Signer.InferEndpointTarget(uri);
                var resolvedRegion = !string.IsNullOrWhiteSpace(options.AwsRegion)
                    ? options.AwsRegion
                    : inferredRegion ?? Environment.GetEnvironmentVariable("AWS_REGION") ?? Environment.GetEnvironmentVariable("AWS_DEFAULT_REGION");
                if (string.IsNullOrWhiteSpace(resolvedRegion))
                {
                    errors.Add("MeterHoldClientOptions.AwsRegion (or AWS_REGION) is required for SigV4 when Endpoint is not an AWS API Gateway or Lambda Function URL.");
                }
            }
        }

        if (options.Timeout <= TimeSpan.Zero)
        {
            errors.Add("MeterHoldClientOptions.Timeout must be greater than TimeSpan.Zero.");
        }

        if (options.MaxRetryDelay < TimeSpan.Zero)
        {
            errors.Add("MeterHoldClientOptions.MaxRetryDelay must be non-negative.");
        }

        return errors.Count > 0 ? ValidateOptionsResult.Fail(errors) : ValidateOptionsResult.Success;
    }
}

/// <summary>
/// Dependency injection and <see cref="ChatClientBuilder"/> extensions for integrating MeterHold into .NET applications.
/// </summary>
public static class MeterHoldServiceCollectionExtensions
{
    private const string DefaultHttpClientName = "MeterHold";

    /// <summary>
    /// Registers <see cref="IMeterHoldClient"/>, <see cref="MeterHoldBaggageHandler"/>, <see cref="IHttpClientFactory"/> pooling,
    /// and fail-fast <c>ValidateOnStart()</c> options validation in <paramref name="services"/>.
    /// </summary>
    public static IServiceCollection AddMeterHold(
        this IServiceCollection services,
        Action<MeterHoldClientOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(configure);

        services.AddOptions<MeterHoldClientOptions>()
            .Configure(configure)
            .ValidateOnStart();

        services.TryAddEnumerable(ServiceDescriptor.Singleton<IValidateOptions<MeterHoldClientOptions>, MeterHoldClientOptionsValidator>());
        services.TryAddTransient<MeterHoldBaggageHandler>();
        services.AddHttpClient(DefaultHttpClientName, client =>
        {
            client.Timeout = System.Threading.Timeout.InfiniteTimeSpan;
        }).ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler
        {
            PooledConnectionLifetime = TimeSpan.FromMinutes(2),
            AllowAutoRedirect = false,
        });

        services.TryAddSingleton<IMeterHoldClient>(sp =>
        {
            var opts = sp.GetRequiredService<IOptions<MeterHoldClientOptions>>().Value;
            return CreateClientFromOptions(sp, opts, DefaultHttpClientName);
        });

        return services;
    }

    /// <summary>
    /// Registers a keyed <see cref="IMeterHoldClient"/> instance for multi-endpoint or multi-environment applications (.NET 8+ Keyed DI).
    /// </summary>
    public static IServiceCollection AddKeyedMeterHold(
        this IServiceCollection services,
        object serviceKey,
        Action<MeterHoldClientOptions> configure)
    {
        ArgumentNullException.ThrowIfNull(services);
        ArgumentNullException.ThrowIfNull(serviceKey);
        ArgumentNullException.ThrowIfNull(configure);

        var optionsName = string.Create(CultureInfo.InvariantCulture, $"MeterHold:{serviceKey}");
        services.AddOptions<MeterHoldClientOptions>(optionsName)
            .Configure(configure)
            .ValidateOnStart();

        services.TryAddEnumerable(ServiceDescriptor.Singleton<IValidateOptions<MeterHoldClientOptions>, MeterHoldClientOptionsValidator>());
        services.TryAddTransient<MeterHoldBaggageHandler>();
        services.AddHttpClient(optionsName, client =>
        {
            client.Timeout = System.Threading.Timeout.InfiniteTimeSpan;
        }).ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler
        {
            PooledConnectionLifetime = TimeSpan.FromMinutes(2),
            AllowAutoRedirect = false,
        });

        services.AddKeyedSingleton<IMeterHoldClient>(serviceKey, (sp, _) =>
        {
            var monitor = sp.GetRequiredService<IOptionsMonitor<MeterHoldClientOptions>>();
            var opts = monitor.Get(optionsName);
            return CreateClientFromOptions(sp, opts, optionsName);
        });

        return services;
    }

    /// <summary>
    /// Adds <see cref="MeterHoldChatClient"/> middleware into a <see cref="ChatClientBuilder"/> pipeline,
    /// resolving <see cref="IMeterHoldClient"/> from dependency injection.
    /// </summary>
    public static ChatClientBuilder UseMeterHold(
        this ChatClientBuilder builder,
        MeterHoldChatClientOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(builder);
        return builder.Use((inner, sp) =>
        {
            var client = sp.GetRequiredService<IMeterHoldClient>();
            var logger = sp.GetService<ILogger<MeterHoldChatClient>>();
            return new MeterHoldChatClient(inner, client, options, logger);
        });
    }

    /// <summary>
    /// Adds <see cref="MeterHoldChatClient"/> middleware into a <see cref="ChatClientBuilder"/> pipeline
    /// using a keyed <see cref="IMeterHoldClient"/> service registered via <see cref="AddKeyedMeterHold"/>.
    /// </summary>
    public static ChatClientBuilder UseMeterHold(
        this ChatClientBuilder builder,
        object serviceKey,
        MeterHoldChatClientOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(serviceKey);
        return builder.Use((inner, sp) =>
        {
            var client = sp.GetRequiredKeyedService<IMeterHoldClient>(serviceKey);
            var logger = sp.GetService<ILogger<MeterHoldChatClient>>();
            return new MeterHoldChatClient(inner, client, options, logger);
        });
    }

    /// <summary>
    /// Adds <see cref="MeterHoldChatClient"/> middleware into a <see cref="ChatClientBuilder"/> pipeline
    /// using an explicitly provided <see cref="IMeterHoldClient"/> instance (no DI container required).
    /// </summary>
    public static ChatClientBuilder UseMeterHold(
        this ChatClientBuilder builder,
        IMeterHoldClient meterHoldClient,
        MeterHoldChatClientOptions? options = null,
        ILogger<MeterHoldChatClient>? logger = null)
    {
        ArgumentNullException.ThrowIfNull(builder);
        ArgumentNullException.ThrowIfNull(meterHoldClient);
        return builder.Use(inner => new MeterHoldChatClient(inner, meterHoldClient, options, logger));
    }

    private static MeterHoldClient CreateClientFromOptions(
        IServiceProvider sp,
        MeterHoldClientOptions options,
        string httpClientName)
    {
        var effective = new MeterHoldClientOptions
        {
            Endpoint = options.Endpoint,
            Transport = options.Transport,
            ApiKey = options.ApiKey,
            Timeout = options.Timeout,
            MaxRetryDelay = options.MaxRetryDelay,
            Headers = options.Headers,
            OnUnavailable = options.OnUnavailable,
            OnDegraded = options.OnDegraded,
            RateCard = options.RateCard,
            EnableAwsSigV4 = options.EnableAwsSigV4,
            AwsRegion = options.AwsRegion,
            AwsService = options.AwsService,
            AwsCredentialsProvider = options.AwsCredentialsProvider,
            TimeProvider = options.TimeProvider ?? sp.GetService<TimeProvider>(),
            DisposeTransport = options.DisposeTransport,
            HttpClient = options.HttpClient ??
                         (options.Transport is null
                             ? sp.GetRequiredService<IHttpClientFactory>().CreateClient(httpClientName)
                             : null),
        };

        return new MeterHoldClient(effective);
    }
}
