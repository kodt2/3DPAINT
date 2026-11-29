using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace ThreePaint.Models.Migrations
{
    /// <inheritdoc />
    public partial class ModelsFileNameIndexNonUnique : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_Models_owner_id_original_file_name",
                table: "Models");

            migrationBuilder.CreateIndex(
                name: "IX_Models_owner_id_original_file_name",
                table: "Models",
                columns: new[] { "owner_id", "original_file_name" });
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_Models_owner_id_original_file_name",
                table: "Models");

            migrationBuilder.CreateIndex(
                name: "IX_Models_owner_id_original_file_name",
                table: "Models",
                columns: new[] { "owner_id", "original_file_name" },
                unique: true);
        }
    }
}
