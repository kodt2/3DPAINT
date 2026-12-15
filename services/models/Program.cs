using ThreePaint.Contracts.Events;
using ThreePaint.Models.Messaging;
using ThreePaint.Models.Options;
using MassTransit;
using ThreePaint.Models.OpenApi;
using ThreePaint.Models.Security;
using ThreePaint.Models.Services;
using ThreePaint.Models.Workers;
using Microsoft.AspNetCore.Authentication.JwtBearer;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.Mvc.ModelBinding;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Extensions;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Microsoft.Extensions.Configuration;
using Microsoft.IdentityModel.Tokens;
using Minio;
using Npgsql;
using System.Text;
using System.Text.Json;

var builder = WebApplication.CreateBuilder(args);

var connectionString = builder.Configuration.GetConnectionString("DefaultConnection");
// Npgsql probes libgssapi_krb5 on connect and logs a warning in slim Linux
// images without Kerberos. Our Postgres runs inside a closed docker network
// with password auth, so disable GSS encryption when not configured.
if (!string.IsNullOrWhiteSpace(connectionString)
    && !connectionString.Contains("Gss Encryption Mode", StringComparison.OrdinalIgnoreCase))
{
    connectionString = connectionString.TrimEnd(';') + ";Gss Encryption Mode=Disable";
}
if (string.IsNullOrWhiteSpace(connectionString))
{
    throw new InvalidOperationException("DefaultConnection is not configured.");
}

// File size limit (ADR 0015, ADR 0021 §11): MAX_UPLOAD_BYTES is an
// APP-LEVEL limit on the file size declared in the presigned create
// (POST /api/models validates sizeBytes against it with a readable 400).
// Since 5.5 the file bytes never cross the service (the browser PUTs them
// straight to S3), so the body-level limit is a fixed 1 MiB guard for the
// small JSON API requests — same value as the Gateway.
var maxUploadBytes = builder.Configuration.GetValue("MaxUploadBytes", UploadOptions.DefaultMaxBytes);
if (maxUploadBytes <= 0)
{
    throw new InvalidOperationException("MaxUploadBytes must be a positive number of bytes.");
}

builder.WebHost.ConfigureKestrel(options =>
{
    options.Limits.MaxRequestBodySize = UploadOptions.ApiBodyLimitBytes;
});

// Accepted upload extensions (step 4.0): a single source of truth shared by
// the server-side validation (FileStorageService) and the public /api/config,
// so the SPA and the server can never disagree about which files are allowed.
var allowedUploadExtensions = ParseAllowedExtensions(builder.Configuration["AllowedUploadExtensions"]);

builder.Services.Configure<UploadOptions>(options =>
{
    options.MaxBytes = maxUploadBytes;
    options.AllowedExtensions = allowedUploadExtensions;
});

builder.Services.AddDbContext<AppDbContext>(options =>
    options.UseNpgsql(connectionString));

// One-shot migration mode: `dotnet ThreePaint.Models.dll migrate` applies the
// migrations and exits (AGENTS.md §5: migrations are a separate command,
// never implicit web startup). It runs in the dedicated models-migrate
// container, which carries only the connection string — so the command is
// handled here, before the JWT/JWKS/Minio validation below that the web
// process needs but a migration does not.
//
// Target (step 4.3c.2b, ADR 0018 §16): MODELS_MIGRATE_TARGET holds a
// migration id (inclusive) or the literal "full"/empty for the whole chain.
// The compose safety pin keeps plain `make up` at the migration BEFORE the
// irreversible Users/Persons drop, so a routine rebuild can never drop those
// tables on its own; the drop is applied only via the explicit full-chain
// command (make migrate-models-full).
if (args.Length > 0 && args[0] == "migrate")
{
    var migrationHost = builder.Build();
    using var scope = migrationHost.Services.CreateScope();
    var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
    var target = Environment.GetEnvironmentVariable("MODELS_MIGRATE_TARGET");
    if (string.IsNullOrWhiteSpace(target) || string.Equals(target, "full", StringComparison.OrdinalIgnoreCase))
    {
        db.Database.Migrate();
        Console.WriteLine("Models database migrated (full chain).");
    }
    else
    {
        // EF Core has no Migrate(target) overload on DatabaseFacade: drive the
        // migrator directly (same pattern as MigrationPreservationTests).
        var migrator = (IMigrator)db.GetService<IMigrator>();
        migrator.Migrate(target);
        Console.WriteLine($"Models database migrated to target '{target}'.");
    }
    // A bare return exits the top-level Main with code 0 before the HTTP
    // pipeline is ever built.
    return;
}

// JWT / JWKS / Minio options are read lazily (see the Read* helpers below):
// the integration test stand (WebApplicationFactory) overrides the
// configuration in memory at host-build time, so values captured eagerly in
// this top-level scope would bypass the overrides. Startup still fails fast:
// the same helpers run as validation right after the build, before any
// request is served.
//
// RS256 tokens from the Auth service (step 4.3a, ADR 0018): JWKS is fetched
// lazily (on the first RS256 token), so a down Auth service does not block
// Models startup or the /api/health probe.
builder.Services.AddSingleton(sp =>
    ReadAuthJwksOptions(sp.GetRequiredService<IConfiguration>()));
builder.Services.AddSingleton<JwksKeyProvider>();
builder.Services.AddScoped<IFileStorageService, FileStorageService>();

// Presigned uploads (step 5.2, ADR 0021): URL expiry, the soft Pending
// quota and the cleanup deadline. The "s3" HttpClient is the one the
// storage service uses for the unsigned-Range GET (GLB header check).
builder.Services.Configure<PresignedUploadOptions>(
    builder.Configuration.GetSection(PresignedUploadOptions.SectionName));

// Paint slice 1 (step 6.5a, ADR 0010): texture limits + the single-tariff
// user-limits seam (ADR 0025 §18.8).
builder.Services.Configure<ThreePaint.Models.Options.TextureOptions>(
    builder.Configuration.GetSection(ThreePaint.Models.Options.TextureOptions.SectionName));
builder.Services.AddSingleton<ThreePaint.Models.IUserLimits, ThreePaint.Models.DefaultUserLimits>();
builder.Services.AddScoped<ITextureService, TextureService>();
builder.Services.AddScoped<IVersionService, VersionService>();
builder.Services.AddHttpClient("s3");
builder.Services.AddScoped<IUploadCompletionService, UploadCompletionService>();
builder.Services.AddScoped<IModelRetryService, ModelRetryService>();

// --- Messaging (step 6.1, ADR 0004 + ADR 0023) ------------------------------
// Messaging is always registered (step 6.3 removed the TEMP
// "finalize without processor" mode): Models publishes ModelUploaded through
// the EF Outbox and consumes ModelProcessed/ModelProcessingFailed. The
// integration-test stand injects its own IModelEventPublisher (a test
// processor) instead of a broker.
{
    builder.Services.AddScoped<IModelEventPublisher, MassTransitModelEventPublisher>();
    builder.Services.AddMassTransit(x =>
    {
        // EF Outbox (ADR 0023 §Outbox): the events Models publishes are stored
        // in its own database in the same transaction as the domain change and
        // delivered afterwards by the outbox dispatcher.
        x.AddEntityFrameworkOutbox<AppDbContext>(outbox =>
        {
            outbox.UsePostgres();
            outbox.UseBusOutbox();
            outbox.QueryDelay = TimeSpan.FromSeconds(1);
        });

        x.AddConsumer<ModelProcessedConsumer>();
        x.AddConsumer<ModelProcessingFailedConsumer>();
        // Step 6.5d-4a (ADR 0027): the temporary drawing unwrap result.
        x.AddConsumer<AtlasReadyConsumer>();
        x.AddConsumer<AtlasFailedConsumer>();

        x.UsingRabbitMq((context, cfg) =>
        {
            // Read lazily on purpose: this is the read that sees the
            // in-memory overrides of the test stand.
            var options = ReadMessagingOptions(builder.Configuration);
            cfg.Host(new Uri(
                $"amqp://{Uri.EscapeDataString(options.User)}:{Uri.EscapeDataString(options.Password)}"
                + $"@{options.Host}:{options.Port}/{Uri.EscapeDataString(options.VirtualHost)}"));

            // The Python queues read RAW JSON (ADR 0004 + ADR 0023): without
            // this MassTransit wraps the message in its envelope
            // (messageId/message/headers) and aio-pika cannot parse it as the
            // contract event. The raw serializer uses System.Text.Json, whose
            // [JsonPropertyName] on contracts/dotnet produces exactly the
            // camelCase names of the schemas.
            cfg.UseRawJsonSerializer();
            cfg.UseRawJsonDeserializer();

            // Names and the exchange type are part of the contract (ADR 0023):
            // topic exchanges named after the event, one queue per service.
            cfg.Message<ModelUploaded>(m => m.SetEntityName(MessagingOptions.UploadedExchange));
            cfg.Message<ModelProcessed>(m => m.SetEntityName(MessagingOptions.ProcessedExchange));
            cfg.Message<ModelProcessingFailed>(m => m.SetEntityName(MessagingOptions.FailedExchange));
            cfg.Publish<ModelUploaded>(p => p.ExchangeType = "topic");
            cfg.Publish<ModelProcessed>(p => p.ExchangeType = "topic");
            cfg.Publish<ModelProcessingFailed>(p => p.ExchangeType = "topic");
            // Paint slice 1 (ADR 0010): the same topic-exchange pattern.
            cfg.Message<TextureUpdated>(m => m.SetEntityName(MessagingOptions.TextureUpdatedExchange));
            cfg.Publish<TextureUpdated>(p => p.ExchangeType = "topic");
            // Step 6.5d-4a (ADR 0027): unwrap request/response events.
            cfg.Message<AtlasRequested>(m => m.SetEntityName(MessagingOptions.AtlasRequestedExchange));
            cfg.Message<AtlasReady>(m => m.SetEntityName(MessagingOptions.AtlasReadyExchange));
            cfg.Message<AtlasFailed>(m => m.SetEntityName(MessagingOptions.AtlasFailedExchange));
            cfg.Publish<AtlasRequested>(p => p.ExchangeType = "topic");
            cfg.Publish<AtlasReady>(p => p.ExchangeType = "topic");
            cfg.Publish<AtlasFailed>(p => p.ExchangeType = "topic");

            cfg.ReceiveEndpoint(MessagingOptions.ModelsQueue, endpoint =>
            {
                // The broker definitions already declared this queue WITH the
                // dead-letter arguments; MassTransit must declare it
                // identically or the broker answers 406 (ADR 0023).
                endpoint.Durable = true;
                endpoint.SetQueueArgument("x-dead-letter-exchange", MessagingOptions.DeadLetterExchange);
                endpoint.SetQueueArgument("x-dead-letter-routing-key", MessagingOptions.ModelsQueue);

                // Instant retries, then the message goes to the error queue
                // (models.inbox_error, MassTransit's convention; the 7-day
                // retention policy covers *_error as well — ADR 0023).
                endpoint.UseMessageRetry(retry => retry.Immediate(MessagingOptions.ImmediateRetryCount));

                endpoint.ConfigureConsumer<ModelProcessedConsumer>(context);
                endpoint.ConfigureConsumer<ModelProcessingFailedConsumer>(context);
                // Step 6.5d-4a (ADR 0027): the unwrap result comes back to the
                // same models.inbox queue.
                endpoint.ConfigureConsumer<AtlasReadyConsumer>(context);
                endpoint.ConfigureConsumer<AtlasFailedConsumer>(context);
            });
        });
    });
}

// The behaviour flags, read on first use (after the host is built), so the
// in-memory configuration of the integration tests wins over the environment.
builder.Services.AddSingleton(sp => ReadMessagingOptions(sp.GetRequiredService<IConfiguration>()));
builder.Services.AddScoped<PendingModelCleanupService>();
builder.Services.AddHostedService<PendingModelCleanupWorker>();
builder.Services.AddScoped<StaleProcessingCleanupService>();
builder.Services.AddHostedService<StaleProcessingCleanupWorker>();
builder.Services.AddScoped<IAtlasService, AtlasService>();
builder.Services.AddScoped<ThreePaint.Models.Workers.TextureRetentionService>();
builder.Services.AddHostedService<ThreePaint.Models.Workers.TextureRetentionWorker>();

builder.Services.Configure<MinioOptions>(builder.Configuration.GetSection(MinioOptions.SectionName));
// Presigned URLs must be reachable from the browser (TD-3): sign them with the
// public S3 endpoint when configured. The env name is top-level on purpose so
// the value stays one plain variable in .env (ADR 0009).
var publicS3Endpoint = builder.Configuration["PUBLIC_S3_ENDPOINT"] ?? string.Empty;
if (!string.IsNullOrWhiteSpace(publicS3Endpoint))
{
    builder.Services.Configure<MinioOptions>(options => options.PublicEndpoint = publicS3Endpoint);
}
builder.Services.AddSingleton<IMinioClient>(sp =>
{
    var minio = ReadMinioOptions(sp.GetRequiredService<IConfiguration>());
    var client = new MinioClient()
        .WithEndpoint(minio.Endpoint)
        .WithCredentials(minio.AccessKey, minio.SecretKey)
        .WithSSL(minio.UseSsl)
        .WithHttpClient(new HttpClient(new HttpClientHandler()) { DefaultRequestVersion = System.Net.HttpVersion.Version11 });

    // Region is optional: not every S3-compatible storage requires it (ADR 0009).
    if (!string.IsNullOrWhiteSpace(minio.Region))
    {
        client = client.WithRegion(minio.Region);
    }

    return client.Build();
});

// API-only MVC: no Razor view engine (step 3d.2 removed the Razor UI).
// All endpoints are attribute-routed [ApiController] under /api/**.
builder.Services.AddControllers();
builder.Services.AddAuthorization();

// OpenAPI for the /api surface only (the SPA client is generated from it;
// see ApiOnlyDocumentFilter). Page routes stay out of the document.
builder.Services.AddEndpointsApiExplorer();
builder.Services.AddSwaggerGen(options =>
{
    options.SwaggerDoc("v1", new Microsoft.OpenApi.Models.OpenApiInfo
    {
        Title = "3DPAINT Models API",
        Version = "v1",
        Description = "JSON API of the Models service (the former monolith, ADR 0019) consumed by the SPA (frontend/).",
    });
    options.DocumentFilter<ApiOnlyDocumentFilter>();
});

// Single JWT scheme (step 4.3c.1, ADR 0018 §15): RS256 tokens from the
// Auth service, validated against its JWKS. The legacy HS256 scheme was
// removed together with the legacy auth endpoints — the Gateway routes
// /api/auth/** and /api/me to the Auth service since 4.3b (ADR 0011 §6.3).
// Nothing is weakened: signature, issuer, audience and lifetime are all
// validated (AuthJwks:Issuer / AuthJwks:Audience).
//
// The JwtBearer configure action runs lazily — on the first options
// resolution (the first authentication request, i.e. after Build()) — so
// the JwksKeyProvider is captured through this local and assigned right
// after the app is built below. The configuration is read inside the
// configure action for the same reason: only from the build on are the
// in-memory overrides of the test stand visible.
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
    // Keys come from our own lazy JwksKeyProvider (no built-in metadata
    // download), so RequireHttpsMetadata is moot; the http-allowance for the
    // internal Auth address is the explicit AuthJwks:RequireHttps config.
    var jwt = ReadJwtOptions(configuration);
    var authJwks = ReadAuthJwksOptions(configuration);

    options.RequireHttpsMetadata = false;
    options.SaveToken = true;
    options.Events = new JwtBearerEvents
    {
        OnMessageReceived = async context =>
        {
            // The cookie wins over Authorization: Bearer — the same
            // precedence as the Gateway (5.4), so the edge and the service
            // cannot disagree about which token a request carries. The
            // Bearer fallback is read here (not left to the framework's
            // post-event default) because the JWKS prefetch below needs the
            // token before validation starts; without it, a Bearer request
            // arriving at a cold JWKS cache (right after a restart) got a
            // false 401 (IDX10500) until some cookie request warmed the
            // cache (TD-36).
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

            // Prefetch the signing key before validation: the JWT key
            // resolver hook is synchronous, so the async (throttled) JWKS
            // fetch happens here. Any miss becomes a clean 401 (Fail),
            // never a 500.
            if (!JwtTokenHeader.TryParse(context.Token, out _, out var kid))
            {
                context.Fail("Malformed JWT header.");
                return;
            }

            // The Models service issues no tokens: every access token is
            // an Auth RS256 one and must carry its key id in the header.
            if (string.IsNullOrWhiteSpace(kid))
            {
                context.Fail("Access token without a kid (only Auth RS256 tokens are accepted).");
                return;
            }

            var jwks = RequireJwksProvider();
            var result = await jwks.EnsureLoadedAsync(kid!, context.HttpContext.RequestAborted);
            if (result is not JwksLoadResult.Found)
            {
                context.Fail($"Signing key '{kid}' is not available (JWKS: {result}).");
            }

        },
        // /api/** must answer 401 with a JSON body (the SPA parses it)
        // instead of the default empty challenge.
        OnChallenge = async context =>
        {
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            context.Response.ContentType = "application/json";
            context.Response.Headers.WWWAuthenticate = "Bearer";
            await context.Response.WriteAsync(
                "{\"code\":\"unauthorized\",\"message\":\"Authentication required\"}");
            context.HandleResponse();
        }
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
        // The owner is read explicitly from "sub" (CurrentOwner): inbound
        // claim mapping is handler-level, not a TokenValidationParameters
        // setting. A test pins the sub-based resolution.
        // The kid arrives from the JWS header (third resolver parameter) —
        // no dependency on the concrete SecurityToken type, which differs
        // between the IdentityModel 7.x (middleware) and 8.x (app) lines.
        IssuerSigningKeyResolver = (token, securityToken, kid, parameters) =>
        {
            var jwks = RequireJwksProvider();
            return kid is not null
                && jwks.Resolve(kid) is SecurityKey key
                    ? new List<SecurityKey> { key }
                    : new List<SecurityKey>();
        }
    };
});

var app = builder.Build();

// Fail-fast validation of the options the web process needs. It runs right
// after the build (not before) on purpose: that is the first moment the
// WebApplicationFactory test stand's in-memory overrides are visible to the
// app configuration. In production this still fails fast — before any
// request is served.
ReadJwtOptions(builder.Configuration);
ReadAuthJwksOptions(builder.Configuration);
ReadMinioOptions(builder.Configuration);

// See RequireJwksProvider above: the JwtBearer options action (and with it
// the JWKS-validated scheme) only runs on the first authentication request,
// so assigning the provider here is always in time.
jwksProvider = app.Services.GetRequiredService<JwksKeyProvider>();

try
{
    await using var testConn = new NpgsqlConnection(connectionString);
    await testConn.OpenAsync();
    Console.WriteLine("EF Test Connection OK");
}
catch (Exception ex)
{
    Console.WriteLine("Ошибка подключения к БД: " + ex.Message);
}

if (!app.Environment.IsDevelopment())
{
    app.UseHsts();
}

app.UseHttpsRedirection();

// OpenAPI document for the SPA client (`npm run gen:api` in frontend/).
// Served only when ASPNETCORE_ENVIRONMENT=Development (local dev stacks set it
// via infra/.env); production-like stacks answer 404 for /swagger/**.
// The Swagger UI is Development-only as well.
if (app.Environment.IsDevelopment())
{
    app.UseSwagger();
    app.UseSwaggerUI();
}

app.UseRouting();

// JSON API hardening (step 3b.0, ADR 0011 «CSRF-защита»): a state-changing
// /api/** request that carries a body must send application/json, unless the
// endpoint accepts a form (multipart upload). Browsers cannot submit JSON from
// a cross-site <form>, so this blocks forged cross-site form POSTs in addition
// to the gateway Origin check. Bodyless mutations (logout, delete-by-id) and
// non-/api routes keep working as before.
app.Use(async (context, next) =>
{
    if (!RequiresJsonContentType(context))
    {
        await next();
        return;
    }

    await WriteProblemDetailsAsync(
        context,
        StatusCodes.Status415UnsupportedMediaType,
        "Unsupported Media Type",
        "JSON API endpoints accept only 'Content-Type: application/json'.");
});


app.UseAuthentication();

// True for state-changing /api/** requests with a body that target a JSON
// endpoint and do not send application/json (see the middleware above).
static bool RequiresJsonContentType(HttpContext context)
{
    var request = context.Request;
    if (!request.Path.StartsWithSegments("/api"))
    {
        return false;
    }

    var method = request.Method;
    if (!HttpMethods.IsPost(method) && !HttpMethods.IsPut(method)
        && !HttpMethods.IsPatch(method) && !HttpMethods.IsDelete(method))
    {
        return false;
    }

    if (!HasBody(request))
    {
        return false;
    }

    if (AcceptsForm(context.GetEndpoint()))
    {
        return false;
    }

    return !HasApplicationJsonContentType(request);
}

// RFC 7807 JSON with the canonical lower-case field names.
// WriteAsync (not WriteAsJsonAsync): the latter replaces the Content-Type
// with application/json and would drop the application/problem+json media type.
static async Task WriteProblemDetailsAsync(HttpContext context, int statusCode, string title, string detail)
{
    context.Response.Clear();
    context.Response.StatusCode = statusCode;
    context.Response.ContentType = "application/problem+json; charset=utf-8";

    var problem = new
    {
        type = "https://httpwg.org/specs/rfc7807#about-blank",
        title,
        status = statusCode,
        detail,
    };
    var json = JsonSerializer.Serialize(problem, new JsonSerializerOptions(JsonSerializerDefaults.Web));
    await context.Response.WriteAsync(json, Encoding.UTF8);
}

static bool HasBody(HttpRequest request)
    => request.ContentLength > 0
       || request.Headers.TransferEncoding.Any(v => string.Equals(v, "chunked", StringComparison.OrdinalIgnoreCase));

static bool AcceptsForm(Endpoint? endpoint)
{
    if (endpoint?.Metadata.GetMetadata<ControllerActionDescriptor>() is not { } action)
    {
        return false;
    }

    // The binding source is the stable signal for form (multipart) parameters.
    // In .NET 8 BindingSource is a class of singleton instances, so compare
    // with Equals rather than an `is` constant pattern.
    foreach (var parameter in action.Parameters)
    {
        var bindingSource = parameter.BindingInfo?.BindingSource;
        if (bindingSource is not null
            && (bindingSource.Equals(BindingSource.Form)
                || bindingSource.Equals(BindingSource.FormFile)))
        {
            return true;
        }
    }

    return false;
}

static bool HasApplicationJsonContentType(HttpRequest request)
{
    var contentType = request.ContentType;
    if (string.IsNullOrWhiteSpace(contentType))
    {
        return false;
    }

    var mediaRange = contentType.Split(';', 2)[0].Trim();
    return mediaRange.Equals("application/json", StringComparison.OrdinalIgnoreCase);
}


// Re-analysis pass (step 6.5c-3): `make reanalyze-models` starts this container
// with REANALYZE_MODELS_ON_START=1. Every Ready model is re-published as
// ModelUploaded, so Processing re-reads the ORIGINAL object (no re-upload) and
// reports its UV analysis back — that is how models uploaded before the step
// get their uvTiled/uvOverlap flags without touching the user's files.
var rawReanalyze = builder.Configuration["REANALYZE_MODELS_ON_START"];
var reanalyzeFlag = ThreePaint.Models.Services.ReanalyzeModelsPass.ParseBoolFlag(rawReanalyze);
if (reanalyzeFlag is null)
{
    Console.Error.WriteLine(
        $"Invalid REANALYZE_MODELS_ON_START value '{rawReanalyze}' (expected 1/true/yes/on or 0/false/no/off).");
    Environment.ExitCode = 2;
    return;
}
if (reanalyzeFlag.Value)
{
    var mode = args.Contains("--full", StringComparer.OrdinalIgnoreCase)
        ? ThreePaint.Models.Services.ReanalyzeModelsPass.ModeFull
        : builder.Configuration["REANALYZE_MODELS_MODE"] ?? ThreePaint.Models.Services.ReanalyzeModelsPass.ModeAnalysis;
    try
    {
        await ThreePaint.Models.Services.ReanalyzeModelsPass.RunAsync(app.Services, mode);
        Environment.ExitCode = 0;
    }
    catch (Exception ex)
    {
        Console.Error.WriteLine($"reanalyze-models failed: {ex.Message}");
        Environment.ExitCode = 1;
    }
    return;
}

app.UseAuthorization();

// Attribute-routed API controllers ([ApiController] under /api/**). Step 3d.2
// removed the Razor controllers and the conventional default route, so the
// conventional MapControllerRoute is no longer needed; MapControllers maps
// the remaining attribute-routed API surface.
app.MapControllers();

app.Run();

/// <summary>
/// Parses the comma-separated ALLOWED_UPLOAD_EXTENSIONS variable into a
/// normalized list (leading dot, trimmed, case-insensitive-unique). Falls
/// back to the default (".glb") when unset or empty. Extensions may be given
/// with or without a leading dot; the stored form always has one.
/// </summary>
static IReadOnlyList<string> ParseAllowedExtensions(string? raw)
{
    if (string.IsNullOrWhiteSpace(raw))
    {
        return UploadOptions.DefaultAllowedExtensions.Split(',');
    }

    return raw
        .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
        .Select(e => e.StartsWith('.') ? e : "." + e)
        .Distinct(StringComparer.OrdinalIgnoreCase)
        .ToArray();
}

/// <summary>
/// Reads the JWT lifetime-validation options (step 4.3c.1: after the HS256
/// scheme removal only the clock skew is left; the issuing-side key/issuer/
/// audience expired with the removed auth endpoints — the Auth service owns
/// them now, ADR 0018 §15). Called by the JwtBearer configure action and the
/// post-build startup validation.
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

static MinioOptions ReadMinioOptions(IConfiguration configuration)
{
    var minio = configuration.GetSection(MinioOptions.SectionName).Get<MinioOptions>()
        ?? throw new InvalidOperationException("Minio configuration is missing.");
    if (string.IsNullOrWhiteSpace(minio.Endpoint)
        || string.IsNullOrWhiteSpace(minio.AccessKey)
        || string.IsNullOrWhiteSpace(minio.SecretKey))
    {
        throw new InvalidOperationException("Minio configuration is invalid.");
    }

    return minio;
}

/// <summary>
/// Messaging settings from the top-level environment variables (ADR 0023):
/// RABBITMQ_HOST/PORT/USER/PASSWORD/VHOST, PROCESSING_STUCK_TIMEOUT_SECONDS
/// and the Processing sweep settings. Missing values fall back to the
/// defaults of <see cref="MessagingOptions"/>.
/// </summary>
static MessagingOptions ReadMessagingOptions(IConfiguration configuration)
{
    var options = new MessagingOptions
    {
        Host = configuration["RABBITMQ_HOST"] ?? "rabbitmq",
        User = configuration["RABBITMQ_USER"] ?? "models",
        Password = configuration["RABBITMQ_PASSWORD"] ?? string.Empty,
        VirtualHost = configuration["RABBITMQ_VHOST"] ?? "3dpaint",
    };

    if (int.TryParse(configuration["RABBITMQ_PORT"], out var port))
    {
        options.Port = port;
    }

    if (double.TryParse(configuration["PROCESSING_STUCK_TIMEOUT_SECONDS"], out var stuckTimeout))
    {
        options.ProcessingStuckTimeoutSeconds = stuckTimeout;
    }

    if (double.TryParse(configuration["PROCESSING_TIMEOUT_MINUTES"], out var processingTimeoutMinutes))
    {
        options.ProcessingTimeoutMinutes = processingTimeoutMinutes;
    }

    if (double.TryParse(configuration["PROCESSING_SWEEP_INTERVAL_SECONDS"], out var sweepInterval))
    {
        options.SweepIntervalSeconds = sweepInterval;
    }

    return options;
}

// Entry-point marker for WebApplicationFactory (integration tests).
public partial class Program;
