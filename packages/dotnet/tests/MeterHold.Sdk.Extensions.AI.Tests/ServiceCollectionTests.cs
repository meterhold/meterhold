using System;
using MeterHold.Sdk;
using MeterHold.Sdk.Extensions.AI;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Xunit;

namespace MeterHold.Sdk.Extensions.AI.Tests;

public sealed class ServiceCollectionTests
{
    [Fact]
    public void AddMeterHold_RegistersClientBaggageHandlerAndChatClientMiddleware()
    {
        var services = new ServiceCollection();
        services.AddMeterHold(o =>
        {
            o.Endpoint = "https://meterhold.example.com";
            o.ApiKey = "mh_test";
            o.OnUnavailable = UnavailablePolicy.FailClosed;
        });

        var inner = new MeterHoldChatClientTests.FakeChatClient();
        services.AddChatClient(inner).UseMeterHold();

        using var sp = services.BuildServiceProvider();
        var client = sp.GetRequiredService<IMeterHoldClient>();
        Assert.NotNull(client);
        Assert.IsType<UnavailablePolicy.FailClosedPolicy>(client.OnUnavailable);

        var baggageHandler = sp.GetRequiredService<MeterHoldBaggageHandler>();
        Assert.NotNull(baggageHandler);

        var chatClient = sp.GetRequiredService<IChatClient>();
        Assert.IsType<MeterHoldChatClient>(chatClient);
    }

    [Fact]
    public void AddMeterHold_OptionsValidation_RejectsInvalidEndpointAndTimeout()
    {
        var services = new ServiceCollection();
        services.AddMeterHold(o =>
        {
            o.Endpoint = "not-a-valid-url";
            o.Timeout = TimeSpan.Zero;
        });

        using var sp = services.BuildServiceProvider();
        var ex = Assert.Throws<OptionsValidationException>(() => sp.GetRequiredService<IMeterHoldClient>());
        Assert.Contains("Endpoint", ex.Message, StringComparison.Ordinal);
        Assert.Contains("Timeout", ex.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void AddKeyedMeterHold_IsolatesMultipleEndpointsViaKeyedDI()
    {
        var services = new ServiceCollection();
        services.AddKeyedMeterHold("prod", o =>
        {
            o.Endpoint = "https://prod.meterhold.example.com";
            o.OnUnavailable = UnavailablePolicy.FailClosed;
        });
        services.AddKeyedMeterHold("shadow", o =>
        {
            o.Endpoint = "https://shadow.meterhold.example.com";
            o.OnUnavailable = UnavailablePolicy.FailOpen;
        });

        using var sp = services.BuildServiceProvider();
        var prod = sp.GetRequiredKeyedService<IMeterHoldClient>("prod");
        var shadow = sp.GetRequiredKeyedService<IMeterHoldClient>("shadow");

        Assert.NotSame(prod, shadow);
        Assert.IsType<UnavailablePolicy.FailClosedPolicy>(prod.OnUnavailable);
        Assert.IsType<UnavailablePolicy.FailOpenPolicy>(shadow.OnUnavailable);

        // Keyed ChatClientBuilder.UseMeterHold resolves keyed IMeterHoldClient cleanly
        var chatServices = new ServiceCollection();
        chatServices.AddKeyedMeterHold("billing", o => o.Endpoint = "https://billing.meterhold.example.com");
        chatServices.AddChatClient(new MeterHoldChatClientTests.FakeChatClient()).UseMeterHold("billing");
        using var chatSp = chatServices.BuildServiceProvider();
        Assert.IsType<MeterHoldChatClient>(chatSp.GetRequiredService<IChatClient>());

        // Validator checks empty endpoint & negative MaxRetryDelay
        var validator = new MeterHoldClientOptionsValidator();
        Assert.True(validator.Validate(null, new MeterHoldClientOptions { Endpoint = "", MaxRetryDelay = TimeSpan.FromSeconds(-1) }).Failed);
        Assert.True(validator.Validate(null, new MeterHoldClientOptions { Transport = new MeterHoldChatClientTests.StubTransport() }).Succeeded);
    }
}
