using System.Net;
using System.Text.Json;
using Microsoft.Extensions.Diagnostics.HealthChecks;

namespace Gateway.Health;

/// <summary>
/// Latched readiness state of the Auth JWKS (step 6.0). It is set once the
/// JWKS document has been observed at least once; a later JWKS outage must
/// NOT flip <c>/health/ready</c> back to 503 — the gateway keeps validating
/// RS256 tokens against the keys its lazy <see cref="Gateway.Security.JwksKeyProvider"/>
/// already loaded (TD-39 single-flight preserved).
/// </summary>
public sealed class JwksReadyState
{
    private volatile bool _seen;

    public bool Seen => _seen;

    public void MarkSeen() => _seen = true;
}

/// <summary>
/// <c>/health/ready</c> probe for the Auth JWKS (step 6.0, ADR 0023): the
/// gateway is ready only after Auth has served its JWKS document at least
/// once (HTTP 200 + a non-empty <c>keys</c> array). Until then the check
/// fetches the document on every readiness probe; after the first success it
/// latches and stops fetching.
///
/// This is a READINESS probe only: it never feeds key material into token
/// validation — the single validation path stays
/// <see cref="Gateway.Security.JwksKeyProvider"/>. It exists because a JWKS
/// that has never been fetched means the gateway cannot authenticate a
/// single request, which is what "ready" must express; an outage of Auth
/// <em>after</em> a successful fetch is a degraded, not an unready, state.
/// </summary>
public sealed class JwksReadyHealthCheck : IHealthCheck
{
    public const string Name = "auth-jwks";
    public const string Tag = "jwks";
    public const string ClientName = "jwks-probe";

    private readonly HttpClient _httpClient;
    private readonly Uri _jwksUrl;
    private readonly JwksReadyState _state;

    public JwksReadyHealthCheck(HttpClient httpClient, string jwksUrl, JwksReadyState state)
    {
        _httpClient = httpClient;
        // A malformed URL fails startup (fail-fast), like the other options.
        _jwksUrl = new Uri(jwksUrl, UriKind.Absolute);
        _state = state;
    }

    public async Task<HealthCheckResult> CheckHealthAsync(
        HealthCheckContext context,
        CancellationToken cancellationToken)
    {
        if (_state.Seen)
        {
            return HealthCheckResult.Healthy("JWKS was observed earlier (latched).");
        }

        try
        {
            using var response = await _httpClient.GetAsync(
                _jwksUrl,
                HttpCompletionOption.ResponseHeadersRead,
                cancellationToken);

            if (response.StatusCode != HttpStatusCode.OK)
            {
                return HealthCheckResult.Unhealthy($"JWKS endpoint answered {(int)response.StatusCode}.");
            }

            await using var stream = await response.Content.ReadAsStreamAsync(cancellationToken);
            using var document = await JsonDocument.ParseAsync(stream, cancellationToken: cancellationToken);
            if (!HasKeys(document))
            {
                return HealthCheckResult.Unhealthy("JWWS document has no keys.");
            }

            _state.MarkSeen();
            return HealthCheckResult.Healthy();
        }
        catch (Exception exception) when (
            exception is HttpRequestException or TaskCanceledException or JsonException)
        {
            // Auth is down / unreachable / answers garbage: not ready yet.
            // The message stays generic on purpose (no URL, no body).
            return HealthCheckResult.Unhealthy($"JWKS is not available yet ({exception.GetType().Name}).");
        }
    }

    private static bool HasKeys(JsonDocument document)
    {
        var root = document.RootElement;
        return root.ValueKind == JsonValueKind.Object
            && root.TryGetProperty("keys", out var keys)
            && keys.ValueKind == JsonValueKind.Array
            && keys.GetArrayLength() > 0;
    }
}
