using Microsoft.AspNetCore.Authentication;
using Microsoft.AspNetCore.Authentication.JwtBearer;

namespace Gateway.Middleware;

/// <summary>
/// JWT authentication for the protected /api/** routes (step 5.4, ADR 0011 §7,
/// closes TD-31).
///
/// The Gateway validates the access token (the Auth service's RS256 JWT from
/// the <c>jwt</c> cookie or <c>Authorization: Bearer</c>) against the Auth
/// JWKS BEFORE proxying: a request without a valid token never reaches the
/// Models or Auth service. The services keep validating the token themselves
/// (defense in depth — the Gateway is not the only entry to them in the
/// internal network), and they derive the owner only from the validated
/// <c>sub</c> claim, so the Gateway adds no "trusted user" headers of its
/// own and never rewrites the token.
///
/// Public-route policy is an explicit ALLOWLIST, default-protected: only the
/// paths in <see cref="PublicApiPaths"/> pass without a token. Everything
/// else under /api/** requires a valid token. Non-/api paths (SPA, assets,
/// health, the root and old Razor redirects) never reach this check.
///
/// Client-supplied "trusted user" headers (<c>X-User-*</c>,
/// <c>X-Forwarded-User</c>) are dropped on every /api/** request — public or
/// protected — because a client-chosen user identity has no meaning behind
/// this gateway and could be spoofed if forwarded.
///
/// Pipeline order (ADR 0011 §7): correlation → rate limit → origin →
/// <b>authn (this middleware)</b> → redirects → routing. A bad Origin is a
/// 403 (origin) even without a token; a missing token is a 401 (this
/// middleware) only after the origin check passed.
/// </summary>
public sealed class ProtectedApiMiddleware
{
    private const string ApiPrefix = "/api";

    /// <summary>
    /// /api/** routes that do NOT require a token. Anything under /api/**
    /// missing from this list is protected (401 without a valid token).
    /// Keep in sync with the Auth service's public endpoints: the SPA
    /// registers, logs in, refreshes and logs out here without a session,
    /// and reads the upload configuration and health from Models.
    /// </summary>
    internal static readonly IReadOnlyList<string> PublicApiPaths =
    [
        "/api/auth/login",
        "/api/auth/register",
        "/api/auth/refresh",
        "/api/auth/logout",
        "/api/config",
        "/api/health",
    ];

    /// <summary>
    /// Header prefixes dropped from every /api/** request: the services
    /// resolve the owner from the validated token only, so a client-sent
    /// user identity is at best noise and at worst a spoofing vector.
    /// </summary>
    private static readonly string[] StrippedHeaderPrefixes = ["X-User-"];

    /// <summary>Exact header names dropped (no prefix rule for these).</summary>
    private static readonly string[] StrippedHeaderNames = ["X-Forwarded-User"];

    private readonly RequestDelegate _next;

    public ProtectedApiMiddleware(RequestDelegate next)
    {
        _next = next;
    }

    public async Task InvokeAsync(HttpContext context)
    {
        if (!context.Request.Path.StartsWithSegments(ApiPrefix))
        {
            await _next(context);
            return;
        }

        StripTrustedHeaders(context.Request);

        if (!IsPublicPath(context.Request.Path.Value))
        {
            var result = await context.AuthenticateAsync(JwtBearerDefaults.AuthenticationScheme);
            if (!result.Succeeded || result.Principal?.Identity?.IsAuthenticated != true)
            {
                // JwtBearer's OnChallenge writes the 401 (application/
                // problem+json, same shape as the services' 401).
                await context.ChallengeAsync(JwtBearerDefaults.AuthenticationScheme);
                return;
            }
        }

        await _next(context);
    }

    /// <summary>
    /// Case-insensitive exact match against the public allowlist (attribute
    /// routing is case-insensitive, so /api/CONFIG would reach the same
    /// Models endpoint as /api/config — the allowlist must not split them).
    /// </summary>
    internal static bool IsPublicPath(string? path)
        => path is not null
           && PublicApiPaths.Contains(path, StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// Removes every client-supplied trusted-user header. Returns the removed
    /// header names (tests assert on them without sniffing the upstream).
    /// </summary>
    internal static IReadOnlyList<string> StripTrustedHeaders(HttpRequest request)
    {
        var removed = new List<string>();
        foreach (var header in request.Headers)
        {
            if (IsStrippedHeader(header.Key))
            {
                request.Headers.Remove(header.Key);
                removed.Add(header.Key);
            }
        }

        return removed;
    }

    internal static bool IsStrippedHeader(string name)
        => StrippedHeaderNames.Contains(name, StringComparer.OrdinalIgnoreCase)
           || StrippedHeaderPrefixes.Any(prefix => name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase));
}
