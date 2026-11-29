using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace ThreePaint.Models.Migrations
{
    /// <summary>
    /// Adapts the legacy <c>UserFiles</c> table in place to the target
    /// <c>Model</c> entity of ARCHITECTURE.md §4.2 (step 5.1, ADR 0020):
    /// the table and the legacy columns are renamed, the new columns are
    /// added nullable, backfilled from the legacy data and tightened to
    /// NOT NULL. No row is deleted or rewritten beyond the backfill;
    /// existing rows become finished v1 uploads (status = 'Ready').
    ///
    /// PostgreSQL does not rename dependent indexes together with the
    /// table/columns, so the legacy index names are dropped and recreated
    /// with the conventional names.
    /// </summary>
    public partial class ModelsTargetEntity : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.RenameTable(
                name: "UserFiles",
                newName: "Models");

            // PostgreSQL keeps the legacy index names across the renames;
            // drop them here and recreate them with the conventional names
            // below.
            migrationBuilder.DropIndex(
                name: "IX_UserFiles_user_id_file_name",
                table: "Models");

            migrationBuilder.DropIndex(
                name: "IX_UserFiles_user_id",
                table: "Models");

            migrationBuilder.RenameColumn(
                name: "user_id",
                table: "Models",
                newName: "owner_id");

            migrationBuilder.RenameColumn(
                name: "file_name",
                table: "Models",
                newName: "original_file_name");

            migrationBuilder.RenameColumn(
                name: "storage_path",
                table: "Models",
                newName: "original_object_key");

            migrationBuilder.RenameColumn(
                name: "thumbnail_path",
                table: "Models",
                newName: "preview_object_key");

            migrationBuilder.RenameColumn(
                name: "file_size",
                table: "Models",
                newName: "size_bytes");

            // New target columns, added nullable first so the backfill
            // below works on any data set.
            migrationBuilder.AddColumn<string>(
                name: "description",
                table: "Models",
                type: "text",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "failure_code",
                table: "Models",
                type: "character varying(50)",
                maxLength: 50,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "failure_reason",
                table: "Models",
                type: "text",
                nullable: true);

            migrationBuilder.AddColumn<bool>(
                name: "has_uv",
                table: "Models",
                type: "boolean",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "glb_object_key",
                table: "Models",
                type: "character varying(500)",
                maxLength: 500,
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "name",
                table: "Models",
                type: "character varying(255)",
                maxLength: 255,
                nullable: true);

            migrationBuilder.AddColumn<int>(
                name: "face_count",
                table: "Models",
                type: "integer",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "content_type",
                table: "Models",
                type: "character varying(100)",
                maxLength: 100,
                nullable: true);

            migrationBuilder.AddColumn<int>(
                name: "vertex_count",
                table: "Models",
                type: "integer",
                nullable: true);

            migrationBuilder.AddColumn<DateTime>(
                name: "updated_at",
                table: "Models",
                type: "timestamp with time zone",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "bounding_box",
                table: "Models",
                type: "jsonb",
                nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "status",
                table: "Models",
                type: "text",
                nullable: true);

            // Data adaptation: every existing row is a finished v1 GLB
            // upload (the legacy flow was atomic — the row existed only
            // after the bytes were final in storage).
            migrationBuilder.Sql(
                "UPDATE \"Models\" SET name = original_file_name");

            migrationBuilder.Sql(
                "UPDATE \"Models\" SET status = 'Ready'");

            migrationBuilder.Sql(
                "UPDATE \"Models\" SET glb_object_key = original_object_key");

            migrationBuilder.Sql(
                "UPDATE \"Models\" SET content_type = 'application/octet-stream'");

            migrationBuilder.Sql(
                "UPDATE \"Models\" SET updated_at = created_at");

            // Backfill done — tighten to the target schema.
            migrationBuilder.AlterColumn<string>(
                name: "name",
                table: "Models",
                type: "character varying(255)",
                maxLength: 255,
                nullable: false,
                oldClrType: typeof(string),
                oldType: "character varying(255)",
                oldMaxLength: 255,
                oldNullable: true);

            migrationBuilder.AlterColumn<string>(
                name: "status",
                table: "Models",
                type: "text",
                nullable: false,
                oldClrType: typeof(string),
                oldType: "text",
                oldNullable: true);

            migrationBuilder.AlterColumn<string>(
                name: "content_type",
                table: "Models",
                type: "character varying(100)",
                maxLength: 100,
                nullable: false,
                oldClrType: typeof(string),
                oldType: "character varying(100)",
                oldMaxLength: 100,
                oldNullable: true);

            migrationBuilder.AlterColumn<DateTime>(
                name: "updated_at",
                table: "Models",
                type: "timestamp with time zone",
                nullable: false,
                oldClrType: typeof(DateTime),
                oldType: "timestamp with time zone",
                oldNullable: true);

            // (owner_id, original_file_name) stays unique: the upload flow
            // deduplicates names per owner.
            migrationBuilder.CreateIndex(
                name: "IX_Models_owner_id_original_file_name",
                table: "Models",
                columns: new[] { "owner_id", "original_file_name" },
                unique: true);

            // The library list query: WHERE owner_id = @o ORDER BY
            // created_at DESC.
            migrationBuilder.CreateIndex(
                name: "IX_Models_owner_id_created_at",
                table: "Models",
                columns: new[] { "owner_id", "created_at" },
                descending: new[] { false, true });

            // Background jobs scan by status.
            migrationBuilder.CreateIndex(
                name: "IX_Models_status",
                table: "Models",
                column: "status");
        }

        /// <inheritdoc />
        /// <remarks>
        /// Reversible: the renamed table/columns come back with their
        /// legacy names and the 5.1 columns are dropped. Only the 5.1
        /// data (the name/status backfill and any status changes made
        /// after the migration) is lost; the original legacy values are
        /// preserved because they live in the renamed columns.
        /// </remarks>
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "IX_Models_status",
                table: "Models");

            migrationBuilder.DropIndex(
                name: "IX_Models_owner_id_created_at",
                table: "Models");

            migrationBuilder.DropIndex(
                name: "IX_Models_owner_id_original_file_name",
                table: "Models");

            migrationBuilder.DropColumn(
                name: "description",
                table: "Models");

            migrationBuilder.DropColumn(
                name: "failure_code",
                table: "Models");

            migrationBuilder.DropColumn(
                name: "failure_reason",
                table: "Models");

            migrationBuilder.DropColumn(
                name: "has_uv",
                table: "Models");

            migrationBuilder.DropColumn(
                name: "glb_object_key",
                table: "Models");

            migrationBuilder.DropColumn(
                name: "name",
                table: "Models");

            migrationBuilder.DropColumn(
                name: "face_count",
                table: "Models");

            migrationBuilder.DropColumn(
                name: "content_type",
                table: "Models");

            migrationBuilder.DropColumn(
                name: "vertex_count",
                table: "Models");

            migrationBuilder.DropColumn(
                name: "updated_at",
                table: "Models");

            migrationBuilder.DropColumn(
                name: "bounding_box",
                table: "Models");

            migrationBuilder.DropColumn(
                name: "status",
                table: "Models");

            migrationBuilder.RenameColumn(
                name: "owner_id",
                table: "Models",
                newName: "user_id");

            migrationBuilder.RenameColumn(
                name: "original_file_name",
                table: "Models",
                newName: "file_name");

            migrationBuilder.RenameColumn(
                name: "original_object_key",
                table: "Models",
                newName: "storage_path");

            migrationBuilder.RenameColumn(
                name: "preview_object_key",
                table: "Models",
                newName: "thumbnail_path");

            migrationBuilder.RenameColumn(
                name: "size_bytes",
                table: "Models",
                newName: "file_size");

            migrationBuilder.RenameTable(
                name: "Models",
                newName: "UserFiles");

            migrationBuilder.CreateIndex(
                name: "IX_UserFiles_user_id",
                table: "UserFiles",
                column: "user_id");

            migrationBuilder.CreateIndex(
                name: "IX_UserFiles_user_id_file_name",
                table: "UserFiles",
                columns: new[] { "user_id", "file_name" },
                unique: true);
        }
    }
}
