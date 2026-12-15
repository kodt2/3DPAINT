using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace ThreePaint.Models.Migrations
{
    /// <summary>
    /// Step 6.5d-4a (ADR 0027): the temporary drawing unwrap of a model.
    ///
    /// <para>
    /// One row per (model, atlas_version): the unwrap is built once and every
    /// later paint version references it, so rollback/undo cannot paint
    /// different texels of the same surface. <c>targets</c> and <c>metrics</c>
    /// are jsonb because they are written once by Processing and only read
    /// back as a whole (no query by material).
    /// </para>
    /// </summary>
    [DbContext(typeof(AppDbContext))]
    [Migration("20261215090000_ModelAtlas")]
    public partial class ModelAtlas : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "ModelAtlases",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    model_id = table.Column<Guid>(type: "uuid", nullable: false),
                    atlas_version = table.Column<int>(type: "integer", nullable: false),
                    status = table.Column<string>(type: "character varying(16)", maxLength: 16, nullable: false),
                    glb_key = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: true),
                    targets = table.Column<string>(type: "jsonb", nullable: true),
                    metrics = table.Column<string>(type: "jsonb", nullable: true),
                    failure_code = table.Column<string>(type: "character varying(50)", maxLength: 50, nullable: true),
                    failure_reason = table.Column<string>(type: "text", nullable: true),
                    created_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                    updated_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_ModelAtlases", x => x.id);
                });

            migrationBuilder.CreateIndex(
                name: "IX_ModelAtlases_model_id_atlas_version",
                table: "ModelAtlases",
                columns: new[] { "model_id", "atlas_version" },
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_ModelAtlases_model_id_status",
                table: "ModelAtlases",
                columns: new[] { "model_id", "status" });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(name: "ModelAtlases");
        }
    }
}
