using LoginAndReg.Models.Entities;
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
        modelBuilder.Entity<UserFile>(entity =>
        {
            entity.Property(f => f.storage_path).IsRequired().HasMaxLength(500);
            entity.Property(f => f.thumbnail_path).HasMaxLength(500);
            entity.Property(f => f.file_name).IsRequired().HasMaxLength(255);

            entity.HasIndex(f => f.user_id);
            entity.HasIndex(f => new { f.user_id, f.file_name }).IsUnique();

            // No FK to any users table: user_id is a string owner id —
            // the Auth service's sub (lower-case GUID). Legacy rows keep
            // their numeric string owners (orphaned since 4.3b). Auth users
            // are not in this database (ADR 0018). The legacy Users/Persons
            // tables were dropped in step 4.3c.2 (migration
            // DropUsersAndPersons, ADR 0018 §16).
        });
    }

    // The legacy User/Person entities were removed from the model in step
    // 4.3c.2 (ADR 0018 §16): the DropUsersAndPersons migration drops the
    // Users/Persons tables. User data belongs to the Auth service.
    public DbSet<UserFile> UserFiles => Set<UserFile>();
}
