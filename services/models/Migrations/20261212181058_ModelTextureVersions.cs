using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace ThreePaint.Models.Migrations
{
    /// <inheritdoc />
    public partial class ModelTextureVersions : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.CreateTable(
                name: "ModelTextures",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    model_id = table.Column<Guid>(type: "uuid", nullable: false),
                    version = table.Column<int>(type: "integer", nullable: false),
                    kind = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    status = table.Column<string>(type: "character varying(16)", maxLength: 16, nullable: false),
                    object_key = table.Column<string>(type: "character varying(500)", maxLength: 500, nullable: false),
                    size_bytes = table.Column<long>(type: "bigint", nullable: false),
                    width = table.Column<int>(type: "integer", nullable: false),
                    height = table.Column<int>(type: "integer", nullable: false),
                    restored_from_version = table.Column<int>(type: "integer", nullable: true),
                    pinned = table.Column<bool>(type: "boolean", nullable: false),
                    created_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: false),
                    updated_at = table.Column<DateTime>(type: "timestamp with time zone", nullable: false)
                },
                constraints: table =>
                {
                    table.PrimaryKey("PK_ModelTextures", x => x.id);
                });

            migrationBuilder.CreateIndex(
                name: "IX_ModelTextures_model_id_kind_version",
                table: "ModelTextures",
                columns: new[] { "model_id", "kind", "version" },
                unique: true);

            migrationBuilder.CreateIndex(
                name: "IX_ModelTextures_model_id_status",
                table: "ModelTextures",
                columns: new[] { "model_id", "status" });

            migrationBuilder.CreateIndex(
                name: "IX_ModelTextures_model_id_version",
                table: "ModelTextures",
                columns: new[] { "model_id", "version" },
                descending: new[] { false, true });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(
                name: "ModelTextures");
        }
    }
}
