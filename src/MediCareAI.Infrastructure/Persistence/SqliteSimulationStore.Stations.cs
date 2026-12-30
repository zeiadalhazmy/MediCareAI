using System.Globalization;
using MediCareAI.Domain;
using Microsoft.Data.Sqlite;

namespace MediCareAI.Infrastructure.Persistence;

public sealed partial class SqliteSimulationStore
{
    private static void InitializeStations(SqliteConnection connection)
    {
        using var cmd = connection.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS physical_stations (
                station_id TEXT PRIMARY KEY NOT NULL,
                sensor_device_id TEXT NOT NULL,
                audio_device_id TEXT NOT NULL,
                bound_username TEXT,
                lease_mode TEXT NOT NULL,
                audio_owner_pref TEXT NOT NULL,
                bound_utc TEXT,
                expires_utc TEXT,
                updated_utc TEXT NOT NULL
            );
            """;
        cmd.ExecuteNonQuery();
    }

    private static PhysicalStationBinding ReadStation(SqliteDataReader reader) =>
        new(
            reader.GetString(0),
            reader.GetString(1),
            reader.GetString(2),
            reader.IsDBNull(3) ? null : reader.GetString(3),
            reader.GetString(4),
            reader.GetString(5),
            ParseOptionalUtc(reader, 6),
            ParseOptionalUtc(reader, 7),
            DateTimeOffset.Parse(reader.GetString(8), CultureInfo.InvariantCulture));

    public PhysicalStationBinding? GetStation(string stationId)
    {
        using var connection = Open();
        using var cmd = Command(
            connection,
            "SELECT station_id,sensor_device_id,audio_device_id,bound_username,lease_mode,audio_owner_pref,bound_utc,expires_utc,updated_utc FROM physical_stations WHERE station_id=$id;",
            ("$id", stationId));
        using var reader = cmd.ExecuteReader();
        return reader.Read() ? ReadStation(reader) : null;
    }

    public IReadOnlyList<PhysicalStationBinding> ListStations()
    {
        using var connection = Open();
        using var cmd = Command(
            connection,
            "SELECT station_id,sensor_device_id,audio_device_id,bound_username,lease_mode,audio_owner_pref,bound_utc,expires_utc,updated_utc FROM physical_stations ORDER BY station_id;");
        using var reader = cmd.ExecuteReader();
        var list = new List<PhysicalStationBinding>();
        while (reader.Read())
            list.Add(ReadStation(reader));
        return list;
    }

    public PhysicalStationBinding UpsertStation(PhysicalStationBinding binding)
    {
        lock (_gate)
        {
            using var connection = Open();
            using var cmd = Command(
                connection,
                """
                INSERT INTO physical_stations(
                    station_id,sensor_device_id,audio_device_id,bound_username,lease_mode,
                    audio_owner_pref,bound_utc,expires_utc,updated_utc)
                VALUES($id,$sensor,$audio,$user,$lease,$owner,$bound,$exp,$upd)
                ON CONFLICT(station_id) DO UPDATE SET
                    sensor_device_id=excluded.sensor_device_id,
                    audio_device_id=excluded.audio_device_id,
                    bound_username=excluded.bound_username,
                    lease_mode=excluded.lease_mode,
                    audio_owner_pref=excluded.audio_owner_pref,
                    bound_utc=excluded.bound_utc,
                    expires_utc=excluded.expires_utc,
                    updated_utc=excluded.updated_utc;
                """,
                ("$id", binding.StationId),
                ("$sensor", binding.SensorDeviceId),
                ("$audio", binding.AudioDeviceId),
                ("$user", (object?)binding.BoundUsername ?? DBNull.Value),
                ("$lease", binding.LeaseMode),
                ("$owner", binding.AudioOwnerPreference),
                ("$bound", binding.BoundAtUtc.HasValue ? binding.BoundAtUtc.Value.ToString("O") : DBNull.Value),
                ("$exp", binding.ExpiresAtUtc.HasValue ? binding.ExpiresAtUtc.Value.ToString("O") : DBNull.Value),
                ("$upd", binding.UpdatedAtUtc.ToString("O")));
            cmd.ExecuteNonQuery();
            return binding;
        }
    }
}
