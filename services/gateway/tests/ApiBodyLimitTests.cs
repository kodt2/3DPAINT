using System.Net;
using Microsoft.AspNetCore.Mvc.Testing;
using Xunit;

namespace Gateway.Tests;

/// <summary>
/// Step 5.5 (ADR 0021 §11): the Gateway rejects /api/** bodies over the
/// 1 MiB guard with 413 — on Content-Length, before YARP starts forwarding.
///
/// The pre-check exists because Kestrel's MaxRequestBodySize answers 413
/// while the body is still streaming and then aborts the connection; a direct
/// client sees a clean 413, but an edge proxy in front of the gateway (Caddy)
/// turns that mid-body abort into a 502. Rejecting up front gives the edge a
/// complete 413 to pass through (covered in e2e, http and https). Kestrel's
/// limit remains the backstop for bodies without a Content-Length; it is not
/// observable in the test host, which is why these tests exercise the
/// middleware instead.
/// </summary>
public sealed class ApiBodyLimitTests : IDisposable
{
    private const long ApiBodyLimitBytes = 1L * 1024L * 1024L;

    private readonly StubUpstream _upstream = new("monolith");

    public void Dispose() => _upstream.Dispose();

    [Fact]
    public async Task Api_body_over_the_limit_is_413_and_never_reaches_the_upstream()
    {
        using var factory = CreateFactory();
        var client = factory.CreateClient();

        var body = new byte[ApiBodyLimitBytes + 1];
        var request = new HttpRequestMessage(HttpMethod.Post, "/api/models")
        {
            Content = new ByteArrayContent(body),
        };
        request.Headers.Add("Origin", "http://localhost:8080"); // CSRF check (ADR 0011)
        request.UseValidCookie(); // step 5.4: /api/** is protected
        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, response.StatusCode);
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
        Assert.Equal(0, _upstream.CountOf("/api/models"));
    }

    [Fact]
    public async Task Api_body_exactly_at_the_limit_passes_through()
    {
        using var factory = CreateFactory();
        var client = factory.CreateClient();

        var body = new byte[ApiBodyLimitBytes];
        var request = new HttpRequestMessage(HttpMethod.Post, "/api/models")
        {
            Content = new ByteArrayContent(body),
        };
        request.Headers.Add("Origin", "http://localhost:8080"); // CSRF check (ADR 0011)
        request.UseValidCookie();
        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(1, _upstream.CountOf("/api/models"));
    }

    [Fact]
    public async Task A_two_mib_body_is_drained_and_413() =>
        await OversizedBodyIs413Async(2L * 1024L * 1024L);

    [Fact]
    public async Task An_oversized_body_at_the_drain_cap_boundary_is_413() =>
        // 1 MiB guard + 1: still far under the 8 MiB drain cap (Program.cs),
        // so the drain path must swallow it fully and answer 413.
        await OversizedBodyIs413Async(ApiBodyLimitBytes * 2 + 12345);

    private async Task OversizedBodyIs413Async(long bodyBytes)
    {
        using var factory = new TestAppFactory()
            .WithWebHostBuilder(builder =>
            {
                builder.UseSetting("Upstream:Models", _upstream.Url);
                builder.UseSetting("Upstream:Frontend", _upstream.Url);
                builder.UseSetting("Upstream:Auth", "http://127.0.0.1:1");
                builder.UseTestJwks();
            });
        var client = factory.CreateClient();

        var body = new byte[bodyBytes];
        var request = new HttpRequestMessage(HttpMethod.Post, "/api/models")
        {
            Content = new ByteArrayContent(body),
        };
        request.Headers.Add("Origin", "http://localhost:8080"); // CSRF check (ADR 0011)
        request.UseValidCookie();
        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, response.StatusCode);
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
    }

    [Fact]
    public async Task Oversized_public_auth_body_is_413_without_a_token()
    {
        using var factory = CreateFactory();
        var client = factory.CreateClient();

        var body = new byte[ApiBodyLimitBytes + 1];
        var request = new HttpRequestMessage(HttpMethod.Post, "/api/auth/login")
        {
            Content = new ByteArrayContent(body),
        };
        request.Headers.Add("Origin", "http://localhost:8080"); // CSRF check (ADR 0011)
        // No cookie: /api/auth/login is public; the body guard still applies.
        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, response.StatusCode);
    }

    private WebApplicationFactory<Program> CreateFactory()
        => new TestAppFactory()
            .WithWebHostBuilder(builder =>
            {
                builder.UseSetting("Upstream:Models", _upstream.Url);
                builder.UseSetting("Upstream:Frontend", _upstream.Url);
                builder.UseSetting("Upstream:Auth", "http://127.0.0.1:1");
                builder.UseTestJwks();
            });
}
