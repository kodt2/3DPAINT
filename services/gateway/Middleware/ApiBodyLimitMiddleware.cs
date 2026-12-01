using System.Buffers;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;

namespace Gateway.Middleware;

/// <summary>
/// Rejects /api/** requests whose Content-Length exceeds the API body guard
/// (1 MiB, step 5.5, ADR 0021 §11) BEFORE the reverse proxy starts
/// forwarding, and DRAINS the oversized body before answering.
///
/// Why a pre-check on top of the Kestrel limit: Kestrel enforces
/// MaxRequestBodySize by answering 413 while the body is still streaming and
/// then aborting the connection. A direct client sees a clean 413, but an
/// edge proxy in front of the gateway (Caddy, step H / ADR 0016) reports 502
/// to the browser when the upstream tears the connection down mid-body — and
/// the abandoned connection also poisons the client's keep-alive pool for the
/// NEXT request on the same connection.
///
/// The fix is two-part:
/// 1. Reject on Content-Length up front, so the 413 does not depend on
///    mid-stream Kestrel enforcement (the backstop stays for chunked bodies
///    without Content-Length).
/// 2. Consume (drain) the oversized body up to <see cref="_drainCapBytes"/>
///    before writing the 413. A fully-read body lets Kestrel keep the
///    connection alive: the edge proxy gets a complete response on a healthy
///    connection, and keep-alive pools (Caddy's upstream pool, the browser's
///    / undici's) are not poisoned by an aborted connection.
///
/// The limit and the drain cap are passed in by Program.cs so the constants
/// have a single source of truth in the gateway.
/// </summary>
public sealed class ApiBodyLimitMiddleware
{
    private static readonly int DrainChunkBytes = 64 * 1024;

    private readonly RequestDelegate _next;
    private readonly long _maxBodyBytes;
    private readonly long _drainCapBytes;

    public ApiBodyLimitMiddleware(RequestDelegate next, long maxBodyBytes, long drainCapBytes)
    {
        _next = next;
        _maxBodyBytes = maxBodyBytes;
        _drainCapBytes = drainCapBytes;
    }

    public async Task InvokeAsync(HttpContext context)
    {
        if (
            context.Request.Path.StartsWithSegments("/api")
            && context.Request.ContentLength is long length
            && length > _maxBodyBytes
        )
        {
            await DrainAsync(context.Request, length);
            await WritePayloadTooLargeAsync(context);
            return;
        }

        await _next(context);
    }

    /// <summary>
    /// Reads and discards the request body (up to the drain cap) so the
    /// connection stays usable after the 413. Read errors (the client giving
    /// up mid-send) are ignored: the 413 is written regardless.
    /// </summary>
    private async Task DrainAsync(HttpRequest request, long contentLength)
    {
        long remaining = Math.Min(contentLength, _drainCapBytes);
        var buffer = ArrayPool<byte>.Shared.Rent(DrainChunkBytes);
        try
        {
            while (remaining > 0)
            {
                int toRead = (int)Math.Min(DrainChunkBytes, remaining);
                int read = await request.Body.ReadAsync(buffer.AsMemory(0, toRead));
                if (read <= 0)
                {
                    break;
                }

                remaining -= read;
            }
        }
        catch (IOException)
        {
            // Client went away while streaming the oversized body; answer
            // the 413 for whatever is still listening.
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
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
