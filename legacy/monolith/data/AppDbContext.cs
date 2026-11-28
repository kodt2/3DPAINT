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
        modelBuilder.Entity<Person>()
            .Property(p => p.birth_date)
            .HasColumnType("date");

        modelBuilder.Entity<User>()
            .HasIndex(u => u.login)
            .IsUnique();

        modelBuilder.Entity<UserFile>(entity =>
        {
            entity.Property(f => f.storage_path).IsRequired().HasMaxLength(500);
            entity.Property(f => f.thumbnail_path).HasMaxLength(500);
            entity.Property(f => f.file_name).IsRequired().HasMaxLength(255);

            entity.HasIndex(f => f.user_id);
            entity.HasIndex(f => new { f.user_id, f.file_name }).IsUnique();

            // No FK to Users since step 4.3a: user_id is a string owner id —
            // the Auth service's sub (lower-case GUID). Legacy rows keep
            // their numeric string owners (orphaned since 4.3b). Auth users
            // are not in this database (ADR 0018).
        });
    }

    // FROZEN (step 4.3c.1, ADR 0018 §15): the Users/Persons tables still
    // exist in the database (local dev accounts; orphaned numeric
    // UserFile owners). No monolith code reads or writes them anymore —
    // user data lives in the Auth service. The entities stay in the EF
    // model only because the Migrations ModelSnapshot references them;
    // the tables are dropped in step 4.3c.2 as a separate migration.
    public DbSet<User> Users => Set<User>();
    public DbSet<Person> Persons => Set<Person>();

    public DbSet<UserFile> UserFiles => Set<UserFile>();
}
