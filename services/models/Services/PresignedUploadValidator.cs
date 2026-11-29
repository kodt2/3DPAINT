using System.Buffers.Binary;
using System.Text;
using System.Text.RegularExpressions;

namespace ThreePaint.Models.Services;

/// <summary>
/// Validation for the presigned upload request (step 5.2, ADR 0021) and the
/// GLB header check used by the complete flow.
///
/// Every request validator returns <c>null</c> on success and a user-facing
/// (Russian) message on failure, so the controller maps the result to a
/// single 400 ProblemDetails. The client never supplies the S3 object key:
/// it is built server-side from the owner, the model id and the sanitized
/// file name (<see cref="BuildObjectKey"/>).
/// </summary>
public static class PresignedUploadValidator
{
    public const int MaxNameLength = 255;
    public const int MaxFileNameLength = 255;
    public const int GlbHeaderSize = 12;

    private static readonly Regex ContentTypePattern = new(
        @"^[A-Za-z0-9!#$&^_.+-]+/[A-Za-z0-9!#$&^_.+-]+$",
        RegexOptions.Compiled);

    public static string? ValidateName(string? name)
    {
        if (string.IsNullOrWhiteSpace(name))
        {
            return "Укажите название модели.";
        }

        if (name.Trim().Length > MaxNameLength)
        {
            return $"Название модели должно быть не длиннее {MaxNameLength} символов.";
        }

        // The name is stored verbatim in the database and shown in the UI;
        // control characters (including NUL) would either be rejected by the
        // database (500) or break the UI. Reject them explicitly (400).
        if (name.Any(ch => char.IsControl(ch)))
        {
            return "Название модели содержит недопустимые символы.";
        }

        return null;
    }

    /// <summary>
    /// Sanitizes the client's file name: base name only (no path segments,
    /// both separator flavors), Unicode-normalized (NFC), control characters
    /// stripped, at most <see cref="MaxFileNameLength"/> characters, and the
    /// extension must be one of the allowed ones (the same list the SPA and
    /// the v1 upload use — UploadOptions.AllowedExtensions).
    /// </summary>
    public static string? ValidateFileName(
        string? fileName,
        IReadOnlyList<string> allowedExtensions,
        out string sanitized)
    {
        sanitized = string.Empty;

        if (string.IsNullOrWhiteSpace(fileName))
        {
            return "Укажите имя файла.";
        }

        // Base name only: a path (any separator flavor) is not a file name.
        var baseName = Path.GetFileName(fileName.Replace('\\', '/'));

        // NFC normalization + drop control characters (a file name is
        // metadata shown in the UI and part of the object key).
        baseName = new string(baseName.Normalize(NormalizationForm.FormC)
            .Where(ch => !char.IsControl(ch))
            .ToArray())
            .Trim();

        if (baseName.Length == 0)
        {
            return "Некорректное имя файла.";
        }

        if (baseName.Length > MaxFileNameLength)
        {
            return $"Имя файла слишком длинное (максимум {MaxFileNameLength} символов).";
        }

        var extension = Path.GetExtension(baseName);
        if (string.IsNullOrEmpty(extension)
            || !allowedExtensions.Any(e => string.Equals(e, extension, StringComparison.OrdinalIgnoreCase)))
        {
            return $"Поддерживаются только файлы: {string.Join(", ", allowedExtensions)}.";
        }

        sanitized = baseName;
        return null;
    }

    public static string? ValidateSize(long? sizeBytes, long maxBytes)
    {
        if (sizeBytes is null or <= 0)
        {
            return "Размер файла должен быть больше 0 байт.";
        }

        if (sizeBytes > maxBytes)
        {
            return $"Размер файла превышает лимит {maxBytes} байт.";
        }

        return null;
    }

    public static string? ValidateContentType(string? contentType)
    {
        if (string.IsNullOrWhiteSpace(contentType))
        {
            return "Укажите MIME-тип файла (например, model/gltf-binary).";
        }

        if (!ContentTypePattern.IsMatch(contentType))
        {
            return "Некорректный MIME-тип.";
        }

        return null;
    }

    /// <summary>
    /// Server-side object key for a presigned upload. The client never
    /// chooses the key (no cross-tenant writes, no bucket pollution):
    /// {ownerId}/{modelId}/original/{sanitizedName}.
    /// </summary>
    public static string BuildObjectKey(string ownerId, Guid modelId, string sanitizedFileName)
        => $"{ownerId}/{modelId}/original/{sanitizedFileName}";

    /// <summary>
    /// GLB container header check — the same depth as the v1 upload
    /// (FileStorageService.ValidateGlbFile): glTF magic, version 2, and the
    /// declared total length within [12, objectSize]. <paramref name="head"/>
    /// is the first bytes of the object (up to 12); a shorter read means a
    /// sub-12-byte object, which cannot be a GLB. Returns a user-facing
    /// message or null.
    /// </summary>
    public static string? ValidateGlbHeader(ReadOnlySpan<byte> head, long objectSize)
    {
        if (head.Length < GlbHeaderSize)
        {
            return "Файл повреждён: GLB-файл слишком мал, чтобы содержать заголовок.";
        }

        if (head[0] != 'g' || head[1] != 'l' || head[2] != 'T' || head[3] != 'F')
        {
            return "Файл не является GLB: заголовок не соответствует контейнеру glTF.";
        }

        var version = BinaryPrimitives.ReadInt32LittleEndian(head.Slice(4, 4));
        if (version != 2)
        {
            return $"Файл не является GLB: версия glTF {version} не поддерживается.";
        }

        var totalLength = BinaryPrimitives.ReadInt32LittleEndian(head.Slice(8, 4));
        if (totalLength < GlbHeaderSize)
        {
            return "Файл повреждён: длина в заголовке GLB некорректна.";
        }

        if (totalLength > objectSize)
        {
            return "Файл повреждён: длина в заголовке GLB больше размера файла.";
        }

        return null;
    }
}
