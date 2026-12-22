using System.Globalization;
using MediCareAI.Domain;
using Microsoft.Data.Sqlite;

namespace MediCareAI.Infrastructure.Persistence;

public sealed partial class SqliteSimulationStore
{
    private static void InitializeAssistant(SqliteConnection connection)
    {
        using (var cmd = connection.CreateCommand())
        {
            cmd.CommandText = """
                CREATE TABLE IF NOT EXISTS assistant_messages (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    id TEXT NOT NULL UNIQUE,
                    session_id TEXT NOT NULL REFERENCES exam_sessions(id),
                    role TEXT NOT NULL CHECK(role IN ('user','assistant')),
                    content TEXT NOT NULL,
                    provider TEXT NOT NULL,
                    created_utc TEXT NOT NULL,
                    channel TEXT NOT NULL DEFAULT 'text'
                );
                CREATE INDEX IF NOT EXISTS ix_assistant_messages_session_seq ON assistant_messages(session_id, seq);
                """;
            cmd.ExecuteNonQuery();
        }

        // Backward-compatible additive migration for existing R01–P12 SQLite databases.
        var hasChannel = false;
        using (var info = connection.CreateCommand())
        {
            info.CommandText = "PRAGMA table_info(assistant_messages);";
            using var reader = info.ExecuteReader();
            while (reader.Read())
            {
                if (string.Equals(reader.GetString(1), "channel", StringComparison.OrdinalIgnoreCase))
                {
                    hasChannel = true;
                    break;
                }
            }
        }
        if (!hasChannel)
        {
            using var alter = connection.CreateCommand();
            alter.CommandText = "ALTER TABLE assistant_messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'text';";
            alter.ExecuteNonQuery();
        }

        using (var idx = connection.CreateCommand())
        {
            idx.CommandText = "CREATE INDEX IF NOT EXISTS ix_assistant_messages_session_channel_seq ON assistant_messages(session_id, channel, seq);";
            idx.ExecuteNonQuery();
        }
    }

    private static AssistantMessageRecord ReadAssistantMessage(SqliteDataReader r) => new(
        Guid.Parse(r.GetString(0)),
        r.GetString(1),
        r.GetString(2),
        r.GetString(3),
        DateTimeOffset.Parse(r.GetString(4), CultureInfo.InvariantCulture),
        r.GetString(5));

    public int CountAssistantUserTurns(Guid sessionId, string channel = "text")
    {
        using var connection = Open();
        using var cmd = Command(connection,
            "SELECT COUNT(*) FROM assistant_messages WHERE session_id=$session AND channel=$channel AND role='user';",
            ("$session", sessionId.ToString("D")),
            ("$channel", channel));
        return Convert.ToInt32(cmd.ExecuteScalar(), CultureInfo.InvariantCulture);
    }

    public AssistantStoreResult TryAppendAssistantTurn(
        Guid sessionId,
        AssistantMessageRecord userMessage,
        AssistantMessageRecord assistantMessage,
        int maxUserTurns,
        string channel = "text")
    {
        lock (_gate)
        {
            using var connection = Open();
            using var tx = connection.BeginTransaction();
            var sessionKey = sessionId.ToString("D");

            using (var exists = Command(connection, "SELECT 1 FROM exam_sessions WHERE id=$session;", ("$session", sessionKey)))
            {
                exists.Transaction = tx;
                if (exists.ExecuteScalar() is null) return AssistantStoreResult.NotFound;
            }

            using (var count = Command(connection,
                "SELECT COUNT(*) FROM assistant_messages WHERE session_id=$session AND channel=$channel AND role='user';",
                ("$session", sessionKey),
                ("$channel", channel)))
            {
                count.Transaction = tx;
                if (Convert.ToInt64(count.ExecuteScalar(), CultureInfo.InvariantCulture) >= maxUserTurns)
                    return AssistantStoreResult.LimitReached;
            }

            InsertAssistantMessage(connection, tx, sessionKey, userMessage, channel);
            InsertAssistantMessage(connection, tx, sessionKey, assistantMessage, channel);
            tx.Commit();
            return AssistantStoreResult.Saved;
        }
    }

    private static void InsertAssistantMessage(
        SqliteConnection connection,
        SqliteTransaction tx,
        string sessionKey,
        AssistantMessageRecord message,
        string channel)
    {
        using var cmd = Command(connection, """
            INSERT INTO assistant_messages(id, session_id, role, content, provider, created_utc, channel)
            VALUES($id, $session, $role, $content, $provider, $created, $channel);
            """,
            ("$id", message.Id.ToString("D")),
            ("$session", sessionKey),
            ("$role", message.Role),
            ("$content", message.Content),
            ("$provider", message.Provider),
            ("$created", message.CreatedAtUtc.ToString("O")),
            ("$channel", channel));
        cmd.Transaction = tx;
        cmd.ExecuteNonQuery();
    }

    public IReadOnlyList<AssistantMessageRecord> RecentAssistantMessages(Guid sessionId, int limit, string channel = "text")
    {
        using var connection = Open();
        using var cmd = Command(connection, """
            SELECT id, role, content, provider, created_utc, channel
            FROM (
                SELECT seq, id, role, content, provider, created_utc, channel
                FROM assistant_messages
                WHERE session_id=$session AND channel=$channel
                ORDER BY seq DESC
                LIMIT $limit
            )
            ORDER BY seq ASC;
            """,
            ("$session", sessionId.ToString("D")),
            ("$channel", channel),
            ("$limit", limit));
        using var reader = cmd.ExecuteReader();
        var result = new List<AssistantMessageRecord>();
        while (reader.Read()) result.Add(ReadAssistantMessage(reader));
        return result;
    }

    public IReadOnlyList<AssistantMessageRecord> AllAssistantMessages(Guid sessionId, string channel = "text")
    {
        using var connection = Open();
        using var cmd = Command(connection, """
            SELECT id, role, content, provider, created_utc, channel
            FROM assistant_messages
            WHERE session_id=$session AND channel=$channel
            ORDER BY seq ASC;
            """,
            ("$session", sessionId.ToString("D")),
            ("$channel", channel));
        using var reader = cmd.ExecuteReader();
        var result = new List<AssistantMessageRecord>();
        while (reader.Read()) result.Add(ReadAssistantMessage(reader));
        return result;
    }
}
