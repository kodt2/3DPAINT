using System.Net;
using Microsoft.IdentityModel.Tokens;
using Xunit;

namespace ThreePaint.Models.Tests;

/// <summary>
/// TD-39 regression: concurrent authenticated requests landing on a cold
/// JWKS cache must all succeed when the first fetch is slow. Before the
/// fix, <c>JwksKeyProvider.EnsureLoadedAsync</c> gave up after a 1 s lock
/// wait and returned <c>Throttled</c> (a false 401) to every caller whose
/// first fetch was still in flight. Reproduced on a fresh e2e-https stand:
/// the first batch of parallel authenticated requests all took 1033–1058 ms
/// and got 401 while the JWKS fetch (cold DNS + a loaded host) outlasted
/// the 1 s wait; the same requests succeeded 300 ms later. The JWKS test
/// server answers after an artificial 1.5 s delay, so with the old lock
/// wait the waiters deterministically fail (with the single-flight fetch
/// every caller waits for the same fetch and gets its real outcome).
/// </summary>
public sealed class JwksConcurrentColdCacheTests : IAsyncLifetime
{
    // The Auth service issues the user id as a canonical lower-case GUID
    // string in the sub claim (step 4.3a.1).
    private const string Sub = "01970000-0000-7000-8000-000000000002";

    /// <summary>
    /// The first fetch must outlast the old 1 s lock wait (1.5 s) so the
    /// regression is deterministic, but stay well below the HttpClient
    /// fetch timeout (5 s).
    /// </summary>
    private const int FetchDelayMs = 1500;

    private const int Workers = 8;

    private readonly JwksTestServer _jwks;
    private readonly ModelsAppFactory _factory;
    private readonly RsaSecurityKey _key;
    private readonly string _token;

    public JwksConcurrentColdCacheTests()
    {
        _key = TestTokens.NewRsaKey();
        _jwks = JwksTestServer.Start(JwksTestServer.BuildJwks(_key, "kid-concurrent"), fetchDelayMs: FetchDelayMs);
        _factory = new ModelsAppFactory(_jwks.Url);
        _token = TestTokens.MakeRs256(_key, "kid-concurrent", sub: Sub, login: "authuser");
    }

    public async Task InitializeAsync()
    {
        // .NET 8 WebApplicationFactory has no public InitializeAsync: force
        // startup with a probe so configuration errors surface here, not in
        // the middle of a test. The probe is unauthenticated: it must not
        // touch the JWKS cache.
        using var client = _factory.CreateClient();
        await client.GetAsync("/api/health");
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        await _jwks.DisposeAsync();
    }

    [Fact]
    public async Task ConcurrentFirstRequests_SlowFirstFetch_AllSucceed_SingleFetch()
    {
        var hitsBefore = _jwks.HitCount;

        var tasks = Enumerable.Range(0, Workers)
            .Select(_ => ApiHelpers.Send(_factory, HttpMethod.Get, "/api/models", jwtToken: _token));
        var responses = await Task.WhenAll(tasks);

        // No false 401: every concurrent first request validates.
        foreach (var response in responses)
        {
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            response.Dispose();
        }

        // One document fetch served the whole batch (single flight): not
        // one per caller, and not zero (the cache was cold).
        Assert.Equal(hitsBefore + 1, _jwks.HitCount);
    }
}
