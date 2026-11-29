using System.Net;
using System.Security.Claims;
using System.Text;
using Gateway.Middleware;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.IdentityModel.Tokens;
using Xunit;

namespace Gateway.Tests;

/// <summary>
/// Step 5.4 — Gateway JWT validation (TD-31): the protected /api/** surface
/// requires a valid Auth-service RS256 token (cookie `jwt` or Bearer) before
/// the request reaches Models or Auth; the public allowlist passes without a
/// token; a 401 is an RFC 7807 problem document indistinguishable in shape
/// from the services' own 401 (the SPA single-flight refresh must not be
/// able to tell them apart).
/// </summary>
public sealed class JwtAuthTests : IDisposable
{
    private readonly StubUpstream _upstream = new("monolith");

    private static WebApplicationFactory<Program> CreateFactory(
        string upstreamAddress,
        string? jwksUrl = null,
        params (string Key, string Value)[] settings)
    {
        var factory = new TestAppFactory();
        return factory.WithWebHostBuilder(builder =>
        {
            builder.UseSetting("Upstream:Models", upstreamAddress);
            builder.UseSetting("Upstream:Frontend", "http://127.0.0.1:1");
            builder.UseSetting("Upstream:Auth", "http://127.0.0.1:1");
            builder.UseTestJwks();
            // Tests with their own JWKS behaviour (throttle hit counts, a dead
            // endpoint) override the URL; the params settings win over it.
            if (jwksUrl is not null)
            {
                builder.UseSetting("AuthJwks:Url", jwksUrl);
            }

            foreach (var (key, value) in settings)
            {
                builder.UseSetting(key, value);
            }
        });
    }

    private static HttpRequestMessage Api(HttpMethod method, string path, string? token = null)
    {
        var request = new HttpRequestMessage(method, path);
        if (token is not null)
        {
            request.UseBearer(token);
        }

        if (HttpMethods.IsPost(method.Method) || HttpMethods.IsPut(method.Method)
            || HttpMethods.IsPatch(method.Method) || HttpMethods.IsDelete(method.Method))
        {
            // State-changing /api requests pass the Origin (CSRF) check only
            // with a valid Origin; the tests under study are the authn gate,
            // so the Origin is the default public one (WEB_PORT 8080).
            request.Headers.Add("Origin", "http://localhost:8080");
        }

        return request;
    }

    [Fact]
    public async Task Protected_api_without_token_returns_401_problem_json_and_reaches_no_upstream()
    {
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();

        var request = new HttpRequestMessage(HttpMethod.Get, "/api/models");
        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
        var body = await response.Content.ReadAsStringAsync();
        Assert.Contains("\"title\":\"Unauthorized\"", body);
        Assert.Contains("\"status\":401", body);
        Assert.Contains("\"detail\":\"Not authenticated\"", body);
        // Correlation runs before authn: even a 401 carries the id.
        Assert.True(response.Headers.Contains(CorrelationIdMiddleware.HeaderName),
            "The 401 must carry X-Correlation-Id (correlation runs first)");
        Assert.Null(_upstream.LastRequestPath);
    }

    [Fact]
    public async Task Protected_api_with_valid_cookie_reaches_upstream_and_token_is_not_rewritten()
    {
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();

        var request = new HttpRequestMessage(HttpMethod.Get, "/api/models");
        request.UseValidCookie();
        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("/api/models", _upstream.LastRequestPath);
        // The gateway does not rewrite the token: the upstream sees the
        // exact cookie (it validates the token itself, defense in depth).
        // Cookies travel in the Cookie header, so assert on it as a whole.
        Assert.Contains($"jwt={TestAuth.ValidToken}", _upstream.LastRequestHeaders?["Cookie"] ?? "");
    }

    [Fact]
    public async Task Protected_api_with_valid_bearer_reaches_upstream_and_header_is_not_rewritten()
    {
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();

        using var response = await client.SendAsync(Api(HttpMethod.Get, "/api/models", TestAuth.ValidToken));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("/api/models", _upstream.LastRequestPath);
        Assert.Equal($"Bearer {TestAuth.ValidToken}", _upstream.LastRequestHeaders?["Authorization"]);
    }

    [Fact]
    public async Task Valid_cookie_wins_over_bearer_header()
    {
        // The Auth service's cookie is the SPA session; when both are present
        // the cookie decides (the Models service has the same precedence).
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();

        var request = new HttpRequestMessage(HttpMethod.Get, "/api/models");
        request.UseValidCookie();
        request.Headers.Authorization =
            new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", "garbage.token.value");
        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("/api/models", _upstream.LastRequestPath);
    }

    [Fact]
    public async Task Invalid_cookie_is_not_fallback_to_valid_bearer()
    {
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();

        var request = new HttpRequestMessage(HttpMethod.Get, "/api/models");
        request.Headers.Add("Cookie", "jwt=garbage.token.value");
        request.Headers.Authorization =
            new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", TestAuth.ValidToken);
        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Null(_upstream.LastRequestPath);
    }

    [Fact]
    public async Task Token_signed_by_another_key_returns_401()
    {
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();
        var foreign = TestTokens.MakeRs256(TestAuth.OtherKey, TestAuth.Kid, TestAuth.Sub, "attacker");

        using var response = await client.SendAsync(Api(HttpMethod.Get, "/api/models", foreign));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Null(_upstream.LastRequestPath);
    }

    [Fact]
    public async Task Alg_none_token_returns_401()
    {
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();

        using var response = await client.SendAsync(Api(HttpMethod.Get, "/api/models", MakeAlgNone()));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Null(_upstream.LastRequestPath);
    }

    [Fact]
    public async Task Hs256_algorithm_substitution_returns_401()
    {
        // An HS256 token signed with an arbitrary secret (the "public key as
        // the HMAC secret" substitution) must be rejected: the Gateway
        // accepts RS256 only.
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();

        using var response = await client.SendAsync(Api(HttpMethod.Get, "/api/models", MakeHs256()));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Null(_upstream.LastRequestPath);
    }

    [Fact]
    public async Task Wrong_issuer_returns_401()
    {
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();
        var token = TestTokens.MakeRs256(TestAuth.Key, TestAuth.Kid, TestAuth.Sub, "x", issuer: "other.issuer");

        using var response = await client.SendAsync(Api(HttpMethod.Get, "/api/models", token));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Null(_upstream.LastRequestPath);
    }

    [Fact]
    public async Task Wrong_audience_returns_401()
    {
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();
        var token = TestTokens.MakeRs256(TestAuth.Key, TestAuth.Kid, TestAuth.Sub, "x", audience: "other-audience");

        using var response = await client.SendAsync(Api(HttpMethod.Get, "/api/models", token));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Null(_upstream.LastRequestPath);
    }

    [Fact]
    public async Task Expired_token_returns_401()
    {
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();
        var token = TestTokens.MakeRs256(
            TestAuth.Key, TestAuth.Kid, TestAuth.Sub, "x",
            expires: DateTimeOffset.UtcNow.AddMinutes(-5));

        using var response = await client.SendAsync(Api(HttpMethod.Get, "/api/models", token));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Null(_upstream.LastRequestPath);
    }

    [Fact]
    public async Task Token_without_kid_returns_401()
    {
        // kid is mandatory (ADR 0018): a token without it is rejected before
        // any JWKS lookup.
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();
        var handler = new System.IdentityModel.Tokens.Jwt.JwtSecurityTokenHandler();
        var descriptor = new SecurityTokenDescriptor
        {
            Subject = new ClaimsIdentity(new[] { new Claim("sub", TestAuth.Sub) }),
            SigningCredentials = new SigningCredentials(TestAuth.Key, SecurityAlgorithms.RsaSha256),
            Issuer = TestTokens.DefaultIssuer,
            Audience = TestTokens.DefaultAudience,
            IssuedAt = DateTime.UtcNow.AddMinutes(-1),
            Expires = DateTime.UtcNow.AddMinutes(5),
        };
        var token = handler.WriteToken(handler.CreateJwtSecurityToken(descriptor)!);

        using var response = await client.SendAsync(Api(HttpMethod.Get, "/api/models", token));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Null(_upstream.LastRequestPath);
    }

    [Fact]
    public async Task Unknown_kid_refreshes_at_most_once_per_throttle_window()
    {
        // A dedicated JWKS server: hit counts are observable and the shared
        // cache is not polluted.
        await using var jwks = JwksTestServer.Start(JwksTestServer.BuildJwks(TestAuth.Key, "known-kid"));
        using var factory = CreateFactory(_upstream.Url, jwksUrl: jwks.Url);
        var client = factory.CreateClient();
        var token = TestTokens.MakeRs256(TestAuth.Key, "unknown-kid", TestAuth.Sub, "x");

        using var first = await client.SendAsync(Api(HttpMethod.Get, "/api/models", token));
        Assert.Equal(HttpStatusCode.Unauthorized, first.StatusCode);
        Assert.True(jwks.HitCount is 1, $"First request fetches the JWKS (got {jwks.HitCount} hits)");

        using var second = await client.SendAsync(Api(HttpMethod.Get, "/api/models", token));
        Assert.Equal(HttpStatusCode.Unauthorized, second.StatusCode);
        Assert.True(jwks.HitCount is 1, "The unknown-kid refresh must be throttled (30 s window)");
    }

    [Fact]
    public async Task Jwks_unavailable_returns_401_not_500()
    {
        // Auth (JWKS) down: a well-formed request is a 401, never a 500, and
        // the upstream is not called.
        using var factory = CreateFactory(_upstream.Url, jwksUrl: "http://127.0.0.1:1/.well-known/jwks.json");
        var client = factory.CreateClient();

        using var response = await client.SendAsync(Api(HttpMethod.Get, "/api/models", TestAuth.ValidToken));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Equal("application/problem+json", response.Content.Headers.ContentType?.MediaType);
        Assert.Null(_upstream.LastRequestPath);
    }

    [Fact]
    public async Task Gateway_starts_and_serves_health_when_jwks_is_unavailable()
    {
        // JWKS is fetched lazily: the service must boot and stay healthy
        // while Auth is down (no fetch at startup).
        using var factory = CreateFactory(_upstream.Url, jwksUrl: "http://127.0.0.1:1/.well-known/jwks.json");
        var client = factory.CreateClient();

        using var response = await client.GetAsync("/health/live");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    [Theory]
    [InlineData("POST", "/api/auth/login")]
    [InlineData("POST", "/api/auth/register")]
    [InlineData("POST", "/api/auth/refresh")]
    [InlineData("POST", "/api/auth/logout")]
    [InlineData("GET", "/api/config")]
    [InlineData("GET", "/api/health")]
    public async Task Public_api_paths_pass_without_a_token(string method, string path)
    {
        // /api/auth/** is routed to the Auth upstream: a stub must serve it,
        // the other public paths go to the Models upstream.
        using var auth = new StubUpstream("auth");
        using var factory = CreateFactory(_upstream.Url, settings: [("Upstream:Auth", auth.Url)]);
        var client = factory.CreateClient();

        using var response = await client.SendAsync(Api(new HttpMethod(method), path));

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        var upstream = path.StartsWith("/api/auth/", StringComparison.Ordinal) ? auth : _upstream;
        Assert.Equal(path, upstream.LastRequestPath);
    }

    [Theory]
    [InlineData("GET", "/api/models")]
    [InlineData("POST", "/api/models")]
    [InlineData("GET", "/api/models/11111111-1111-1111-1111-111111111111")]
    [InlineData("DELETE", "/api/models/11111111-1111-1111-1111-111111111111")]
    [InlineData("POST", "/api/models/11111111-1111-1111-1111-111111111111/complete")]
    [InlineData("GET", "/api/files")]
    [InlineData("POST", "/api/files/upload")]
    [InlineData("GET", "/api/me")]
    [InlineData("GET", "/api/auth/anything/deeper")]
    public async Task Every_non_public_api_route_requires_a_token(string method, string path)
    {
        // Full enumeration of the protected /api surface (Models + Auth
        // OpenAPI, step 5.4): anything outside the public allowlist is a 401
        // from the Gateway and must not reach the upstream. The last case is
        // the auth catch-all: a path the Auth service does not even expose in
        // its OpenAPI is still protected (default-protected, no denylist).
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();

        using var response = await client.SendAsync(Api(new HttpMethod(method), path));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Null(_upstream.LastRequestPath);
    }

    [Fact]
    public async Task Api_me_with_valid_token_reaches_auth_upstream()
    {
        // /api/me routes to Auth (4.3b) and is protected: a valid token gets
        // it through, no token gets 401.
        using var auth = new StubUpstream("auth");
        using var factory = CreateFactory(_upstream.Url, settings: [("Upstream:Auth", auth.Url)]);
        var client = factory.CreateClient();

        var request = new HttpRequestMessage(HttpMethod.Get, "/api/me");
        request.UseValidCookie();
        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("/api/me", auth.LastRequestPath);
        Assert.Null(_upstream.LastRequestPath);
    }

    [Fact]
    public async Task Client_supplied_user_headers_are_stripped_before_the_upstream()
    {
        // Trusted-identity headers from the client are dropped on /api/**:
        // the upstream identity comes only from the (validated) token.
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();

        var request = new HttpRequestMessage(HttpMethod.Get, "/api/models");
        request.UseValidCookie();
        request.Headers.TryAddWithoutValidation("X-User-Id", "attacker-guid");
        request.Headers.TryAddWithoutValidation("X-User-Name", "attacker");
        request.Headers.TryAddWithoutValidation("X-Forwarded-User", "attacker");
        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("/api/models", _upstream.LastRequestPath);
        Assert.False(_upstream.LastRequestHeaders!.AllKeys.Contains("X-User-Id"));
        Assert.False(_upstream.LastRequestHeaders.AllKeys.Contains("X-User-Name"));
        Assert.False(_upstream.LastRequestHeaders.AllKeys.Contains("X-Forwarded-User"));
    }

    [Fact]
    public async Task User_headers_are_stripped_on_public_api_paths_too()
    {
        using var auth = new StubUpstream("auth");
        using var factory = CreateFactory(_upstream.Url, settings: [("Upstream:Auth", auth.Url)]);
        var client = factory.CreateClient();

        var request = new HttpRequestMessage(HttpMethod.Post, "/api/auth/refresh");
        request.Headers.Add("Origin", "http://localhost:8080");
        request.Headers.TryAddWithoutValidation("X-User-Id", "attacker-guid");
        request.Content = new StringContent("{}", Encoding.UTF8, "application/json");
        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.False(auth.LastRequestHeaders!.AllKeys.Contains("X-User-Id"));
    }

    [Fact]
    public async Task Origin_check_runs_before_authentication()
    {
        // Middleware order: correlation -> rate limit -> origin -> authn. A
        // state-changing /api request with a foreign Origin is a 403 even
        // with a valid token — the origin check wins, the upstream is not
        // called, and the status is 403, not 401.
        using var factory = CreateFactory(
            _upstream.Url, settings: new (string Key, string Value)[] { ("PublicOrigin", "http://allowed.example") });
        var client = factory.CreateClient();

        var request = new HttpRequestMessage(HttpMethod.Post, "/api/models");
        request.UseValidCookie();
        request.Headers.Add("Origin", "http://evil.example");
        request.Content = new StringContent("{}", Encoding.UTF8, "application/json");
        using var response = await client.SendAsync(request);

        Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
        Assert.Null(_upstream.LastRequestPath);
    }

    [Fact]
    public async Task Www_authenticate_is_bare_bearer_without_extra_details()
    {
        // The WWW-Authenticate must not leak information (no realm, no
        // error details): exactly "Bearer".
        using var factory = CreateFactory(_upstream.Url);
        var client = factory.CreateClient();

        using var response = await client.SendAsync(new HttpRequestMessage(HttpMethod.Get, "/api/models"));

        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        var values = response.Headers.GetValues("WWW-Authenticate").ToArray();
        Assert.Single(values);
        Assert.Equal("Bearer", values[0]);
    }

    public void Dispose() => _upstream.Dispose();

    private static string MakeHs256()
    {
        // HS256 needs a key of at least 256 bits (32 bytes).
        var key = new SymmetricSecurityKey(Encoding.UTF8.GetBytes("attacker-hmac-secret-0123456789ab"));
        var handler = new System.IdentityModel.Tokens.Jwt.JwtSecurityTokenHandler();
        var descriptor = new SecurityTokenDescriptor
        {
            Subject = new ClaimsIdentity(new[] { new Claim("sub", TestAuth.Sub) }),
            SigningCredentials = new SigningCredentials(key, SecurityAlgorithms.HmacSha256),
            Issuer = TestTokens.DefaultIssuer,
            Audience = TestTokens.DefaultAudience,
            IssuedAt = DateTime.UtcNow.AddMinutes(-1),
            Expires = DateTime.UtcNow.AddMinutes(5),
        };

        var token = handler.CreateJwtSecurityToken(descriptor)!;
        token.Header["kid"] = TestAuth.Kid;
        return handler.WriteToken(token);
    }

    private static string MakeAlgNone()
    {
        var handler = new System.IdentityModel.Tokens.Jwt.JwtSecurityTokenHandler();
        var descriptor = new SecurityTokenDescriptor
        {
            Subject = new ClaimsIdentity(new[] { new Claim("sub", TestAuth.Sub) }),
            // null credentials => an unsigned (alg=none) token.
            SigningCredentials = null,
            Issuer = TestTokens.DefaultIssuer,
            Audience = TestTokens.DefaultAudience,
            IssuedAt = DateTime.UtcNow.AddMinutes(-1),
            Expires = DateTime.UtcNow.AddMinutes(5),
        };

        var token = handler.CreateJwtSecurityToken(descriptor)!;
        token.Header["kid"] = TestAuth.Kid;
        return handler.WriteToken(token);
    }
}
