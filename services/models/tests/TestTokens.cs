using System.IdentityModel.Tokens.Jwt;
using System.Security.Claims;
using System.Security.Cryptography;
using Microsoft.IdentityModel.Tokens;

namespace ThreePaint.Models.Tests;

/// <summary>
/// Builds the Auth service test token (step 4.3c.1: the Models service issues no
/// tokens anymore, so the legacy HS256 helper is gone): <c>sub</c> (the
/// lower-case GUID user id), <c>unique_name</c> (login), iss/aud/nbf/exp and
/// a <c>kid</c> header — the exact shape of services/auth JwtTokenService.
/// </summary>
public static class TestTokens
{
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
        string issuer = ModelsAppFactory.AuthIssuer,
        string audience = ModelsAppFactory.AuthAudience,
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
