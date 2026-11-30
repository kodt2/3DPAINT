using Xunit;
using Microsoft.IdentityModel.Tokens;
using System.Net;

namespace ThreePaint.Models.Tests;

/// <summary>
/// TD-36 regression: a Bearer client whose FIRST request lands on a cold JWKS
/// cache (right after a Models restart) must get 200, not a false 401
/// (IDX10500). Before the fix, OnMessageReceived prefetched the signing key
/// only for the cookie path, so an <c>Authorization: Bearer</c> request was
/// validated against an empty key cache and failed until some cookie request
/// had warmed the cache. Every test class gets its own factory (hence its own
/// <see cref="JwksKeyProvider"/> cache), so a Bearer request here is, by
/// construction, the very first JWKS interaction of this app instance.
/// </summary>
public sealed class JwksBearerColdCacheTests : IAsyncLifetime
{
    // The Auth service issues the user id as a canonical lower-case GUID
    // string in the sub claim (step 4.3a.1).
    private const string Sub = "01970000-0000-7000-8000-000000000001";

    private readonly JwksTestServer _jwks;
    private readonly ModelsAppFactory _factory;
    private readonly RsaSecurityKey _key;
    private readonly string _bearerToken;

    public JwksBearerColdCacheTests()
    {
        _key = TestTokens.NewRsaKey();
        _jwks = JwksTestServer.Start(JwksTestServer.BuildJwks(_key, "kid-present"));
        _factory = new ModelsAppFactory(_jwks.Url);
        _bearerToken = TestTokens.MakeRs256(_key, "kid-present", sub: Sub, login: "authuser");
    }

    public async Task InitializeAsync()
    {
        // .NET 8 WebApplicationFactory has no public InitializeAsync: force
        // startup with a probe. /api/health is public (no authentication),
        // so it does NOT warm the JWKS cache — the Bearer request in the
        // test stays the first JWKS interaction.
        using var client = _factory.CreateClient();
        await client.GetAsync("/api/health");
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        await _jwks.DisposeAsync();
    }

    [Fact]
    public async Task BearerOnColdCache_IsAccepted_OnTheVeryFirstRequest()
    {
        var hitsBefore = _jwks.HitCount;

        // The first authenticated request of this app instance, sent as a
        // plain Bearer header (no cookie). This is exactly the TD-36 probe:
        // before the fix it answered 401 (IDX10500) until a cookie request
        // had warmed the cache.
        var first = await ApiHelpers.Send(
            _factory, HttpMethod.Get, "/api/models", jwtToken: _bearerToken, useBearer: true);

        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        // The OnMessageReceived prefetch served the key for the Bearer token:
        // exactly one document fetch, triggered by this Bearer request.
        Assert.Equal(hitsBefore + 1, _jwks.HitCount);

        // The key is now cached: a second Bearer request succeeds without
        // another fetch (the fix is the prefetch, not a per-request fetch).
        var second = await ApiHelpers.Send(
            _factory, HttpMethod.Get, "/api/models", jwtToken: _bearerToken, useBearer: true);

        Assert.Equal(HttpStatusCode.OK, second.StatusCode);
        Assert.Equal(hitsBefore + 1, _jwks.HitCount);
    }

    [Fact]
    public async Task Cookie_WinsOverBearerHeader()
    {
        // The Bearer fallback only fills in when no cookie token is set:
        // with both sources present the cookie wins (the same precedence as
        // the Gateway), so a garbage Authorization header alongside a valid
        // cookie must be ignored — 200, not a 401 from the garbage token.
        using var handler = _factory.Server.CreateHandler();
        using var client = new HttpClient(handler)
        {
            BaseAddress = _factory.Server.BaseAddress,
        };

        var request = new HttpRequestMessage(HttpMethod.Get, "/api/models");
        request.Headers.TryAddWithoutValidation("Cookie", $"jwt={_bearerToken}");
        request.Headers.TryAddWithoutValidation("Authorization", "Bearer not-a-jwt");

        var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }
}
