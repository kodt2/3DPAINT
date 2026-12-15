using System.Security.Claims;
using ThreePaint.Models.Api;
using ThreePaint.Models.Domain;
using ThreePaint.Models.Entities;
using ThreePaint.Models.Options;
using ThreePaint.Models.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;

namespace ThreePaint.Models.Controllers
{
    /// <summary>
    /// JSON model-library endpoints for the SPA (step 3c.2). The route
    /// matches the target contract (ARCHITECTURE.md §7.2): in Phase 5 the
    /// Models Service takes over /api/models and the SPA stays unchanged
    /// (ADR 0013).
    ///
    /// Ownership (IDOR): the user filter is part of the same SQL WHERE
    /// clause as the id filter (WHERE id = @id AND owner_id = @userId) — a
    /// foreign id is indistinguishable from a missing one: 404, never 403,
    /// so the API does not leak the existence of other users' models.
    /// </summary>
    [ApiController]
    [Authorize]
    [Route("api/models")]
    public class ModelsApiController : ControllerBase
    {
        /// <summary>Pagination bounds for ?page=&pageSize= (ARCHITECTURE.md §7.2).</summary>
        public const int DefaultPageSize = 20;
        public const int MinPageSize = 1;
        public const int MaxPageSize = 100;

        private readonly IFileStorageService _fileStorage;
        private readonly IUploadCompletionService _completion;
        private readonly IModelRetryService _retry;
        private readonly AppDbContext _context;
        private readonly UploadOptions _uploadOptions;
        private readonly PresignedUploadOptions _presignedOptions;
        private readonly ILogger<ModelsApiController> _logger;

        public ModelsApiController(
            IFileStorageService fileStorage,
            IUploadCompletionService completion,
            IModelRetryService retry,
            AppDbContext context,
            IOptions<UploadOptions> uploadOptions,
            IOptions<PresignedUploadOptions> presignedOptions,
            ILogger<ModelsApiController> logger)
        {
            _fileStorage = fileStorage;
            _completion = completion;
            _retry = retry;
            _context = context;
            _uploadOptions = uploadOptions.Value;
            _presignedOptions = presignedOptions.Value;
            _logger = logger;
        }

        /// <summary>
        /// POST /api/models — starts a presigned upload (step 5.2,
        /// ADR 0021). Validates the declared metadata, creates a Pending
        /// model and returns a presigned PUT URL (public S3 endpoint). The
        /// object key is built server-side; the client never chooses it.
        /// </summary>
        [HttpPost]
        [ProducesResponseType(typeof(CreateModelResponse), StatusCodes.Status201Created)]
        [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status400BadRequest)]
        [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status429TooManyRequests)]
        public async Task<IActionResult> CreateModel(
            [FromBody] CreateModelRequest? request,
            CancellationToken cancellationToken)
        {
            var owner = CurrentOwner.Resolve(User);
            if (owner is null)
            {
                return Unauthorized();
            }

            if (request is null)
            {
                return Problem(
                    statusCode: StatusCodes.Status400BadRequest,
                    title: "Bad Request",
                    detail: "Тело запроса не может быть пустым.");
            }

            var fileNameError = PresignedUploadValidator.ValidateFileName(
                request.FileName, _uploadOptions.AllowedExtensions, out var sanitizedFileName);

            var error = PresignedUploadValidator.ValidateName(request.Name)
                ?? PresignedUploadValidator.ValidateSize(request.SizeBytes, _uploadOptions.MaxBytes)
                ?? fileNameError
                ?? PresignedUploadValidator.ValidateContentType(request.ContentType);

            if (error is not null)
            {
                return Problem(
                    statusCode: StatusCodes.Status400BadRequest,
                    title: "Bad Request",
                    detail: error);
            }

            // Soft quota: more than N concurrent Pending models per owner
            // means a client that does not complete/cancel — reject new
            // starts (429). A race between parallel creates can exceed the
            // quota by one; that is acceptable (ADR 0021 §3).
            var pendingCount = await _context.Models
                .CountAsync(m => m.owner_id == owner && m.status == ModelStatus.Pending, cancellationToken);
            if (pendingCount >= _presignedOptions.PendingQuota)
            {
                return Problem(
                    statusCode: StatusCodes.Status429TooManyRequests,
                    title: "Too Many Requests",
                    detail: $"Слишком много незавершённых загрузок (лимит {_presignedOptions.PendingQuota}). "
                        + "Дождитесь завершения загрузки или удалите модель.");
            }

            var now = DateTime.UtcNow;
            var modelId = Guid.NewGuid();
            var model = new Model
            {
                id = modelId,
                owner_id = owner,
                // Non-null: validated above (ValidateName/ValidateContentType).
                name = request.Name!.Trim(),
                original_file_name = sanitizedFileName,
                content_type = request.ContentType!,
                // Declared at create; the actual size is written by complete
                // (TD-32). Until then it is only the expected size.
                size_bytes = request.SizeBytes!.Value,
                status = ModelStatus.Pending,
                original_object_key = PresignedUploadValidator.BuildObjectKey(
                    owner, modelId, sanitizedFileName),
                created_at = now,
                updated_at = now
            };

            _context.Models.Add(model);
            await _context.SaveChangesAsync(cancellationToken);

            var upload = await _fileStorage.CreatePresignedUploadAsync(
                model.original_object_key, request.ContentType!, cancellationToken);

            _logger.LogInformation(
                ">>> [CREATE] Model {ModelId} (owner {OwnerId}) created, pending upload, key {ObjectKey}",
                model.id, owner, model.original_object_key);

            return Created($"/api/models/{model.id}", new CreateModelResponse(
                model.id,
                upload.Url,
                upload.Headers,
                upload.ExpiresAt));
        }

        /// <summary>
        /// POST /api/models/{id}/complete — the client finished the direct
        /// upload to S3 and asks the server to verify the object and move
        /// the model on (step 5.2, ADR 0021). Idempotent for models that
        /// are already Uploaded/Processing/Ready; 409 for Failed models
        /// and for a not-yet-uploaded object (retryable); 422 when the
        /// object violates the size/GLB rules (the model becomes Failed
        /// and the object is deleted).
        /// </summary>
        [HttpPost("{id:guid}/complete")]
        [ProducesResponseType(typeof(CompleteModelResponse), StatusCodes.Status200OK)]
        [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
        [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
        [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status422UnprocessableEntity)]
        [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status500InternalServerError)]
        public async Task<IActionResult> CompleteModel(Guid id, CancellationToken cancellationToken)
        {
            var owner = CurrentOwner.Resolve(User);
            if (owner is null)
            {
                return Unauthorized();
            }

            var result = await _completion.CompleteAsync(id, owner, cancellationToken);

            switch (result.StatusCode)
            {
                case 200:
                    return Ok(new CompleteModelResponse(id, result.Status!));
                case 404:
                    return Problem(
                        statusCode: StatusCodes.Status404NotFound,
                        title: "Not Found",
                        detail: result.Detail);
                case 409:
                {
                    var conflict = new ProblemDetails
                    {
                        Status = StatusCodes.Status409Conflict,
                        Title = "Conflict",
                        Detail = result.Detail,
                        Instance = $"/api/models/{id}"
                    };
                    conflict.Extensions["failureCode"] = result.FailureCode;
                    return Conflict(conflict);
                }
                case 422:
                {
                    var unprocessable = new ProblemDetails
                    {
                        Status = StatusCodes.Status422UnprocessableEntity,
                        Title = "Unprocessable Entity",
                        Detail = result.Detail,
                        Instance = $"/api/models/{id}"
                    };
                    unprocessable.Extensions["failureCode"] = result.FailureCode;
                    return UnprocessableEntity(unprocessable);
                }
                default:
                    return Problem(
                        statusCode: StatusCodes.Status500InternalServerError,
                        title: "Internal Server Error",
                        detail: result.Detail ?? "Internal server error.");
            }
        }

        /// <summary>
        /// POST /api/models/{id}/retry — retries a Failed model or a Processing
        /// one stuck longer than PROCESSING_STUCK_TIMEOUT_SECONDS (step 6.1,
        /// ADR 0023). 200 with the new status when the retry was accepted,
        /// 409 with <c>failureCode</c> when the state does not allow it
        /// (including failures a retry cannot fix: not a GLB, size mismatch,
        /// over the limits), 404 for a foreign/missing id.
        /// </summary>
        [HttpPost("{id:guid}/retry")]
        [ProducesResponseType(typeof(CompleteModelResponse), StatusCodes.Status200OK)]
        [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
        [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status409Conflict)]
        [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status500InternalServerError)]
        public async Task<IActionResult> RetryModel(Guid id, CancellationToken cancellationToken)
        {
            var owner = CurrentOwner.Resolve(User);
            if (owner is null)
            {
                return Unauthorized();
            }

            var result = await _retry.RetryAsync(id, owner, cancellationToken);

            switch (result.Outcome)
            {
                case RetryOutcome.Accepted:
                    return Ok(new CompleteModelResponse(id, result.Status!));
                case RetryOutcome.NotFound:
                    return Problem(
                        statusCode: StatusCodes.Status404NotFound,
                        title: "Not Found",
                        detail: "Model not found.");
                case RetryOutcome.Conflict:
                {
                    var conflict = new ProblemDetails
                    {
                        Status = StatusCodes.Status409Conflict,
                        Title = "Conflict",
                        Detail = result.Detail,
                        Instance = $"/api/models/{id}"
                    };
                    if (result.FailureCode is not null)
                    {
                        conflict.Extensions["failureCode"] = result.FailureCode;
                    }

                    return Conflict(conflict);
                }
                default:
                    return Problem(
                        statusCode: StatusCodes.Status500InternalServerError,
                        title: "Internal Server Error",
                        detail: result.Detail ?? "Internal server error.");
            }
        }

        /// <summary>GET /api/models?page=1&amp;pageSize=20 — the current user's models, newest first.</summary>
        [HttpGet]
        [ProducesResponseType(typeof(ModelsPageDto), StatusCodes.Status200OK)]
        [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status400BadRequest)]
        public async Task<IActionResult> GetMyModels(
            int? page,
            int? pageSize,
            CancellationToken cancellationToken)
        {
            var pageNumber = page ?? 1;
            var pageSizeValue = pageSize ?? DefaultPageSize;
            if (pageNumber < 1 || pageSizeValue < MinPageSize || pageSizeValue > MaxPageSize)
            {
                return Problem(
                    statusCode: StatusCodes.Status400BadRequest,
                    title: "Bad Request",
                    detail: $"page must be >= 1 and pageSize between {MinPageSize} and {MaxPageSize}.");
            }

            var owner = CurrentOwner.Resolve(User);
            if (owner is null)
            {
                return Unauthorized();
            }

            var query = _context.Models
                .Where(f => f.owner_id == owner)
                .OrderByDescending(f => f.created_at)
                .ThenByDescending(f => f.id);

            var totalCount = await query.CountAsync(cancellationToken);
            // long + clamp: a crafted large page must not overflow the
            // int skip count; beyond the last page the result is just empty.
            var skip = Math.Min((long)(pageNumber - 1) * pageSizeValue, int.MaxValue);
            var files = await query
                .Skip((int)skip)
                .Take(pageSizeValue)
                .ToListAsync(cancellationToken);

            return Ok(new ModelsPageDto(
                await ToModelDtosAsync(files, cancellationToken),
                pageNumber,
                pageSizeValue,
                totalCount,
                (totalCount + pageSizeValue - 1) / pageSizeValue));
        }

        /// <summary>
        /// GET /api/models/{id} — one model of the current user; 404 for a
        /// foreign or missing id (no existence leak).
        /// </summary>
        [HttpGet("{id:guid}")]
        [ProducesResponseType(typeof(ModelDetailDto), StatusCodes.Status200OK)]
        [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
        public async Task<IActionResult> GetMyModel(Guid id, CancellationToken cancellationToken)
        {
            var owner = CurrentOwner.Resolve(User);
            if (owner is null)
            {
                return Unauthorized();
            }

            var model = await _context.Models
                .Where(f => f.id == id && f.owner_id == owner)
                .AsNoTracking()
                .FirstOrDefaultAsync(cancellationToken);
            if (model is null)
            {
                return Problem(
                    statusCode: StatusCodes.Status404NotFound,
                    title: "Not Found",
                    detail: "Model not found.");
            }

            // Step 5.2: only a Ready model has a downloadable object; a
            // Pending/Failed one has no usable original (the SPA treats a
            // missing URL as "not openable").
            var ready = model.status == ModelStatus.Ready;

            return Ok(new ModelDetailDto(
                model.id,
                model.name,
                model.size_bytes,
                model.created_at,
                model.status.ToString(),
                model.has_uv,
                model.failure_code,
                model.failure_reason,
                ready ? await PresignAsync(model.preview_object_key, cancellationToken) : null,
                ready ? await _fileStorage.GetFileUrlAsync(model.original_object_key, cancellationToken) : null,
                await _context.ModelTextures.CountAsync(t => t.model_id == model.id, cancellationToken),
                ready ? await PresignAsync(model.glb_object_key ?? model.original_object_key, cancellationToken) : null,
                model.uv_out_of_range,
                model.uv_overlap_ratio,
                model.uv_tiled,
                model.uv_overlap,
                model.uv_overlap_level));
        }

        /// <summary>
        /// DELETE /api/models/{id} — removes the DB record and the S3
        /// objects (original + thumbnail) of the current user's model; 404
        /// for a foreign or missing id. Repeating the DELETE is idempotent:
        /// the record is already gone, so a second call is a plain 404 (S3
        /// DELETE of a missing object is a no-op, which also makes a
        /// partially failed first attempt safely retryable).
        /// </summary>
        [HttpDelete("{id:guid}")]
        [ProducesResponseType(StatusCodes.Status204NoContent)]
        [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status404NotFound)]
        [ProducesResponseType(typeof(ProblemDetails), StatusCodes.Status500InternalServerError)]
        public async Task<IActionResult> DeleteMyModel(Guid id, CancellationToken cancellationToken)
        {
            var owner = CurrentOwner.Resolve(User);
            if (owner is null)
            {
                return Unauthorized();
            }

            // Owner check is part of the query itself: a foreign id is a 404.
            var model = await _context.Models
                .Where(f => f.id == id && f.owner_id == owner)
                .FirstOrDefaultAsync(cancellationToken);
            if (model is null)
            {
                return Problem(
                    statusCode: StatusCodes.Status404NotFound,
                    title: "Not Found",
                    detail: "Model not found.");
            }

            try
            {
                // S3 first (both deletes are no-ops when the object is
                // already gone), then the DB record — a storage failure
                // leaves the record in place, so the client can retry.
                await _fileStorage.DeleteFileAsync(model, cancellationToken);
            }
            catch (Exception ex)
            {
                _logger.LogError(
                    ex,
                    "Failed to delete S3 objects of model {ModelId}; the DB record is kept, the delete can be retried",
                    id);
                return Problem(
                    statusCode: StatusCodes.Status500InternalServerError,
                    title: "Internal Server Error",
                    detail: "Не удалось удалить файлы в хранилище, попробуйте ещё раз.");
            }

            // Texture versions have no FK relationship configured (the entity
            // carries only model_id), so a cascade cannot be relied on: without
            // this the rows stayed behind after their objects were deleted and
            // `make audit-storage` reported them as "missing in S3" (found by
            // the 6.5c-3 acceptance run).
            var textures = await _context.ModelTextures
                .Where(t => t.model_id == model.id)
                .ToListAsync(cancellationToken);
            if (textures.Count > 0)
            {
                _context.ModelTextures.RemoveRange(textures);
            }

            // Step 6.5d-4a (ADR 0027): the atlas rows carry the baked PNG keys,
            // so they must go with the model (the objects were deleted above).
            var atlases = await _context.ModelAtlases
                .Where(a => a.model_id == model.id)
                .ToListAsync(cancellationToken);
            if (atlases.Count > 0)
            {
                _context.ModelAtlases.RemoveRange(atlases);
            }

            _context.Models.Remove(model);
            await _context.SaveChangesAsync(cancellationToken);
            return NoContent();
        }

        private async Task<IReadOnlyList<ModelDto>> ToModelDtosAsync(
            IReadOnlyList<Model> models,
            CancellationToken cancellationToken)
        {
            var result = new List<ModelDto>(models.Count);
            // One grouped query for the paint-version badges (step 6.5c-1).
            var ids = models.Select(m => m.id).ToList();
            var versionCounts = await _context.ModelTextures
                .Where(t => ids.Contains(t.model_id))
                .GroupBy(t => t.model_id)
                .Select(g => new { ModelId = g.Key, Count = g.Count() })
                .ToDictionaryAsync(x => x.ModelId, x => x.Count, cancellationToken);
            foreach (var model in models)
            {
                // Step 5.2: a thumbnail URL only for Ready models (the
                // placeholder preview is created by complete/finalize).
                result.Add(new ModelDto(
                    model.id,
                    model.name,
                    model.size_bytes,
                    model.created_at,
                    model.status.ToString(),
                    model.has_uv,
                    model.failure_code,
                    model.failure_reason,
                    model.status == ModelStatus.Ready
                        ? await PresignAsync(model.preview_object_key, cancellationToken)
                        : null,
                    versionCounts.GetValueOrDefault(model.id),
                    model.uv_out_of_range,
                    model.uv_overlap_ratio,
                    model.uv_tiled,
                    model.uv_overlap,
                    model.uv_overlap_level));
            }

            return result;
        }

        private async Task<string?> PresignAsync(string? objectPath, CancellationToken cancellationToken)
        {
            if (string.IsNullOrWhiteSpace(objectPath))
            {
                return null;
            }

            return await _fileStorage.GetFileUrlAsync(objectPath, cancellationToken);
        }
    }
}
