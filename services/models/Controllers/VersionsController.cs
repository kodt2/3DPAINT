using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using ThreePaint.Models.Api;
using ThreePaint.Models.Security;
using ThreePaint.Models.Services;

namespace ThreePaint.Models.Controllers;

/// <summary>
/// Model versions and downloads (step 6.5c-1, ADR 0010 §10/§11).
///
/// The viewer needs the list of versions (original upload + every painted
/// version with its own GLB/preview), and the library needs a download that
/// gives the user the PROCESSED file (paint baked in), not the upload. The
/// processed download is gated by <c>IUserLimits.CanDownloadProcessed</c> in
/// <see cref="IVersionService"/>; the original file is always the owner's.
/// Foreign or unknown models answer 404 (IDOR rule, ADR 0021 §6).
/// </summary>
[ApiController]
[Authorize]
[Route("api/models/{modelId:guid}")]
public class VersionsController : ControllerBase
{
    private readonly IVersionService _versions;

    public VersionsController(IVersionService versions)
    {
        _versions = versions;
    }

    private string? OwnerId => CurrentOwner.Resolve(User);

    /// <summary>GET /api/models/{id}/versions — original + texture versions.</summary>
    [HttpGet("versions")]
    [ProducesResponseType(typeof(VersionsResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(StatusCodes.Status404NotFound)]
    public async Task<IActionResult> List(Guid modelId, CancellationToken ct)
    {
        var ownerId = OwnerId;
        if (ownerId is null)
        {
            return Unauthorized();
        }

        var result = await _versions.ListAsync(modelId, ownerId, ct);
        return result.IsSuccess ? Ok(result.Value) : Problem(result, "Не удалось получить версии");
    }

    /// <summary>
    /// GET /api/models/{id}/download?version=latest|original|N&amp;target=glb|original|png
    /// — one server-side permission check, then a presigned GET that saves the
    /// file under a readable name (Content-Disposition).
    /// </summary>
    [HttpGet("download")]
    [ProducesResponseType(typeof(FileContentResult), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status403Forbidden)]
    [ProducesResponseType(StatusCodes.Status404NotFound)]
    public async Task<IActionResult> Download(
        Guid modelId,
        [FromQuery] string? version,
        [FromQuery] string? target,
        CancellationToken ct)
    {
        var ownerId = OwnerId;
        if (ownerId is null)
        {
            return Unauthorized();
        }

        var result = await _versions.DownloadAsync(
            modelId, ownerId, version ?? "latest", target ?? "glb", ct);
        if (!result.IsSuccess || result.Value is null)
        {
            return Problem(result, "Не удалось скачать файл");
        }

        // One server-side permission check above, then the bytes: the SPA
        // fetches this with its bearer token and saves the Blob under the given
        // name (Minio SDK 7.0.0 cannot sign a response header into a presigned
        // GET, and `<a download>` is ignored cross-origin).
        Response.Headers.ContentDisposition = $"attachment; filename=\"{result.Value.FileName}\"";
        return File(result.Value.Content, result.Value.ContentType, result.Value.FileName);
    }

    private IActionResult Problem<T>(ServiceResult<T> result, string title)
    {
        var status = result.Status ?? StatusCodes.Status500InternalServerError;
        var extensions = new Dictionary<string, object?>();
        if (result.Code is not null)
        {
            extensions["failureCode"] = result.Code;
        }

        return StatusCode(status, new ProblemDetails
        {
            Status = status,
            Title = title,
            Detail = result.Detail,
            Extensions = extensions,
        });
    }
}
