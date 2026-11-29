using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Security.Cryptography;
using Microsoft.IdentityModel.Tokens;

namespace Gateway.Tests;

/// <summary>
/// Builds the Auth service test token (step 5.4: the Gateway issues no tokens
/// itself, it only validates the Auth service's RS256 shape): <c>sub</c> (the
/// lower-case GUID user id), <c>unique_name</c> (login), iss/aud/nbf/exp and
/// a <c>kid</c> header — the exact shape of services/auth JwtTokenService.
/// </summary>
public static class TestTokens
{
    /// <summary>The Auth service's default issuer (AUTH_JWT_ISSUER, ADR 0018).</summary>
    public const string DefaultIssuer = "3dpaint.auth";

    /// <summary>The Auth service's default audience (AUTH_JWT_AUDIENCE, ADR 0018).</summary>
    public const string DefaultAudience = "3dpaint";

    public static RsaSecurityKey NewRsaKey()
    {
        // RsaSecurityKey takes ownership of the RSA instance: do NOT dispose
        // the RSA here, or every use of the key throws ObjectDisposedException.
        return new RsaSecurityKey(RSA.Create(2048));
    }

    public static string MakeRs256(
        RsaSecurityKey signingKey,
        string kid,
        string sub,
        string login,
        string issuer = DefaultIssuer,
        string audience = DefaultAudience,
        DateTimeOffset? expires = null,
        DateTimeOffset? notBefore = null,
        DateTimeOffset? issuedAt = null)
    {
        var handler = new JwtSecurityTokenHandler();
        var now = DateTimeOffset.UtcNow;
        var exp = expires ?? now.AddMinutes(5);
        // nbf must stay before exp (IDX12401): an explicitly shortened
        // validity window shifts nbf back as well, a plain valid token
        // gets a nbf one minute in the past.
        var nbf = notBefore ?? (expires.HasValue ? exp.AddMinutes(-5) : now.AddMinutes(-1));
        var descriptor = new SecurityTokenDescriptor
        {
            Subject = new ClaimsIdentity(new[]
            {
                new Claim("sub", sub),
                new Claim("unique_name", login),
            }),
            SigningCredentials = new SigningCredentials(signingKey, SecurityAlgorithms.RsaSha256),
            Issuer = issuer,
            Audience = audience,
            // SITJ 8.x uses UTC DateTime; the public API stays DateTimeOffset.
            IssuedAt = (issuedAt ?? now).UtcDateTime,
            NotBefore = nbf.UtcDateTime,
            Expires = exp.UtcDateTime,
        };

        // SecurityTokenDescriptor has no kid slot in SITJ 8.x: the header
        // field is set on the token explicitly (the Auth service does the
        // same — it assembles the header itself, ADR 0018).
        var token = handler.CreateJwtSecurityToken(descriptor)
            ?? throw new InvalidOperationException("CreateJwtSecurityToken returned null.");
        // JwtHeader is a property bag: the read-only Kid getter reads the
        // "kid" entry, the entry itself is writable.
        token.Header["kid"] = kid;
        return handler.WriteToken(token);
    }
}
