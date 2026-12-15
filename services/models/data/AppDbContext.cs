using ThreePaint.Models.Entities;
using MassTransit;
using Microsoft.EntityFrameworkCore;

public class AppDbContext : DbContext
{
    public AppDbContext(DbContextOptions<AppDbContext> options) : base(options)
    {
    }

    protected override void OnConfiguring(DbContextOptionsBuilder optionsBuilder)
    {
        if (!optionsBuilder.IsConfigured)
        {
            optionsBuilder.LogTo(Console.WriteLine, Microsoft.Extensions.Logging.LogLevel.Information);
        }
    }

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.Entity<Model>(entity =>
        {
            entity.Property(f => f.name).IsRequired().HasMaxLength(255);
            entity.Property(f => f.original_file_name).IsRequired().HasMaxLength(255);
            entity.Property(f => f.original_object_key).IsRequired().HasMaxLength(500);
            entity.Property(f => f.glb_object_key).HasMaxLength(500);
            entity.Property(f => f.preview_object_key).HasMaxLength(500);
            entity.Property(f => f.content_type).IsRequired().HasMaxLength(100);
            entity.Property(f => f.failure_code).HasMaxLength(50);

            // The status is stored as its string name (readable in SQL); the
            // allowed transitions live in ModelStatusMachine (ARCHITECTURE.md §5).
            entity.Property(f => f.status).HasConversion<string>();

            // Bounding box is a JSON document (the processing step fills it,
            // Phase 6); jsonb keeps it indexable/queryable later.
            entity.Property(f => f.bounding_box).HasColumnType("jsonb");

            // (owner_id, original_file_name) is NON-unique (step 5.2, person
            // decision 2026-11-30): duplicate names are allowed — the object
            // key is built from {ownerId}/{modelId}/original/..., so the file
            // name is only cosmetic. The v1 upload still deduplicates names
            // in code ("name (1)" suffix) for library readability.
            entity.HasIndex(f => new { f.owner_id, f.original_file_name });

            // The library list query: WHERE owner_id = @o ORDER BY
            // created_at DESC (id is the deterministic tiebreaker).
            entity.HasIndex(f => new { f.owner_id, f.created_at }).IsDescending(false, true);

            // Background jobs scan by status (Pending cleanup, dispatching).
            entity.HasIndex(f => f.status);
            // No FK to any users table: owner_id is a string owner id —
            // the Auth service's sub (lower-case GUID). Legacy rows kept
            // their numeric string owners (orphaned since 4.3b). Auth users
            // are not in this database (ADR 0018). The legacy Users/Persons
            // tables were dropped in step 4.3c.2 (migration
            // DropUsersAndPersons, ADR 0018 §16).
        });

        modelBuilder.Entity<ModelTexture>(entity =>
        {
            entity.Property(f => f.kind).IsRequired().HasMaxLength(32);
            entity.Property(f => f.object_key).IsRequired().HasMaxLength(500);
            // Step 6.5c-1: per-version artifacts (nullable until the rebuild ran).
            entity.Property(f => f.glb_key).HasMaxLength(500);
            entity.Property(f => f.preview_key).HasMaxLength(500);
            entity.Property(f => f.status).HasConversion<string>().HasMaxLength(16);

            // Step 6.5c-3: a version is a set of material rows, so the identity
            // is (model, version, materialIndex) — the number still identifies
            // the object key prefix and is what the client sends as baseVersion.
            entity.HasIndex(f => new { f.model_id, f.version, f.material_index }).IsUnique();

            // The hot queries: "current paint of this model" and the retention
            // sweep ("oldest rows of this model").
            entity.HasIndex(f => new { f.model_id, f.status });
            entity.HasIndex(f => new { f.model_id, f.version }).IsDescending(false, true);
        });

        modelBuilder.Entity<ModelAtlas>(entity =>
        {
            // Step 6.5d-4a (ADR 0027): one unwrap per (model, algorithm version).
            // The unwrap is built once and reused by every paint version; a new
            // algorithm version is a new row, never an in-place rewrite.
            entity.Property(f => f.status).HasConversion<string>().HasMaxLength(16);
            entity.Property(f => f.glb_key).HasMaxLength(500);
            entity.Property(f => f.failure_code).HasMaxLength(50);
            entity.Property(f => f.targets).HasColumnType("jsonb");
            entity.Property(f => f.metrics).HasColumnType("jsonb");
            entity.HasIndex(f => new { f.model_id, f.atlas_version }).IsUnique();
            // The hot query: "the atlas of this model" and the pending sweep.
            entity.HasIndex(f => new { f.model_id, f.status });
        });

        modelBuilder.Entity<ProcessedEvent>(entity =>
        {
            // eventId is the primary key: a duplicate delivery violates it and
            // the consumer turns into a no-op (see the entities' docs).
            entity.HasKey(f => f.event_id);
            entity.Property(f => f.event_id).HasMaxLength(64);
            entity.Property(f => f.processed_at).IsRequired();
        });

        // MassTransit EF Outbox (ADR 0023 §Outbox): OutboxMessage/OutboxState
        // carry the events Models publishes in the same transaction as its own
        // writes, InboxState is the bus-level delivery bookkeeping of the
        // outbox dispatcher.
        modelBuilder.AddInboxStateEntity();
        modelBuilder.AddOutboxMessageEntity();
        modelBuilder.AddOutboxStateEntity();
    }

    // The table was adapted in place from the legacy UserFiles in step 5.1
    // (migration ModelsTargetEntity, ADR 0020): same rows, target schema
    // of ARCHITECTURE.md §4.2.
    public DbSet<Model> Models => Set<Model>();
    public DbSet<ModelTexture> ModelTextures => Set<ModelTexture>();
    public DbSet<ModelAtlas> ModelAtlases => Set<ModelAtlas>();

    /// <summary>
    /// Consumer idempotency markers (step 6.1, ADR 0023): written in the same
    /// transaction as the status change they accompany.
    /// </summary>
    public DbSet<ProcessedEvent> ProcessedEvents => Set<ProcessedEvent>();
}
