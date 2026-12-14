using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace ThreePaint.Models.Migrations
{
    /// <summary>
    /// Step 6.5c-3: a paint version paints several materials, so a texture row
    /// is (model, version, materialIndex) with its own PNG, and the identity of
    /// a version is no longer the version number alone (ADR 0010 поправка
    /// 6.5c-3). Existing rows were single-material saves: they default to 0.
    /// </summary>
    [DbContext(typeof(AppDbContext))]
    [Migration("20261214120000_TextureMaterialIndex")]
    public partial class TextureMaterialIndex : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<int>(
                name: "material_index",
                table: "ModelTextures",
                type: "integer",
                nullable: false,
                defaultValue: 0);

            migrationBuilder.DropIndex(
                name: "IX_ModelTextures_model_id_kind_version",
                table: "ModelTextures");

            migrationBuilder.CreateIndex(
                name: "IX_ModelTextures_model_id_version_material_index",
                table: "ModelTextures",
                columns: new[] { "model_id", "version", "material_index" },
                unique: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_ModelTextures_model_id_version_material_index",
                table: "ModelTextures");

            // A rollback can only keep one row per version: the multi-material
            // rows of a version are dropped before the old unique index returns.
            migrationBuilder.Sql(
                """
                DELETE FROM "ModelTextures" a
                USING "ModelTextures" b
                WHERE a.model_id = b.model_id AND a.version = b.version
                  AND a.material_index > b.material_index;
                """);

            migrationBuilder.CreateIndex(
                name: "IX_ModelTextures_model_id_kind_version",
                table: "ModelTextures",
                columns: new[] { "model_id", "kind", "version" },
                unique: true);

            migrationBuilder.DropColumn(name: "material_index", table: "ModelTextures");
        }
    }
}
