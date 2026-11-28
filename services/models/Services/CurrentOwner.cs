using System.Security.Claims;

namespace ThreePaint.Models.Services;

/// <summary>
/// Resolves the file-owner identity from the authenticated RS256 token
/// (step 4.3c.1: after the HS256 scheme removal the only owner source is the
/// <c>sub</c> claim — the Auth service's lower-case GUID user id, ADR 0018
/// §8). <c>UserFile.user_id</c> is a plain string without a FK: legacy rows
/// keep their numeric string owners, new rows get the GUID.
///
/// Returns null only when the principal carries no sub — the caller must
/// treat that as 401 (an authenticated RS256 token always has one).
/// </summary>
public static class CurrentOwner
{
    private const string SubClaim = "sub";
    private const string MappedSubClaim = ClaimTypes.NameIdentifier;

    public static string? Resolve(ClaimsPrincipal? principal)
    {
        if (principal is null)
        {
            return null;
        }

        var sub = principal.FindFirst(SubClaim)?.Value
            ?? principal.FindFirst(MappedSubClaim)?.Value;
        return string.IsNullOrWhiteSpace(sub) ? null : sub;
    }
}
