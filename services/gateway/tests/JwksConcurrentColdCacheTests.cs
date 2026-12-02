using System.Net;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.IdentityModel.Tokens;
using Xunit;

namespace Gateway.Tests;

/// <summary>
/// TD-39 regression (Gateway copy of the Models test): concurrent
/// authenticated requests landing on a cold JWKS cache must all pass the
/// authn gate when the first fetch is slow. Before the fix,
/// <c>JwksKeyProvider.EnsureLoadedAsync</c> gave up after a 1 s lock wait
/// and returned <c>Throttled</c> (a false 401) to every caller whose first
/// fetch was still in flight. The JWKS test server answers after an
/// artificial 1.5 s delay, so with the old lock wait the waiters
/// deterministically get 401 (with the single-flight fetch every caller
/// waits for the same fetch and gets its real outcome).
/// </summary>
public sealed class JwksConcurrentColdCacheTests : IDisposable
{
    /// <summary>
    /// The first fetch must outlast the old 1 s lock wait (1.5 s) so the
    /// regression is deterministic, but stay well below the HttpClient
    /// fetch timeout (5 s).
    /// </summary>
    private const int FetchDelayMs = 1500;

    private const int Workers = 8;

    private readonly StubUpstream _upstream = new("monolith");
    private readonly JwksTestServer _jwks;
    private readonly WebApplicationFactory<Program> _factory;
    private readonly RsaSecurityKey _key;
    private readonly string _token;

    public JwksConcurrentColdCacheTests()
    {
        _key = TestTokens.NewRsaKey();
        _jwks = JwksTestServer.Start(JwksTestServer.BuildJwks(_key, "kid-concurrent"), fetchDelayMs: FetchDelayMs);
        _factory = new TestAppFactory().WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Upstream:Models", _upstream.Url);
            builder.UseSetting("Upstream:Frontend", "http://127.0.0.1:1");
            builder.UseSetting("Upstream:Auth", "http://127.0.0.1:1");
            // Defaults first (issuer/audience/throttle), then override only
            // the URL: this test's own JWKS server (with the fetch delay).
            builder.UseTestJwks();
            builder.UseSetting("AuthJwks:Url", _jwks.Url);
        });
        _token = TestTokens.MakeRs256(_key, "kid-concurrent", TestAuth.Sub, "gateway-test");
    }

    [Fact]
    public async Task ConcurrentFirstRequests_SlowFirstFetch_AllPassAuthn_SingleFetch()
    {
        using var client = _factory.CreateClient();
        var hitsBefore = _jwks.HitCount;

        var tasks = Enumerable.Range(0, Workers).Select(i =>
        {
            var request = new HttpRequestMessage(HttpMethod.Get, "/api/models");
            request.UseBearer(_token);
            return client.SendAsync(request);
        });
        var responses = await Task.WhenAll(tasks);

        // No false 401: every concurrent first request passes the authn
        // gate and reaches the (stub) upstream.
        foreach (var response in responses)
        {
            Assert.Equal(HttpStatusCode.OK, response.StatusCode);
            response.Dispose();
        }

        // One document fetch served the whole batch (single flight): not
        // one per caller, and not zero (the cache was cold).
        Assert.Equal(hitsBefore + 1, _jwks.HitCount);
    }

    public void Dispose()
    {
        _factory.Dispose();
        _jwks.DisposeAsync().AsTask().GetAwaiter().GetResult();
        _upstream.Dispose();
    }
}
