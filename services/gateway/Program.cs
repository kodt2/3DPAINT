using System.Net.Http;
using System.Text.Json;
using Gateway.Health;
using Gateway.Middleware;
using Gateway.Options;
using Gateway.Security;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Diagnostics.HealthChecks;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.IdentityModel.Tokens;
using Serilog;
using Yarp.ReverseProxy.Configuration;
using Yarp.ReverseProxy.Forwarder;

var builder = WebApplication.CreateBuilder(args);

var upstreamAddress = builder.Configuration["Upstream:Models"]
    ?? throw new InvalidOperationException("Upstream:Models is not configured.");
var frontendAddress = builder.Configuration["Upstream:Frontend"]
    ?? throw new InvalidOperationException("Upstream:Frontend is not configured.");
// The Auth Service (step 4.3b): /api/auth/** and /api/me are routed to it.
var authAddress = builder.Configuration["Upstream:Auth"]
    ?? throw new InvalidOperationException("Upstream:Auth is not configured.");
// Body-level limit for /api/** (1 MiB, step 5.5, ADR 0021 §11): since the
// upload went direct browser-to-S3 (ADR 0021) the API requests are small JSON;
// the file size limit (MAX_UPLOAD_BYTES) is an app-level check in the Models
// service and no longer a body limit. Same constant in Models (UploadOptions
// .ApiBodyLimitBytes).
const long apiBodyLimitBytes = 1L * 1024L * 1024L;
// How much of an oversized body the gateway is willing to read and discard
// before answering 413 (ApiBodyLimitMiddleware). The Kestrel request-body
// limit is set to this cap, NOT to the 1 MiB guard: the guard is enforced by
// the middleware, while Kestrel's job is to let the middleware drain the
// body so the connection survives the 413 (an edge proxy like Caddy turns a
// mid-body connection abort into 502 and poisons keep-alive pools).
const long apiBodyDrainCapBytes = 8L * 1024L * 1024L;

// Shared request transforms for proxied routes.
static List<IReadOnlyDictionary<string, string>> StandardTransforms()
{
    // Keep the original host for URL generation and form/origin checks;
    // add X-Forwarded-For/Host/Proto so the upstream sees the client chain.
    return new List<IReadOnlyDictionary<string, string>>
    {
        new Dictionary<string, string> { ["RequestHeaderOriginalHost"] = "true" },
        new Dictionary<string, string> { ["X-Forwarded"] = "Set" },
    };
}

// The SPA is served under /spa/**; nginx inside the frontend container expects
// paths without the prefix (SPA fallback to index.html).
static List<IReadOnlyDictionary<string, string>> SpaTransforms()
{
    var transforms = StandardTransforms();
    transforms.Add(new Dictionary<string, string> { ["PathRemovePrefix"] = "/spa" });
    return transforms;
}

Log.Logger = new LoggerConfiguration()
    .Enrich.FromLogContext()
    .WriteTo.Console(
        outputTemplate:
            "{Timestamp:yyyy-MM-dd HH:mm:ss.fff zzz} [{Level:u3}] {Message:lj} {Properties:j}{NewLine}{Exception}")
    .CreateLogger();
builder.Host.UseSerilog();

// Kestrel body cap = the drain budget (the 1 MiB API guard itself is
// enforced by ApiBodyLimitMiddleware, which reads the oversized body away
// before answering 413 so the connection stays healthy for edge proxies).
builder.WebHost.ConfigureKestrel(options =>
{
    options.Limits.MaxRequestBodySize = apiBodyDrainCapBytes;
    // Never abort a slow but active upload: 10 bytes per second is enough for liveness.
    options.Limits.MinRequestBodyDataRate = new MinDataRate(10, TimeSpan.FromSeconds(5));
});

builder.Services.AddSingleton<UpstreamHealthCheck>(sp =>
    new UpstreamHealthCheck(
        sp.GetRequiredService<IHttpClientFactory>().CreateClient(UpstreamHealthCheck.ClientName),
        upstreamAddress));
builder.Services
    .AddHttpClient(UpstreamHealthCheck.ClientName)
    .ConfigureHttpClient(client => client.Timeout = TimeSpan.FromSeconds(2));
// Auth JWKS readiness (step 6.0): not ready until the Auth JWKS document has
// been observed at least once; the result is latched (see JwksReadyState).
// The probe never feeds token validation — JwksKeyProvider stays the one
// validation path (TD-39 single-flight preserved).
builder.Services.AddSingleton<JwksReadyState>();
builder.Services.AddSingleton<JwksReadyHealthCheck>(sp =>
    new JwksReadyHealthCheck(
        sp.GetRequiredService<IHttpClientFactory>().CreateClient(JwksReadyHealthCheck.ClientName),
        ReadAuthJwksOptions(sp.GetRequiredService<IConfiguration>()).Url,
        sp.GetRequiredService<JwksReadyState>()));
builder.Services
    .AddHttpClient(JwksReadyHealthCheck.ClientName)
    .ConfigureHttpClient(client => client.Timeout = TimeSpan.FromSeconds(2));
builder.Services.AddHealthChecks()
    .AddCheck<UpstreamHealthCheck>(UpstreamHealthCheck.Name, tags: new[] { UpstreamHealthCheck.Tag })
    .AddCheck<JwksReadyHealthCheck>(JwksReadyHealthCheck.Name, tags: new[] { JwksReadyHealthCheck.Tag });

// Route scheme (ADR 0011, updated in steps 3d.2 and 4.3b). Only explicit
// routes exist (no catch-all): the Razor UI was removed from the Models
// service (the former monolith), so unknown paths are no longer proxied to it.
// The gateway returns 404 for
// anything that is not /api/**, /spa/** or /assets/** (MapFallback below).
// Old Razor page routes (/Home/**, /Account/**) are 302-redirected to /spa/
// by LegacyRazorRedirectMiddleware before routing.
//   1. /api/auth/** -> auth (Auth Service, step 4.3b)
//   2. /api/me      -> auth (Auth Service, step 4.3b)
//   3. /api/**      -> models (Models service: JSON API)
//   4. /assets/**   -> frontend (hashed build assets, immutable caching)
//   5. /spa/**      -> frontend (SPA pages, prefix stripped)
// The Models service no longer implements /api/auth/* or /api/me (the legacy
// AuthApiController was removed in step 4.3c); these routes are served by the
// Auth service only.
var apiAuthRoute = new RouteConfig
{
    RouteId = "api-auth-to-auth",
    ClusterId = "auth",
    Order = 0,
    Match = new RouteMatch { Path = "/api/auth/{**catch-all}" },
    Transforms = StandardTransforms(),
};
var apiMeRoute = new RouteConfig
{
    RouteId = "api-me-to-auth",
    ClusterId = "auth",
    Order = 0,
    Match = new RouteMatch { Path = "/api/me" },
    Transforms = StandardTransforms(),
};
var apiRoute = new RouteConfig
{
    RouteId = "api-to-models",
    ClusterId = "models",
    Order = 1,
    MaxRequestBodySize = apiBodyLimitBytes,
    Match = new RouteMatch { Path = "/api/{**catch-all}" },
    Transforms = StandardTransforms(),
};
var assetsRoute = new RouteConfig
{
    RouteId = "assets-to-frontend",
    ClusterId = "frontend",
    Order = 2,
    Match = new RouteMatch { Path = "/assets/{**catch-all}" },
    Transforms = StandardTransforms(),
};
var spaRoute = new RouteConfig
{
    RouteId = "spa-to-frontend",
    ClusterId = "frontend",
    Order = 3,
    Match = new RouteMatch { Path = "/spa/{**catch-all}" },
    Transforms = SpaTransforms(),
};
var modelsCluster = new ClusterConfig
{
    ClusterId = "models",
    // Long uploads must not be aborted by the 100 s default activity timeout.
    // The Models service listens on plain HTTP/1.1, so pin the protocol
    // instead of the YARP default (HTTP/2 prior knowledge over h2c).
    HttpRequest = new ForwarderRequestConfig
    {
        ActivityTimeout = TimeSpan.FromMinutes(10),
        Version = new Version(1, 1),
        VersionPolicy = HttpVersionPolicy.RequestVersionOrLower,
    },
    Destinations = new Dictionary<string, DestinationConfig>
    {
        ["primary"] = new DestinationConfig { Address = upstreamAddress },
    },
};
var authCluster = new ClusterConfig
{
    ClusterId = "auth",
    // The Auth Service listens on plain HTTP/1.1 (Kestrel default), same as
    // the Models service.
    HttpRequest = new ForwarderRequestConfig
    {
        Version = new Version(1, 1),
        VersionPolicy = HttpVersionPolicy.RequestVersionOrLower,
    },
    Destinations = new Dictionary<string, DestinationConfig>
    {
        ["primary"] = new DestinationConfig { Address = authAddress },
    },
};
var frontendCluster = new ClusterConfig
{
    ClusterId = "frontend",
    // nginx inside the frontend container speaks plain HTTP/1.1.
    HttpRequest = new ForwarderRequestConfig
    {
        Version = new Version(1, 1),
        VersionPolicy = HttpVersionPolicy.RequestVersionOrLower,
    },
    Destinations = new Dictionary<string, DestinationConfig>
    {
        ["primary"] = new DestinationConfig { Address = frontendAddress },
    },
};
builder.Services.AddReverseProxy().LoadFromMemory(
    new[] { apiAuthRoute, apiMeRoute, apiRoute, assetsRoute, spaRoute },
    new[] { modelsCluster, authCluster, frontendCluster });

// Per-client key for the auth rate limit (ADR 0011). By default no proxy is
// trusted: the client key is the socket peer and X-Forwarded-For is ignored.
// Set KNOWN_PROXIES / KNOWN_NETWORKS when the gateway sits behind a TLS proxy.
builder.Services.AddSingleton<IClientKeyResolver>(TrustedProxyClientKeyResolver.FromConfiguration(builder.Configuration));

// In-memory sliding window for the auth rate limit (ADR 0011). Reset on restart
// is acceptable: it damps brute force, it is not an accounting ledger.
var rateLimitWindowSeconds = AuthRateLimitMiddleware.ReadPositiveInt(
    builder.Configuration,
    AuthRateLimitMiddleware.WindowSecondsSetting,
    AuthRateLimitMiddleware.WindowSecondsEnv,
    AuthRateLimitMiddleware.DefaultWindowSeconds);
builder.Services.AddSingleton(new SlidingWindowCounter(TimeSpan.FromSeconds(rateLimitWindowSeconds)));

// JWT validation on the edge (step 5.4, ADR 0011 §7, closes TD-31):
// the Auth service's RS256 tokens are validated against the Auth JWKS with
// the same parameters as the Models service (issuer, audience, clock skew),
// so the Gateway and the services agree on what a valid token is. The
// services keep validating the token themselves (defense in depth — the
// internal network is not the only route to them); the Gateway is the first
// line: a request without a valid token never reaches an upstream.
//
// The JwtBearer configure action runs lazily (first options resolution = the
// first AuthenticateAsync in ProtectedApiMiddleware, after Build), so the
// JwksKeyProvider is captured through this local and assigned right after
// the app is built — the same pattern as the Models service.
const string JwtCookieName = "jwt"; // set by the Auth service through the Gateway
JwksKeyProvider? jwksProvider = null;
JwksKeyProvider RequireJwksProvider() => jwksProvider
    ?? throw new InvalidOperationException("JwksKeyProvider is not initialized yet.");
var configuration = builder.Configuration;

builder.Services.AddAuthentication(options =>
{
    options.DefaultAuthenticateScheme = JwtBearerDefaults.AuthenticationScheme;
    options.DefaultChallengeScheme = JwtBearerDefaults.AuthenticationScheme;
})
.AddJwtBearer(options =>
{
    var jwt = ReadJwtOptions(configuration);
    var authJwks = ReadAuthJwksOptions(configuration);

    options.RequireHttpsMetadata = false;
    options.Events = new JwtBearerEvents
    {
        OnMessageReceived = async context =>
        {
            // The cookie wins over Authorization: Bearer — the same
            // precedence as the Models service, so a mismatch between the
            // two sources cannot produce different outcomes at the edge
            // and at the service. The Bearer fallback is read here (not
            // left to the framework's post-event default) because the JWKS
            // prefetch below needs the token before validation starts.
            if (context.Request.Cookies.TryGetValue(JwtCookieName, out var cookieToken)
                && !string.IsNullOrWhiteSpace(cookieToken))
            {
                context.Token = cookieToken;
            }
            else if (string.IsNullOrWhiteSpace(context.Token))
            {
                var authorization = context.Request.Headers.Authorization.ToString();
                if (authorization.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase))
                {
                    context.Token = authorization["Bearer ".Length..].Trim();
                }
            }

            if (string.IsNullOrWhiteSpace(context.Token))
            {
                return;
            }

            if (!JwtTokenHeader.TryParse(context.Token, out _, out var kid))
            {
                context.Fail("Malformed JWT header.");
                return;
            }

            if (string.IsNullOrWhiteSpace(kid))
            {
                // Only Auth RS256 tokens are accepted (ADR 0018 §15): a
                // token without a kid cannot be matched against a JWKS key.
                context.Fail("Access token without a kid (only Auth RS256 tokens are accepted).");
                return;
            }

            var jwks = RequireJwksProvider();
            var result = await jwks.EnsureLoadedAsync(kid!, context.HttpContext.RequestAborted);
            if (result is not JwksLoadResult.Found)
            {
                // 401, never 500: an unavailable JWKS (Auth down) or an
                // unknown kid fails the request without leaking internals.
                context.Fail($"Signing key '{kid}' is not available (JWKS: {result}).");
            }
        },
        // A Gateway 401 must be indistinguishable from a service 401 (the
        // SPA refreshes /api/auth/refresh on any 401 and does not parse the
        // body): the same application/problem+json shape as the Auth
        // service's ProblemDetails (title "Unauthorized", detail
        // "Not authenticated"), and a bare WWW-Authenticate without
        // realm/error parameters to disclose.
        OnChallenge = async context =>
        {
            context.Response.Clear();
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            context.Response.ContentType = "application/problem+json; charset=utf-8";
            context.Response.Headers.WWWAuthenticate = "Bearer";
            var problem = new
            {
                type = "https://httpwg.org/specs/rfc7807#about-blank",
                title = "Unauthorized",
                status = StatusCodes.Status401Unauthorized,
                detail = "Not authenticated",
            };
            await context.Response.WriteAsync(
                JsonSerializer.Serialize(problem, new JsonSerializerOptions(JsonSerializerDefaults.Web)));
            context.HandleResponse();
        },
    };
    options.TokenValidationParameters = new TokenValidationParameters
    {
        ValidateIssuer = true,
        ValidIssuer = authJwks.Issuer,
        ValidateAudience = true,
        ValidAudience = authJwks.Audience,
        ValidateLifetime = true,
        ValidateIssuerSigningKey = true,
        ClockSkew = TimeSpan.FromSeconds(jwt.ClockSkewSeconds),
        // RS256 only: alg=none is rejected (no key can be resolved), and an
        // HS256 "substitution" that reuses the RSA public key as the HMAC
        // secret cannot validate against an RSA key.
        ValidAlgorithms = new List<string> { SecurityAlgorithms.RsaSha256 },
        IssuerSigningKeyResolver = (token, securityToken, kid, parameters) =>
        {
            var jwks = RequireJwksProvider();
            return kid is not null
                && jwks.Resolve(kid) is SecurityKey key
                    ? new List<SecurityKey> { key }
                    : new List<SecurityKey>();
        },
    };
});

var app = builder.Build();

// Fail-fast option validation and the lazy JWKS provider (same pattern as
// the Models service). The tests override the options in memory before
// Build, so validating here catches misconfiguration for real runs.
ReadJwtOptions(configuration);
ReadAuthJwksOptions(configuration);
jwksProvider = new JwksKeyProvider(
    ReadAuthJwksOptions(configuration),
    app.Services.GetRequiredService<ILogger<JwksKeyProvider>>());

app.UseMiddleware<CorrelationIdMiddleware>();

app.UseSerilogRequestLogging();

// Auth rate limit (ADR 0011): before everything else that touches the Models
// and before the origin check — a flood of bad-origin requests is still a flood.
app.UseMiddleware<AuthRateLimitMiddleware>();

// In dev the gateway is the edge; trust forwarded headers from the browser/proxy chain.
app.UseForwardedHeaders();

// CSRF protection for state-changing /api/** requests: the Origin (or Referer)
// must match the gateway's public origin (PUBLIC_ORIGIN, ADR 0011). Must run
// before the reverse proxy so rejected requests never reach the Models service.
app.UseMiddleware<OriginCheckMiddleware>();

// API body guard (step 5.5, ADR 0021 §11): reject /api/** bodies over the
// 1 MiB limit by Content-Length before any proxying. Kestrel's MaxRequestBodySize
// answers 413 mid-body, which an edge proxy in front of the gateway (Caddy)
// turns into a 502; the pre-check hands the edge a complete 413 instead.
app.UseMiddleware<ApiBodyLimitMiddleware>(apiBodyLimitBytes, apiBodyDrainCapBytes);

// JWT authn for protected /api/** routes (step 5.4): after the origin check
// (a bad Origin is a 403 even without a token) and before any proxying.
// No UseAuthentication() in the pipeline: the middleware authenticates
// explicitly, so /spa/**, /assets/** and the health endpoints never pay for
// a token validation.
app.UseMiddleware<ProtectedApiMiddleware>();

// Site root -> SPA (3d.1): a relative 302 to /spa/ (no absolute URL, ADR 0016).
// Registered before any Map* (health, reverse proxy) so it runs before routing;
// a relative Location keeps the origin and any non-standard port (https/Caddy).
app.UseMiddleware<RootRedirectMiddleware>();

// Old Razor page routes (/Home/**, /Account/**) -> SPA (3d.2): the Razor UI
// was removed from the Models service, so these page paths no longer exist. A
// relative 302 to /spa/ for safe methods (GET/HEAD); other methods fall
// through to the 404 (no catch-all). Registered next to
// RootRedirectMiddleware, before routing.
app.UseMiddleware<LegacyRazorRedirectMiddleware>();

// Liveness must not depend on the upstream: run no checks, always healthy while the process is up.
app.MapHealthChecks("/health/live", new HealthCheckOptions { Predicate = _ => false });
app.MapHealthChecks(
    "/health/ready",
    new HealthCheckOptions
    {
        // Ready = the API upstream answers 200 AND the Auth JWKS has been
        // observed at least once (latched afterwards, step 6.0).
        Predicate = registration =>
            registration.Tags.Contains(UpstreamHealthCheck.Tag)
            || registration.Tags.Contains(JwksReadyHealthCheck.Tag),
    });

app.MapReverseProxy();

// Unknown paths -> 404 from the gateway (3d.2). The Models service catch-all
// was removed with the Razor UI, and there is deliberately no catch-all to the
// frontend either: only /api/**, /spa/** and /assets/** are proxied. The
// relative 302s for "/" and the old Razor routes are handled by the redirect
// middlewares above, before routing.
app.MapFallback(async context =>
{
    context.Response.StatusCode = StatusCodes.Status404NotFound;
    await context.Response.WriteAsJsonAsync(new
    {
        type = "https://httpwg.org/specs/rfc9457.html#section.problem",
        title = "Not Found",
        status = 404,
    });
});

await app.RunAsync();

return 0;

/// <summary>
/// Reads the JWT lifetime-validation options (only the clock skew — the
/// issuing-side key/issuer/audience are owned by the Auth service). Called
/// by the JwtBearer configure action and the post-build startup validation.
/// </summary>
static JwtOptions ReadJwtOptions(IConfiguration configuration)
{
    var jwt = configuration.GetSection(JwtOptions.SectionName).Get<JwtOptions>()
        ?? new JwtOptions();
    if (jwt.ClockSkewSeconds < 0)
    {
        throw new InvalidOperationException("Jwt:ClockSkewSeconds must be >= 0.");
    }

    return jwt;
}

/// <summary>
/// Reads the Auth JWKS options (step 5.4): the JWKS URL is an internal
/// app-network address, so RequireHttps stays false for it; issuer and
/// audience come from the shared AUTH_JWT_ISSUER / AUTH_JWT_AUDIENCE values
/// (same as the Models service, ADR 0018 §15).
/// </summary>
static AuthJwksOptions ReadAuthJwksOptions(IConfiguration configuration)
{
    var authJwks = configuration.GetSection(AuthJwksOptions.SectionName).Get<AuthJwksOptions>()
        ?? new AuthJwksOptions();
    if (string.IsNullOrWhiteSpace(authJwks.Url))
    {
        throw new InvalidOperationException("AuthJwks:Url is not configured.");
    }
    if (authJwks.RequireHttps
        && !authJwks.Url.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
    {
        throw new InvalidOperationException("AuthJwks:RequireHttps is true but AuthJwks:Url is not https.");
    }
    if (string.IsNullOrWhiteSpace(authJwks.Issuer) || string.IsNullOrWhiteSpace(authJwks.Audience))
    {
        throw new InvalidOperationException("AuthJwks issuer and audience are not configured.");
    }
    if (authJwks.RefreshThrottleSeconds < 0)
    {
        throw new InvalidOperationException("AuthJwks:RefreshThrottleSeconds must be >= 0.");
    }

    return authJwks;
}

public partial class Program;
