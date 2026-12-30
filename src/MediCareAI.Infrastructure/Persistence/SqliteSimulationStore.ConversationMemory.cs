using System.Globalization;
using System.Text.Json;
using MediCareAI.Domain;
using Microsoft.Data.Sqlite;

namespace MediCareAI.Infrastructure.Persistence;

public sealed partial class SqliteSimulationStore
{
    private static void InitializeConversationMemory(SqliteConnection connection)
    {
        using var cmd = connection.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS user_preferences (
                username TEXT PRIMARY KEY NOT NULL,
                auto_save_voice_summaries INTEGER NOT NULL CHECK(auto_save_voice_summaries IN (0,1)),
                external_ai_consent_default INTEGER NOT NULL CHECK(external_ai_consent_default IN (0,1)),
                voice_privacy_prompt_completed INTEGER NOT NULL CHECK(voice_privacy_prompt_completed IN (0,1)),
                updated_at_utc TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS voice_conversation_summaries (
                id TEXT PRIMARY KEY NOT NULL,
                owner_username TEXT NOT NULL,
                started_at_utc TEXT NOT NULL,
                ended_at_utc TEXT,
                duration_seconds INTEGER NOT NULL,
                turn_count INTEGER NOT NULL,
                title TEXT NOT NULL,
                topic TEXT NOT NULL,
                concise_summary TEXT NOT NULL,
                reported_symptoms_json TEXT NOT NULL,
                linked_exam_ids_json TEXT NOT NULL,
                guidance_provided TEXT NOT NULL,
                follow_up_json TEXT NOT NULL,
                status TEXT NOT NULL,
                updated_at_utc TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS ix_voice_summaries_owner_updated
                ON voice_conversation_summaries(owner_username, updated_at_utc DESC);
            CREATE TABLE IF NOT EXISTS deleted_conversation_summaries (
                id TEXT PRIMARY KEY NOT NULL,
                owner_username TEXT NOT NULL,
                deleted_at_utc TEXT NOT NULL
            );
            """;
        cmd.ExecuteNonQuery();
        EnsureUserPreferenceColumns(connection);
    }

    private static void EnsureUserPreferenceColumns(SqliteConnection connection)
    {
        var cols = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using (var pragma = connection.CreateCommand())
        {
            pragma.CommandText = "PRAGMA table_info(user_preferences);";
            using var reader = pragma.ExecuteReader();
            while (reader.Read()) cols.Add(reader.GetString(1));
        }

        (string Name, string Sql)[] migrations =
        [
            ("proactive_reminders_enabled", "ALTER TABLE user_preferences ADD COLUMN proactive_reminders_enabled INTEGER NOT NULL DEFAULT 0;"),
            ("browser_notifications_enabled", "ALTER TABLE user_preferences ADD COLUMN browser_notifications_enabled INTEGER NOT NULL DEFAULT 0;"),
            ("sensitive_notification_preview", "ALTER TABLE user_preferences ADD COLUMN sensitive_notification_preview INTEGER NOT NULL DEFAULT 0;"),
            ("share_reminders_with_ai_consent", "ALTER TABLE user_preferences ADD COLUMN share_reminders_with_ai_consent INTEGER NOT NULL DEFAULT 0;"),
            ("preferred_timezone_id", "ALTER TABLE user_preferences ADD COLUMN preferred_timezone_id TEXT;")
        ];

        foreach (var (name, sql) in migrations)
        {
            if (cols.Contains(name)) continue;
            using var alter = connection.CreateCommand();
            alter.CommandText = sql;
            alter.ExecuteNonQuery();
        }
    }

    public UserPreferencesRecord GetUserPreferences(string username)
    {
        using var connection = Open();
        using var cmd = Command(connection, """
            SELECT auto_save_voice_summaries, external_ai_consent_default, voice_privacy_prompt_completed,
                   updated_at_utc, proactive_reminders_enabled, browser_notifications_enabled,
                   sensitive_notification_preview, share_reminders_with_ai_consent, preferred_timezone_id
            FROM user_preferences
            WHERE username = $u;
            """, ("$u", username));
        using var reader = cmd.ExecuteReader();
        if (!reader.Read())
        {
            // Privacy-by-default: persistence, proactive announcements, notifications & AI sharing are OFF until opted in.
            return new UserPreferencesRecord(username, false, false, false, DateTimeOffset.UtcNow);
        }
        return new UserPreferencesRecord(
            username,
            reader.GetInt64(0) == 1,
            reader.GetInt64(1) == 1,
            reader.GetInt64(2) == 1,
            DateTimeOffset.Parse(reader.GetString(3), CultureInfo.InvariantCulture),
            reader.GetInt64(4) == 1,
            reader.GetInt64(5) == 1,
            reader.GetInt64(6) == 1,
            reader.GetInt64(7) == 1,
            reader.IsDBNull(8) ? null : reader.GetString(8));
    }

    public UserPreferencesRecord SaveUserPreferences(UserPreferencesRecord preferences)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var cmd = Command(connection, """
                INSERT INTO user_preferences(
                    username, auto_save_voice_summaries, external_ai_consent_default, voice_privacy_prompt_completed,
                    updated_at_utc, proactive_reminders_enabled, browser_notifications_enabled,
                    sensitive_notification_preview, share_reminders_with_ai_consent, preferred_timezone_id
                )
                VALUES($u, $autoSave, $extAi, $promptDone, $updated, $proactive, $browserNotif, $sensitivePrev, $shareRemAi, $tz)
                ON CONFLICT(username) DO UPDATE SET
                    auto_save_voice_summaries = excluded.auto_save_voice_summaries,
                    external_ai_consent_default = excluded.external_ai_consent_default,
                    voice_privacy_prompt_completed = excluded.voice_privacy_prompt_completed,
                    updated_at_utc = excluded.updated_at_utc,
                    proactive_reminders_enabled = excluded.proactive_reminders_enabled,
                    browser_notifications_enabled = excluded.browser_notifications_enabled,
                    sensitive_notification_preview = excluded.sensitive_notification_preview,
                    share_reminders_with_ai_consent = excluded.share_reminders_with_ai_consent,
                    preferred_timezone_id = excluded.preferred_timezone_id;
                """,
                ("$u", preferences.Username),
                ("$autoSave", preferences.AutoSaveVoiceSummaries ? 1 : 0),
                ("$extAi", preferences.ExternalAiConsentDefault ? 1 : 0),
                ("$promptDone", preferences.VoicePrivacyPromptCompleted ? 1 : 0),
                ("$updated", preferences.UpdatedAtUtc.ToString("O", CultureInfo.InvariantCulture)),
                ("$proactive", preferences.ProactiveRemindersEnabled ? 1 : 0),
                ("$browserNotif", preferences.BrowserNotificationsEnabled ? 1 : 0),
                ("$sensitivePrev", preferences.SensitiveNotificationPreview ? 1 : 0),
                ("$shareRemAi", preferences.ShareRemindersWithAiConsent ? 1 : 0),
                ("$tz", (object?)preferences.PreferredTimeZoneId ?? DBNull.Value));
            cmd.ExecuteNonQuery();
            return preferences;
        }
    }

    public VoiceConversationSummary? UpsertConversationSummary(VoiceConversationSummary summary)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            var idStr = summary.Id.ToString("D");

            // Never allow a stale background checkpoint job to resurrect a summary that the user deleted.
            using (var tombstone = Command(connection, "SELECT 1 FROM deleted_conversation_summaries WHERE id = $id;", ("$id", idStr)))
            {
                tombstone.Transaction = tx;
                if (tombstone.ExecuteScalar() is not null)
                {
                    tx.Commit();
                    return null;
                }
            }

            // Prevent cross-user ID hijack if another user somehow guessed an existing GUID.
            using (var check = Command(connection, "SELECT owner_username FROM voice_conversation_summaries WHERE id = $id;", ("$id", idStr)))
            {
                check.Transaction = tx;
                if (check.ExecuteScalar() is string existingOwner &&
                    !string.Equals(existingOwner, summary.OwnerUsername, StringComparison.Ordinal))
                {
                    throw new InvalidOperationException("Conversation summary belongs to another user.");
                }
            }

            using var cmd = Command(connection, """
                INSERT INTO voice_conversation_summaries(
                    id, owner_username, started_at_utc, ended_at_utc, duration_seconds, turn_count,
                    title, topic, concise_summary, reported_symptoms_json, linked_exam_ids_json,
                    guidance_provided, follow_up_json, status, updated_at_utc
                )
                VALUES(
                    $id, $owner, $started, $ended, $duration, $turns,
                    $title, $topic, $summary, $symptoms, $exams,
                    $guidance, $followUp, $status, $updated
                )
                ON CONFLICT(id) DO UPDATE SET
                    ended_at_utc = excluded.ended_at_utc,
                    duration_seconds = excluded.duration_seconds,
                    turn_count = excluded.turn_count,
                    title = excluded.title,
                    topic = excluded.topic,
                    concise_summary = excluded.concise_summary,
                    reported_symptoms_json = excluded.reported_symptoms_json,
                    linked_exam_ids_json = excluded.linked_exam_ids_json,
                    guidance_provided = excluded.guidance_provided,
                    follow_up_json = excluded.follow_up_json,
                    status = CASE
                        WHEN voice_conversation_summaries.status = 'completed' AND excluded.status = 'in_progress'
                        THEN 'completed'
                        ELSE excluded.status
                    END,
                    updated_at_utc = excluded.updated_at_utc
                WHERE voice_conversation_summaries.owner_username = excluded.owner_username;
                """,
                ("$id", summary.Id.ToString("D")),
                ("$owner", summary.OwnerUsername),
                ("$started", summary.StartedAtUtc.ToString("O", CultureInfo.InvariantCulture)),
                ("$ended", summary.EndedAtUtc is null ? (object)DBNull.Value : summary.EndedAtUtc.Value.ToString("O", CultureInfo.InvariantCulture)),
                ("$duration", summary.DurationSeconds),
                ("$turns", summary.TurnCount),
                ("$title", summary.Title),
                ("$topic", summary.Topic),
                ("$summary", summary.ConciseSummary),
                ("$symptoms", JsonSerializer.Serialize(summary.ReportedSymptoms)),
                ("$exams", JsonSerializer.Serialize(summary.LinkedExamIds)),
                ("$guidance", summary.GuidanceProvided),
                ("$followUp", JsonSerializer.Serialize(summary.FollowUpRecommendations)),
                ("$status", summary.Status),
                ("$updated", summary.UpdatedAtUtc.ToString("O", CultureInfo.InvariantCulture)));
            cmd.Transaction = tx;
            cmd.ExecuteNonQuery();
            tx.Commit();
            return summary;
        }
    }

    public IReadOnlyList<VoiceConversationSummary> ListConversationSummaries(string ownerUsername, string? query = null, int limit = 50)
    {
        using var connection = Open();
        var hasQuery = !string.IsNullOrWhiteSpace(query);
        var sql = hasQuery
            ? """
              SELECT id, owner_username, started_at_utc, ended_at_utc, duration_seconds, turn_count,
                     title, topic, concise_summary, reported_symptoms_json, linked_exam_ids_json,
                     guidance_provided, follow_up_json, status, updated_at_utc
              FROM voice_conversation_summaries
              WHERE owner_username = $owner
                AND (
                    title LIKE $q ESCAPE '\' OR
                    topic LIKE $q ESCAPE '\' OR
                    concise_summary LIKE $q ESCAPE '\' OR
                    reported_symptoms_json LIKE $q ESCAPE '\' OR
                    guidance_provided LIKE $q ESCAPE '\'
                )
              ORDER BY updated_at_utc DESC
              LIMIT $limit;
              """
            : """
              SELECT id, owner_username, started_at_utc, ended_at_utc, duration_seconds, turn_count,
                     title, topic, concise_summary, reported_symptoms_json, linked_exam_ids_json,
                     guidance_provided, follow_up_json, status, updated_at_utc
              FROM voice_conversation_summaries
              WHERE owner_username = $owner
              ORDER BY updated_at_utc DESC
              LIMIT $limit;
              """;

        using var cmd = connection.CreateCommand();
        cmd.CommandText = sql;
        cmd.Parameters.AddWithValue("$owner", ownerUsername);
        cmd.Parameters.AddWithValue("$limit", Math.Clamp(limit, 1, 100));
        if (hasQuery)
        {
            var escaped = query!.Trim().Replace("\\", "\\\\").Replace("%", "\\%").Replace("_", "\\_");
            cmd.Parameters.AddWithValue("$q", $"%{escaped}%");
        }

        using var reader = cmd.ExecuteReader();
        var results = new List<VoiceConversationSummary>();
        while (reader.Read())
        {
            results.Add(ReadConversationSummary(reader));
        }
        return results;
    }

    public VoiceConversationSummary? GetConversationSummary(string ownerUsername, Guid id)
    {
        using var connection = Open();
        using var cmd = Command(connection, """
            SELECT id, owner_username, started_at_utc, ended_at_utc, duration_seconds, turn_count,
                   title, topic, concise_summary, reported_symptoms_json, linked_exam_ids_json,
                   guidance_provided, follow_up_json, status, updated_at_utc
            FROM voice_conversation_summaries
            WHERE id = $id AND owner_username = $owner;
            """, ("$id", id.ToString("D")), ("$owner", ownerUsername));
        using var reader = cmd.ExecuteReader();
        return reader.Read() ? ReadConversationSummary(reader) : null;
    }

    public bool DeleteConversationSummary(string ownerUsername, Guid id)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            var idStr = id.ToString("D");
            using var cmd = Command(connection, """
                DELETE FROM voice_conversation_summaries
                WHERE id = $id AND owner_username = $owner;
                """, ("$id", idStr), ("$owner", ownerUsername));
            cmd.Transaction = tx;
            var deleted = cmd.ExecuteNonQuery() == 1;
            if (deleted)
            {
                using var mark = Command(connection, """
                    INSERT INTO deleted_conversation_summaries(id, owner_username, deleted_at_utc)
                    VALUES($id, $owner, $at)
                    ON CONFLICT(id) DO NOTHING;
                    """,
                    ("$id", idStr),
                    ("$owner", ownerUsername),
                    ("$at", DateTimeOffset.UtcNow.ToString("O", CultureInfo.InvariantCulture)));
                mark.Transaction = tx;
                mark.ExecuteNonQuery();
            }
            tx.Commit();
            return deleted;
        }
    }

    private static VoiceConversationSummary ReadConversationSummary(SqliteDataReader reader)
    {
        var symptoms = JsonSerializer.Deserialize<List<string>>(reader.GetString(9)) ?? [];
        var examIds = JsonSerializer.Deserialize<List<Guid>>(reader.GetString(10)) ?? [];
        var followUps = JsonSerializer.Deserialize<List<string>>(reader.GetString(12)) ?? [];
        return new VoiceConversationSummary(
            Guid.Parse(reader.GetString(0)),
            reader.GetString(1),
            DateTimeOffset.Parse(reader.GetString(2), CultureInfo.InvariantCulture),
            ParseOptionalUtc(reader, 3),
            reader.GetInt32(4),
            reader.GetInt32(5),
            reader.GetString(6),
            reader.GetString(7),
            reader.GetString(8),
            symptoms,
            examIds,
            reader.GetString(11),
            followUps,
            reader.GetString(13),
            DateTimeOffset.Parse(reader.GetString(14), CultureInfo.InvariantCulture));
    }
}
