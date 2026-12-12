using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using ThreePaint.Models.Messaging;

namespace ThreePaint.Models.Tests;

/// <summary>
/// Runs the real Models service in-process (<c>WebApplicationFactory</c>) against
/// the compose-stand PostgreSQL and SeaweedFS. Every test class gets its own
/// factory (hence its own <c>JwksKeyProvider</c> cache): the JWKS URL is a
/// constructor parameter so a class can point the app at a live JWKS test
/// server, at a dead port, or at a document with a different key set.
///
/// All configuration is overridden in-memory (highest priority) — the app's
/// appsettings.json and the stand environment variables never leak into the
/// tests.
/// </summary>
public sealed class ModelsAppFactory : WebApplicationFactory<Program>
{
    public const string AuthIssuer = "3dpaint.auth";
    public const string AuthAudience = "3dpaint";

    public const string DbConnection =
        "Host=models-test-db;Port=5432;Database=models_test;Username=app;Password=app";
    public const string StorageEndpoint = "models-test-storage:9000";
    public const string Bucket = "models-test";

    public string JwksUrl { get; }

    /// <summary>
    /// Extra in-memory configuration for a test class (merged over the
    /// defaults below, e.g. a different Minio:PublicEndpoint).
    /// </summary>
    public Dictionary<string, string?>? ExtraConfig { get; init; }

    /// <summary>
    /// Extra DI overrides applied to the built host (the messaging tests use
    /// this to replace the event publisher and to run a real MassTransit bus
    /// over the in-memory transport with the EF Outbox on the stand's
    /// PostgreSQL — no broker needed, ADR 0023).
    /// </summary>
    public Action<IServiceCollection>? TestServices { get; init; }

    public ModelsAppFactory(string jwksUrl)
    {
        JwksUrl = jwksUrl;
    }

    protected override void ConfigureWebHost(IWebHostBuilder builder)
    {
        builder.UseEnvironment("Production");
        // Runs AFTER the application's own ConfigureServices, so a test can
        // replace a registration (ConfigureTestServices is an IWebHostBuilder
        // extension, not an override point). The defaults below give every
        // test class the test processor (no broker in the stand); a class may
        // override them through TestServices (the messaging tests install a
        // real in-memory bus instead).
        builder.ConfigureTestServices(services =>
        {
            services.AddSingleton<TestProcessor>();
            services.RemoveAll<IModelEventPublisher>();
            services.AddScoped<IModelEventPublisher, FakeProcessorPublisher>();
            TestServices?.Invoke(services);
        });

        builder.ConfigureAppConfiguration((_, config) =>
        {
            // ':' is the configuration path separator in in-memory sources
            // ('__' is only the environment-variable escape; with it the
            // entries stay flat top-level keys and never merge into the
            // sections). Highest-priority source: overrides appsettings and
            // the stand environment.
            var overrides = new Dictionary<string, string?>
            {
                ["ConnectionStrings:DefaultConnection"] = DbConnection,
                // Exact expiry semantics in the tests (no 30 s default skew).
                ["Jwt:ClockSkewSeconds"] = "0",
                ["AuthJwks:Url"] = JwksUrl,
                ["AuthJwks:Issuer"] = AuthIssuer,
                ["AuthJwks:Audience"] = AuthAudience,
                ["AuthJwks:RequireHttps"] = "false",
                ["AuthJwks:RefreshThrottleSeconds"] = "30",
                ["Minio:Endpoint"] = StorageEndpoint,
                ["Minio:AccessKey"] = "app",
                ["Minio:SecretKey"] = "app",
                ["Minio:BucketName"] = Bucket,
                ["Minio:Region"] = "us-east-1",
                ["Minio:UseSsl"] = "false",
                // The test stand has no separate public host; the tests
                // assert the URL is signed against this configured value.
                // The configured form is a full URL (scheme included) — the
                // same shape as PUBLIC_S3_ENDPOINT in infra/.env.
                ["Minio:PublicEndpoint"] = $"http://{StorageEndpoint}",
                ["MaxUploadBytes"] = "10485760",
                ["AllowedUploadExtensions"] = ".glb",
                // Presigned uploads (step 5.2): a small quota so the 429
                // test needs only a few creates; the cleanup tests backdate
                // created_at instead of shrinking the 24 h deadline.
                ["PresignedUpload:UrlExpiryMinutes"] = "15",
                ["PresignedUpload:PendingQuota"] = "3",
                ["PresignedUpload:PendingExpiryHours"] = "6",
            };

            if (ExtraConfig is not null)
            {
                foreach (var (key, value) in ExtraConfig)
                {
                    overrides[key] = value;
                }
            }

            config.AddInMemoryCollection(overrides);
        });
    }
}
