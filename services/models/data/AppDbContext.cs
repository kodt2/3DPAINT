using ThreePaint.Models.Entities;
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

            // (owner_id, original_file_name) stays unique: the upload flow
            // deduplicates names per owner ("name (1)" suffix).
            entity.HasIndex(f => new { f.owner_id, f.original_file_name }).IsUnique();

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
    }

    // The table was adapted in place from the legacy UserFiles in step 5.1
    // (migration ModelsTargetEntity, ADR 0020): same rows, target schema
    // of ARCHITECTURE.md §4.2.
    public DbSet<Model> Models => Set<Model>();
}
