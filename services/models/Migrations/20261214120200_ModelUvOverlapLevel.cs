using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace ThreePaint.Models.Migrations
{
    /// <summary>
    /// Step 6.5c-3: severity of the UV overlap ("none" | "symmetric" | "strong").
    /// The thresholds are Processing's (UV_OVERLAP_THRESHOLD=2,
    /// UV_OVERLAP_STRONG_THRESHOLD=5), so the model stores the resulting level
    /// and the UI never duplicates the numbers.
    /// </summary>
    [DbContext(typeof(AppDbContext))]
    [Migration("20261214120200_ModelUvOverlapLevel")]
    public partial class ModelUvOverlapLevel : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "uv_overlap_level",
                table: "Models",
                type: "text",
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(name: "uv_overlap_level", table: "Models");
        }
    }
}
