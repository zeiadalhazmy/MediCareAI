using System.Security.Cryptography;
using System.Text.Json;
using MediCareAI.Application;
using MediCareAI.Domain;
using Microsoft.Data.Sqlite;

namespace MediCareAI.Infrastructure.Persistence;

public sealed partial class SqliteSimulationStore : ISimulationStore
{
    private readonly string _connectionString;
    private readonly object _gate = new();
    private readonly IRealtimeEventBus? _events;

    public SqliteSimulationStore(string path, IRealtimeEventBus? events = null)
    {
        _events = events;
        var fullPath = Path.GetFullPath(path);
        Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);
        _connectionString = new SqliteConnectionStringBuilder { DataSource = fullPath, ForeignKeys = true }.ToString();
        using var connection = Open();
        using var cmd = connection.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS devices (
                id TEXT PRIMARY KEY NOT NULL,
                key_hash BLOB NOT NULL CHECK(length(key_hash)=32),
                active INTEGER NOT NULL CHECK(active IN (0,1))
            );
            CREATE TABLE IF NOT EXISTS readings (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id TEXT NOT NULL REFERENCES devices(id),
                payload TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS ix_readings_device_seq ON readings(device_id, seq DESC);
            """;
        cmd.ExecuteNonQuery();
        InitializeSessions(connection);
        InitializeAssistant(connection);
    }

    private SqliteConnection Open()
    {
        var connection = new SqliteConnection(_connectionString);
        connection.Open();
        return connection;
    }

    private static SqliteCommand Command(SqliteConnection connection, string sql, params (string Name, object Value)[] parameters)
    {
        var command = connection.CreateCommand();
        command.CommandText = sql;
        foreach (var (name, value) in parameters) command.Parameters.AddWithValue(name, value);
        return command;
    }

    public bool Register(string id, byte[] hash)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var cmd = Command(connection, """
                INSERT INTO devices(id,key_hash,active)
                SELECT $id,$hash,1 WHERE (SELECT COUNT(*) FROM devices) < 32
                ON CONFLICT(id) DO NOTHING;
                """, ("$id", id), ("$hash", hash));
            if (cmd.ExecuteNonQuery() != 1) return false;
            _events?.PublishDevice(new DeviceInfo(id, true));
            return true;
        }
    }

    public IReadOnlyList<DeviceInfo> Devices()
    {
        using var connection = Open();
        using var cmd = Command(connection, "SELECT id,active FROM devices ORDER BY id;");
        using var reader = cmd.ExecuteReader();
        var result = new List<DeviceInfo>();
        while (reader.Read()) result.Add(new DeviceInfo(reader.GetString(0), reader.GetInt64(1) == 1));
        return result;
    }

    public bool Authenticate(string id, byte[] hash)
    {
        using var connection = Open();
        using var cmd = Command(connection, "SELECT key_hash FROM devices WHERE id=$id AND active=1;", ("$id", id));
        return cmd.ExecuteScalar() is byte[] stored && CryptographicOperations.FixedTimeEquals(stored, hash);
    }

    public bool Exists(string id)
    {
        using var connection = Open();
        using var cmd = Command(connection, "SELECT 1 FROM devices WHERE id=$id;", ("$id", id));
        return cmd.ExecuteScalar() is not null;
    }

    public bool Revoke(string id)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            using (var check = Command(connection, "SELECT active FROM devices WHERE id=$id;", ("$id", id)))
            {
                check.Transaction = tx;
                var active = check.ExecuteScalar();
                if (active is null) return false;
                if (Convert.ToInt64(active) == 0) return true;
            }
            using var cmd = Command(connection, "UPDATE devices SET active=0 WHERE id=$id AND active=1;", ("$id", id));
            cmd.Transaction = tx;
            if (cmd.ExecuteNonQuery() != 1) return true;
            var cancelled = CancelActiveSession(connection, tx, id);
            tx.Commit();
            _events?.PublishDevice(new DeviceInfo(id, false));
            if (cancelled is not null) _events?.PublishSession(cancelled);
            return true;
        }
    }

    public IngestResult TryIngest(Reading reading, byte[] hash, bool valid)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            using (var auth = Command(connection, "SELECT key_hash FROM devices WHERE id=$id AND active=1;", ("$id", reading.DeviceId)))
            {
                auth.Transaction = tx;
                if (auth.ExecuteScalar() is not byte[] stored || !CryptographicOperations.FixedTimeEquals(stored, hash))
                    return IngestResult.Unauthorized;
            }
            if (!valid) return IngestResult.Invalid;
            if (reading.SessionId is not null && !AppendSessionReading(connection, tx, reading))
                return IngestResult.SessionConflict;
            using (var insert = Command(connection, "INSERT INTO readings(device_id,payload) VALUES($id,$payload);",
                ("$id", reading.DeviceId), ("$payload", JsonSerializer.Serialize(reading))))
            {
                insert.Transaction = tx;
                insert.ExecuteNonQuery();
            }
            using (var trim = Command(connection, """
                DELETE FROM readings WHERE device_id=$id AND seq NOT IN
                    (SELECT seq FROM readings WHERE device_id=$id ORDER BY seq DESC LIMIT 100);
                """, ("$id", reading.DeviceId)))
            {
                trim.Transaction = tx;
                trim.ExecuteNonQuery();
            }
            tx.Commit();
            _events?.PublishReading(reading);
            return IngestResult.Accepted;
        }
    }

    public IReadOnlyList<Reading> Readings(string id, int limit)
    {
        using var connection = Open();
        using var cmd = Command(connection, "SELECT payload FROM readings WHERE device_id=$id ORDER BY seq DESC LIMIT $limit;",
            ("$id", id), ("$limit", limit));
        using var reader = cmd.ExecuteReader();
        var result = new List<Reading>();
        while (reader.Read()) result.Add(JsonSerializer.Deserialize<Reading>(reader.GetString(0))!);
        return result;
    }
}
