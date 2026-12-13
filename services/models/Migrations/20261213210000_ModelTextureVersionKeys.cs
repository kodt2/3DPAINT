using Microsoft.EntityFrameworkCore.Infrastructure;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace ThreePaint.Models.Migrations
{
    /// <summary>
    /// Step 6.5c: per-version artifacts of a painted texture version. The
    /// rebuild writes <c>processed/v{N}/model.glb</c> and
    /// <c>preview/v{N}/preview.webp</c>; the row remembers both so the viewer
    /// can show any version later (ADR 0010 §10).
    /// </summary>
    [DbContext(typeof(AppDbContext))]
    [Migration("20261213210000_ModelTextureVersionKeys")]
    public partial class ModelTextureVersionKeys : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "glb_key",
                table: "ModelTextures",
                type: "character varying(500)",
                maxLength: 500,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "preview_key",
                table: "ModelTextures",
                type: "character varying(500)",
                maxLength: 500,
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(name: "glb_key", table: "ModelTextures");
            migrationBuilder.DropColumn(name: "preview_key", table: "ModelTextures");
        }
    }
}
