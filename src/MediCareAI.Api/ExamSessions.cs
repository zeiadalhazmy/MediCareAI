using Microsoft.Data.Sqlite;
using System.Globalization;
using System.Text.Json;

public sealed record SessionStart(string? DeviceId);
public sealed record ExamSession(Guid Id, string DeviceId, string Status, DateTimeOffset StartedAtUtc, DateTimeOffset? EndedAtUtc, string Source = "simulation");
public sealed record ExamDetails(ExamSession Session, IReadOnlyList<Reading> Readings);
public enum SessionChange { Success, NotFound, Conflict }

public sealed partial class SimulationStore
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
    }
    private static ExamSession ReadSession(SqliteDataReader r) => new(
        Guid.Parse(r.GetString(0)), r.GetString(1), r.GetString(2),
        DateTimeOffset.Parse(r.GetString(3), CultureInfo.InvariantCulture),
        r.IsDBNull(4) ? null : DateTimeOffset.Parse(r.GetString(4), CultureInfo.InvariantCulture));
    private static ExamSession? FindSession(SqliteConnection connection, SqliteTransaction tx, Guid id)
    {
        using var cmd = Command(connection, "SELECT id,device_id,status,started_utc,ended_utc FROM exam_sessions WHERE id=$id;",
            ("$id", id.ToString("D")));
        cmd.Transaction = tx;
        using var reader = cmd.ExecuteReader();
        return reader.Read() ? ReadSession(reader) : null;
    }
    public (SessionChange Status, ExamSession? Session) StartSession(string deviceId)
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
            var session = new ExamSession(Guid.NewGuid(), deviceId, "active", DateTimeOffset.UtcNow, null);
            using var cmd = Command(connection, """
                INSERT INTO exam_sessions(id,device_id,status,started_utc)
                SELECT $id,$device,'active',$now
                WHERE (SELECT COUNT(*) FROM exam_sessions) < 100
                AND NOT EXISTS(SELECT 1 FROM exam_sessions WHERE device_id=$device AND status='active');
                """, ("$id", session.Id.ToString("D")), ("$device", deviceId), ("$now", session.StartedAtUtc.ToString("O")));
            cmd.Transaction = tx;
            if (cmd.ExecuteNonQuery() != 1) return (SessionChange.Conflict, null);
            tx.Commit();
            _events?.PublishSession(session);
            return (SessionChange.Success, session);
        }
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
        using (var find = Command(connection, "SELECT id,device_id,status,started_utc,ended_utc FROM exam_sessions WHERE device_id=$device AND status='active';",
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
    public IReadOnlyList<ExamSession> Sessions(string? deviceId)
    {
        using var connection = Open();
        using var cmd = deviceId is null
            ? Command(connection, "SELECT id,device_id,status,started_utc,ended_utc FROM exam_sessions ORDER BY started_utc DESC,id;")
            : Command(connection, "SELECT id,device_id,status,started_utc,ended_utc FROM exam_sessions WHERE device_id=$device ORDER BY started_utc DESC,id;", ("$device", deviceId));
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
