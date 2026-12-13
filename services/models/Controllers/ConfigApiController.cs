using ThreePaint.Models.Api;
using ThreePaint.Models;
using ThreePaint.Models.Options;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Options;

namespace ThreePaint.Models.Controllers
{
    /// <summary>
    /// Public client configuration for the SPA (step 3c.4): the upload
    /// limit and the extensions the SPA accepts. The SPA reads it once and
    /// validates files locally before sending, so an over-limit or wrong
    /// file never reaches the network. Public on purpose: the payload is a
    /// size limit and an extension list — no sensitive data.
    /// </summary>
    [ApiController]
    [AllowAnonymous]
    [Route("api/config")]
    public class ConfigApiController : ControllerBase
    {
        private readonly UploadOptions _uploadOptions;
        private readonly MessagingOptions _messagingOptions;
        private readonly IUserLimits _limits;

        public ConfigApiController(
            IOptions<UploadOptions> uploadOptions,
            MessagingOptions messagingOptions,
            IUserLimits limits)
        {
            _uploadOptions = uploadOptions.Value;
            _messagingOptions = messagingOptions;
            _limits = limits;
        }

        /// <summary>
        /// GET /api/config — upload limits, accepted extensions and processing
        /// timeout for the SPA. The server configuration is the single source
        /// of truth: the SPA and the server never disagree.
        /// </summary>
        [HttpGet]
        [ProducesResponseType(typeof(ConfigDto), StatusCodes.Status200OK)]
        public IActionResult Get()
        {
            var timeoutSeconds = (int)Math.Max(60, Math.Round(_messagingOptions.ProcessingTimeoutMinutes * 60.0));
            return Ok(new ConfigDto
            {
                MaxUploadBytes = _uploadOptions.MaxBytes,
                AllowedUploadExtensions = _uploadOptions.AllowedExtensions.ToArray(),
                ProcessingTimeoutSeconds = timeoutSeconds,
                CanDownloadProcessed = _limits.CanDownloadProcessed,
            });
        }
    }
}
