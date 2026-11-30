using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.AspNetCore.TestHost;

namespace ThreePaint.Models.Tests;

/// <summary>
/// Request helpers mirroring the Auth test suite: a plain in-memory handler
/// (no cookie container) so the JWT is passed explicitly — via the "jwt"
/// cookie by default, or via <c>Authorization: Bearer</c> with
/// <c>useBearer: true</c> (both transports are valid since 4.3c.1; the
/// cookie wins when both are present, TD-36 regression tests).
/// </summary>
public static class ApiHelpers
{
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web);

    private static readonly HttpClient RawHttp = new();

    public static string UniqueLogin() => "user" + Guid.NewGuid().ToString("N")[..16];

    public static async Task<HttpResponseMessage> Send<TEntryPoint>(
        WebApplicationFactory<TEntryPoint> factory,
        HttpMethod method,
        string url,
        object? body = null,
        string? jwtToken = null,
        bool useBearer = false)
        where TEntryPoint : class
    {
        using var client = new HttpClient(factory.Server.CreateHandler())
        {
            BaseAddress = factory.Server.BaseAddress,
        };

        var request = new HttpRequestMessage(method, url);
        if (body is not null)
        {
            request.Content = new StringContent(
                JsonSerializer.Serialize(body, JsonOpts), Encoding.UTF8, "application/json");
        }

        if (jwtToken is not null)
        {
            if (useBearer)
            {
                request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", jwtToken);
            }
            else
            {
                request.Headers.TryAddWithoutValidation("Cookie", $"jwt={jwtToken}");
            }
        }

        return await client.SendAsync(request);
    }

    /// <summary>
    /// A valid minimal GLB container: magic "glTF", version 2, totalLength =
    /// the buffer length, the rest zero padding.
    /// </summary>
    public static byte[] GlbBytes(int totalSize = 12)
    {
        var bytes = new byte[totalSize];
        Encoding.ASCII.GetBytes("glTF").CopyTo(bytes, 0);
        bytes[4] = 2; // version 2 (little-endian int32, low byte)
        System.Buffers.Binary.BinaryPrimitives.WriteInt32LittleEndian(
            bytes.AsSpan(8, 4), totalSize);
        return bytes;
    }

    /// <summary>
    /// Full presigned upload flow (the only upload path since 5.5):
    /// POST /api/models (create) -&gt; PUT the bytes to the signed URL
    /// -&gt; POST /api/models/{id}/complete. Returns the model id; throws
    /// with the failing status and body on any step.
    /// </summary>
    public static async Task<string> PresignedUploadAsync<TEntryPoint>(
        WebApplicationFactory<TEntryPoint> factory,
        string jwtToken,
        byte[] glb,
        string fileName = "model.glb",
        string? name = null)
        where TEntryPoint : class
    {
        var createBody = new Dictionary<string, object?>
        {
            ["name"] = name ?? fileName,
            ["fileName"] = fileName,
            ["sizeBytes"] = glb.Length,
            ["contentType"] = "model/gltf-binary",
        };

        var create = await Send(factory, HttpMethod.Post, "/api/models", createBody, jwtToken);
        if (create.StatusCode != HttpStatusCode.Created)
        {
            throw new InvalidOperationException(
                $"presigned create failed: {(int)create.StatusCode} {await create.Content.ReadAsStringAsync()}");
        }

        var json = await create.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(json);
        var id = doc.RootElement.GetProperty("id").GetString()!;
        var uploadUrl = doc.RootElement.GetProperty("uploadUrl").GetString()!;

        using var content = new ByteArrayContent(glb);
        content.Headers.TryAddWithoutValidation("Content-Type", "model/gltf-binary");
        using var putResponse = await RawHttp.SendAsync(
            new HttpRequestMessage(HttpMethod.Put, uploadUrl) { Content = content });
        if (!putResponse.IsSuccessStatusCode)
        {
            throw new InvalidOperationException(
                $"presigned PUT failed: {(int)putResponse.StatusCode} {await putResponse.Content.ReadAsStringAsync()}");
        }

        var complete = await Send(factory, HttpMethod.Post, $"/api/models/{id}/complete", jwtToken: jwtToken);
        if (complete.StatusCode != HttpStatusCode.OK)
        {
            throw new InvalidOperationException(
                $"presigned complete failed: {(int)complete.StatusCode} {await complete.Content.ReadAsStringAsync()}");
        }

        return id;
    }
}
