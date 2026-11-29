using System.Security.Claims;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;

namespace ThreePaint.Models.Controllers;

[Authorize]
[ApiController]
[Route("api/files")]
public class UserFilesController : ControllerBase
{
    private readonly AppDbContext _context;
    private readonly IFileStorageService _fileStorageService;

    public UserFilesController(AppDbContext context, IFileStorageService fileStorageService)
    {
        _context = context;
        _fileStorageService = fileStorageService;
    }

    [HttpGet]
    public async Task<IActionResult> GetMyFiles(CancellationToken cancellationToken)
    {
        var owner = CurrentOwner.Resolve(User);
        if (owner is null)
        {
            return Unauthorized();
        }

        var files = await _fileStorageService.GetUserFilesAsync(owner, cancellationToken);
        var response = new List<object>(files.Count);

        foreach (var model in files)
        {
            var fileUrl = await _fileStorageService.GetFileUrlAsync(model.original_object_key, cancellationToken);
            string? thumbnailUrl = null;
            if (!string.IsNullOrWhiteSpace(model.preview_object_key))
            {
                thumbnailUrl = await _fileStorageService.GetFileUrlAsync(model.preview_object_key, cancellationToken);
            }

            response.Add(new
            {
                id = model.id,
                fileName = model.name,
                fileSize = model.size_bytes,
                createdAt = model.created_at,
                previewUrl = fileUrl,
                thumbnailUrl
            });
        }

        return Ok(response);
    }

    // No [RequestSizeLimit] here: the limit is configured once from
    // MAX_UPLOAD_BYTES (ADR 0015) and enforced by Kestrel/FormOptions
    // (body level) and by FileStorageService (file level, readable 413).
    [HttpPost("upload")]
    public async Task<IActionResult> Upload([FromForm] IFormFile? file, CancellationToken cancellationToken)
    {
        if (file is null)
        {
            return BadRequest(new { message = "Файл не передан." });
        }

        var owner = CurrentOwner.Resolve(User);
        if (owner is null)
        {
            return Unauthorized();
        }

        try
        {
            var saved = await _fileStorageService.UploadFileAsync(owner, file, cancellationToken);
            var fileUrl = await _fileStorageService.GetFileUrlAsync(saved.original_object_key, cancellationToken);
            var thumbnailUrl = saved.preview_object_key is null
                ? null
                : await _fileStorageService.GetFileUrlAsync(saved.preview_object_key, cancellationToken);

            return Ok(new
            {
                id = saved.id,
                fileName = saved.name,
                fileSize = saved.size_bytes,
                createdAt = saved.created_at,
                previewUrl = fileUrl,
                thumbnailUrl
            });
        }
        catch (FileSizeLimitExceededException ex)
        {
            return Problem(
                detail: ex.Message,
                title: "File too large",
                statusCode: StatusCodes.Status413PayloadTooLarge);
        }
        catch (InvalidGlbFileException ex)
        {
            // ProblemDetails on purpose (step 3c.4 contract).
            return Problem(
                detail: ex.Message,
                title: "Invalid GLB file",
                statusCode: StatusCodes.Status400BadRequest);
        }
        catch (InvalidOperationException ex)
        {
            return BadRequest(new { message = ex.Message });
        }
    }

}
