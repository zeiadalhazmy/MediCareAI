using System.Globalization;
using System.Text.Json;
using MediCareAI.Domain;
using Microsoft.Data.Sqlite;

namespace MediCareAI.Infrastructure.Persistence;

public sealed partial class SqliteSimulationStore
{
    private static void InitializeSessions(SqliteConnection connection)
    {
        using var cmd = connection.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS exam_sessions (
                id TEXT PRIMARY KEY NOT NULL,
                device_id TEXT NOT NULL REFERENCES devices(id),
                status TEXT NOT NULL CHECK(status IN ('active','completed','cancelled')),
                started_utc TEXT NOT NULL,
                ended_utc TEXT,
                owner_username TEXT,
                exam_scope TEXT,
                CHECK((status='active' AND ended_utc IS NULL) OR (status<>'active' AND ended_utc IS NOT NULL))
            );
            CREATE UNIQUE INDEX IF NOT EXISTS ux_exam_active_device ON exam_sessions(device_id) WHERE status='active';
            CREATE TABLE IF NOT EXISTS exam_readings (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL REFERENCES exam_sessions(id),
                payload TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS ix_exam_readings ON exam_readings(session_id,seq);
            """;
        cmd.ExecuteNonQuery();
        EnsureSessionOwnershipColumns(connection);
        using var idxCmd = connection.CreateCommand();
        idxCmd.CommandText = """
            CREATE INDEX IF NOT EXISTS ix_exam_sessions_owner_started ON exam_sessions(owner_username, started_utc DESC);
            CREATE INDEX IF NOT EXISTS ix_exam_sessions_owner_status_ended ON exam_sessions(owner_username, status, ended_utc DESC);
            CREATE INDEX IF NOT EXISTS ix_exam_sessions_device_status ON exam_sessions(device_id, status);
            """;
        idxCmd.ExecuteNonQuery();
    }

    private static void EnsureSessionOwnershipColumns(SqliteConnection connection)
    {
        var hasOwner = false;
        var hasScope = false;
        using (var pragma = connection.CreateCommand())
        {
            pragma.CommandText = "PRAGMA table_info(exam_sessions);";
            using var reader = pragma.ExecuteReader();
            while (reader.Read())
            {
                var col = reader.GetString(1);
                if (string.Equals(col, "owner_username", StringComparison.OrdinalIgnoreCase)) hasOwner = true;
                else if (string.Equals(col, "exam_scope", StringComparison.OrdinalIgnoreCase)) hasScope = true;
            }
        }
        // Additive, non-destructive migration: legacy rows stay owner_username = NULL (unattributed).
        if (!hasOwner)
        {
            using var alter = connection.CreateCommand();
            alter.CommandText = "ALTER TABLE exam_sessions ADD COLUMN owner_username TEXT;";
            alter.ExecuteNonQuery();
        }
        if (!hasScope)
        {
            using var alter = connection.CreateCommand();
            alter.CommandText = "ALTER TABLE exam_sessions ADD COLUMN exam_scope TEXT;";
            alter.ExecuteNonQuery();
        }
    }

    private static ExamSession ReadSession(SqliteDataReader r) => new(
        Guid.Parse(r.GetString(0)),
        r.GetString(1),
        r.GetString(2),
        DateTimeOffset.Parse(r.GetString(3), CultureInfo.InvariantCulture),
        r.IsDBNull(4) ? null : DateTimeOffset.Parse(r.GetString(4), CultureInfo.InvariantCulture),
        "simulation",
        r.FieldCount > 5 && !r.IsDBNull(5) ? r.GetString(5) : null,
        r.FieldCount > 6 && !r.IsDBNull(6) ? ExamScopeRule.Normalize(r.GetString(6)) : ExamScopeRule.Full);

    private static ExamSession? FindSession(SqliteConnection connection, SqliteTransaction tx, Guid id)
    {
        using var cmd = Command(connection, "SELECT id,device_id,status,started_utc,ended_utc,owner_username,exam_scope FROM exam_sessions WHERE id=$id;",
            ("$id", id.ToString("D")));
        cmd.Transaction = tx;
        using var reader = cmd.ExecuteReader();
        return reader.Read() ? ReadSession(reader) : null;
    }

    private static string? FindSessionOwner(SqliteConnection connection, SqliteTransaction? tx, Guid sessionId)
    {
        using var cmd = Command(connection, "SELECT owner_username FROM exam_sessions WHERE id=$id;", ("$id", sessionId.ToString("D")));
        cmd.Transaction = tx;
        return cmd.ExecuteScalar() as string;
    }

    public (SessionChange Status, ExamSession? Session) StartSession(string deviceId, string? ownerUsername = null, string examScope = "full")
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            using (var check = Command(connection, "SELECT active FROM devices WHERE id=$id;", ("$id", deviceId)))
            {
                check.Transaction = tx;
                var active = check.ExecuteScalar();
                if (active is null) return (SessionChange.NotFound, null);
                if (Convert.ToInt64(active) != 1) return (SessionChange.Conflict, null);
            }

            // Prevent duplicate active sessions AND cross-user conflicts on a shared ESP32 device.
            using (var activeCmd = Command(connection,
                "SELECT 1 FROM exam_sessions WHERE device_id=$device AND status='active' LIMIT 1;",
                ("$device", deviceId)))
            {
                activeCmd.Transaction = tx;
                if (activeCmd.ExecuteScalar() is not null)
                    return (SessionChange.Conflict, null);
            }

            var normalizedOwner = ownerUsername is null ? null : OwnershipRule.NormalizeUsername(ownerUsername);

            // Atomic per-owner capacity check (never silently deletes old records).
            if (normalizedOwner is not null)
            {
                using var ownerCountCmd = Command(connection,
                    "SELECT COUNT(*) FROM exam_sessions WHERE owner_username=$owner;",
                    ("$owner", normalizedOwner));
                ownerCountCmd.Transaction = tx;
                var ownerCount = Convert.ToInt64(ownerCountCmd.ExecuteScalar());
                if (ownerCount >= _sessionCapacityPolicy.MaxSessionsPerOwner)
                    return (SessionChange.OwnerCapacityExceeded, null);
            }

            // Atomic global resource safety ceiling (includes legacy unattributed sessions).
            using (var globalCountCmd = Command(connection, "SELECT COUNT(*) FROM exam_sessions;"))
            {
                globalCountCmd.Transaction = tx;
                var globalCount = Convert.ToInt64(globalCountCmd.ExecuteScalar());
                if (globalCount >= _sessionCapacityPolicy.MaxSessionsGlobal)
                    return (SessionChange.GlobalCapacityExceeded, null);
            }

            var normalizedScope = ExamScopeRule.Normalize(examScope);
            var session = new ExamSession(Guid.NewGuid(), deviceId, "active", DateTimeOffset.UtcNow, null, "simulation", normalizedOwner, normalizedScope);
            using var cmd = Command(connection, """
                INSERT INTO exam_sessions(id,device_id,status,started_utc,owner_username,exam_scope)
                VALUES($id,$device,'active',$now,$owner,$scope);
                """,
                ("$id", session.Id.ToString("D")),
                ("$device", deviceId),
                ("$now", session.StartedAtUtc.ToString("O")),
                ("$owner", (object?)normalizedOwner ?? DBNull.Value),
                ("$scope", normalizedScope));
            cmd.Transaction = tx;
            if (cmd.ExecuteNonQuery() != 1) return (SessionChange.Conflict, null);
            tx.Commit();
            _events?.PublishSession(session);
            return (SessionChange.Success, session);
        }
    }

    public SessionCapacitySnapshot GetSessionCapacity(string ownerUsername)
    {
        var normalized = OwnershipRule.NormalizeUsername(ownerUsername);
        using var connection = Open();
        using var ownerCmd = Command(connection,
            "SELECT COUNT(*) FROM exam_sessions WHERE owner_username=$owner;",
            ("$owner", normalized));
        var ownerCount = (int)Convert.ToInt64(ownerCmd.ExecuteScalar());

        using var globalCmd = Command(connection, "SELECT COUNT(*) FROM exam_sessions;");
        var globalCount = (int)Convert.ToInt64(globalCmd.ExecuteScalar());

        var remaining = Math.Max(0, _sessionCapacityPolicy.MaxSessionsPerOwner - ownerCount);
        var globalReached = globalCount >= _sessionCapacityPolicy.MaxSessionsGlobal;
        return new SessionCapacitySnapshot(ownerCount, _sessionCapacityPolicy.MaxSessionsPerOwner, remaining, globalReached);
    }

    public (SessionChange Status, ExamSession? Session) EndSession(Guid id, string outcome)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            var session = FindSession(connection, tx, id);
            if (session is null) return (SessionChange.NotFound, null);
            if (session.Status == outcome) return (SessionChange.Success, session);
            if (session.Status != "active") return (SessionChange.Conflict, null);
            var now = DateTimeOffset.UtcNow;
            using var cmd = Command(connection, "UPDATE exam_sessions SET status=$outcome,ended_utc=$now WHERE id=$id AND status='active';",
                ("$outcome", outcome), ("$now", now.ToString("O")), ("$id", id.ToString("D")));
            cmd.Transaction = tx;
            if (cmd.ExecuteNonQuery() != 1) return (SessionChange.Conflict, null);
            tx.Commit();
            var updated = session with { Status = outcome, EndedAtUtc = now };
            _events?.PublishSession(updated);
            return (SessionChange.Success, updated);
        }
    }

    private static ExamSession? CancelActiveSession(SqliteConnection connection, SqliteTransaction tx, string deviceId)
    {
        ExamSession? active;
        using (var find = Command(connection, "SELECT id,device_id,status,started_utc,ended_utc,owner_username,exam_scope FROM exam_sessions WHERE device_id=$device AND status='active';",
            ("$device", deviceId)))
        {
            find.Transaction = tx;
            using var reader = find.ExecuteReader();
            active = reader.Read() ? ReadSession(reader) : null;
        }
        if (active is null) return null;
        var now = DateTimeOffset.UtcNow;
        using var cancel = Command(connection, "UPDATE exam_sessions SET status='cancelled', ended_utc=$now WHERE id=$id AND status='active';",
            ("$id", active.Id.ToString("D")), ("$now", now.ToString("O")));
        cancel.Transaction = tx;
        return cancel.ExecuteNonQuery() == 1 ? active with { Status = "cancelled", EndedAtUtc = now } : null;
    }

    private static bool AppendSessionReading(SqliteConnection connection, SqliteTransaction tx, Reading reading)
    {
        using var cmd = Command(connection, """
            INSERT INTO exam_readings(session_id,payload)
            SELECT $id,$payload
            WHERE EXISTS (SELECT 1 FROM exam_sessions WHERE id=$id AND device_id=$device AND status='active')
            AND (SELECT COUNT(*) FROM exam_readings WHERE session_id=$id) < 1000;
            """, ("$id", reading.SessionId!.Value.ToString("D")), ("$device", reading.DeviceId),
            ("$payload", JsonSerializer.Serialize(reading)));
        cmd.Transaction = tx;
        return cmd.ExecuteNonQuery() == 1;
    }

    public IReadOnlyList<ExamSession> Sessions(string? deviceId, string? ownerUsername = null, bool includeUnownedLegacy = false, int? limit = null)
    {
        using var connection = Open();
        var conditions = new List<string>();
        var parameters = new List<(string Name, object Value)>();

        if (deviceId is not null)
        {
            conditions.Add("device_id=$device");
            parameters.Add(("$device", deviceId));
        }
        if (ownerUsername is not null)
        {
            var normalized = OwnershipRule.NormalizeUsername(ownerUsername);
            conditions.Add(includeUnownedLegacy
                ? "(owner_username=$owner OR owner_username IS NULL)"
                : "owner_username=$owner");
            parameters.Add(("$owner", normalized));
        }

        var where = conditions.Count > 0 ? " WHERE " + string.Join(" AND ", conditions) : "";
        var limitClause = "";
        if (limit.HasValue)
        {
            limitClause = " LIMIT $limit";
            parameters.Add(("$limit", Math.Clamp(limit.Value, 1, 10_000)));
        }
        var sql = $"SELECT id,device_id,status,started_utc,ended_utc,owner_username,exam_scope FROM exam_sessions{where} ORDER BY started_utc DESC,id{limitClause};";
        using var cmd = Command(connection, sql, parameters.ToArray());
        using var reader = cmd.ExecuteReader();
        var sessions = new List<ExamSession>();
        while (reader.Read()) sessions.Add(ReadSession(reader));
        return sessions;
    }

    public ExamDetails? SessionDetails(Guid id)
    {
        using var connection = Open();
        using var tx = connection.BeginTransaction(deferred: true);
        var session = FindSession(connection, tx, id);
        if (session is null) return null;
        using var cmd = Command(connection, "SELECT payload FROM exam_readings WHERE session_id=$id ORDER BY seq;",
            ("$id", id.ToString("D")));
        cmd.Transaction = tx;
        using var reader = cmd.ExecuteReader();
        var readings = new List<Reading>();
        while (reader.Read()) readings.Add(JsonSerializer.Deserialize<Reading>(reader.GetString(0))!);
        return new ExamDetails(session, readings);
    }
}
