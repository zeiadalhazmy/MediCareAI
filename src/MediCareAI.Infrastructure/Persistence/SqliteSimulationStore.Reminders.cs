using System.Globalization;
using System.Text.Json;
using MediCareAI.Application;
using MediCareAI.Domain;
using Microsoft.Data.Sqlite;

namespace MediCareAI.Infrastructure.Persistence;

public sealed partial class SqliteSimulationStore
{
    private const string ReminderSelectColumns = """
        id, owner_username, title, notes, category, exam_scope, schedule_type, timezone_id,
        local_time, days_of_week_json, interval_minutes, next_due_at_utc, snoozed_until_utc,
        last_triggered_at_utc, last_announced_at_utc, last_completed_at_utc, last_dismissed_at_utc,
        missed_count, enabled, status, linked_summary_id, linked_symptom, idempotency_key,
        created_at_utc, updated_at_utc, version, reserved_until_utc, reserved_token, announced_occurrence_key
        """;

    private static void InitializeReminders(SqliteConnection connection)
    {
        using var cmd = connection.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS personal_reminders (
                id TEXT PRIMARY KEY NOT NULL,
                owner_username TEXT NOT NULL,
                title TEXT NOT NULL,
                notes TEXT,
                category TEXT NOT NULL,
                exam_scope TEXT,
                schedule_type TEXT NOT NULL,
                timezone_id TEXT NOT NULL,
                local_time TEXT,
                days_of_week_json TEXT NOT NULL,
                interval_minutes INTEGER,
                next_due_at_utc TEXT NOT NULL,
                snoozed_until_utc TEXT,
                last_triggered_at_utc TEXT,
                last_announced_at_utc TEXT,
                last_completed_at_utc TEXT,
                last_dismissed_at_utc TEXT,
                missed_count INTEGER NOT NULL DEFAULT 0,
                enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
                status TEXT NOT NULL,
                linked_summary_id TEXT,
                linked_symptom TEXT,
                idempotency_key TEXT,
                created_at_utc TEXT NOT NULL,
                updated_at_utc TEXT NOT NULL,
                version INTEGER NOT NULL DEFAULT 1,
                reserved_until_utc TEXT,
                reserved_token TEXT,
                announced_occurrence_key TEXT
            );
            CREATE INDEX IF NOT EXISTS ix_personal_reminders_owner_due
                ON personal_reminders(owner_username, enabled, next_due_at_utc);
            CREATE UNIQUE INDEX IF NOT EXISTS ux_personal_reminders_owner_idem
                ON personal_reminders(owner_username, idempotency_key)
                WHERE idempotency_key IS NOT NULL;

            CREATE TABLE IF NOT EXISTS health_followup_checkins (
                id TEXT PRIMARY KEY NOT NULL,
                owner_username TEXT NOT NULL,
                symptom_key TEXT NOT NULL,
                symptom_label_ar TEXT NOT NULL,
                status TEXT NOT NULL,
                note TEXT,
                source_summary_id TEXT,
                recorded_at_utc TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS ix_followup_checkins_owner_time
                ON health_followup_checkins(owner_username, recorded_at_utc DESC);
            """;
        cmd.ExecuteNonQuery();
        EnsureReminderReliabilityColumns(connection);
    }

    private static void EnsureReminderReliabilityColumns(SqliteConnection connection)
    {
        var cols = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using (var pragma = connection.CreateCommand())
        {
            pragma.CommandText = "PRAGMA table_info(personal_reminders);";
            using var reader = pragma.ExecuteReader();
            while (reader.Read()) cols.Add(reader.GetString(1));
        }

        (string Name, string Sql)[] migrations =
        [
            ("version", "ALTER TABLE personal_reminders ADD COLUMN version INTEGER NOT NULL DEFAULT 1;"),
            ("reserved_until_utc", "ALTER TABLE personal_reminders ADD COLUMN reserved_until_utc TEXT;"),
            ("reserved_token", "ALTER TABLE personal_reminders ADD COLUMN reserved_token TEXT;"),
            ("announced_occurrence_key", "ALTER TABLE personal_reminders ADD COLUMN announced_occurrence_key TEXT;")
        ];

        foreach (var (name, sql) in migrations)
        {
            if (cols.Contains(name)) continue;
            using var alter = connection.CreateCommand();
            alter.CommandText = sql;
            alter.ExecuteNonQuery();
        }
    }

    /// <summary>
    /// Atomically enforces per-user capacity INSIDE the SQLite transaction while still allowing
    /// legitimate idempotent replay of an already-persisted reminder even when at capacity.
    /// </summary>
    public (PersonalReminder? Reminder, bool Created, bool CapacityExceeded) CreateReminder(
        PersonalReminder reminder,
        int maxPerUser = ReminderScheduleRule.MaxRemindersPerUser)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();

            // 1. Legitimate replay of an existing idempotency key succeeds even at capacity.
            if (!string.IsNullOrWhiteSpace(reminder.IdempotencyKey))
            {
                using var existingCmd = Command(connection, $"""
                    SELECT {ReminderSelectColumns}
                    FROM personal_reminders
                    WHERE owner_username = $owner AND idempotency_key = $idem;
                    """,
                    ("$owner", reminder.OwnerUsername),
                    ("$idem", reminder.IdempotencyKey));
                existingCmd.Transaction = tx;
                using var existingReader = existingCmd.ExecuteReader();
                if (existingReader.Read())
                {
                    var found = ReadReminder(existingReader);
                    tx.Commit();
                    return (found, false, false);
                }
            }

            // 2. Enforce per-user capacity atomically inside the transaction (whether or not idempotency key is set).
            using (var countCmd = Command(connection,
                "SELECT COUNT(*) FROM personal_reminders WHERE owner_username = $owner;",
                ("$owner", reminder.OwnerUsername)))
            {
                countCmd.Transaction = tx;
                var currentCount = Convert.ToInt64(countCmd.ExecuteScalar());
                if (currentCount >= maxPerUser)
                {
                    tx.Commit();
                    return (null, false, true);
                }
            }

            var toInsert = reminder with { Version = 1 };
            using var cmd = Command(connection, """
                INSERT INTO personal_reminders(
                    id, owner_username, title, notes, category, exam_scope, schedule_type, timezone_id,
                    local_time, days_of_week_json, interval_minutes, next_due_at_utc, snoozed_until_utc,
                    last_triggered_at_utc, last_announced_at_utc, last_completed_at_utc, last_dismissed_at_utc,
                    missed_count, enabled, status, linked_summary_id, linked_symptom, idempotency_key,
                    created_at_utc, updated_at_utc, version, reserved_until_utc, reserved_token, announced_occurrence_key
                )
                VALUES(
                    $id, $owner, $title, $notes, $category, $examScope, $scheduleType, $tz,
                    $localTime, $daysJson, $interval, $nextDue, $snoozed,
                    $triggered, $announced, $completed, $dismissed,
                    $missed, $enabled, $status, $summaryId, $symptom, $idem,
                    $created, $updated, $version, $reservedUntil, $reservedToken, $announcedOcc
                );
                """,
                ("$id", toInsert.Id.ToString("D")),
                ("$owner", toInsert.OwnerUsername),
                ("$title", toInsert.Title),
                ("$notes", (object?)toInsert.Notes ?? DBNull.Value),
                ("$category", toInsert.Category),
                ("$examScope", (object?)toInsert.ExamScope ?? DBNull.Value),
                ("$scheduleType", toInsert.ScheduleType),
                ("$tz", toInsert.TimeZoneId),
                ("$localTime", (object?)toInsert.LocalTime ?? DBNull.Value),
                ("$daysJson", JsonSerializer.Serialize(toInsert.DaysOfWeek)),
                ("$interval", toInsert.IntervalMinutes.HasValue ? toInsert.IntervalMinutes.Value : (object)DBNull.Value),
                ("$nextDue", toInsert.NextDueAtUtc.ToString("O", CultureInfo.InvariantCulture)),
                ("$snoozed", FormatOptionalUtc(toInsert.SnoozedUntilUtc)),
                ("$triggered", FormatOptionalUtc(toInsert.LastTriggeredAtUtc)),
                ("$announced", FormatOptionalUtc(toInsert.LastAnnouncedAtUtc)),
                ("$completed", FormatOptionalUtc(toInsert.LastCompletedAtUtc)),
                ("$dismissed", FormatOptionalUtc(toInsert.LastDismissedAtUtc)),
                ("$missed", toInsert.MissedCount),
                ("$enabled", toInsert.Enabled ? 1 : 0),
                ("$status", toInsert.Status),
                ("$summaryId", toInsert.LinkedSummaryId.HasValue ? toInsert.LinkedSummaryId.Value.ToString("D") : (object)DBNull.Value),
                ("$symptom", (object?)toInsert.LinkedSymptom ?? DBNull.Value),
                ("$idem", (object?)toInsert.IdempotencyKey ?? DBNull.Value),
                ("$created", toInsert.CreatedAtUtc.ToString("O", CultureInfo.InvariantCulture)),
                ("$updated", toInsert.UpdatedAtUtc.ToString("O", CultureInfo.InvariantCulture)),
                ("$version", toInsert.Version),
                ("$reservedUntil", FormatOptionalUtc(toInsert.ReservedUntilUtc)),
                ("$reservedToken", (object?)toInsert.ReservedToken ?? DBNull.Value),
                ("$announcedOcc", (object?)toInsert.AnnouncedOccurrenceKey ?? DBNull.Value));
            cmd.Transaction = tx;
            cmd.ExecuteNonQuery();
            tx.Commit();
            return (toInsert, true, false);
        }
    }

    /// <summary>
    /// Atomically reads the latest authoritative reminder row inside the write lock + SQLite
    /// transaction, optionally validates expectedVersion, applies <paramref name="transform"/>,
    /// and writes back with WHERE version = $prevVersion (incrementing version by 1).
    /// Prevents stale background sweeps or concurrent requests from overwriting user mutations.
    /// </summary>
    public ReminderStoreMutationResult MutateReminder(
        string ownerUsername,
        Guid id,
        Func<PersonalReminder, PersonalReminder?> transform,
        int? expectedVersion = null)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            PersonalReminder? current;
            using (var select = Command(connection, $"""
                SELECT {ReminderSelectColumns}
                FROM personal_reminders
                WHERE id = $id AND owner_username = $owner;
                """,
                ("$id", id.ToString("D")),
                ("$owner", ownerUsername)))
            {
                select.Transaction = tx;
                using var reader = select.ExecuteReader();
                current = reader.Read() ? ReadReminder(reader) : null;
            }

            if (current is null)
            {
                tx.Commit();
                return new ReminderStoreMutationResult(Found: false, VersionConflict: false, Changed: false, Reminder: null);
            }

            if (expectedVersion.HasValue && current.Version != expectedVersion.Value)
            {
                tx.Commit();
                return new ReminderStoreMutationResult(Found: true, VersionConflict: true, Changed: false, Reminder: current);
            }

            var updated = transform(current);
            if (updated is null)
            {
                tx.Commit();
                return new ReminderStoreMutationResult(Found: true, VersionConflict: false, Changed: false, Reminder: current);
            }

            var nextVersion = current.Version + 1;
            var persisted = updated with { Version = nextVersion };
            using var cmd = Command(connection, """
                UPDATE personal_reminders SET
                    title = $title,
                    notes = $notes,
                    category = $category,
                    exam_scope = $examScope,
                    schedule_type = $scheduleType,
                    timezone_id = $tz,
                    local_time = $localTime,
                    days_of_week_json = $daysJson,
                    interval_minutes = $interval,
                    next_due_at_utc = $nextDue,
                    snoozed_until_utc = $snoozed,
                    last_triggered_at_utc = $triggered,
                    last_announced_at_utc = $announced,
                    last_completed_at_utc = $completed,
                    last_dismissed_at_utc = $dismissed,
                    missed_count = $missed,
                    enabled = $enabled,
                    status = $status,
                    updated_at_utc = $updated,
                    version = $nextVersion,
                    reserved_until_utc = $reservedUntil,
                    reserved_token = $reservedToken,
                    announced_occurrence_key = $announcedOcc
                WHERE id = $id AND owner_username = $owner AND version = $prevVersion;
                """,
                ("$id", persisted.Id.ToString("D")),
                ("$owner", ownerUsername),
                ("$prevVersion", current.Version),
                ("$nextVersion", nextVersion),
                ("$title", persisted.Title),
                ("$notes", (object?)persisted.Notes ?? DBNull.Value),
                ("$category", persisted.Category),
                ("$examScope", (object?)persisted.ExamScope ?? DBNull.Value),
                ("$scheduleType", persisted.ScheduleType),
                ("$tz", persisted.TimeZoneId),
                ("$localTime", (object?)persisted.LocalTime ?? DBNull.Value),
                ("$daysJson", JsonSerializer.Serialize(persisted.DaysOfWeek)),
                ("$interval", persisted.IntervalMinutes.HasValue ? persisted.IntervalMinutes.Value : (object)DBNull.Value),
                ("$nextDue", persisted.NextDueAtUtc.ToString("O", CultureInfo.InvariantCulture)),
                ("$snoozed", FormatOptionalUtc(persisted.SnoozedUntilUtc)),
                ("$triggered", FormatOptionalUtc(persisted.LastTriggeredAtUtc)),
                ("$announced", FormatOptionalUtc(persisted.LastAnnouncedAtUtc)),
                ("$completed", FormatOptionalUtc(persisted.LastCompletedAtUtc)),
                ("$dismissed", FormatOptionalUtc(persisted.LastDismissedAtUtc)),
                ("$missed", persisted.MissedCount),
                ("$enabled", persisted.Enabled ? 1 : 0),
                ("$status", persisted.Status),
                ("$updated", persisted.UpdatedAtUtc.ToString("O", CultureInfo.InvariantCulture)),
                ("$reservedUntil", FormatOptionalUtc(persisted.ReservedUntilUtc)),
                ("$reservedToken", (object?)persisted.ReservedToken ?? DBNull.Value),
                ("$announcedOcc", (object?)persisted.AnnouncedOccurrenceKey ?? DBNull.Value));
            cmd.Transaction = tx;
            var rows = cmd.ExecuteNonQuery();
            tx.Commit();
            if (rows != 1)
                return new ReminderStoreMutationResult(Found: true, VersionConflict: true, Changed: false, Reminder: current);
            return new ReminderStoreMutationResult(Found: true, VersionConflict: false, Changed: true, Reminder: persisted);
        }
    }

    public PersonalReminder? GetReminder(string ownerUsername, Guid id)
    {
        using var connection = Open();
        using var cmd = Command(connection, $"""
            SELECT {ReminderSelectColumns}
            FROM personal_reminders
            WHERE id = $id AND owner_username = $owner;
            """,
            ("$id", id.ToString("D")),
            ("$owner", ownerUsername));
        using var reader = cmd.ExecuteReader();
        return reader.Read() ? ReadReminder(reader) : null;
    }

    public IReadOnlyList<PersonalReminder> ListReminders(string ownerUsername)
    {
        using var connection = Open();
        using var cmd = Command(connection, $"""
            SELECT {ReminderSelectColumns}
            FROM personal_reminders
            WHERE owner_username = $owner
            ORDER BY next_due_at_utc ASC;
            """,
            ("$owner", ownerUsername));
        using var reader = cmd.ExecuteReader();
        var list = new List<PersonalReminder>();
        while (reader.Read()) list.Add(ReadReminder(reader));
        return list;
    }

    public IReadOnlyList<PersonalReminder> ListAllEnabledReminders()
    {
        using var connection = Open();
        using var cmd = Command(connection, $"""
            SELECT {ReminderSelectColumns}
            FROM personal_reminders
            WHERE enabled = 1 AND status NOT IN ('completed','dismissed','disabled');
            """);
        using var reader = cmd.ExecuteReader();
        var list = new List<PersonalReminder>();
        while (reader.Read()) list.Add(ReadReminder(reader));
        return list;
    }

    public IReadOnlyList<PersonalReminder> ClaimUnannouncedDueReminders(
        string ownerUsername,
        DateTimeOffset nowUtc,
        IReadOnlyList<Guid>? filterIds)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            var filterSet = filterIds is { Count: > 0 } ? new HashSet<Guid>(filterIds) : null;

            var candidates = new List<PersonalReminder>();
            using (var select = Command(connection, $"""
                SELECT {ReminderSelectColumns}
                FROM personal_reminders
                WHERE owner_username = $owner AND enabled = 1 AND status NOT IN ('completed','dismissed','disabled')
                ORDER BY next_due_at_utc ASC;
                """, ("$owner", ownerUsername)))
            {
                select.Transaction = tx;
                using var reader = select.ExecuteReader();
                while (reader.Read())
                {
                    var item = ReadReminder(reader);
                    if (filterSet is not null && !filterSet.Contains(item.Id)) continue;
                    if (!ReminderScheduleRule.IsReservableDueAt(item, nowUtc)) continue;
                    candidates.Add(item);
                }
            }

            var claimed = new List<PersonalReminder>(candidates.Count);
            var nowStr = nowUtc.ToString("O", CultureInfo.InvariantCulture);
            foreach (var item in candidates)
            {
                var occKey = ReminderScheduleRule.BuildOccurrenceKey(item);
                using var upd = Command(connection, """
                    UPDATE personal_reminders
                    SET last_announced_at_utc = $now,
                        announced_occurrence_key = $occ,
                        reserved_until_utc = NULL,
                        reserved_token = NULL,
                        status = 'due',
                        last_triggered_at_utc = COALESCE(last_triggered_at_utc, $now),
                        updated_at_utc = $now,
                        version = version + 1
                    WHERE id = $id AND owner_username = $owner AND version = $ver;
                    """,
                    ("$now", nowStr),
                    ("$occ", occKey),
                    ("$id", item.Id.ToString("D")),
                    ("$owner", ownerUsername),
                    ("$ver", item.Version));
                upd.Transaction = tx;
                if (upd.ExecuteNonQuery() == 1)
                {
                    claimed.Add(item with
                    {
                        Status = "due",
                        LastAnnouncedAtUtc = nowUtc,
                        AnnouncedOccurrenceKey = occKey,
                        ReservedUntilUtc = null,
                        ReservedToken = null,
                        LastTriggeredAtUtc = item.LastTriggeredAtUtc ?? nowUtc,
                        UpdatedAtUtc = nowUtc,
                        Version = item.Version + 1
                    });
                }
            }

            tx.Commit();
            return claimed;
        }
    }

    public ReminderReservationResult ReserveDueReminders(
        string ownerUsername,
        DateTimeOffset nowUtc,
        TimeSpan ttl,
        IReadOnlyList<Guid>? filterIds = null)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            var filterSet = filterIds is { Count: > 0 } ? new HashSet<Guid>(filterIds) : null;

            var allEnabled = new List<PersonalReminder>();
            using (var select = Command(connection, $"""
                SELECT {ReminderSelectColumns}
                FROM personal_reminders
                WHERE owner_username = $owner AND enabled = 1 AND status NOT IN ('completed','dismissed','disabled')
                ORDER BY next_due_at_utc ASC;
                """, ("$owner", ownerUsername)))
            {
                select.Transaction = tx;
                using var reader = select.ExecuteReader();
                while (reader.Read()) allEnabled.Add(ReadReminder(reader));
            }

            int totalDue = allEnabled.Count(r => ReminderScheduleRule.IsDueAt(r, nowUtc));
            var candidates = allEnabled
                .Where(r => (filterSet is null || filterSet.Contains(r.Id)) && ReminderScheduleRule.IsReservableDueAt(r, nowUtc))
                .ToList();

            if (candidates.Count == 0)
            {
                tx.Commit();
                return new ReminderReservationResult(null, null, [], totalDue, nowUtc);
            }

            var token = Guid.NewGuid().ToString("N");
            var expiresAt = nowUtc.Add(ttl);
            var nowStr = nowUtc.ToString("O", CultureInfo.InvariantCulture);
            var expStr = expiresAt.ToString("O", CultureInfo.InvariantCulture);
            var reserved = new List<PersonalReminder>(candidates.Count);

            foreach (var item in candidates)
            {
                using var upd = Command(connection, """
                    UPDATE personal_reminders
                    SET reserved_until_utc = $exp,
                        reserved_token = $tok,
                        status = 'due',
                        last_triggered_at_utc = COALESCE(last_triggered_at_utc, $now),
                        updated_at_utc = $now,
                        version = version + 1
                    WHERE id = $id AND owner_username = $owner AND version = $ver;
                    """,
                    ("$exp", expStr),
                    ("$tok", token),
                    ("$now", nowStr),
                    ("$id", item.Id.ToString("D")),
                    ("$owner", ownerUsername),
                    ("$ver", item.Version));
                upd.Transaction = tx;
                if (upd.ExecuteNonQuery() == 1)
                {
                    reserved.Add(item with
                    {
                        Status = "due",
                        ReservedUntilUtc = expiresAt,
                        ReservedToken = token,
                        LastTriggeredAtUtc = item.LastTriggeredAtUtc ?? nowUtc,
                        UpdatedAtUtc = nowUtc,
                        Version = item.Version + 1
                    });
                }
            }

            tx.Commit();
            return new ReminderReservationResult(
                reserved.Count > 0 ? token : null,
                reserved.Count > 0 ? expiresAt : null,
                reserved,
                totalDue,
                nowUtc);
        }
    }

    public IReadOnlyList<Guid> AcknowledgeReminderDelivery(
        string ownerUsername,
        string reservationToken,
        DateTimeOffset nowUtc,
        IReadOnlyList<Guid>? filterIds = null)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            var filterSet = filterIds is { Count: > 0 } ? new HashSet<Guid>(filterIds) : null;

            var matches = new List<PersonalReminder>();
            using (var select = Command(connection, $"""
                SELECT {ReminderSelectColumns}
                FROM personal_reminders
                WHERE owner_username = $owner AND reserved_token = $tok;
                """, ("$owner", ownerUsername), ("$tok", reservationToken)))
            {
                select.Transaction = tx;
                using var reader = select.ExecuteReader();
                while (reader.Read())
                {
                    var item = ReadReminder(reader);
                    if (filterSet is not null && !filterSet.Contains(item.Id)) continue;
                    matches.Add(item);
                }
            }

            var acked = new List<Guid>(matches.Count);
            var nowStr = nowUtc.ToString("O", CultureInfo.InvariantCulture);
            foreach (var item in matches)
            {
                var occKey = ReminderScheduleRule.BuildOccurrenceKey(item);
                using var upd = Command(connection, """
                    UPDATE personal_reminders
                    SET last_announced_at_utc = $now,
                        announced_occurrence_key = $occ,
                        reserved_until_utc = NULL,
                        reserved_token = NULL,
                        updated_at_utc = $now,
                        version = version + 1
                    WHERE id = $id AND owner_username = $owner AND reserved_token = $tok AND version = $ver;
                    """,
                    ("$now", nowStr),
                    ("$occ", occKey),
                    ("$id", item.Id.ToString("D")),
                    ("$owner", ownerUsername),
                    ("$tok", reservationToken),
                    ("$ver", item.Version));
                upd.Transaction = tx;
                if (upd.ExecuteNonQuery() == 1) acked.Add(item.Id);
            }

            tx.Commit();
            return acked;
        }
    }

    public IReadOnlyList<Guid> ReleaseReminderReservation(
        string ownerUsername,
        string reservationToken,
        DateTimeOffset nowUtc,
        IReadOnlyList<Guid>? filterIds = null)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            var filterSet = filterIds is { Count: > 0 } ? new HashSet<Guid>(filterIds) : null;

            var matches = new List<PersonalReminder>();
            using (var select = Command(connection, $"""
                SELECT {ReminderSelectColumns}
                FROM personal_reminders
                WHERE owner_username = $owner AND reserved_token = $tok;
                """, ("$owner", ownerUsername), ("$tok", reservationToken)))
            {
                select.Transaction = tx;
                using var reader = select.ExecuteReader();
                while (reader.Read())
                {
                    var item = ReadReminder(reader);
                    if (filterSet is not null && !filterSet.Contains(item.Id)) continue;
                    matches.Add(item);
                }
            }

            var released = new List<Guid>(matches.Count);
            var nowStr = nowUtc.ToString("O", CultureInfo.InvariantCulture);
            foreach (var item in matches)
            {
                using var upd = Command(connection, """
                    UPDATE personal_reminders
                    SET reserved_until_utc = NULL,
                        reserved_token = NULL,
                        updated_at_utc = $now,
                        version = version + 1
                    WHERE id = $id AND owner_username = $owner AND reserved_token = $tok AND version = $ver;
                    """,
                    ("$now", nowStr),
                    ("$id", item.Id.ToString("D")),
                    ("$owner", ownerUsername),
                    ("$tok", reservationToken),
                    ("$ver", item.Version));
                upd.Transaction = tx;
                if (upd.ExecuteNonQuery() == 1) released.Add(item.Id);
            }

            tx.Commit();
            return released;
        }
    }

    public bool DeleteReminder(string ownerUsername, Guid id)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var cmd = Command(connection, """
                DELETE FROM personal_reminders
                WHERE id = $id AND owner_username = $owner;
                """,
                ("$id", id.ToString("D")),
                ("$owner", ownerUsername));
            return cmd.ExecuteNonQuery() == 1;
        }
    }

    public SymptomFollowUpCheckIn AddFollowUpCheckIn(SymptomFollowUpCheckIn checkIn)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var cmd = Command(connection, """
                INSERT INTO health_followup_checkins(
                    id, owner_username, symptom_key, symptom_label_ar, status, note, source_summary_id, recorded_at_utc
                )
                VALUES($id, $owner, $key, $label, $status, $note, $summaryId, $recorded);
                """,
                ("$id", checkIn.Id.ToString("D")),
                ("$owner", checkIn.OwnerUsername),
                ("$key", checkIn.SymptomKey),
                ("$label", checkIn.SymptomLabelAr),
                ("$status", checkIn.Status),
                ("$note", (object?)checkIn.Note ?? DBNull.Value),
                ("$summaryId", checkIn.SourceSummaryId.HasValue ? checkIn.SourceSummaryId.Value.ToString("D") : (object)DBNull.Value),
                ("$recorded", checkIn.RecordedAtUtc.ToString("O", CultureInfo.InvariantCulture)));
            cmd.ExecuteNonQuery();
            return checkIn;
        }
    }

    public IReadOnlyList<SymptomFollowUpCheckIn> ListFollowUpCheckIns(string ownerUsername, int limit = 30)
    {
        using var connection = Open();
        using var cmd = Command(connection, """
            SELECT id, owner_username, symptom_key, symptom_label_ar, status, note, source_summary_id, recorded_at_utc
            FROM health_followup_checkins
            WHERE owner_username = $owner
            ORDER BY recorded_at_utc DESC
            LIMIT $limit;
            """,
            ("$owner", ownerUsername),
            ("$limit", Math.Clamp(limit, 1, 100)));
        using var reader = cmd.ExecuteReader();
        var list = new List<SymptomFollowUpCheckIn>();
        while (reader.Read())
        {
            list.Add(new SymptomFollowUpCheckIn(
                Id: Guid.Parse(reader.GetString(0)),
                OwnerUsername: reader.GetString(1),
                SymptomKey: reader.GetString(2),
                SymptomLabelAr: reader.GetString(3),
                Status: reader.GetString(4),
                Note: reader.IsDBNull(5) ? null : reader.GetString(5),
                SourceSummaryId: reader.IsDBNull(6) ? null : Guid.Parse(reader.GetString(6)),
                RecordedAtUtc: DateTimeOffset.Parse(reader.GetString(7), CultureInfo.InvariantCulture)));
        }
        return list;
    }

    private static object FormatOptionalUtc(DateTimeOffset? value) =>
        value.HasValue ? value.Value.ToString("O", CultureInfo.InvariantCulture) : DBNull.Value;

    private static PersonalReminder ReadReminder(SqliteDataReader reader)
    {
        var daysJson = reader.IsDBNull(9) ? "[]" : reader.GetString(9);
        int[] days;
        try { days = JsonSerializer.Deserialize<int[]>(daysJson) ?? []; }
        catch { days = []; }

        return new PersonalReminder(
            Id: Guid.Parse(reader.GetString(0)),
            OwnerUsername: reader.GetString(1),
            Title: reader.GetString(2),
            Notes: reader.IsDBNull(3) ? null : reader.GetString(3),
            Category: reader.GetString(4),
            ExamScope: reader.IsDBNull(5) ? null : reader.GetString(5),
            ScheduleType: reader.GetString(6),
            TimeZoneId: reader.GetString(7),
            LocalTime: reader.IsDBNull(8) ? null : reader.GetString(8),
            DaysOfWeek: days,
            IntervalMinutes: reader.IsDBNull(10) ? null : (int)reader.GetInt64(10),
            NextDueAtUtc: DateTimeOffset.Parse(reader.GetString(11), CultureInfo.InvariantCulture),
            SnoozedUntilUtc: ParseOptionalUtc(reader, 12),
            LastTriggeredAtUtc: ParseOptionalUtc(reader, 13),
            LastAnnouncedAtUtc: ParseOptionalUtc(reader, 14),
            LastCompletedAtUtc: ParseOptionalUtc(reader, 15),
            LastDismissedAtUtc: ParseOptionalUtc(reader, 16),
            MissedCount: (int)reader.GetInt64(17),
            Enabled: reader.GetInt64(18) == 1,
            Status: reader.GetString(19),
            LinkedSummaryId: reader.IsDBNull(20) ? null : Guid.Parse(reader.GetString(20)),
            LinkedSymptom: reader.IsDBNull(21) ? null : reader.GetString(21),
            IdempotencyKey: reader.IsDBNull(22) ? null : reader.GetString(22),
            CreatedAtUtc: DateTimeOffset.Parse(reader.GetString(23), CultureInfo.InvariantCulture),
            UpdatedAtUtc: DateTimeOffset.Parse(reader.GetString(24), CultureInfo.InvariantCulture),
            Version: reader.FieldCount > 25 && !reader.IsDBNull(25) ? (int)reader.GetInt64(25) : 1,
            ReservedUntilUtc: reader.FieldCount > 26 ? ParseOptionalUtc(reader, 26) : null,
            ReservedToken: reader.FieldCount > 27 && !reader.IsDBNull(27) ? reader.GetString(27) : null,
            AnnouncedOccurrenceKey: reader.FieldCount > 28 && !reader.IsDBNull(28) ? reader.GetString(28) : null);
    }
}
