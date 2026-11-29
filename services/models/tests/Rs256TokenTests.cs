using Xunit;
using Microsoft.IdentityModel.Tokens;
using System.IdentityModel.Tokens.Jwt;
using System.Net;

namespace ThreePaint.Models.Tests;

/// <summary>
/// Auth RS256 tokens (steps 4.3a / 4.3c.1): the Models service validates
/// tokens issued by the Auth service against its JWKS endpoint (lazy fetch,
/// kid matching) — the RS256/JWKS scheme is the Models service's only JWT
/// scheme since the HS256 removal (ADR 0018 §15). Full validation contract:
/// signature, issuer, audience and expiry. The probes go to the owner-scoped
/// <c>/api/models</c> endpoint: the former monolith /api/me belongs to the
/// Auth service now (gateway route, 4.3b).
/// </summary>
public sealed class Rs256TokenTests : IAsyncLifetime
{
    private const string Kid = "models-test-key-1";

    // The Auth service issues the user id as a canonical lower-case GUID
    // string in the sub claim (step 4.3a.1).
    private const string Sub = "01970000-0000-7000-8000-000000000001";

    private readonly JwksTestServer _jwks;
    private readonly ModelsAppFactory _factory;
    private readonly RsaSecurityKey _key;

    public Rs256TokenTests()
    {
        _key = TestTokens.NewRsaKey();
        _jwks = JwksTestServer.Start(JwksTestServer.BuildJwks(_key, Kid));
        _factory = new ModelsAppFactory(_jwks.Url);
    }

    public async Task InitializeAsync()
    {
        // .NET 8 WebApplicationFactory has no public InitializeAsync: force
        // startup with a probe so configuration errors surface here, not in
        // the middle of a test.
        using var client = _factory.CreateClient();
        await client.GetAsync("/api/health");
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        await _jwks.DisposeAsync();
    }

    [Fact]
    public async Task Rs256_ValidToken_IsAccepted()
    {
        var token = TestTokens.MakeRs256(_key, Kid, sub: Sub, login: "authuser");

        var response = await ApiHelpers.Send(_factory, HttpMethod.Get, "/api/models", jwtToken: token);
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
    }

    [Fact]
    public async Task Rs256_WrongSignature_SameKid_Returns401()
    {
        // The header kid matches the JWKS entry, but the payload is signed
        // with a different key: the key resolved by kid must not verify it.
        var otherKey = TestTokens.NewRsaKey();
        var token = TestTokens.MakeRs256(otherKey, Kid, sub: Sub, login: "authuser");

        var response = await ApiHelpers.Send(_factory, HttpMethod.Get, "/api/models", jwtToken: token);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Rs256_WrongIssuer_Returns401()
    {
        var token = TestTokens.MakeRs256(_key, Kid, sub: Sub, login: "authuser", issuer: "3dpaint.wrong");
        var response = await ApiHelpers.Send(_factory, HttpMethod.Get, "/api/models", jwtToken: token);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Rs256_WrongAudience_Returns401()
    {
        var token = TestTokens.MakeRs256(_key, Kid, sub: Sub, login: "authuser", audience: "3dpaint.wrong");
        var response = await ApiHelpers.Send(_factory, HttpMethod.Get, "/api/models", jwtToken: token);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Rs256_ExpiredToken_Returns401()
    {
        var token = TestTokens.MakeRs256(_key, Kid, sub: Sub, login: "authuser",
            expires: DateTimeOffset.UtcNow.AddMinutes(-5));
        var response = await ApiHelpers.Send(_factory, HttpMethod.Get, "/api/models", jwtToken: token);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    [Fact]
    public async Task Rs256_MissingKid_Returns401()
    {
        // A valid RS256 token without a kid header cannot be matched against
        // any JWKS entry and must be rejected (no key guessing).
        var token = MakeRs256WithoutKid();
        var response = await ApiHelpers.Send(_factory, HttpMethod.Get, "/api/models", jwtToken: token);
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
    }

    private string MakeRs256WithoutKid()
    {
        var handler = new JwtSecurityTokenHandler();
        var now = DateTimeOffset.UtcNow;
        var descriptor = new SecurityTokenDescriptor
        {
            Subject = new System.Security.Claims.ClaimsIdentity(new[]
            {
                new System.Security.Claims.Claim("sub", Sub),
                new System.Security.Claims.Claim("unique_name", "authuser"),
            }),
            SigningCredentials = new SigningCredentials(_key, SecurityAlgorithms.RsaSha256),
            Issuer = ModelsAppFactory.AuthIssuer,
            Audience = ModelsAppFactory.AuthAudience,
            IssuedAt = now.UtcDateTime,
            NotBefore = now.UtcDateTime,
            Expires = now.AddMinutes(5).UtcDateTime,
        };

        return handler.WriteToken(handler.CreateToken(descriptor)!);
    }
}
