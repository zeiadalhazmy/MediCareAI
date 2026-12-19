using System.Globalization;
using MediCareAI.Domain;
using Microsoft.Data.Sqlite;

namespace MediCareAI.Infrastructure.Persistence;

public sealed partial class SqliteSimulationStore
{
    private static void InitializeAssistant(SqliteConnection connection)
    {
        using var cmd = connection.CreateCommand();
        cmd.CommandText = """
            CREATE TABLE IF NOT EXISTS assistant_messages (
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                id TEXT NOT NULL UNIQUE,
                session_id TEXT NOT NULL REFERENCES exam_sessions(id),
                role TEXT NOT NULL CHECK(role IN ('user','assistant')),
                content TEXT NOT NULL,
                provider TEXT NOT NULL,
                created_utc TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS ix_assistant_messages_session_seq ON assistant_messages(session_id, seq);
            """;
        cmd.ExecuteNonQuery();
    }

    private static AssistantMessageRecord ReadAssistantMessage(SqliteDataReader r) => new(
        Guid.Parse(r.GetString(0)),
        r.GetString(1),
        r.GetString(2),
        r.GetString(3),
        DateTimeOffset.Parse(r.GetString(4), CultureInfo.InvariantCulture));

    public int CountAssistantUserTurns(Guid sessionId)
    {
        using var connection = Open();
        using var cmd = Command(connection,
            "SELECT COUNT(*) FROM assistant_messages WHERE session_id=$session AND role='user';",
            ("$session", sessionId.ToString("D")));
        return Convert.ToInt32(cmd.ExecuteScalar(), CultureInfo.InvariantCulture);
    }

    public AssistantStoreResult TryAppendAssistantTurn(
        Guid sessionId,
        AssistantMessageRecord userMessage,
        AssistantMessageRecord assistantMessage,
        int maxUserTurns)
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
                "SELECT COUNT(*) FROM assistant_messages WHERE session_id=$session AND role='user';",
                ("$session", sessionKey)))
            {
                count.Transaction = tx;
                if (Convert.ToInt64(count.ExecuteScalar(), CultureInfo.InvariantCulture) >= maxUserTurns)
                    return AssistantStoreResult.LimitReached;
            }

            InsertAssistantMessage(connection, tx, sessionKey, userMessage);
            InsertAssistantMessage(connection, tx, sessionKey, assistantMessage);
            tx.Commit();
            return AssistantStoreResult.Saved;
        }
    }

    private static void InsertAssistantMessage(
        SqliteConnection connection,
        SqliteTransaction tx,
        string sessionKey,
        AssistantMessageRecord message)
    {
        using var cmd = Command(connection, """
            INSERT INTO assistant_messages(id, session_id, role, content, provider, created_utc)
            VALUES($id, $session, $role, $content, $provider, $created);
            """,
            ("$id", message.Id.ToString("D")),
            ("$session", sessionKey),
            ("$role", message.Role),
            ("$content", message.Content),
            ("$provider", message.Provider),
            ("$created", message.CreatedAtUtc.ToString("O")));
        cmd.Transaction = tx;
        cmd.ExecuteNonQuery();
    }

    public IReadOnlyList<AssistantMessageRecord> RecentAssistantMessages(Guid sessionId, int limit)
    {
        using var connection = Open();
        using var cmd = Command(connection, """
            SELECT id, role, content, provider, created_utc
            FROM (
                SELECT seq, id, role, content, provider, created_utc
                FROM assistant_messages
                WHERE session_id=$session
                ORDER BY seq DESC
                LIMIT $limit
            )
            ORDER BY seq ASC;
            """,
            ("$session", sessionId.ToString("D")),
            ("$limit", limit));
        using var reader = cmd.ExecuteReader();
        var result = new List<AssistantMessageRecord>();
        while (reader.Read()) result.Add(ReadAssistantMessage(reader));
        return result;
    }

    public IReadOnlyList<AssistantMessageRecord> AllAssistantMessages(Guid sessionId)
    {
        using var connection = Open();
        using var cmd = Command(connection, """
            SELECT id, role, content, provider, created_utc
            FROM assistant_messages
            WHERE session_id=$session
            ORDER BY seq ASC;
            """,
            ("$session", sessionId.ToString("D")));
        using var reader = cmd.ExecuteReader();
        var result = new List<AssistantMessageRecord>();
        while (reader.Read()) result.Add(ReadAssistantMessage(reader));
        return result;
    }
}
