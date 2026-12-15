using System.Collections.Concurrent;
using System.Net;
using System.Text;
using System.Text.Json;
using MassTransit;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Microsoft.Extensions.Hosting;
using Microsoft.IdentityModel.Tokens;
using Minio;
using Minio.DataModel.Args;
using Npgsql;
using Xunit;
using ThreePaint.Contracts.Events;
using ThreePaint.Models.Domain;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Messaging;
using ThreePaint.Models.Workers;

namespace ThreePaint.Models.Tests;

/// <summary>
/// The messaging guarantees of step 6.1 (ADR 0023 §Outbox, §Idempotency,
/// §Retry) — permanent, part of <c>make test-models</c>.
///
/// There is no RabbitMQ in the test stand, so the bus runs over MassTransit's
/// in-memory transport while the **real** EF Outbox stores the events in the
/// stand's PostgreSQL: the publisher, the outbox tables, the dispatcher and
/// the consumers are exactly the production ones, only the transport differs.
/// That is what makes these tests able to prove:
///  * the event is committed together with the status change and delivered
///    exactly once afterwards (test 1);
///  * with the delivery service down (a broker outage) the event is neither
///    lost nor delivered — it stays in <c>OutboxMessage</c> and a later host
///    delivers it (test 2);
///  * a failure inside the publishing transaction leaves no event at all
///    (test 3);
///  * the consumer marker and the model update roll back together (tests 4-6);
///  * two parallel retries publish exactly one event (test 7).
/// </summary>
public sealed class ModelMessagingTests : IAsyncLifetime
{
    private const string Kid = "models-test-key-1";

    private readonly JwksTestServer _jwks;
    private readonly RsaSecurityKey _key;
    private readonly HttpClient _http = new();
    private readonly IMinioClient _s3;
    private ModelsAppFactory? _factory;

    public ModelMessagingTests()
    {
        _key = TestTokens.NewRsaKey();
        _jwks = JwksTestServer.Start(JwksTestServer.BuildJwks(_key, Kid));
        _s3 = new MinioClient()
            .WithEndpoint(ModelsAppFactory.StorageEndpoint)
            .WithCredentials("app", "app")
            .Build();
    }

    public async Task InitializeAsync()
    {
        _factory = NewFactory();
        using var client = _factory.CreateClient();
        await client.GetAsync("/api/health");
    }

    public async Task DisposeAsync()
    {
        if (_factory is not null)
        {
            await _factory.DisposeAsync();
        }

        await _jwks.DisposeAsync();
        _http.Dispose();
    }

    // ---------------------------------------------------------------------
    // 1. The event is committed with the status change and delivered once.
    // ---------------------------------------------------------------------
    [Fact]
    public async Task Outbox_commits_the_event_with_the_status_change_and_delivers_it_once()
    {
        var recorder = _factory!.Services.GetRequiredService<UploadedRecorder>();
        var (sub, token) = Owner();

        var (id, uploadUrl) = await CreateModelAsync(token);
        await PutGlbAsync(uploadUrl);
        var complete = await CompleteAsync(token, id);
        Assert.Equal(HttpStatusCode.OK, complete.StatusCode);
        Assert.Equal("Processing", await StatusOfAsync(id));

        var delivered = await WaitForAsync(() => recorder.Count >= 1, TimeSpan.FromSeconds(20));
        Assert.True(delivered, "the ModelUploaded event was never delivered by the outbox dispatcher");

        Assert.Equal(1, recorder.Count);
        var message = recorder.Single();
        Assert.Equal(Guid.Parse(id), message.ModelId);
        Assert.Equal(Guid.Parse(sub), message.OwnerId);
        Assert.Equal(MessagingOptionsContract.SchemaVersion, message.SchemaVersion);
        Assert.NotEqual(Guid.Empty, message.EventId);

        // Delivered = removed from the outbox (the dispatcher deletes the row).
        Assert.True(
            await WaitForAsync(
                async () => await CountAsync("OutboxMessage", OutboxFor(id)) == 0,
                TimeSpan.FromSeconds(10)),
            "the delivered outbox row was not removed");

        // Exactly one event per completion is the whole point: the model row
        // and the outbox row were written by one SaveChanges.
        Assert.Single(recorder.Messages);
    }

    // ---------------------------------------------------------------------
    // 2. Delivery service down = broker outage: nothing is lost, nothing
    //    arrives; a later host delivers the stored event.
    // ---------------------------------------------------------------------
    [Fact]
    public async Task Outbox_keeps_the_event_while_the_delivery_service_is_down_and_delivers_it_later()
    {
        var (_, token) = Owner();

        await using var stopped = NewFactory(deliverOutbox: false);
        var stoppedRecorder = stopped.Services.GetRequiredService<UploadedRecorder>();
        using (var client = stopped.CreateClient())
        {
            await client.GetAsync("/api/health");
        }

        var (id, uploadUrl) = await CreateModelAsync(token, factory: stopped);
        await PutGlbAsync(uploadUrl);
        var complete = await CompleteAsync(token, id, factory: stopped);

        // The API does not depend on the broker: 200 and Processing.
        Assert.Equal(HttpStatusCode.OK, complete.StatusCode);
        Assert.Equal("Processing", await StatusOfAsync(id));

        // Nothing was delivered, and the event is safely in the outbox.
        Assert.Equal(0, stoppedRecorder.Count);
        Assert.Equal(1, await CountAsync("OutboxMessage", OutboxFor(id)));
        Assert.Contains("ModelUploaded", await ScalarAsync(
            "SELECT \"MessageType\" FROM \"OutboxMessage\" ORDER BY \"SequenceNumber\" DESC LIMIT 1") ?? string.Empty);

        await stopped.DisposeAsync();

        // "The broker is back": a normal host on the same database picks the
        // pending row up and delivers it.
        var recorder = _factory!.Services.GetRequiredService<UploadedRecorder>();
        Assert.True(
            await WaitForAsync(() => recorder.Count == 1, TimeSpan.FromSeconds(30)),
            "the pending outbox event was not delivered after the delivery service came back");
        Assert.Equal(Guid.Parse(id), recorder.Single().ModelId);
        Assert.True(
            await WaitForAsync(async () => await CountAsync("OutboxMessage", OutboxFor(id)) == 0,
                TimeSpan.FromSeconds(10)),
            "the delivered outbox row was not removed");
    }

    // ---------------------------------------------------------------------
    // 3. A failure inside the publishing transaction leaves no event behind.
    // ---------------------------------------------------------------------
    [Fact]
    public async Task Complete_rolls_back_the_status_change_and_the_event_when_publishing_fails()
    {
        var publisher = _factory!.Services.GetRequiredService<ThrowingPublisher>();
        publisher.Armed = true;

        var (_, token) = Owner();
        var (id, uploadUrl) = await CreateModelAsync(token);
        await PutGlbAsync(uploadUrl);

        var complete = await CompleteAsync(token, id);
        Assert.Equal(HttpStatusCode.InternalServerError, complete.StatusCode);

        // The transaction rolled back: no event, and the model is not
        // Processing (the best-effort Failed marker is a separate write).
        Assert.Equal(0, await CountAsync("OutboxMessage", OutboxFor(id)));
        Assert.Equal(0, _factory.Services.GetRequiredService<UploadedRecorder>().Count);
        Assert.Equal("Failed", await StatusOfAsync(id));
        Assert.Equal("enqueue_failed", await ScalarAsync(
            $"SELECT failure_code FROM \"Models\" WHERE id = '{id}'"));
    }

    // ---------------------------------------------------------------------
    // 4. ModelProcessed: metadata applied, a redelivery is a no-op.
    // ---------------------------------------------------------------------
    [Fact]
    public async Task ModelProcessed_fills_the_metadata_once_and_a_redelivery_changes_nothing()
    {
        var (sub, _) = Owner();
        var id = await SeedModelAsync(sub, ModelStatus.Processing, "processing_error", null);
        var glbKey = $"{sub}/{id}/processed/model.glb";
        var previewKey = $"{sub}/{id}/preview/preview.png";

        var message = Processed(id, glbKey, previewKey, hasUv: true);
        await PublishAsync(message);

        Assert.True(
            await WaitForAsync(async () => await StatusOfAsync(id) == "Ready", TimeSpan.FromSeconds(20)),
            "ModelProcessed was not applied");

        var first = await RowAsync(id);
        Assert.Equal(glbKey, first["glb"]);
        Assert.Equal(previewKey, first["preview"]);
        Assert.Equal(8, (int)first["vertices"]!);
        Assert.Equal(12, (int)first["faces"]!);
        Assert.Equal(true, first["has_uv"]);
        Assert.Equal(1, await CountAsync("ProcessedEvents", $"event_id = '{message.EventId}'"));

        // Redelivery of the SAME eventId: consumed (ack) but nothing changes —
        // not even the metadata of an already Ready model.
        await PublishAsync(message);
        await Task.Delay(TimeSpan.FromSeconds(3));
        var second = await RowAsync(id);
        Assert.Equal("Ready", second["status"]);
        Assert.Equal(glbKey, second["glb"]);
        Assert.Equal(1, await CountAsync("ProcessedEvents", $"event_id = '{message.EventId}'"));
    }

    // ---------------------------------------------------------------------
    // 5. A failure between the marker and the model update rolls back BOTH.
    // ---------------------------------------------------------------------
    [Fact]
    public async Task ModelProcessed_rolls_back_the_marker_when_the_model_update_fails()
    {
        var (sub, _) = Owner();
        var id = await SeedModelAsync(sub, ModelStatus.Processing, "processing_error", null);

        // glb_object_key is varchar(500): a 600-character key makes the
        // UPDATE inside the consumer fail AFTER the marker INSERT ran, which
        // is exactly the crash-between-the-two-writes case. Both must roll
        // back, so a redelivery can still apply the event.
        var tooLongKey = new string('k', 600);
        var message = Processed(id, tooLongKey, $"{sub}/{id}/preview/preview.png");
        await PublishAsync(message);

        Assert.True(
            await WaitForAsync(async () => await CountAsync("ProcessedEvents", $"event_id = '{message.EventId}'") == 0,
                TimeSpan.FromSeconds(5)),
            "the marker survived a failed model update — the event would be lost");
        Assert.Equal("Processing", await StatusOfAsync(id));

        await Task.Delay(TimeSpan.FromSeconds(2));
        Assert.Equal(0, await CountAsync("ProcessedEvents", $"event_id = '{message.EventId}'"));
        Assert.Equal("Processing", await StatusOfAsync(id));
        Assert.Null((await RowAsync(id))["glb"]);
    }

    // ---------------------------------------------------------------------
    // 6. A model deleted while processing: consumed, artifacts removed, no loop.
    // ---------------------------------------------------------------------
    [Fact]
    public async Task ModelProcessed_for_a_deleted_model_is_consumed_and_the_artifacts_are_deleted()
    {
        var (sub, _) = Owner();
        var id = await SeedModelAsync(sub, ModelStatus.Processing, "processing_error", null);
        var glbKey = $"{sub}/{id}/processed/model.glb";
        var previewKey = $"{sub}/{id}/preview/preview.png";
        await PutObjectAsync(glbKey, Encoding.UTF8.GetBytes("glb-result"));
        await PutObjectAsync(previewKey, Encoding.UTF8.GetBytes("png-result"));

        // The user deletes the model while the worker is still running.
        await ExecAsync($"DELETE FROM \"Models\" WHERE id = '{id}'");
        Assert.Equal(0, await CountAsync("Models", $"id = '{id}'"));

        var message = Processed(id, glbKey, previewKey);
        await PublishAsync(message);

        Assert.True(
            await WaitForAsync(async () => await CountAsync("ProcessedEvents", $"event_id = '{message.EventId}'") == 1,
                TimeSpan.FromSeconds(20)),
            "the event for a deleted model was not consumed — it would loop forever");

        Assert.True(
            await WaitForAsync(async () => await StatSizeAsync(glbKey) is null && await StatSizeAsync(previewKey) is null,
                TimeSpan.FromSeconds(10)),
            "the artifacts of the deleted model were not removed");

        await Task.Delay(TimeSpan.FromSeconds(2));
        Assert.Equal(1, await CountAsync("ProcessedEvents", $"event_id = '{message.EventId}'"));
    }

    // ---------------------------------------------------------------------
    // 7. Two parallel retries publish exactly one event.
    // ---------------------------------------------------------------------
    [Fact]
    public async Task Parallel_retries_publish_exactly_one_event()
    {
        var publisher = RecordingPublisher.Reset(_factory!);
        var (sub, token) = Owner();
        var id = await SeedModelAsync(sub, ModelStatus.Failed, "processing_error",
            "Внутренняя ошибка обработки. Попробуйте ещё раз.");

        var responses = await Task.WhenAll(
            RetryAsync(token, id),
            RetryAsync(token, id));

        var codes = responses.Select(r => (int)r.StatusCode).OrderBy(c => c).ToArray();
        Assert.Equal(new[] { 200, 409 }, codes);
        Assert.Equal(1, publisher.Count);
        Assert.Equal("Processing", await StatusOfAsync(id));
    }

    [Fact]
    public async Task Retry_of_a_non_retryable_failure_is_409_with_the_code()
    {
        var publisher = RecordingPublisher.Reset(_factory!);
        var (sub, token) = Owner();
        var id = await SeedModelAsync(sub, ModelStatus.Failed, "not_glb", "Файл не является GLB.");

        var response = await RetryAsync(token, id);

        Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
        var body = await response.Content.ReadAsStringAsync();
        Assert.Contains("not_glb", body);
        Assert.Equal(0, publisher.Count);
        Assert.Equal("Failed", await StatusOfAsync(id));
    }

    // ---------------------------------------------------------------------
    // 8. The Processing-timeout sweep (ADR 0023): retryable, conditional.
    // ---------------------------------------------------------------------
    [Fact]
    public async Task Processing_timeout_sweep_fails_stale_models_and_makes_them_retryable()
    {
        var publisher = RecordingPublisher.Reset(_factory!);
        var (sub, token) = Owner();
        var stale = await SeedModelAsync(sub, ModelStatus.Processing, null, null, minutesAgo: 120);
        var fresh = await SeedModelAsync(sub, ModelStatus.Processing, null, null, minutesAgo: 0);

        var failed = await SweepAsync();

        // Another test host in the suite may run a pass of the same sweep
        // concurrently (xunit runs classes in parallel), so the counter is not
        // asserted: the CODE is what only the sweep writes.
        Assert.True(failed <= 1);
        Assert.Equal("Failed", await StatusOfAsync(stale));
        Assert.Equal(
            StaleProcessingCleanupService.ProcessingTimeoutCode,
            await ScalarAsync($"SELECT failure_code FROM \"Models\" WHERE id = '{stale}'"));
        Assert.Equal("Processing", await StatusOfAsync(fresh));

        // The timeout is a retryable failure: the user can re-queue it.
        var retry = await RetryAsync(token, stale);
        Assert.Equal(HttpStatusCode.OK, retry.StatusCode);
        Assert.Equal(1, publisher.Count);
        Assert.Equal("Processing", await StatusOfAsync(stale));
    }

    // =====================================================================
    // helpers
    // =====================================================================

    /// <summary>
    /// Drops the application's MassTransit registrations (a host may call
    /// AddMassTransit only once) before the test installs its in-memory bus.
    /// </summary>
    private static void RemoveMassTransitRegistrations(IServiceCollection services)
    {
        static bool IsMassTransit(Type? type) =>
            type?.Namespace?.StartsWith("MassTransit", StringComparison.Ordinal) == true;

        foreach (var descriptor in services.ToList())
        {
            if (IsMassTransit(descriptor.ServiceType)
                || IsMassTransit(descriptor.ImplementationType)
                || IsMassTransit(descriptor.ImplementationFactory?.Method.DeclaringType))
            {
                services.Remove(descriptor);
            }
        }
    }

    /// <summary>A factory with a real MassTransit bus over the in-memory transport.</summary>
    private ModelsAppFactory NewFactory(bool deliverOutbox = true)
        => new(_jwks.Url)
        {
            ExtraConfig = new Dictionary<string, string?>
            {
                ["PROCESSING_TIMEOUT_MINUTES"] = "30",
            },
            TestServices = services =>
            {
                // The application now ALWAYS registers MassTransit (the TEMP
                // "no messaging" mode was removed in 6.3), so the test host
                // first drops every MassTransit registration and then installs
                // its own bus over the in-memory transport (ADR 0023: the same
                // serializer, outbox and consumers; only the transport differs).
                RemoveMassTransitRegistrations(services);

                // The app starts its background sweeps at boot; in the tests
                // they would mutate the rows under assertion (and make the
                // timeout test a race). The tests call the sweep explicitly.
                foreach (var hosted in services
                             .Where(d => d.ServiceType == typeof(IHostedService))
                             .Where(d => d.ImplementationType?.Name is
                                 "PendingModelCleanupWorker" or "StaleProcessingCleanupWorker")
                             .ToList())
                {
                    services.Remove(hosted);
                }

                services.AddSingleton<UploadedRecorder>();
                services.AddSingleton<ThrowingPublisher>();
                services.AddSingleton<RecordingPublisher>();
                services.RemoveAll<IModelEventPublisher>();
                // The stand's default test services replaced the application
                // publisher with the fake one; the proxy needs the production
                // publisher to reuse it (the real in-memory bus is registered
                // below in the same collection).
                services.AddScoped<MassTransitModelEventPublisher>();
                services.AddScoped<IModelEventPublisher, RecordingPublisherProxy>();

                services.AddMassTransit(x =>
                {
                    x.AddEntityFrameworkOutbox<AppDbContext>(outbox =>
                    {
                        outbox.UsePostgres();
                        outbox.UseBusOutbox();
                        outbox.QueryDelay = TimeSpan.FromMilliseconds(200);
                    });

                    x.AddConsumer<RecordingUploadedConsumer>();
                    x.AddConsumer<ModelProcessedConsumer>();
                    x.AddConsumer<ModelProcessingFailedConsumer>();

                    x.UsingInMemory((context, cfg) => cfg.ConfigureEndpoints(context));
                });

                if (!deliverOutbox)
                {
                    RemoveOutboxDeliveryService(services);
                }
            },
        };

    /// <summary>
    /// Emulates "the broker is down": the outbox keeps accepting events (the
    /// publish is a database write) but nothing delivers them.
    /// </summary>
    private static void RemoveOutboxDeliveryService(IServiceCollection services)
    {
        var removed = 0;
        foreach (var descriptor in services.ToList())
        {
            if (descriptor.ServiceType != typeof(IHostedService))
            {
                continue;
            }

            var name = descriptor.ImplementationType?.Name
                       ?? descriptor.ImplementationFactory?.Method.DeclaringType?.Name
                       ?? string.Empty;
            if (name.Contains("BusOutbox", StringComparison.Ordinal)
                || name.Contains("OutboxDelivery", StringComparison.Ordinal))
            {
                services.Remove(descriptor);
                removed++;
            }
        }

        Assert.True(removed > 0, "MassTransit's bus-outbox delivery service was not found to remove");
    }

    private (string Sub, string Token) Owner()
    {
        var sub = Guid.NewGuid().ToString("D");
        return (sub, TestTokens.MakeRs256(_key, Kid, sub: sub, login: "messaging"));
    }

    /// <summary>Outbox rows that carry this model's ModelUploaded event.</summary>
    private static string OutboxFor(string modelId)
        => $"\"MessageType\" LIKE '%ModelUploaded%' AND \"Body\" LIKE '%{modelId}%'";

    private static ModelProcessed Processed(string modelId, string glbKey, string previewKey, bool? hasUv = null) => new(
        EventId: Guid.NewGuid(),
        CorrelationId: Guid.NewGuid(),
        OccurredAt: DateTimeOffset.UtcNow,
        SchemaVersion: 1,
        ModelId: Guid.Parse(modelId),
        GlbKey: glbKey,
        PreviewKey: previewKey,
        VertexCount: 8,
        FaceCount: 12,
        BoundingBox: new BoundingBox([0, 0, 0], [1, 1, 1]),
        HasUv: hasUv);

    private async Task PublishAsync<T>(T message)
        where T : class
    {
        var bus = _factory!.Services.GetRequiredService<IBus>();
        await bus.Publish(message);
    }

    /// <summary>Runs one Processing-timeout sweep against the stand's database.</summary>
    private async Task<int> SweepAsync()
    {
        using var scope = _factory!.Services.CreateScope();
        var sweep = scope.ServiceProvider.GetRequiredService<StaleProcessingCleanupService>();
        return await sweep.RunOnceAsync();
    }

    private async Task<(string Id, string UploadUrl)> CreateModelAsync(string token, ModelsAppFactory? factory = null)
    {
        var body = new Dictionary<string, object?>
        {
            ["name"] = "scene.glb",
            ["fileName"] = "scene.glb",
            ["sizeBytes"] = 12,
            ["contentType"] = "model/gltf-binary",
        };

        var response = await ApiHelpers.Send(factory ?? _factory!, HttpMethod.Post, "/api/models",
            body: body, jwtToken: token);
        Assert.Equal(HttpStatusCode.Created, response.StatusCode);
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        return (doc.RootElement.GetProperty("id").GetString()!,
            doc.RootElement.GetProperty("uploadUrl").GetString()!);
    }

    private Task<HttpResponseMessage> CompleteAsync(string token, string id, ModelsAppFactory? factory = null)
        => ApiHelpers.Send(factory ?? _factory!, HttpMethod.Post, $"/api/models/{id}/complete", jwtToken: token);

    private Task<HttpResponseMessage> RetryAsync(string token, string id)
        => ApiHelpers.Send(_factory!, HttpMethod.Post, $"/api/models/{id}/retry", jwtToken: token);

    private async Task PutGlbAsync(string presignedUrl)
    {
        var bytes = new byte[12];
        Encoding.ASCII.GetBytes("glTF").CopyTo(bytes, 0);
        bytes[4] = 2;
        System.Buffers.Binary.BinaryPrimitives.WriteInt32LittleEndian(bytes.AsSpan(8, 4), 12);

        using var content = new ByteArrayContent(bytes);
        content.Headers.TryAddWithoutValidation("Content-Type", "model/gltf-binary");
        using var request = new HttpRequestMessage(HttpMethod.Put, presignedUrl) { Content = content };
        var response = await _http.SendAsync(request);
        Assert.True(response.IsSuccessStatusCode, $"S3 PUT failed: {(int)response.StatusCode}");
    }

    private async Task PutObjectAsync(string key, byte[] bytes)
        => await _s3.PutObjectAsync(new PutObjectArgs()
            .WithBucket(ModelsAppFactory.Bucket)
            .WithObject(key)
            .WithStreamData(new MemoryStream(bytes))
            .WithObjectSize(bytes.Length)
            .WithContentType("application/octet-stream"));

    private async Task<long?> StatSizeAsync(string key)
    {
        try
        {
            var stat = await _s3.StatObjectAsync(new StatObjectArgs()
                .WithBucket(ModelsAppFactory.Bucket)
                .WithObject(key));
            return stat.Size;
        }
        catch (Minio.Exceptions.ObjectNotFoundException)
        {
            return null;
        }
    }

    private async Task<string> StatusOfAsync(string id)
        => await ScalarAsync($"SELECT status FROM \"Models\" WHERE id = '{id}'") ?? string.Empty;

    private async Task<Dictionary<string, object?>> RowAsync(string id)
    {
        await using var connection = new NpgsqlConnection(ModelsAppFactory.DbConnection);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(
            "SELECT status, glb_object_key, preview_object_key, vertex_count, face_count, has_uv " +
            "FROM \"Models\" WHERE id = @id", connection);
        command.Parameters.Add(new NpgsqlParameter("@id", Guid.Parse(id)));
        await using var reader = await command.ExecuteReaderAsync();
        await reader.ReadAsync();
        return new Dictionary<string, object?>
        {
            ["status"] = reader.GetString(0),
            ["glb"] = reader.IsDBNull(1) ? null : reader.GetString(1),
            ["preview"] = reader.IsDBNull(2) ? null : reader.GetString(2),
            ["vertices"] = reader.IsDBNull(3) ? null : reader.GetInt32(3),
            ["faces"] = reader.IsDBNull(4) ? null : reader.GetInt32(4),
            ["has_uv"] = reader.IsDBNull(5) ? null : reader.GetBoolean(5),
        };
    }

    private static async Task<string?> ScalarAsync(string sql)
    {
        await using var connection = new NpgsqlConnection(ModelsAppFactory.DbConnection);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        return await command.ExecuteScalarAsync() as string;
    }

    private static async Task<int> CountAsync(string table, string? where = null)
    {
        await using var connection = new NpgsqlConnection(ModelsAppFactory.DbConnection);
        await connection.OpenAsync();
        var sql = $"SELECT count(*) FROM \"{table}\"" + (where is null ? string.Empty : $" WHERE {where}");
        await using var command = new NpgsqlCommand(sql, connection);
        return Convert.ToInt32(await command.ExecuteScalarAsync());
    }

    private static async Task ExecAsync(string sql)
    {
        await using var connection = new NpgsqlConnection(ModelsAppFactory.DbConnection);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        await command.ExecuteNonQueryAsync();
    }

    /// <summary>Seeds a Models row in the given state (no API can create these).</summary>
    private static async Task<string> SeedModelAsync(
        string ownerId,
        ModelStatus status,
        string? failureCode,
        string? failureReason,
        int minutesAgo = 0)
    {
        var id = Guid.NewGuid();
        var at = DateTime.UtcNow.AddMinutes(-minutesAgo);
        await using var connection = new NpgsqlConnection(ModelsAppFactory.DbConnection);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(
            "INSERT INTO \"Models\" (id, owner_id, name, status, original_object_key, " +
            " original_file_name, content_type, size_bytes, created_at, updated_at, " +
            " failure_code, failure_reason) VALUES (@id, @owner, 'seeded.glb', @status, @key, " +
            " 'seeded.glb', 'model/gltf-binary', 12, @at, @at, @code, @reason)", connection);
        command.Parameters.Add(new NpgsqlParameter("@id", id));
        command.Parameters.Add(new NpgsqlParameter("@owner", ownerId));
        command.Parameters.Add(new NpgsqlParameter("@status", status.ToString()));
        command.Parameters.Add(new NpgsqlParameter("@key", $"{ownerId}/{id}/original/seeded.glb"));
        command.Parameters.Add(new NpgsqlParameter("@at", at));
        command.Parameters.Add(new NpgsqlParameter("@code", (object?)failureCode ?? DBNull.Value));
        command.Parameters.Add(new NpgsqlParameter("@reason", (object?)failureReason ?? DBNull.Value));
        await command.ExecuteNonQueryAsync();
        return id.ToString();
    }

    private static async Task<bool> WaitForAsync(Func<bool> condition, TimeSpan timeout)
        => await WaitForAsync(() => Task.FromResult(condition()), timeout);

    private static async Task<bool> WaitForAsync(Func<Task<bool>> condition, TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (DateTime.UtcNow < deadline)
        {
            if (await condition())
            {
                return true;
            }

            await Task.Delay(150);
        }

        return await condition();
    }
}

/// <summary>Session-wide view of what the bus actually delivered.</summary>
public sealed class UploadedRecorder
{
    private readonly ConcurrentQueue<ModelUploaded> _messages = new();

    public int Count => _messages.Count;

    public IReadOnlyList<ModelUploaded> Messages => _messages.ToArray();

    public ModelUploaded Single() => _messages.Single();

    public void Add(ModelUploaded message) => _messages.Enqueue(message);
}

/// <summary>
/// The publisher the application resolves: the real MassTransit one, unless a
/// test injects a failure or wants the publishes counted without a broker.
/// </summary>
public sealed class RecordingPublisherProxy : IModelEventPublisher
{
    private readonly ThrowingPublisher _throwing;
    private readonly MassTransitModelEventPublisher _massTransit;
    private readonly RecordingPublisher _recording;

    public RecordingPublisherProxy(
        ThrowingPublisher throwing,
        MassTransitModelEventPublisher massTransit,
        RecordingPublisher recording)
    {
        _throwing = throwing;
        _massTransit = massTransit;
        _recording = recording;
    }

    public async Task PublishUploadedAsync(Model model, CancellationToken cancellationToken = default, string? reprocess = null)
    {
        if (_throwing.Armed)
        {
            await _throwing.PublishUploadedAsync(model, cancellationToken, reprocess);
        }

        _recording.Record(model);
        await _massTransit.PublishUploadedAsync(model, cancellationToken, reprocess);
    }

    public async Task PublishTextureUpdatedAsync(
        Model model,
        IReadOnlyList<ModelTexture> textures,
        CancellationToken cancellationToken = default)
    {
        if (_throwing.Armed)
        {
            throw new InvalidOperationException("test: publish failed");
        }

        _recording.Record(model);
        await _massTransit.PublishTextureUpdatedAsync(model, textures, cancellationToken);
    }

    public async Task PublishAtlasRequestedAsync(
        Model model,
        ModelAtlas atlas,
        int maxAtlasSize,
        int maxTriangles,
        CancellationToken cancellationToken = default)
    {
        if (_throwing.Armed)
        {
            throw new InvalidOperationException("test: publish failed");
        }

        _recording.Record(model);
        await _massTransit.PublishAtlasRequestedAsync(
            model, atlas, maxAtlasSize, maxTriangles, cancellationToken);
    }
}

/// <summary>A publisher that fails the way a broken S3/SMTP/broker call would.</summary>
public sealed class ThrowingPublisher
{
    public bool Armed { get; set; }

    public Task PublishUploadedAsync(Model model, CancellationToken cancellationToken = default, string? reprocess = null)
        => throw new InvalidOperationException("test: publish failed");
}

/// <summary>Counts publishes without needing a broker.</summary>
public sealed class RecordingPublisher
{
    private readonly ConcurrentQueue<Guid> _published = new();

    public int Count => _published.Count;

    public static RecordingPublisher Reset(ModelsAppFactory factory)
    {
        var publisher = factory.Services.GetRequiredService<RecordingPublisher>();
        while (publisher._published.TryDequeue(out _))
        {
        }

        factory.Services.GetRequiredService<ThrowingPublisher>().Armed = false;
        return publisher;
    }

    public void Record(Model model) => _published.Enqueue(model.id);
}

/// <summary>Records the ModelUploaded events the bus delivers.</summary>
public sealed class RecordingUploadedConsumer : IConsumer<ModelUploaded>
{
    private readonly UploadedRecorder _recorder;

    public RecordingUploadedConsumer(UploadedRecorder recorder) => _recorder = recorder;

    public Task Consume(ConsumeContext<ModelUploaded> context)
    {
        _recorder.Add(context.Message);
        return Task.CompletedTask;
    }
}

/// <summary>The contract constants the tests assert against.</summary>
internal static class MessagingOptionsContract
{
    public const int SchemaVersion = 1;
}
