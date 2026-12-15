using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using ThreePaint.Models.Api;
using ThreePaint.Models.Security;
using ThreePaint.Models.Services;

namespace ThreePaint.Models.Controllers;

/// <summary>
/// The temporary drawing unwrap of a model (step 6.5d-4a, ADR 0027).
///
/// <para>
/// <c>POST</c> is the "prepare for painting" request the viewer offers when the
/// model's own unwrap tiles or overlaps: Processing builds a non-overlapping
/// unwrap plus baked baseColor atlases in the background. It is idempotent —
/// asking again returns the existing atlas (Ready) or the one in flight
/// (Pending) instead of queueing a second build.
/// </para>
/// <para>
/// Every route is owner-scoped: a foreign or unknown model answers 404, never
/// 403 (IDOR rule, ADR 0021 §6).
/// </para>
/// </summary>
[ApiController]
[Authorize]
[Route("api/models/{modelId:guid}/atlas")]
public class AtlasController : ControllerBase
{
    private readonly IAtlasService _atlas;

    public AtlasController(IAtlasService atlas)
    {
        _atlas = atlas;
    }

    private string? OwnerId => CurrentOwner.Resolve(User);

    /// <summary>The atlas of the model (404 <c>atlas_missing</c> when none was requested yet).</summary>
    [HttpGet]
    [ProducesResponseType(typeof(AtlasDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    public async Task<IActionResult> Get(Guid modelId, CancellationToken ct)
    {
        var ownerId = OwnerId;
        if (ownerId is null)
        {
            return Unauthorized();
        }

        var result = await _atlas.GetAsync(modelId, ownerId, ct);
        if (result.IsSuccess)
        {
            return Ok(result.Value);
        }

        if (result.Status == StatusCodes.Status404NotFound && result.Code is null)
        {
            // Distinguish "no atlas yet" from "no such model" for the SPA while
            // keeping both a 404 (never leak the existence of a foreign model).
            return NotFound(new ProblemDetails
            {
                Status = StatusCodes.Status404NotFound,
                Title = "Временная развёртка не найдена",
                Detail = result.Detail,
                Extensions = { ["failureCode"] = "atlas_missing" },
            });
        }

        return Problem(result);
    }

    /// <summary>
    /// Starts (or returns) the temporary unwrap. 200 when the atlas is Ready or
    /// Pending, 409 with a stable code when this model cannot have one.
    /// </summary>
    [HttpPost]
    [ProducesResponseType(typeof(AtlasDto), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<IActionResult> RequestAtlas(Guid modelId, CancellationToken ct)
    {
        var ownerId = OwnerId;
        if (ownerId is null)
        {
            return Unauthorized();
        }

        var result = await _atlas.RequestAsync(modelId, ownerId, ct);
        return result.IsSuccess ? Ok(result.Value) : Problem(result);
    }

    private IActionResult Problem<T>(ServiceResult<T> result)
    {
        var extensions = new Dictionary<string, object?>();
        if (result.Code is not null)
        {
            extensions["failureCode"] = result.Code;
        }

        var status = result.Status ?? StatusCodes.Status500InternalServerError;
        return StatusCode(status, new ProblemDetails
        {
            Status = status,
            Title = "Не удалось подготовить развёртку",
            Detail = result.Detail,
            Extensions = extensions,
        });
    }
}
