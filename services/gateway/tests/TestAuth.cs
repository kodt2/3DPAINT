using System.Net.Http.Headers;
using Microsoft.AspNetCore.Hosting;
using Microsoft.IdentityModel.Tokens;

namespace Gateway.Tests;

/// <summary>
/// Shared test authentication (step 5.4): one RSA signing key, one JWKS test
/// server for the whole test assembly, and the valid token for it. Every test
/// factory points <c>AuthJwks:Url</c> at <see cref="JwksUrl"/> (through
/// <see cref="UseTestJwks"/>), so any factory can validate a valid token;
/// tests that need their own JWKS behaviour (throttle hit counts, a dead
/// endpoint) override the URL through the factory settings.
///
/// The static server outlives individual tests and is never disposed: it is
/// loopback-only and the test process exits right after the suite.
/// </summary>
public static class TestAuth
{
    /// <summary>The <c>kid</c> of the shared test key (and of the valid token).</summary>
    public const string Kid = "gateway-test-key";

    /// <summary>The <c>sub</c> of the valid token (lower-case GUID, ADR 0018).</summary>
    public const string Sub = "11111111-1111-1111-1111-111111111111";

    private static readonly Lazy<RsaSecurityKey> _key = new(TestTokens.NewRsaKey);
    private static readonly Lazy<JwksTestServer> _server = new(
        () => JwksTestServer.Start(JwksTestServer.BuildJwks(_key.Value, Kid)));

    /// <summary>The shared signing key (publish in the JWKS test server).</summary>
    public static RsaSecurityKey Key => _key.Value;

    /// <summary>A second key: signs tokens the Gateway must reject (wrong signature).</summary>
    public static RsaSecurityKey OtherKey { get; } = TestTokens.NewRsaKey();

    /// <summary>The JWKS URL of the shared key — set as <c>AuthJwks:Url</c>.</summary>
    public static string JwksUrl => _server.Value.Url;

    /// <summary>
    /// The valid access token. Minted ONCE (a property would mint a new token
    /// — with a new iat/exp — on every read, so a test that sends the token
    /// and then asserts the upstream saw "the same" token compared two
    /// different tokens and flaked whenever a second boundary was crossed).
    /// </summary>
    public static string ValidToken { get; } = TestTokens.MakeRs256(Key, Kid, Sub, "gateway-test");

    /// <summary>Sends the valid token as the Auth service's <c>jwt</c> cookie.</summary>
    public static HttpRequestMessage UseValidCookie(this HttpRequestMessage request)
    {
        request.Headers.Add("Cookie", $"jwt={ValidToken}");
        return request;
    }

    /// <summary>Sends the token as <c>Authorization: Bearer</c>.</summary>
    public static HttpRequestMessage UseBearer(this HttpRequestMessage request, string token)
    {
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", token);
        return request;
    }

    /// <summary>
    /// Points a test factory at the shared JWKS test server with the Auth
    /// defaults (issuer/audience/clock skew). Tests that need a different
    /// JWKS endpoint override <c>AuthJwks:Url</c> after this call.
    /// </summary>
    public static IWebHostBuilder UseTestJwks(this IWebHostBuilder builder)
    {
        builder.UseSetting("AuthJwks:Url", JwksUrl);
        builder.UseSetting("AuthJwks:Issuer", TestTokens.DefaultIssuer);
        builder.UseSetting("AuthJwks:Audience", TestTokens.DefaultAudience);
        builder.UseSetting("AuthJwks:RequireHttps", "false");
        builder.UseSetting("AuthJwks:RefreshThrottleSeconds", "30");
        builder.UseSetting("Jwt:ClockSkewSeconds", "30");
        return builder;
    }
}
