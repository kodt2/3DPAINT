namespace LoginAndReg.Models.Entities;

// FROZEN entity (step 4.3c.1, ADR 0018 §15): the legacy account table (local dev data only since 4.3b). The monolith no
// longer reads or writes it — user data belongs to the Auth service. It
// stays in the EF model for the Migrations ModelSnapshot; the table is
// dropped in step 4.3c.2.
public class User
{
    public int id { get; set; }
    public string login { get; set; } = string.Empty;
    public string password_hash { get; set; } = string.Empty;
    public string salt { get; set; } = string.Empty;
}
