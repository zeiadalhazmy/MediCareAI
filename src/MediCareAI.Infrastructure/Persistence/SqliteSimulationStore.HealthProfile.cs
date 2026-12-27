using System.Globalization;
using MediCareAI.Domain;
using Microsoft.Data.Sqlite;

namespace MediCareAI.Infrastructure.Persistence;

public sealed partial class SqliteSimulationStore
{
    private static void InitializeHealthProfiles(SqliteConnection connection)
    {
        using var cmd = connection.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS user_health_profiles (
                username TEXT PRIMARY KEY NOT NULL,
                preferred_name TEXT,
                age_years INTEGER,
                birth_date TEXT,
                chronic_conditions TEXT,
                allergies TEXT,
                current_medications TEXT,
                share_with_ai_consent INTEGER NOT NULL DEFAULT 0 CHECK(share_with_ai_consent IN (0,1)),
                updated_at_utc TEXT NOT NULL,
                height_cm REAL
            );
            """;
        cmd.ExecuteNonQuery();
        EnsureHealthProfileHeightColumn(connection);
    }

    private static void EnsureHealthProfileHeightColumn(SqliteConnection connection)
    {
        var hasHeight = false;
        using (var pragma = connection.CreateCommand())
        {
            pragma.CommandText = "PRAGMA table_info(user_health_profiles);";
            using var reader = pragma.ExecuteReader();
            while (reader.Read())
            {
                if (string.Equals(reader.GetString(1), "height_cm", StringComparison.OrdinalIgnoreCase))
                {
                    hasHeight = true;
                    break;
                }
            }
        }
        if (!hasHeight)
        {
            using var alter = connection.CreateCommand();
            alter.CommandText = "ALTER TABLE user_health_profiles ADD COLUMN height_cm REAL;";
            alter.ExecuteNonQuery();
        }
    }

    public UserHealthProfile? GetHealthProfile(string username)
    {
        var normalized = OwnershipRule.NormalizeUsername(username);
        using var connection = Open();
        using var cmd = Command(connection, """
            SELECT username, preferred_name, age_years, birth_date,
                   chronic_conditions, allergies, current_medications,
                   share_with_ai_consent, updated_at_utc, height_cm
            FROM user_health_profiles
            WHERE username = $u;
            """, ("$u", normalized));
        using var reader = cmd.ExecuteReader();
        if (!reader.Read()) return null;
        return new UserHealthProfile(
            reader.GetString(0),
            reader.IsDBNull(1) ? null : reader.GetString(1),
            reader.IsDBNull(2) ? null : reader.GetInt32(2),
            reader.IsDBNull(3) ? null : reader.GetString(3),
            reader.IsDBNull(4) ? null : reader.GetString(4),
            reader.IsDBNull(5) ? null : reader.GetString(5),
            reader.IsDBNull(6) ? null : reader.GetString(6),
            reader.GetInt64(7) == 1,
            DateTimeOffset.Parse(reader.GetString(8), CultureInfo.InvariantCulture),
            reader.IsDBNull(9) ? null : Convert.ToDecimal(reader.GetDouble(9), CultureInfo.InvariantCulture));
    }

    public UserHealthProfile SaveHealthProfile(UserHealthProfile profile)
    {
        var normalized = OwnershipRule.NormalizeUsername(profile.Username);
        var normalizedProfile = profile with { Username = normalized };
        lock (_gate)
        {
            using var connection = Open();
            using var cmd = Command(connection, """
                INSERT INTO user_health_profiles(
                    username, preferred_name, age_years, birth_date,
                    chronic_conditions, allergies, current_medications,
                    share_with_ai_consent, updated_at_utc, height_cm
                )
                VALUES($u, $name, $age, $dob, $chronic, $allergies, $meds, $shareAi, $updated, $height)
                ON CONFLICT(username) DO UPDATE SET
                    preferred_name = excluded.preferred_name,
                    age_years = excluded.age_years,
                    birth_date = excluded.birth_date,
                    chronic_conditions = excluded.chronic_conditions,
                    allergies = excluded.allergies,
                    current_medications = excluded.current_medications,
                    share_with_ai_consent = excluded.share_with_ai_consent,
                    updated_at_utc = excluded.updated_at_utc,
                    height_cm = excluded.height_cm;
                """,
                ("$u", normalizedProfile.Username),
                ("$name", (object?)normalizedProfile.PreferredName ?? DBNull.Value),
                ("$age", normalizedProfile.AgeYears.HasValue ? normalizedProfile.AgeYears.Value : DBNull.Value),
                ("$dob", (object?)normalizedProfile.BirthDate ?? DBNull.Value),
                ("$chronic", (object?)normalizedProfile.ChronicConditions ?? DBNull.Value),
                ("$allergies", (object?)normalizedProfile.Allergies ?? DBNull.Value),
                ("$meds", (object?)normalizedProfile.CurrentMedications ?? DBNull.Value),
                ("$shareAi", normalizedProfile.ShareWithAiConsent ? 1 : 0),
                ("$updated", normalizedProfile.UpdatedAtUtc.ToString("O", CultureInfo.InvariantCulture)),
                ("$height", normalizedProfile.HeightCm.HasValue ? Convert.ToDouble(normalizedProfile.HeightCm.Value, CultureInfo.InvariantCulture) : DBNull.Value));
            cmd.ExecuteNonQuery();
            return normalizedProfile;
        }
    }

    public bool DeleteHealthProfile(string username)
    {
        var normalized = OwnershipRule.NormalizeUsername(username);
        lock (_gate)
        {
            using var connection = Open();
            using var cmd = Command(connection, "DELETE FROM user_health_profiles WHERE username = $u;", ("$u", normalized));
            return cmd.ExecuteNonQuery() == 1;
        }
    }
}
