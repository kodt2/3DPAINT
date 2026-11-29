using Npgsql;

namespace ThreePaint.Models.Tests;

/// <summary>
/// Direct probes of the test database (the API intentionally never exposes
/// the stored owner, so ownership assertions read the column; the seed
/// helpers insert rows that no API call could create for a foreign owner).
/// </summary>
public static class DbQuery
{
    public static async Task<string?> StoredOwnerAsync(string fileId)
    {
        await using var connection = new NpgsqlConnection(ModelsAppFactory.DbConnection);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(
            "SELECT owner_id FROM \"Models\" WHERE id::text = @id", connection)
        {
            Parameters = { new NpgsqlParameter("@id", fileId) },
        };

        return (await command.ExecuteScalarAsync()) as string;
    }

    /// <summary>
    /// Inserts a Models row directly with the given string owner and
    /// returns the row id. Used to simulate a legacy file whose owner is a
    /// numeric string (e.g. '4') without any API call. Seeded as a
    /// finished upload (status = 'Ready'), like the pre-5.1 rows.
    /// </summary>
    public static async Task<string> SeedFileAsync(string userId, string fileName)
    {
        var id = Guid.NewGuid();
        await using var connection = new NpgsqlConnection(ModelsAppFactory.DbConnection);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(
            "INSERT INTO \"Models\" (" +
            "  id, owner_id, name, status, original_object_key, original_file_name, " +
            "  content_type, size_bytes, created_at, updated_at" +
            ") VALUES (" +
            "  @id, @userId, @fileName, 'Ready', @path, @fileName, " +
            "  'application/octet-stream', 12, now(), now()" +
            ")",
            connection)
        {
            Parameters =
            {
                new NpgsqlParameter("@id", id),
                new NpgsqlParameter("@userId", userId),
                new NpgsqlParameter("@fileName", fileName),
                new NpgsqlParameter("@path", $"{userId}/{fileName}"),
            },
        };

        await command.ExecuteNonQueryAsync();
        return id.ToString("D");
    }

    /// <summary>
    /// Returns the stored original_object_key for the model id (null when
    /// the row is missing — the row was deleted or never existed).
    /// </summary>
    public static async Task<string?> StoredObjectKeyAsync(string fileId)
    {
        await using var connection = new NpgsqlConnection(ModelsAppFactory.DbConnection);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(
            "SELECT original_object_key FROM \"Models\" WHERE id::text = @id", connection)
        {
            Parameters = { new NpgsqlParameter("@id", fileId) },
        };

        return (await command.ExecuteScalarAsync()) as string;
    }

    /// <summary>
    /// Backdates created_at/updated_at (the expired-Pending cleanup tests
    /// substitute the 24 h deadline this way instead of waiting).
    /// </summary>
    public static async Task BackdateModelAsync(string fileId, DateTime createdAtUtc)
    {
        await using var connection = new NpgsqlConnection(ModelsAppFactory.DbConnection);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(
            "UPDATE \"Models\" SET created_at = @when, updated_at = @when " +
            "WHERE id::text = @id", connection)
        {
            Parameters =
            {
                new NpgsqlParameter("@when", createdAtUtc),
                new NpgsqlParameter("@id", fileId),
            },
        };

        await command.ExecuteNonQueryAsync();
    }

    /// <summary>Deletes a seeded Models row (test cleanup).</summary>
    public static async Task DeleteFileAsync(string fileId)
    {
        await using var connection = new NpgsqlConnection(ModelsAppFactory.DbConnection);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(
            "DELETE FROM \"Models\" WHERE id::text = @id", connection)
        {
            Parameters = { new NpgsqlParameter("@id", fileId) },
        };

        await command.ExecuteNonQueryAsync();
    }
}
