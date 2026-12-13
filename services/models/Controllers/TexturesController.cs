using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using ThreePaint.Models.Api;
using ThreePaint.Models.Security;
using ThreePaint.Models.Services;

namespace ThreePaint.Models.Controllers;

/// <summary>
/// Paint slice 1 (step 6.5a, ADR 0010). The service is the client's only door
/// to texture versions; the PNG itself goes straight to storage through a
/// presigned PUT (ADR 0021), never through the API.
///
/// Every route is owner-scoped: a foreign or unknown model answers 404 (never
/// 403), exactly like /api/models/** (IDOR rule, ADR 0021 §6).
/// </summary>
[ApiController]
[Authorize]
[Route("api/models/{modelId:guid}/textures")]
public class TexturesController : ControllerBase
{
    private readonly ITextureService _textures;

    public TexturesController(ITextureService textures)
    {
        _textures = textures;
    }

    /// <summary>The owner id of the current token (null = not authenticated).</summary>
    private string? OwnerId => CurrentOwner.Resolve(User);

    /// <summary>Texture versions of the model, newest first.</summary>
    [HttpGet]
    [ProducesResponseType(typeof(IReadOnlyList<TextureDto>), StatusCodes.Status200OK)]
    [ProducesResponseType(StatusCodes.Status404NotFound)]
    public async Task<IActionResult> List(Guid modelId, CancellationToken ct)
    {
        var ownerId = OwnerId;
        if (ownerId is null)
        {
            return Unauthorized();
        }

        var result = await _textures.ListAsync(modelId, ownerId, ct);
        return result.IsSuccess ? Ok(result.Value) : Problem(result);
    }

    /// <summary>
    /// Starts a paint save: returns the version number and a presigned PUT for
    /// the PNG. The client must upload exactly the declared dimensions.
    /// </summary>
    [HttpPost]
    [ProducesResponseType(typeof(CreateTextureResponse), StatusCodes.Status201Created)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status400BadRequest)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status429TooManyRequests)]
    public async Task<IActionResult> Create(Guid modelId, [FromBody] CreateTextureRequest request, CancellationToken ct)
    {
        var ownerId = OwnerId;
        if (ownerId is null)
        {
            return Unauthorized();
        }

        var result = await _textures.CreateAsync(modelId, ownerId, request, ct);
        if (!result.IsSuccess)
        {
            return Problem(result);
        }

        return StatusCode(StatusCodes.Status201Created, result.Value);
    }

    /// <summary>
    /// Confirms the uploaded PNG (size + PNG header + dimensions are verified
    /// server-side), makes it the current version and queues the rebuild.
    /// </summary>
    [HttpPost("{version:int}/complete")]
    [ProducesResponseType(typeof(CompleteTextureResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status422UnprocessableEntity)]
    public async Task<IActionResult> Complete(Guid modelId, int version, CancellationToken ct)
    {
        var ownerId = OwnerId;
        if (ownerId is null)
        {
            return Unauthorized();
        }

        var result = await _textures.CompleteAsync(modelId, ownerId, version, ct);
        return result.IsSuccess ? Ok(result.Value) : Problem(result);
    }

    /// <summary>
    /// POST .../{version}/restore — «сделать эту версию текущей» (ADR 0010 §10):
    /// a NEW version that reuses the saved object, then the usual rebuild.
    /// </summary>
    [HttpPost("{version:int}/restore")]
    [ProducesResponseType(typeof(CompleteTextureResponse), StatusCodes.Status200OK)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
    [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
    public async Task<IActionResult> Restore(Guid modelId, int version, CancellationToken ct)
    {
        var ownerId = OwnerId;
        if (ownerId is null)
        {
            return Unauthorized();
        }

        var result = await _textures.RestoreAsync(modelId, ownerId, version, ct);
        return result.IsSuccess ? Ok(result.Value) : Problem(result);
    }

    /// <summary>Presigned GET for a saved version (owner only; list/download only one at a time).</summary>
    [HttpGet("{version:int}/download-url")]
    [ProducesResponseType(typeof(object), StatusCodes.Status200OK)]
    [ProducesResponseType(StatusCodes.Status404NotFound)]
    public async Task<IActionResult> DownloadUrl(Guid modelId, int version, CancellationToken ct)
    {
        var ownerId = OwnerId;
        if (ownerId is null)
        {
            return Unauthorized();
        }

        var result = await _textures.GetDownloadUrlAsync(modelId, ownerId, version, ct);
        return result.IsSuccess
            ? Ok(new { url = result.Value })
            : Problem(result);
    }

    /// <summary>
    /// Maps a <see cref="ServiceResult{T}"/> refusal to ProblemDetails with the
    /// stable failure code the SPA keys on (ADR 0024 style: code is the contract).
    /// </summary>
    private static Dictionary<string, object?> MergeExtensions<T>(ServiceResult<T> result)
    {
        var extensions = new Dictionary<string, object?>();
        if (result.Code is not null)
        {
            extensions["failureCode"] = result.Code;
        }

        if (result.Extensions is not null)
        {
            foreach (var pair in result.Extensions)
            {
                extensions[pair.Key] = pair.Value;
            }
        }

        return extensions;
    }

    private IActionResult Problem<T>(ServiceResult<T> result) => StatusCode(
        result.Status ?? StatusCodes.Status500InternalServerError,
        new ProblemDetails
        {
            Status = result.Status ?? StatusCodes.Status500InternalServerError,
            Title = "Не удалось сохранить покраску",
            Detail = result.Detail,
            Extensions = MergeExtensions(result),
        });
}
