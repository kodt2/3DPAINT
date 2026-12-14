using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace ThreePaint.Models.Migrations
{
    /// <summary>
    /// Step 6.5c-3: UV analysis of a processed model. Tiling and overlapping
    /// unwraps make a stroke appear in several places — a property of the
    /// model, so the UI warns about it instead of blaming the brush
    /// (ADR 0010 поправка 6.5c-3). Nullable: models processed before this step
    /// have no values until they are re-analysed.
    /// </summary>
    [DbContext(typeof(AppDbContext))]
    [Migration("20261214120100_ModelUvAnalysis")]
    public partial class ModelUvAnalysis : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<double>(
                name: "uv_out_of_range",
                table: "Models",
                type: "double precision",
                nullable: true);

            migrationBuilder.AddColumn<double>(
                name: "uv_overlap_ratio",
                table: "Models",
                type: "double precision",
                nullable: true);

            migrationBuilder.AddColumn<bool>(
                name: "uv_tiled",
                table: "Models",
                type: "boolean",
                nullable: true);

            migrationBuilder.AddColumn<bool>(
                name: "uv_overlap",
                table: "Models",
                type: "boolean",
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(name: "uv_out_of_range", table: "Models");
            migrationBuilder.DropColumn(name: "uv_overlap_ratio", table: "Models");
            migrationBuilder.DropColumn(name: "uv_tiled", table: "Models");
            migrationBuilder.DropColumn(name: "uv_overlap", table: "Models");
        }
    }
}
