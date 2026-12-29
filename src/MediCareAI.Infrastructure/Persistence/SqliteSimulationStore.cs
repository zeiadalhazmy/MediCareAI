using System.Globalization;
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
    private readonly TimeSpan _deviceOnlineWindow;
    private readonly SessionCapacityPolicy _sessionCapacityPolicy;

    public SessionCapacityPolicy SessionCapacityPolicy => _sessionCapacityPolicy;

    public SqliteSimulationStore(
        string path,
        IRealtimeEventBus? events = null,
        TimeSpan? deviceOnlineWindow = null,
        SessionCapacityPolicy? sessionCapacityPolicy = null)
    {
        _events = events;
        _deviceOnlineWindow = deviceOnlineWindow ?? DeviceConnectionRule.DefaultOnlineWindow;
        _sessionCapacityPolicy = sessionCapacityPolicy ?? new SessionCapacityPolicy();
        var fullPath = Path.GetFullPath(path);
        Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);
        _connectionString = new SqliteConnectionStringBuilder { DataSource = fullPath, ForeignKeys = true }.ToString();
        using var connection = Open();
        using (var pragmaCmd = connection.CreateCommand())
        {
            pragmaCmd.CommandText = "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;";
            pragmaCmd.ExecuteNonQuery();
        }
        using var cmd = connection.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS devices (
                id TEXT PRIMARY KEY NOT NULL,
                key_hash BLOB NOT NULL CHECK(length(key_hash)=32),
                active INTEGER NOT NULL CHECK(active IN (0,1)),
                last_seen_utc TEXT
            );
            CREATE TABLE IF NOT EXISTS readings (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                device_id TEXT NOT NULL REFERENCES devices(id),
                payload TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS ix_readings_device_seq ON readings(device_id, seq DESC);
            CREATE TABLE IF NOT EXISTS measurement_dedup (
                device_id TEXT NOT NULL REFERENCES devices(id),
                measurement_id TEXT NOT NULL,
                reading_id TEXT NOT NULL,
                payload TEXT NOT NULL,
                created_utc TEXT NOT NULL,
                PRIMARY KEY (device_id, measurement_id)
            );
            """;
        cmd.ExecuteNonQuery();
        EnsureLastSeenColumn(connection);
        InitializeSessions(connection);
        InitializeAssistant(connection);
        InitializeConversationMemory(connection);
        InitializeHealthProfiles(connection);
        InitializeReminders(connection);
        InitializeStations(connection);
    }

    private static void EnsureLastSeenColumn(SqliteConnection connection)
    {
        var cols = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        using (var pragma = connection.CreateCommand())
        {
            pragma.CommandText = "PRAGMA table_info(devices);";
            using var reader = pragma.ExecuteReader();
            while (reader.Read())
                cols.Add(reader.GetString(1));
        }
        if (!cols.Contains("last_seen_utc"))
        {
            using var alter = connection.CreateCommand();
            alter.CommandText = "ALTER TABLE devices ADD COLUMN last_seen_utc TEXT;";
            alter.ExecuteNonQuery();
        }
        if (!cols.Contains("scale_connected"))
        {
            using var alter = connection.CreateCommand();
            alter.CommandText = "ALTER TABLE devices ADD COLUMN scale_connected INTEGER;";
            alter.ExecuteNonQuery();
        }
        if (!cols.Contains("scale_protocol"))
        {
            using var alter = connection.CreateCommand();
            alter.CommandText = "ALTER TABLE devices ADD COLUMN scale_protocol TEXT;";
            alter.ExecuteNonQuery();
        }
        if (!cols.Contains("scale_capabilities"))
        {
            using var alter = connection.CreateCommand();
            alter.CommandText = "ALTER TABLE devices ADD COLUMN scale_capabilities TEXT;";
            alter.ExecuteNonQuery();
        }
        if (!cols.Contains("node_role"))
        {
            using var alter = connection.CreateCommand();
            alter.CommandText = "ALTER TABLE devices ADD COLUMN node_role TEXT;";
            alter.ExecuteNonQuery();
        }
        if (!cols.Contains("station_id"))
        {
            using var alter = connection.CreateCommand();
            alter.CommandText = "ALTER TABLE devices ADD COLUMN station_id TEXT;";
            alter.ExecuteNonQuery();
        }
        if (!cols.Contains("firmware_version"))
        {
            using var alter = connection.CreateCommand();
            alter.CommandText = "ALTER TABLE devices ADD COLUMN firmware_version TEXT;";
            alter.ExecuteNonQuery();
        }
        if (!cols.Contains("hw_diagnostics_json"))
        {
            using var alter = connection.CreateCommand();
            alter.CommandText = "ALTER TABLE devices ADD COLUMN hw_diagnostics_json TEXT;";
            alter.ExecuteNonQuery();
        }
    }

    private static DeviceHardwareDiagnostics? DeserializeDiagnostics(string? json)
    {
        if (string.IsNullOrWhiteSpace(json)) return null;
        try { return JsonSerializer.Deserialize<DeviceHardwareDiagnostics>(json); }
        catch { return null; }
    }

    private static string? NormalizeScaleState(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        return raw.Trim().ToLowerInvariant() switch
        {
            "searching" or "discovered" or "connecting" or "discovering_services" or
            "subscribing" or "connected" or "measuring" or "stable" or
            "disconnected" or "recovering" => raw.Trim().ToLowerInvariant(),
            _ => null
        };
    }

    private static DeviceHardwareDiagnostics? MergeDiagnostics(
        DeviceHardwareDiagnostics? existing,
        DeviceHeartbeatMetadata? metadata)
    {
        if (metadata is null) return existing;
        var scaleState = NormalizeScaleState(metadata.ScaleState);
        var positioningStatus = PositioningStatusRule.Normalize(metadata.PositioningStatus);
        var proximityState = PositioningStatusRule.Normalize(metadata.ProximityState);
        int? incomingDistanceMm = metadata.DistanceMm is >= PositioningStatusRule.MinDistanceMm and <= PositioningStatusRule.MaxDistanceMm
            ? metadata.DistanceMm
            : null;
        int? incomingNoEcho = metadata.DistanceNoEchoCount is >= 0 and <= 1000000
            ? metadata.DistanceNoEchoCount
            : null;
        var hasAny = metadata.MlxReady.HasValue || metadata.MaxReady.HasValue || metadata.DistanceReady.HasValue ||
                     metadata.MicReady.HasValue || metadata.SpeakerReady.HasValue ||
                     !string.IsNullOrWhiteSpace(metadata.AudioOutputSafetyMode) ||
                     metadata.SampleRateHz.HasValue || metadata.FreeHeapBytes.HasValue ||
                     metadata.MaxPulseGapMs.HasValue || scaleState is not null ||
                     incomingDistanceMm.HasValue || positioningStatus is not null ||
                     proximityState is not null || incomingNoEcho.HasValue;
        if (!hasAny) return existing;
        var safety = !string.IsNullOrWhiteSpace(metadata.AudioOutputSafetyMode)
            ? metadata.AudioOutputSafetyMode.Trim()[..Math.Min(32, metadata.AudioOutputSafetyMode.Trim().Length)]
            : existing?.AudioOutputSafetyMode;
        int? effectiveDistanceMm = incomingDistanceMm.HasValue
            ? incomingDistanceMm
            : (positioningStatus is not null && PositioningStatusRule.ClearsDistance(positioningStatus))
                ? null
                : existing?.DistanceMm;
        return new DeviceHardwareDiagnostics(
            metadata.MlxReady ?? existing?.MlxReady,
            metadata.MaxReady ?? existing?.MaxReady,
            metadata.DistanceReady ?? existing?.DistanceReady,
            metadata.MicReady ?? existing?.MicReady,
            metadata.SpeakerReady ?? existing?.SpeakerReady,
            safety,
            metadata.SampleRateHz ?? existing?.SampleRateHz,
            metadata.FreeHeapBytes ?? existing?.FreeHeapBytes,
            metadata.MaxPulseGapMs ?? existing?.MaxPulseGapMs,
            scaleState ?? existing?.ScaleState,
            effectiveDistanceMm,
            positioningStatus ?? existing?.PositioningStatus,
            proximityState ?? existing?.ProximityState,
            incomingNoEcho ?? existing?.DistanceNoEchoCount);
    }

    private static IReadOnlyList<string>? ParseCapabilitiesCsv(string? csv)
    {
        if (string.IsNullOrWhiteSpace(csv)) return null;
        var items = csv.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        return items.Length == 0 ? null : items;
    }

    private static string? FormatCapabilitiesCsv(DeviceHeartbeatMetadata? metadata)
    {
        if (metadata is null) return null;
        var caps = new List<string>(2);
        if (metadata.ScaleSupportsWeight == true) caps.Add("weight");
        if (metadata.ScaleSupportsBodyComp == true) caps.Add("body_composition");
        return caps.Count == 0 ? null : string.Join(",", caps);
    }

    private static DateTimeOffset? ParseOptionalUtc(SqliteDataReader reader, int ordinal) =>
        reader.IsDBNull(ordinal)
            ? null
            : DateTimeOffset.Parse(reader.GetString(ordinal), CultureInfo.InvariantCulture);

    private SqliteConnection Open()
    {
        var connection = new SqliteConnection(_connectionString);
        connection.Open();
        using var busy = connection.CreateCommand();
        busy.CommandText = "PRAGMA busy_timeout = 5000;";
        busy.ExecuteNonQuery();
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
            _events?.PublishDevice(new DeviceInfo(id, true, null, DeviceConnectionStatus.NeverSeen));
            return true;
        }
    }

    public IReadOnlyList<DeviceInfo> Devices()
    {
        using var connection = Open();
        using var cmd = Command(connection, "SELECT id,active,last_seen_utc,scale_connected,scale_protocol,scale_capabilities,node_role,station_id,firmware_version,hw_diagnostics_json FROM devices ORDER BY id;");
        using var reader = cmd.ExecuteReader();
        var now = DateTimeOffset.UtcNow;
        var result = new List<DeviceInfo>();
        while (reader.Read())
        {
            var deviceId = reader.GetString(0);
            var active = reader.GetInt64(1) == 1;
            var lastSeen = ParseOptionalUtc(reader, 2);
            var status = DeviceConnectionRule.Evaluate(active, lastSeen, now, _deviceOnlineWindow);
            bool? scaleConnected = reader.IsDBNull(3) ? null : reader.GetInt64(3) == 1;
            string? scaleProtocol = reader.IsDBNull(4) ? null : reader.GetString(4);
            var scaleCaps = reader.IsDBNull(5) ? null : ParseCapabilitiesCsv(reader.GetString(5));
            string? nodeRole = reader.IsDBNull(6) ? null : reader.GetString(6);
            string? stationId = reader.IsDBNull(7) ? null : reader.GetString(7);
            string? firmwareVersion = reader.IsDBNull(8) ? null : reader.GetString(8);
            var diagnostics = reader.IsDBNull(9) ? null : DeserializeDiagnostics(reader.GetString(9));
            result.Add(new DeviceInfo(deviceId, active, lastSeen, status, scaleConnected, scaleProtocol, scaleCaps, nodeRole, stationId, firmwareVersion, diagnostics, diagnostics?.ScaleState));
        }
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
            DateTimeOffset? lastSeen = null;
            using (var check = Command(connection, "SELECT active,last_seen_utc FROM devices WHERE id=$id;", ("$id", id)))
            {
                check.Transaction = tx;
                using var reader = check.ExecuteReader();
                if (!reader.Read()) return false;
                lastSeen = ParseOptionalUtc(reader, 1);
                if (reader.GetInt64(0) == 0) return true;
            }
            using var cmd = Command(connection, "UPDATE devices SET active=0 WHERE id=$id AND active=1;", ("$id", id));
            cmd.Transaction = tx;
            if (cmd.ExecuteNonQuery() != 1) return true;
            var cancelled = CancelActiveSession(connection, tx, id);
            tx.Commit();
            var revokedStatus = DeviceConnectionRule.Evaluate(false, lastSeen, DateTimeOffset.UtcNow, _deviceOnlineWindow);
            _events?.PublishDevice(new DeviceInfo(id, false, lastSeen, revokedStatus));
            if (cancelled is not null) _events?.PublishSession(cancelled);
            return true;
        }
    }

    private static ExamSession? FindActiveSessionForDevice(SqliteConnection connection, SqliteTransaction? tx, string deviceId)
    {
        using var find = Command(
            connection,
            "SELECT id,device_id,status,started_utc,ended_utc,owner_username,exam_scope FROM exam_sessions WHERE device_id=$device AND status='active';",
            ("$device", deviceId));
        find.Transaction = tx;
        using var reader = find.ExecuteReader();
        return reader.Read() ? ReadSession(reader) : null;
    }

    private static ExamSession? FindLastEndedSessionForDevice(SqliteConnection connection, SqliteTransaction? tx, string deviceId)
    {
        using var find = Command(
            connection,
            """
            SELECT id,device_id,status,started_utc,ended_utc,owner_username,exam_scope
            FROM exam_sessions
            WHERE device_id=$device AND status IN ('completed','cancelled')
            ORDER BY ended_utc DESC, id DESC
            LIMIT 1;
            """,
            ("$device", deviceId));
        find.Transaction = tx;
        using var reader = find.ExecuteReader();
        return reader.Read() ? ReadSession(reader) : null;
    }

    private static DateTimeOffset MaxUtc(DateTimeOffset? existing, DateTimeOffset candidate) =>
        existing is not null && existing.Value > candidate ? existing.Value : candidate;

    public DeviceActiveSessionSync? RecordHeartbeat(
        string deviceId,
        byte[] hash,
        DateTimeOffset seenAtUtc,
        TimeSpan onlineWindow,
        DeviceHeartbeatMetadata? metadata = null)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            DateTimeOffset? existingLastSeen;
            bool? existingScaleConn;
            string? existingScaleProto;
            string? existingScaleCaps;
            string? existingNodeRole;
            string? existingStationId;
            string? existingFw;
            string? existingDiagJson;
            using (var auth = Command(connection, "SELECT key_hash,last_seen_utc,scale_connected,scale_protocol,scale_capabilities,node_role,station_id,firmware_version,hw_diagnostics_json FROM devices WHERE id=$id AND active=1;", ("$id", deviceId)))
            {
                auth.Transaction = tx;
                using var reader = auth.ExecuteReader();
                if (!reader.Read()) return null;
                if (reader.GetValue(0) is not byte[] stored || !CryptographicOperations.FixedTimeEquals(stored, hash))
                    return null;
                existingLastSeen = ParseOptionalUtc(reader, 1);
                existingScaleConn = reader.IsDBNull(2) ? null : reader.GetInt64(2) == 1;
                existingScaleProto = reader.IsDBNull(3) ? null : reader.GetString(3);
                existingScaleCaps = reader.IsDBNull(4) ? null : reader.GetString(4);
                existingNodeRole = reader.IsDBNull(5) ? null : reader.GetString(5);
                existingStationId = reader.IsDBNull(6) ? null : reader.GetString(6);
                existingFw = reader.IsDBNull(7) ? null : reader.GetString(7);
                existingDiagJson = reader.IsDBNull(8) ? null : reader.GetString(8);
            }
            var effectiveLastSeen = MaxUtc(existingLastSeen, seenAtUtc);
            var effectiveScaleConn = metadata?.ScaleConnected ?? existingScaleConn;
            var effectiveScaleProto = !string.IsNullOrWhiteSpace(metadata?.ScaleProtocol)
                ? metadata.ScaleProtocol.Trim()[..Math.Min(64, metadata.ScaleProtocol.Trim().Length)]
                : existingScaleProto;
            var effectiveScaleCaps = metadata is not null && (metadata.ScaleSupportsWeight.HasValue || metadata.ScaleSupportsBodyComp.HasValue)
                ? FormatCapabilitiesCsv(metadata)
                : existingScaleCaps;
            var effectiveNodeRole = !string.IsNullOrWhiteSpace(metadata?.NodeRole)
                ? metadata.NodeRole.Trim()[..Math.Min(32, metadata.NodeRole.Trim().Length)]
                : existingNodeRole;
            var effectiveStationId = !string.IsNullOrWhiteSpace(metadata?.StationId) && StationRule.IsValidStationId(metadata.StationId.Trim())
                ? metadata.StationId.Trim()
                : existingStationId;
            var effectiveFw = !string.IsNullOrWhiteSpace(metadata?.FirmwareVersion)
                ? metadata.FirmwareVersion.Trim()[..Math.Min(64, metadata.FirmwareVersion.Trim().Length)]
                : existingFw;
            var mergedDiag = MergeDiagnostics(DeserializeDiagnostics(existingDiagJson), metadata);
            var effectiveDiagJson = mergedDiag is null ? null : JsonSerializer.Serialize(mergedDiag);

            var metadataChanged = metadata is not null &&
                (effectiveScaleConn != existingScaleConn ||
                 !string.Equals(effectiveScaleProto, existingScaleProto, StringComparison.Ordinal) ||
                 !string.Equals(effectiveScaleCaps, existingScaleCaps, StringComparison.Ordinal) ||
                 !string.Equals(effectiveNodeRole, existingNodeRole, StringComparison.Ordinal) ||
                 !string.Equals(effectiveStationId, existingStationId, StringComparison.Ordinal) ||
                 !string.Equals(effectiveFw, existingFw, StringComparison.Ordinal) ||
                 !string.Equals(effectiveDiagJson, existingDiagJson, StringComparison.Ordinal));

            if (existingLastSeen is null || effectiveLastSeen > existingLastSeen.Value || metadataChanged)
            {
                using var update = Command(connection, """
                    UPDATE devices
                    SET last_seen_utc=$seen,
                        scale_connected=$sc,
                        scale_protocol=$sp,
                        scale_capabilities=$scap,
                        node_role=$role,
                        station_id=$sid,
                        firmware_version=$fw,
                        hw_diagnostics_json=$diag
                    WHERE id=$id AND active=1;
                    """,
                    ("$seen", effectiveLastSeen.ToString("O")),
                    ("$sc", effectiveScaleConn.HasValue ? (effectiveScaleConn.Value ? 1 : 0) : DBNull.Value),
                    ("$sp", (object?)effectiveScaleProto ?? DBNull.Value),
                    ("$scap", (object?)effectiveScaleCaps ?? DBNull.Value),
                    ("$role", (object?)effectiveNodeRole ?? DBNull.Value),
                    ("$sid", (object?)effectiveStationId ?? DBNull.Value),
                    ("$fw", (object?)effectiveFw ?? DBNull.Value),
                    ("$diag", (object?)effectiveDiagJson ?? DBNull.Value),
                    ("$id", deviceId));
                update.Transaction = tx;
                update.ExecuteNonQuery();
            }
            var activeSession = FindActiveSessionForDevice(connection, tx, deviceId);
            var lastEndedSession = FindLastEndedSessionForDevice(connection, tx, deviceId);
            tx.Commit();

            var nowForEval = effectiveLastSeen > seenAtUtc ? effectiveLastSeen : seenAtUtc;
            var status = DeviceConnectionRule.Evaluate(true, effectiveLastSeen, nowForEval, onlineWindow);
            var capsList = ParseCapabilitiesCsv(effectiveScaleCaps);
            _events?.PublishDevice(new DeviceInfo(deviceId, true, effectiveLastSeen, status, effectiveScaleConn, effectiveScaleProto, capsList, effectiveNodeRole, effectiveStationId, effectiveFw, mergedDiag, mergedDiag?.ScaleState));
            return new DeviceActiveSessionSync(deviceId, true, effectiveLastSeen, status, seenAtUtc, activeSession, lastEndedSession, effectiveScaleConn, effectiveScaleProto, capsList);
        }
    }

    public DeviceActiveSessionSync? GetDeviceActiveSession(
        string deviceId,
        byte[] hash,
        DateTimeOffset nowUtc,
        TimeSpan onlineWindow)
    {
        using var connection = Open();
        using var tx = connection.BeginTransaction(deferred: true);
        DateTimeOffset? lastSeen;
        bool? scaleConn;
        string? scaleProto;
        string? scaleCaps;
        using (var auth = Command(connection, "SELECT key_hash,last_seen_utc,scale_connected,scale_protocol,scale_capabilities FROM devices WHERE id=$id AND active=1;", ("$id", deviceId)))
        {
            auth.Transaction = tx;
            using var reader = auth.ExecuteReader();
            if (!reader.Read()) return null;
            if (reader.GetValue(0) is not byte[] stored || !CryptographicOperations.FixedTimeEquals(stored, hash))
                return null;
            lastSeen = ParseOptionalUtc(reader, 1);
            scaleConn = reader.IsDBNull(2) ? null : reader.GetInt64(2) == 1;
            scaleProto = reader.IsDBNull(3) ? null : reader.GetString(3);
            scaleCaps = reader.IsDBNull(4) ? null : reader.GetString(4);
        }
        var activeSession = FindActiveSessionForDevice(connection, tx, deviceId);
        var lastEndedSession = FindLastEndedSessionForDevice(connection, tx, deviceId);
        var status = DeviceConnectionRule.Evaluate(true, lastSeen, nowUtc, onlineWindow);
        return new DeviceActiveSessionSync(deviceId, true, lastSeen, status, nowUtc, activeSession, lastEndedSession, scaleConn, scaleProto, ParseCapabilitiesCsv(scaleCaps));
    }

    public IngestAttempt TryIngest(Reading reading, byte[] hash, bool valid)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            DateTimeOffset? existingLastSeen;
            using (var auth = Command(connection, "SELECT key_hash,last_seen_utc FROM devices WHERE id=$id AND active=1;", ("$id", reading.DeviceId)))
            {
                auth.Transaction = tx;
                using var reader = auth.ExecuteReader();
                if (!reader.Read()) return new IngestAttempt(IngestResult.Unauthorized);
                if (reader.GetValue(0) is not byte[] stored || !CryptographicOperations.FixedTimeEquals(stored, hash))
                    return new IngestAttempt(IngestResult.Unauthorized);
                existingLastSeen = ParseOptionalUtc(reader, 1);
            }
            if (!valid) return new IngestAttempt(IngestResult.Invalid);

            // Idempotency check against permanent per-device dedup ledger (unaffected by readings 100-row trim).
            // Never mutates last_seen_utc, storage, or SignalR on duplicate or payload/session conflict.
            if (reading.MeasurementId is not null)
            {
                using var lookup = Command(
                    connection,
                    "SELECT payload FROM measurement_dedup WHERE device_id=$id AND measurement_id=$mid;",
                    ("$id", reading.DeviceId),
                    ("$mid", reading.MeasurementId));
                lookup.Transaction = tx;
                if (lookup.ExecuteScalar() is string existingJson)
                {
                    var existingReading = JsonSerializer.Deserialize<Reading>(existingJson)!;
                    return MeasurementIdRule.MatchesOriginalPayload(existingReading, reading)
                        ? new IngestAttempt(IngestResult.Duplicate, existingReading)
                        : new IngestAttempt(IngestResult.DuplicateConflict);
                }
            }

            string? sessionOwner = null;
            if (reading.SessionId is not null)
            {
                if (!AppendSessionReading(connection, tx, reading))
                    return new IngestAttempt(IngestResult.SessionConflict);
                sessionOwner = FindSessionOwner(connection, tx, reading.SessionId.Value);
            }

            var serialized = JsonSerializer.Serialize(reading);
            if (reading.MeasurementId is not null)
            {
                using var dedup = Command(
                    connection,
                    "INSERT INTO measurement_dedup(device_id,measurement_id,reading_id,payload,created_utc) VALUES($id,$mid,$rid,$payload,$created);",
                    ("$id", reading.DeviceId),
                    ("$mid", reading.MeasurementId),
                    ("$rid", reading.Id.ToString("D")),
                    ("$payload", serialized),
                    ("$created", reading.ReceivedAtUtc.ToString("O")));
                dedup.Transaction = tx;
                dedup.ExecuteNonQuery();
            }

            using (var insert = Command(connection, "INSERT INTO readings(device_id,payload) VALUES($id,$payload);",
                ("$id", reading.DeviceId), ("$payload", serialized)))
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
            var effectiveLastSeen = MaxUtc(existingLastSeen, reading.ReceivedAtUtc);
            var lastSeenAdvanced = existingLastSeen is null || effectiveLastSeen > existingLastSeen.Value;
            if (lastSeenAdvanced)
            {
                using var touch = Command(connection, "UPDATE devices SET last_seen_utc=$seen WHERE id=$id AND active=1;",
                    ("$seen", effectiveLastSeen.ToString("O")), ("$id", reading.DeviceId));
                touch.Transaction = tx;
                touch.ExecuteNonQuery();
            }
            tx.Commit();
            _events?.PublishReading(reading, sessionOwner);
            if (reading.SessionId is null && lastSeenAdvanced)
            {
                // Preserve non-sensitive device connectivity & scale metadata without broadcasting unattached physiological readings.
                var status = DeviceConnectionRule.Evaluate(true, effectiveLastSeen, effectiveLastSeen, _deviceOnlineWindow);
                var freshDevice = Devices().FirstOrDefault(d => d.DeviceId == reading.DeviceId)
                                  ?? new DeviceInfo(reading.DeviceId, true, effectiveLastSeen, status);
                _events?.PublishDevice(freshDevice);
            }
            return new IngestAttempt(IngestResult.Accepted, reading);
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

    public IReadOnlyList<Reading> ReadingsForActor(string id, int limit, string? ownerUsername, bool includeUnownedLegacy)
    {
        if (ownerUsername is null) return Readings(id, limit);
        var normalized = OwnershipRule.NormalizeUsername(ownerUsername);
        using var connection = Open();
        using var cmd = Command(connection, "SELECT payload FROM readings WHERE device_id=$id ORDER BY seq DESC LIMIT 100;",
            ("$id", id));
        using var reader = cmd.ExecuteReader();
        var ownerCache = new Dictionary<Guid, string?>();
        var result = new List<Reading>(Math.Min(limit, 100));
        while (reader.Read() && result.Count < limit)
        {
            var reading = JsonSerializer.Deserialize<Reading>(reader.GetString(0))!;
            if (reading.SessionId is Guid sid)
            {
                if (!ownerCache.TryGetValue(sid, out var sessOwner))
                {
                    sessOwner = FindSessionOwner(connection, null, sid);
                    ownerCache[sid] = sessOwner;
                }
                if (!OwnershipRule.CanAccessOwnedRecord(sessOwner, normalized, includeUnownedLegacy))
                    continue;
            }
            else if (!includeUnownedLegacy)
            {
                // P23-R01: Unattached physiological measurements (SessionId == null) have no verified user owner.
                // Never return them to ordinary web users or web cookie admins; only explicit local X-Admin-Key
                // maintenance (includeUnownedLegacy == true) may inspect unattached diagnostic readings.
                continue;
            }
            result.Add(reading);
        }
        return result;
    }
}
