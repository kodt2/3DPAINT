using Xunit;
using Microsoft.IdentityModel.Tokens;
using System.Net;
using System.Text.Json;

namespace ThreePaint.Models.Tests;

/// <summary>
/// File ownership with a string owner (steps 4.3a / 4.3c.1): the owner is
/// the <c>sub</c> claim of the Auth RS256 token (an Auth user id as a
/// string) and must be enforced in SQL as <c>WHERE owner_id = @owner</c> —
/// this is the IDOR guard. Legacy numeric owners ('5'-shaped strings from
/// the pre-4.3b monolith accounts) are never matched by a GUID sub.
/// </summary>
public sealed class OwnerResolutionTests : IAsyncLifetime
{
    private const string Kid = "models-test-key-1";

    private readonly JwksTestServer _jwks;
    private readonly ModelsAppFactory _factory;
    private readonly RsaSecurityKey _key;

    public OwnerResolutionTests()
    {
        _key = TestTokens.NewRsaKey();
        _jwks = JwksTestServer.Start(JwksTestServer.BuildJwks(_key, Kid));
        _factory = new ModelsAppFactory(_jwks.Url);
    }

    public async Task InitializeAsync()
    {
        // .NET 8 WebApplicationFactory has no public InitializeAsync: force
        // startup with a probe so configuration errors surface here, not in
        // the middle of a test.
        using var client = _factory.CreateClient();
        await client.GetAsync("/api/health");
    }

    public async Task DisposeAsync()
    {
        await _factory.DisposeAsync();
        await _jwks.DisposeAsync();
    }

    [Fact]
    public async Task Rs256_OwnerIsSub_StringIdorIsBlocked()
    {
        // The Auth service issues the user id as a canonical lower-case GUID
        // string (step 4.3a.1) — the tests use the same shape.
        var ownerSub = Guid.NewGuid().ToString("D");
        var otherSub = Guid.NewGuid().ToString("D");
        var ownerToken = TestTokens.MakeRs256(_key, Kid, sub: ownerSub, login: "owner");
        var otherToken = TestTokens.MakeRs256(_key, Kid, sub: otherSub, login: "other");

        // Upload as the owner: the row must be stored with owner_id = sub.
        var uploaded = await ApiHelpers.Send(_factory, HttpMethod.Post, "/api/files/upload",
            multipart: ApiHelpers.GlbUpload($"file-{ownerSub}.glb"), jwtToken: ownerToken);
        Assert.Equal(HttpStatusCode.OK, uploaded.StatusCode);

        // The owner sees the file in /api/models.
        var ownerList = await ApiHelpers.Send(_factory, HttpMethod.Get, "/api/models", jwtToken: ownerToken);
        Assert.Equal(HttpStatusCode.OK, ownerList.StatusCode);
        var uploadedId = (await ReadPagedItemsAsync(ownerList)).Single();
        Assert.Equal(ownerSub, await AssertStoredOwnerAsync(uploadedId, ownerSub));

        // A different sub sees an empty list...
        var otherList = await ApiHelpers.Send(_factory, HttpMethod.Get, "/api/models", jwtToken: otherToken);
        Assert.Equal(HttpStatusCode.OK, otherList.StatusCode);
        Assert.Empty(await ReadPagedItemsAsync(otherList));

        // ...cannot read the file by id (IDOR: string sub must not match)...
        var otherGet = await ApiHelpers.Send(_factory, HttpMethod.Get, $"/api/models/{uploadedId}",
            jwtToken: otherToken);
        Assert.Equal(HttpStatusCode.NotFound, otherGet.StatusCode);

        // ...and cannot delete it.
        var otherDelete = await ApiHelpers.Send(_factory, HttpMethod.Delete, $"/api/models/{uploadedId}",
            jwtToken: otherToken);
        Assert.Equal(HttpStatusCode.NotFound, otherDelete.StatusCode);

        // The owner can delete their own file.
        var ownerDelete = await ApiHelpers.Send(_factory, HttpMethod.Delete, $"/api/models/{uploadedId}",
            jwtToken: ownerToken);
        Assert.Equal(HttpStatusCode.NoContent, ownerDelete.StatusCode);
    }

    [Fact]
    public async Task Rs256_GuidSubCannotSeeLegacyNumericOwnerFile()
    {
        // A legacy file stored with the numeric owner '4' must be invisible
        // to every Auth RS256 user: no canonical lower-case GUID string
        // equals '4', so WHERE owner_id = <guid> can never match it.
        var legacyFileId = await DbQuery.SeedFileAsync("4", "legacy-owner-4.glb");
        try
        {
            var sub = Guid.NewGuid().ToString("D");
            var token = TestTokens.MakeRs256(_key, Kid, sub: sub, login: "authuser");

            // Not in the model list...
            var list = await ApiHelpers.Send(_factory, HttpMethod.Get, "/api/models", jwtToken: token);
            Assert.Equal(HttpStatusCode.OK, list.StatusCode);
            Assert.DoesNotContain(legacyFileId, await ReadPagedItemsAsync(list));

            // ...not readable by id (404, no existence leak)...
            var get = await ApiHelpers.Send(_factory, HttpMethod.Get, $"/api/models/{legacyFileId}",
                jwtToken: token);
            Assert.Equal(HttpStatusCode.NotFound, get.StatusCode);

            // ...and not deletable.
            var delete = await ApiHelpers.Send(_factory, HttpMethod.Delete, $"/api/models/{legacyFileId}",
                jwtToken: token);
            Assert.Equal(HttpStatusCode.NotFound, delete.StatusCode);

            // The row survived the delete attempt.
            Assert.Equal("4", await DbQuery.StoredOwnerAsync(legacyFileId));
        }
        finally
        {
            await DbQuery.DeleteFileAsync(legacyFileId);
        }
    }

    /// <summary>
    /// Reads the stored owner_id for the file id directly from the database.
    /// Returns the stored value; asserts it equals <paramref name="expected"/>
    /// when one is given.
    /// </summary>
    private async Task<string> AssertStoredOwnerAsync(string fileId, string? expected)
    {
        var owner = await DbQuery.StoredOwnerAsync(fileId);
        if (expected is not null)
        {
            Assert.Equal(expected, owner);
        }

        return owner!;
    }

    private static async Task<List<string>> ReadPagedItemsAsync(HttpResponseMessage response)
    {
        var body = await response.Content.ReadAsStringAsync();
        using var doc = JsonDocument.Parse(body);

        var itemsElement = doc.RootElement.TryGetProperty("items", out var items)
            ? items
            : throw new InvalidOperationException($"No 'items' in: {body}");

        var result = new List<string>();
        foreach (var item in itemsElement.EnumerateArray())
        {
            result.Add(item.GetProperty("id").GetString()!);
        }

        return result;
    }
}
