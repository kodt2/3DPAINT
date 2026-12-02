using System.Security.Cryptography;
using System.Text.Json.Serialization;
using ThreePaint.Models.Options;
using Microsoft.IdentityModel.Tokens;

namespace ThreePaint.Models.Security;

/// <summary>
/// Outcome of <see cref="JwksKeyProvider.EnsureLoadedAsync"/> for one
/// <c>kid</c>.
/// </summary>
public enum JwksLoadResult
{
    /// <summary>The key is in the cache (before or after a fetch).</summary>
    Found,

    /// <summary>
    /// The key is unknown and no fetch happened (throttled, or a fetch just
    /// completed without the key). The caller should fail authentication.
    /// </summary>
    Throttled,

    /// <summary>The JWKS fetch failed (network/HTTP/parse); the old cache is kept.</summary>
    FetchFailed,

    /// <summary>The JWKS fetched fine but does not contain this <c>kid</c>.</summary>
    NotInJwks,
}

/// <summary>
/// Lazy, cached JWKS key source for the Auth service (step 4.3a, ADR 0018).
///
/// - No fetch at startup: the first RS256 token triggers the first load, so
///   the Models service boots and answers /api/health even when Auth is down.
/// - The key set is kept in memory and replaced wholesale on every fetch
///   (the JWKS document lists the current AND the previous key — rotation).
/// - Unknown-<c>kid</c> refreshes are throttled to once per
///   <see cref="AuthJwksOptions.RefreshThrottleSeconds"/> (default 30 s):
///   an attacker cannot use forged <c>kid</c>s to hammer the Auth service.
/// - A failed fetch keeps the previous cache and degrades to 401 on the
///   protected endpoints (never 500); the warning is logged at most once
///   per throttle window.
/// - Single-flight fetch: while one fetch is in flight, every other
///   concurrent caller awaits that same fetch and gets its real outcome.
///   The fetch is bounded by the HttpClient timeout (<see cref="FetchTimeout"/>),
///   not by a per-caller lock wait, so a slow first fetch (cold DNS, cold
///   CPU, a loaded host) cannot turn valid tokens into false 401s (TD-39).
/// </summary>
public sealed class JwksKeyProvider
{
    private static readonly TimeSpan FetchTimeout = TimeSpan.FromSeconds(5);

    private readonly AuthJwksOptions _options;
    private readonly ILogger<JwksKeyProvider> _logger;
    private readonly HttpClient _http;
    private readonly object _inflightLock = new();

    private Dictionary<string, RsaSecurityKey> _keys = new(StringComparer.Ordinal);
    private DateTime _lastAttemptUtc = DateTime.MinValue;
    private Task<FetchOutcome>? _inflight;

    public JwksKeyProvider(AuthJwksOptions options, ILogger<JwksKeyProvider> logger)
    {
        _options = options;
        _logger = logger;
        // Own client: fetches are rare (throttled) and the lifetime is the
        // app lifetime, so no IHttpClientFactory churn is needed here.
        _http = new HttpClient { Timeout = FetchTimeout };
    }

    /// <summary>
    /// Synchronous cache lookup for the JWT <c>IssuerSigningKeyResolver</c>
    /// (which has no async hook). The cache is always filled before the
    /// validator runs — see <see cref="EnsureLoadedAsync"/> in
    /// OnMessageReceived.
    /// </summary>
    public SecurityKey? Resolve(string? kid)
    {
        if (string.IsNullOrEmpty(kid))
        {
            return null;
        }

        return _keys.TryGetValue(kid, out var key) ? key : null;
    }

    /// <summary>
    /// Makes sure <paramref name="kid"/> is in the cache, fetching the JWKS
    /// document when it is unknown (throttled). Never throws: every failure
    /// mode maps to a <see cref="JwksLoadResult"/> so the caller turns it
    /// into a clean 401. The <paramref name="cancellationToken"/> cancels
    /// only this caller's wait; the shared fetch itself runs on its own
    /// lifetime (bounded by <see cref="FetchTimeout"/>).
    /// </summary>
    public async Task<JwksLoadResult> EnsureLoadedAsync(string kid, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrEmpty(kid))
        {
            return JwksLoadResult.NotInJwks;
        }

        if (TryGet(kid, out _))
        {
            return JwksLoadResult.Found;
        }

        // Single flight: one in-flight fetch serves every concurrent
        // cold-cache caller. The old 1 s lock wait returned Throttled to
        // callers that simply had to wait for the in-flight fetch — a slow
        // first fetch (cold DNS, cold CPU, a loaded host) turned valid
        // tokens into false 401s (TD-39).
        var outcome = await GetOrStartFetchAsync().WaitAsync(cancellationToken).ConfigureAwait(false);

        return outcome switch
        {
            FetchOutcome.Fetched => TryGet(kid, out _) ? JwksLoadResult.Found : JwksLoadResult.NotInJwks,
            FetchOutcome.Failed => JwksLoadResult.FetchFailed,
            // Throttled: a fetch was attempted within the window (or a fetch
            // just completed) and the key is still unknown.
            _ => TryGet(kid, out _) ? JwksLoadResult.Found : JwksLoadResult.Throttled,
        };
    }

    private Task<FetchOutcome> GetOrStartFetchAsync()
    {
        lock (_inflightLock)
        {
            return _inflight ??= StartFetchAsync();
        }
    }

    private async Task<FetchOutcome> StartFetchAsync()
    {
        try
        {
            var elapsed = DateTime.UtcNow - _lastAttemptUtc;
            if (elapsed < TimeSpan.FromSeconds(_options.RefreshThrottleSeconds))
            {
                // A fetch already happened inside the throttle window and
                // the caller's kid is still unknown: no fetch allowed.
                return FetchOutcome.Throttled;
            }

            // Claim the window before the fetch so a concurrent unknown-kid
            // hammer cannot start parallel fetches even if this one fails.
            _lastAttemptUtc = DateTime.UtcNow;

            try
            {
                // The shared fetch is not tied to any caller's request
                // cancellation: a cancelled winner must not abort the keys
                // for everyone waiting. The HttpClient timeout bounds it.
                var document = await FetchDocumentAsync(_http, _options.Url, CancellationToken.None).ConfigureAwait(false);
                var next = new Dictionary<string, RsaSecurityKey>(StringComparer.Ordinal);
                foreach (var key in document.Keys)
                {
                    if (
                        string.Equals(key.Kty, "RSA", StringComparison.Ordinal)
                        && !string.IsNullOrEmpty(key.Kid)
                        && TryCreateRsaKey(key, out var rsaKey))
                    {
                        next[key.Kid] = rsaKey;
                    }
                }

                if (next.Count == 0)
                {
                    throw new InvalidDataException("The JWKS document contains no usable RSA keys.");
                }

                _keys = next;
                return FetchOutcome.Fetched;
            }
            catch (Exception ex)
            {
                // Keep the previous cache; the callers get 401, not 500.
                // (A fetch timeout is a TaskCanceledException — it must
                // degrade to 401 like any other fetch failure, and it must
                // not fault the shared task for every waiter.)
                _logger.LogWarning(
                    ex,
                    "Failed to fetch the JWKS document from {Url}; RS256 tokens cannot be validated until the next attempt (throttled to once per {Seconds}s)",
                    _options.Url,
                    _options.RefreshThrottleSeconds);
                return FetchOutcome.Failed;
            }
        }
        finally
        {
            // Clear the in-flight marker under the lock so the next batch
            // starts (or throttles) a fresh fetch.
            lock (_inflightLock)
            {
                _inflight = null;
            }
        }
    }

    /// <summary>Outcome of one shared JWKS fetch attempt (TD-39 single flight).</summary>
    private enum FetchOutcome
    {
        /// <summary>The document was fetched and the cache was replaced.</summary>
        Fetched,

        /// <summary>The fetch failed; the old cache was kept.</summary>
        Failed,

        /// <summary>A fetch was not allowed (throttle window).</summary>
        Throttled,
    }

    private static async Task<JwksDocument> FetchDocumentAsync(HttpClient http, string url, CancellationToken cancellationToken)
    {
        var document = await http.GetFromJsonAsync<JwksDocument>(url, cancellationToken: cancellationToken).ConfigureAwait(false)
            ?? throw new InvalidDataException("The JWKS endpoint returned an empty document.");
        if (document.Keys is null)
        {
            throw new InvalidDataException("The JWKS document has no 'keys' array.");
        }

        return document;
    }

    private bool TryGet(string kid, out RsaSecurityKey key)
        => _keys.TryGetValue(kid, out key!);

    private static bool TryCreateRsaKey(Jwk key, out RsaSecurityKey rsaKey)
    {
        rsaKey = null!;
        if (string.IsNullOrEmpty(key.N) || string.IsNullOrEmpty(key.E) || string.IsNullOrEmpty(key.Kid))
        {
            return false;
        }

        try
        {
            var parameters = new RSAParameters
            {
                Modulus = Base64UrlDecode(key.N!),
                Exponent = Base64UrlDecode(key.E!),
            };

            var rsa = RSA.Create();
            rsa.ImportParameters(parameters);
            rsaKey = new RsaSecurityKey(rsa) { KeyId = key.Kid };
            return true;
        }
        catch (Exception)
        {
            return false;
        }
    }

    private static byte[] Base64UrlDecode(string value)
    {
        var padded = value.Replace('-', '+').Replace('_', '/');
        switch (padded.Length % 4)
        {
            case 2: padded += "=="; break;
            case 3: padded += "="; break;
            default: break;
        }
        return Convert.FromBase64String(padded);
    }

    private sealed record JwksDocument(List<Jwk> Keys);

    private sealed record Jwk
    {
        [JsonPropertyName("kty")]
        public string? Kty { get; init; }

        [JsonPropertyName("use")]
        public string? Use { get; init; }

        [JsonPropertyName("alg")]
        public string? Alg { get; init; }

        [JsonPropertyName("kid")]
        public string? Kid { get; init; }

        [JsonPropertyName("n")]
        public string? N { get; init; }

        [JsonPropertyName("e")]
        public string? E { get; init; }
    }
}
