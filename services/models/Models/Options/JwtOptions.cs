namespace ThreePaint.Models.Options;

/// <summary>
/// JWT lifetime-validation options for the Models service.
///
/// Step 4.3c.1 (ADR 0018 §15): after the HS256 scheme removal the only
/// remaining value is the clock skew applied to the Auth RS256 tokens. The
/// issuing-side key/issuer/audience expired with the removed auth endpoints
/// — the Auth service owns its identity now (AUTH_JWT_ISSUER /
/// AUTH_JWT_AUDIENCE), the Models service validates it via JWKS (AuthJwksOptions).
/// </summary>
public sealed class JwtOptions
{
    public const string SectionName = "Jwt";

    /// <summary>Clock skew (seconds) for the JWT lifetime validation. Default 30.</summary>
    public int ClockSkewSeconds { get; set; } = 30;
}
