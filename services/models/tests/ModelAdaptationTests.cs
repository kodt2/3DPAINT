using Xunit;
using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;
using Npgsql;

namespace ThreePaint.Models.Tests;

/// <summary>
/// The 5.1 migration <c>ModelsTargetEntity</c> must adapt the legacy
/// <c>UserFiles</c> table in place without losing rows (step 5.1, ADR
/// 0020). This test replays the upgrade on a scratch database that already
/// contains legacy data: the schema at the last pre-5.1 migration, seeded
/// rows, then the full chain.
/// </summary>
public sealed class ModelAdaptationTests
{
    private const string Pre51HeadMigration = "20261128170914_DropUsersAndPersons";
    private const string ScratchDatabase = "models_mig51_test";

    private const string LegacyOwner = "42";
    private const string GuidOwner = "0197aaaa-0000-7000-8000-000000000001";

    [Fact]
    public async Task ModelsTargetEntity_PreservesLegacyRowsAndAppliesTargetSchema()
    {
        var serverConnection = ServerConnectionString();

        await using (var connection = new NpgsqlConnection(serverConnection))
        {
            await connection.OpenAsync();
            await ExecAsync(connection, $"DROP DATABASE IF EXISTS {ScratchDatabase}");
            await ExecAsync(connection, $"CREATE DATABASE {ScratchDatabase}");
        }

        var scratchConnection = DbConnectionWith(ScratchDatabase);

        try
        {
            // 1. The schema as it was right before 5.1 (UserFiles with the
            //    text owner, Users/Persons already dropped).
            await using (var context = CreateContext(scratchConnection))
            {
                var migrator = (IMigrator)context.GetService<IMigrator>();
                migrator.Migrate(Pre51HeadMigration);
            }

            // 2. Legacy data: one numeric-owner row with a thumbnail, one
            //    GUID-owner row without one — like the pre-5.1 production.
            await using (var seedConnection = new NpgsqlConnection(scratchConnection))
            {
                await seedConnection.OpenAsync();
                await ExecAsync(seedConnection,
                    "INSERT INTO \"UserFiles\" (id, user_id, file_name, storage_path, thumbnail_path, file_size, created_at) " +
                    $"VALUES ('11111111-1111-4111-8111-111111111111', '{LegacyOwner}', 'legacy.glb', " +
                    "'42/legacy.glb', '42/thumbnails/legacy.svg', 200, '2026-05-01 10:00:00+00')");
                await ExecAsync(seedConnection,
                    "INSERT INTO \"UserFiles\" (id, user_id, file_name, storage_path, thumbnail_path, file_size, created_at) " +
                    $"VALUES ('22222222-2222-4222-8222-222222222222', '{GuidOwner}', 'cat (1).glb', " +
                    "'0197aaaa/cat (1).glb', null, 300, '2026-05-02 11:00:00+00')");
            }

            // 3. The 5.1 migration. Stop at the 5.1 head: this test verifies
            //    the 5.1 adaptation in isolation (the unique
            //    (owner_id, original_file_name) index it asserts below was
            //    made non-unique by the 5.2 migration, which the full chain
            //    would otherwise apply here).
            await using (var context = CreateContext(scratchConnection))
            {
                await context.Database.MigrateAsync("20261129005535_ModelsTargetEntity");
            }

            await using var db = new NpgsqlConnection(scratchConnection);
            await db.OpenAsync();

            // 4. The table was renamed; the old name is gone.
            Assert.True(await BooleanAsync(db, "SELECT to_regclass('public.\"UserFiles\"') IS NULL"));
            Assert.True(await BooleanAsync(db, "SELECT to_regclass('public.\"Models\"') IS NOT NULL"));

            // 5. No rows lost, owners preserved.
            Assert.Equal("2", await ScalarAsync(db, "SELECT count(*) FROM \"Models\""));
            Assert.Equal(LegacyOwner, await ScalarAsync(db,
                "SELECT owner_id FROM \"Models\" WHERE id::text = '11111111-1111-4111-8111-111111111111'"));

            // 6. The legacy row was backfilled into the finished v1 upload.
            var legacy = await RowAsync(db,
                "SELECT name, status, original_object_key, glb_object_key, preview_object_key, " +
                "original_file_name, content_type, size_bytes, created_at, updated_at, " +
                "description, vertex_count, face_count, bounding_box, has_uv, failure_code, failure_reason " +
                "FROM \"Models\" WHERE id::text = '11111111-1111-4111-8111-111111111111'");
            Assert.Equal("legacy.glb", legacy["name"]);
            Assert.Equal("Ready", legacy["status"]);
            Assert.Equal("42/legacy.glb", legacy["original_object_key"]);
            Assert.Equal("42/legacy.glb", legacy["glb_object_key"]);
            Assert.Equal("42/thumbnails/legacy.svg", legacy["preview_object_key"]);
            Assert.Equal("legacy.glb", legacy["original_file_name"]);
            Assert.Equal("application/octet-stream", legacy["content_type"]);
            Assert.Equal(200L, legacy["size_bytes"]);
            Assert.Equal(legacy["created_at"], legacy["updated_at"]); // backfilled from created_at
            Assert.Null(legacy["description"]);
            Assert.Null(legacy["vertex_count"]);
            Assert.Null(legacy["face_count"]);
            Assert.Null(legacy["bounding_box"]);
            Assert.Null(legacy["has_uv"]);
            Assert.Null(legacy["failure_code"]);
            Assert.Null(legacy["failure_reason"]);

            // 7. The row without a thumbnail stays null.
            Assert.Null(await ScalarNullableAsync(db,
                "SELECT preview_object_key FROM \"Models\" " +
                "WHERE id::text = '22222222-2222-4222-8222-222222222222'"));

            // 8. Column types of the target schema.
            Assert.Equal("text", await ColumnTypeAsync(db, "status"));
            Assert.Equal("jsonb", await ColumnTypeAsync(db, "bounding_box"));

            // 9. The 5.1 columns are NOT NULL (the backfill ran before the
            //    tightening): all four must be non-nullable.
            Assert.Equal("4", await ScalarAsync(db,
                "SELECT count(*) FROM information_schema.columns " +
                "WHERE table_name = 'Models' AND column_name IN ('name', 'status', 'content_type', 'updated_at') " +
                "AND is_nullable = 'NO'"));

            // 10. Indexes: the list query (owner_id, created_at DESC), the
            //     status scan, and the unique per-owner file name.
            var indexDefs = await IndexDefsAsync(db);
            Assert.Contains(indexDefs, def =>
                def.Contains("CREATE UNIQUE INDEX \"IX_Models_owner_id_original_file_name\""));
            Assert.Contains(indexDefs, def =>
                def.Contains("CREATE INDEX \"IX_Models_owner_id_created_at\"")
                && def.Contains("created_at DESC"));
            Assert.Contains(indexDefs, def =>
                def.Contains("CREATE INDEX \"IX_Models_status\""));
            // The legacy index names are gone (recreated with new names).
            Assert.DoesNotContain(indexDefs, def => def.Contains("IX_UserFiles"));
        }
        finally
        {
            try
            {
                NpgsqlConnection.ClearAllPools();
                await using var connection = new NpgsqlConnection(serverConnection);
                await connection.OpenAsync();
                await ExecAsync(connection, $"DROP DATABASE IF EXISTS {ScratchDatabase}");
            }
            catch (NpgsqlException)
            {
                // Best effort: the next run drops it again.
            }
        }
    }

    private static AppDbContext CreateContext(string connectionString)
    {
        var options = new DbContextOptionsBuilder<AppDbContext>()
            .UseNpgsql(connectionString)
            .Options;
        return new AppDbContext(options);
    }

    private static string ServerConnectionString() =>
        ModelsAppFactory.DbConnection.Replace(
            "Database=" + ParseDatabase(ModelsAppFactory.DbConnection) + ";",
            "Database=postgres;");

    private static string DbConnectionWith(string database) =>
        ModelsAppFactory.DbConnection.Replace(
            "Database=" + ParseDatabase(ModelsAppFactory.DbConnection) + ";",
            $"Database={database};");

    private static string ParseDatabase(string connectionString)
    {
        var part = connectionString.Split(';')
            .FirstOrDefault(p => p.StartsWith("Database=", StringComparison.OrdinalIgnoreCase));
        return part is null ? "models_test" : part["Database=".Length..].Trim();
    }

    private static async Task<string> ScalarAsync(NpgsqlConnection connection, string sql)
    {
        var result = await ScalarNullableAsync(connection, sql);
        return result?.ToString() ?? throw new Xunit.Sdk.XunitException($"scalar query returned null: {sql}");
    }

    private static async Task<object?> ScalarNullableAsync(NpgsqlConnection connection, string sql)
    {
        await using var command = new NpgsqlCommand(sql, connection);
        var result = await command.ExecuteScalarAsync();
        return result == DBNull.Value ? null : result;
    }

    private static async Task<bool> BooleanAsync(NpgsqlConnection connection, string sql)
    {
        await using var command = new NpgsqlCommand(sql, connection);
        var result = await command.ExecuteScalarAsync();
        return result is bool b && b;
    }

    private static async Task<Dictionary<string, object?>> RowAsync(NpgsqlConnection connection, string sql)
    {
        await using var command = new NpgsqlCommand(sql, connection);
        await using var reader = (Npgsql.NpgsqlDataReader)await command.ExecuteReaderAsync();
        Assert.True(await reader.ReadAsync(), $"row query returned no rows: {sql}");
        var row = new Dictionary<string, object?>(StringComparer.Ordinal);
        for (var i = 0; i < reader.FieldCount; i++)
        {
            row[reader.GetName(i)] = reader.IsDBNull(i) ? null : reader.GetValue(i);
        }

        return row;
    }

    private static async Task<string> ColumnTypeAsync(NpgsqlConnection connection, string column)
    {
        await using var command = new NpgsqlCommand(
            "SELECT format_type(a.atttypid, a.atttypmod) FROM pg_attribute a " +
            "WHERE a.attrelid = '\"Models\"'::regclass AND a.attname = @column",
            connection);
        command.Parameters.Add(new NpgsqlParameter("@column", column));
        var result = await command.ExecuteScalarAsync();
        return result?.ToString() ?? throw new Xunit.Sdk.XunitException($"column type query returned null: {column}");
    }

    private static async Task<IReadOnlyList<string>> IndexDefsAsync(NpgsqlConnection connection)
    {
        await using var command = new NpgsqlCommand(
            "SELECT indexdef FROM pg_indexes WHERE tablename = 'Models'", connection);
        await using var reader = await command.ExecuteReaderAsync();
        var defs = new List<string>();
        while (await reader.ReadAsync())
        {
            defs.Add(reader.GetString(0));
        }

        return defs;
    }

    private static async Task ExecAsync(NpgsqlConnection connection, string sql)
    {
        await using var command = new NpgsqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync();
    }
}
