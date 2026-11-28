using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace ThreePaint.Models;

/// <summary>
/// /api status endpoints (step 3c.5).
///
/// /api/health is anonymous by design (the SPA shows the API connection
/// status from it before login — ADR 0007), so it is excluded from the
/// [Authorize] below. The JSON 401/403 answers for /api/** are produced by
/// the JwtBearer challenge handler in Program.cs (the SPA parses the body).
///
/// Step 4.3c.1: the monolith /api/me is gone — the Gateway routes /api/me
/// to the Auth service (4.3b, ADR 0011 §6.3).
/// </summary>
[ApiController]
[Route("api")]
[Authorize]
public class ApiStatusController : ControllerBase
{
    [HttpGet("health")]
    [AllowAnonymous]
    public IActionResult Health() => Ok(new { status = "ok", time = DateTime.UtcNow });
}
