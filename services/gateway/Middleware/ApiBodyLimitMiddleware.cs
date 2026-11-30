using System.Text;
using System.Text.Json;

namespace Gateway.Middleware;

/// <summary>
/// Rejects /api/** requests whose Content-Length exceeds the API body guard
/// (1 MiB, step 5.5, ADR 0021 §11) BEFORE the reverse proxy starts
/// forwarding.
///
/// Why a pre-check on top of the Kestrel limit: Kestrel enforces
/// MaxRequestBodySize by answering 413 while the body is still streaming and
/// then aborting the connection. A direct client sees a clean 413, but an
/// edge proxy in front of the gateway (Caddy, step 5.4 / ADR 0016) reports
/// 502 to the browser when the upstream tears the connection down mid-body.
/// Rejecting on Content-Length up front gives the edge a complete 413
/// response to pass through. The Kestrel limit stays as the backstop for
/// bodies without a Content-Length (chunked transfer encoding).
///
/// The limit is passed in by Program.cs (apiBodyLimitBytes) so the constant
/// has a single source of truth in the gateway.
/// </summary>
public sealed class ApiBodyLimitMiddleware
{
    private readonly RequestDelegate _next;
    private readonly long _maxBodyBytes;

    public ApiBodyLimitMiddleware(RequestDelegate next, long maxBodyBytes)
    {
        _next = next;
        _maxBodyBytes = maxBodyBytes;
    }

    public async Task InvokeAsync(HttpContext context)
    {
        if (
            context.Request.Path.StartsWithSegments("/api")
            && context.Request.ContentLength is long length
            && length > _maxBodyBytes
        )
        {
            await WritePayloadTooLargeAsync(context);
            return;
        }

        await _next(context);
    }

    private static Task WritePayloadTooLargeAsync(HttpContext context)
    {
        // RFC 7807 JSON with the canonical lower-case field names (same
        // shape as the other gateway rejections, see ADR 0011).
        // WriteAsync (not WriteAsJsonAsync): the latter replaces the
        // Content-Type with application/json and would drop the
        // application/problem+json media type.
        context.Response.Clear();
        context.Response.StatusCode = StatusCodes.Status413PayloadTooLarge;
        context.Response.ContentType = "application/problem+json; charset=utf-8";

        var problem = new
        {
            type = "https://httpwg.org/specs/rfc9457.html#status.413",
            title = "Payload Too Large",
            status = StatusCodes.Status413PayloadTooLarge,
            detail = "The /api/** request body must not exceed 1 MiB.",
        };
        var json = JsonSerializer.Serialize(problem, new JsonSerializerOptions(JsonSerializerDefaults.Web));
        return context.Response.WriteAsync(json, Encoding.UTF8);
    }
}
