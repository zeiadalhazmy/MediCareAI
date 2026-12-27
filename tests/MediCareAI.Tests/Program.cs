using System.Text.Json;
using MediCareAI.Application;
using MediCareAI.Domain;
using MediCareAI.Infrastructure.Persistence;

namespace MediCareAI.Tests;

internal sealed class FakeClock(DateTimeOffset initialUtc) : TimeProvider
{
    private DateTimeOffset _utc = initialUtc.ToUniversalTime();
    public override DateTimeOffset GetUtcNow() => _utc;
    public void SetUtc(DateTimeOffset value) => _utc = value.ToUniversalTime();
    public void Advance(TimeSpan delta) => _utc = _utc.Add(delta);
}

internal static class Program
{
    private static void Assert(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException($"ASSERTION FAILED: {message}");
    }

    public static int Main(string[] args)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), $"medicare-p25-tests-{Guid.NewGuid():N}");
        Directory.CreateDirectory(tempDir);
        try
        {
            TestG0SharedFixtures();
            TestTimeZoneConversionAndDst();
            TestDeterministicSchedulesAndRestart(Path.Combine(tempDir, "reminders.db"));
            Console.WriteLine("PASS: P25 deterministic clock, timezone/DST, SQLite restart, and G0 backend fixture tests verified");
            return 0;
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static void TestG0SharedFixtures()
    {
        // Locate shared tests/fixtures/safety_intent_fixtures.json from repo root
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        string? fixturePath = null;
        while (dir is not null)
        {
            var candidate = Path.Combine(dir.FullName, "tests", "fixtures", "safety_intent_fixtures.json");
            if (File.Exists(candidate))
            {
                fixturePath = candidate;
                break;
            }
            dir = dir.Parent;
        }
        Assert(fixturePath is not null, "Could not locate tests/fixtures/safety_intent_fixtures.json");

        using var doc = JsonDocument.Parse(File.ReadAllText(fixturePath!));
        var emergencyItems = doc.RootElement.GetProperty("emergencyExpressions");
        int count = 0;
        foreach (var item in emergencyItems.EnumerateArray())
        {
            var text = item.GetProperty("text").GetString()!;
            var assessment = AssistantPolicy.Assess(text);
            Assert(assessment.IsEmergency, $"Backend AssistantPolicy.Assess missed emergency fixture: '{text}'");
            count++;
        }
        Assert(count >= 10, $"Expected at least 10 shared emergency fixtures, got {count}");
        Console.WriteLine($"[PASS] G0 shared backend fixtures verified ({count} emergency expressions)");
    }

    private static void TestTimeZoneConversionAndDst()
    {
        // Asia/Aden is UTC+03:00 (no DST): 2026-06-15 08:30 local -> 2026-06-15 05:30:00Z
        Assert(ReminderScheduleRule.TryResolveTimeZone("Asia/Aden", out var adenTz, out var adenId), "Resolve Asia/Aden");
        Assert(adenId == "Asia/Aden", $"Expected canonical Asia/Aden, got {adenId}");
        var adenUtc = ReminderScheduleRule.ConvertLocalToUtc(new DateTime(2026, 6, 15, 8, 30, 0), adenTz);
        Assert(adenUtc == new DateTimeOffset(2026, 6, 15, 5, 30, 0, TimeSpan.Zero), $"Expected 05:30Z for Asia/Aden, got {adenUtc:O}");

        // Fixed offset +03:00
        Assert(ReminderScheduleRule.TryResolveTimeZone("+03:00", out var plus3Tz, out var plus3Id), "Resolve +03:00");
        Assert(plus3Id == "+03:00", $"Expected +03:00, got {plus3Id}");
        var plus3Utc = ReminderScheduleRule.ConvertLocalToUtc(new DateTime(2026, 6, 15, 10, 0, 0), plus3Tz);
        Assert(plus3Utc == new DateTimeOffset(2026, 6, 15, 7, 0, 0, TimeSpan.Zero), $"Expected 07:00Z for +03:00, got {plus3Utc:O}");

        // America/New_York spring-forward invalid local time (2026-03-08 02:30 does not exist -> advances to 03:30 EDT = 07:30Z)
        Assert(ReminderScheduleRule.TryResolveTimeZone("America/New_York", out var nyTz, out _), "Resolve America/New_York");
        var dstGapUtc = ReminderScheduleRule.ConvertLocalToUtc(new DateTime(2026, 3, 8, 2, 30, 0), nyTz);
        Assert(dstGapUtc == new DateTimeOffset(2026, 3, 8, 7, 30, 0, TimeSpan.Zero), $"Expected 07:30Z for NY DST gap, got {dstGapUtc:O}");

        // Invalid timezone rejected
        Assert(!ReminderScheduleRule.TryResolveTimeZone("Mars/Olympus_Mons", out _, out _), "Reject invalid timezone");
        Console.WriteLine("[PASS] Timezone conversion (+03:00, Asia/Aden, America/New_York DST gap) verified");
    }

    private static void TestDeterministicSchedulesAndRestart(string dbPath)
    {
        var clock = new FakeClock(new DateTimeOffset(2026, 6, 15, 5, 0, 0, TimeSpan.Zero)); // 08:00 Asia/Aden
        var store1 = new SqliteSimulationStore(dbPath);
        var records1 = new HealthRecordsUseCases(store1, TimeSpan.FromMinutes(5));
        var useCases1 = new RemindersAndFollowUpUseCases(store1, records1, events: null, clock: clock);

        // 1. One-time reminder in Asia/Aden at 08:30 local -> 05:30Z (idempotent duplicate protection)
        var c1 = useCases1.CreateReminder("alice", new CreateReminderRequest(
            Title: "قياس حرارة السطح",
            Category: "examination",
            ExamScope: "temperature",
            ScheduleType: "once",
            TimeZoneId: "Asia/Aden",
            LocalDate: "2026-06-15",
            LocalTime: "08:30",
            IdempotencyKey: "idem-temp-1"));
        Assert(c1.Success && c1.Created && c1.Reminder is not null, "Create one-time reminder");
        Assert(c1.Reminder!.NextDueAtUtc == new DateTimeOffset(2026, 6, 15, 5, 30, 0, TimeSpan.Zero),
            $"Expected 05:30Z, got {c1.Reminder.NextDueAtUtc:O}");

        var c1Dup = useCases1.CreateReminder("alice", new CreateReminderRequest(
            Title: "قياس حرارة السطح",
            Category: "examination",
            ScheduleType: "once",
            TimeZoneId: "Asia/Aden",
            LocalDate: "2026-06-15",
            LocalTime: "08:30",
            IdempotencyKey: "idem-temp-1"));
        Assert(c1Dup.Success && !c1Dup.Created && c1Dup.Reminder!.Id == c1.Reminder.Id, "Idempotent duplicate prevented");

        // 2. Daily reminder at 09:00 Asia/Aden -> 06:00Z
        var daily = useCases1.CreateReminder("alice", new CreateReminderRequest(
            Title: "متابعة الصداع الصباحية",
            Category: "symptom_followup",
            ScheduleType: "daily",
            TimeZoneId: "Asia/Aden",
            LocalTime: "09:00"));
        Assert(daily.Success && daily.Reminder!.NextDueAtUtc == new DateTimeOffset(2026, 6, 15, 6, 0, 0, TimeSpan.Zero),
            $"Expected daily 06:00Z, got {daily.Reminder?.NextDueAtUtc:O}");

        // 3. Weekly reminder (Monday=1, Wednesday=3) at 10:00 Asia/Aden -> 2026-06-15 is Monday -> 07:00Z
        var weekly = useCases1.CreateReminder("alice", new CreateReminderRequest(
            Title: "فحص النبض الأسبوعي",
            Category: "examination",
            ExamScope: "pulse",
            ScheduleType: "weekly",
            TimeZoneId: "Asia/Aden",
            LocalTime: "10:00",
            DaysOfWeek: [1, 3]));
        Assert(weekly.Success && weekly.Reminder!.NextDueAtUtc == new DateTimeOffset(2026, 6, 15, 7, 0, 0, TimeSpan.Zero),
            $"Expected weekly Mon 07:00Z, got {weekly.Reminder?.NextDueAtUtc:O}");

        // 4. Custom interval reminder every 45 minutes -> 05:45Z
        var custom = useCases1.CreateReminder("alice", new CreateReminderRequest(
            Title: "شرب الماء",
            Category: "custom",
            ScheduleType: "custom",
            TimeZoneId: "UTC",
            IntervalMinutes: 45));
        Assert(custom.Success && custom.Reminder!.NextDueAtUtc == new DateTimeOffset(2026, 6, 15, 5, 45, 0, TimeSpan.Zero),
            $"Expected custom 05:45Z, got {custom.Reminder?.NextDueAtUtc:O}");

        // Before 05:30Z -> none due
        Assert(useCases1.GetDueReminders("alice").Items.Count == 0, "Zero due at 05:00Z");

        // Advance to 05:31Z -> c1 is due; ClaimDueReminders returns it ONCE, second claim returns 0!
        clock.SetUtc(new DateTimeOffset(2026, 6, 15, 5, 31, 0, TimeSpan.Zero));
        var claim1 = useCases1.ClaimDueReminders("alice");
        Assert(claim1.Claimed.Count == 1 && claim1.Claimed[0].Id == c1.Reminder.Id, "First claim returns c1");
        var claim2 = useCases1.ClaimDueReminders("alice");
        Assert(claim2.Claimed.Count == 0, "Second claim must NOT duplicate announcement");

        // Owner isolation: bob cannot see, claim, snooze, complete, or delete alice's reminders!
        Assert(useCases1.ListReminders("bob").Items.Count == 0, "Bob sees 0 of Alice's reminders");
        Assert(useCases1.ClaimDueReminders("bob").Claimed.Count == 0, "Bob claims 0 of Alice's reminders");
        Assert(useCases1.CompleteReminder("bob", c1.Reminder.Id).NotFound, "Bob cannot complete Alice's reminder");
        Assert(!useCases1.DeleteReminder("bob", c1.Reminder.Id), "Bob cannot delete Alice's reminder");

        // Snooze c1 by 20 min (to 05:51Z) -> not due at 05:40Z, due & claimable again at 05:52Z!
        var snoozed = useCases1.SnoozeReminder("alice", c1.Reminder.Id, 20);
        Assert(snoozed.Success && snoozed.Reminder!.Status == "snoozed", "Snooze succeeded");
        clock.SetUtc(new DateTimeOffset(2026, 6, 15, 5, 40, 0, TimeSpan.Zero));
        Assert(useCases1.GetDueReminders("alice").Items.All(r => r.Id != c1.Reminder.Id), "Snoozed reminder not due before expiry");
        clock.SetUtc(new DateTimeOffset(2026, 6, 15, 5, 52, 0, TimeSpan.Zero));
        var claimAfterSnooze = useCases1.ClaimDueReminders("alice", [c1.Reminder.Id]);
        Assert(claimAfterSnooze.Claimed.Count == 1, "Snoozed reminder becomes claimable again after snooze expiry");

        // Simulated server restart: fresh SqliteSimulationStore on same DB file!
        var store2 = new SqliteSimulationStore(dbPath);
        var records2 = new HealthRecordsUseCases(store2, TimeSpan.FromMinutes(5));
        var useCases2 = new RemindersAndFollowUpUseCases(store2, records2, events: null, clock: clock);

        // Claim right after restart at 05:52Z MUST still NOT duplicate c1!
        var claimAfterRestart = useCases2.ClaimDueReminders("alice", [c1.Reminder.Id]);
        Assert(claimAfterRestart.Claimed.Count == 0, "Restart must preserve LastAnnouncedAtUtc and prevent duplicate announcement");

        // Complete one-time c1 -> status=completed, enabled=false
        var doneOnce = useCases2.CompleteReminder("alice", c1.Reminder.Id);
        Assert(doneOnce.Success && doneOnce.Reminder!.Status == "completed" && !doneOnce.Reminder.Enabled, "Once reminder completes cleanly");

        // Safe missed-reminder handling: advance 3 days ahead (2026-06-18 07:00Z -> Thu 10:00 Aden)
        // Daily missed 2 intermediate days (Jun 16, Jun 17) + Jun 18 is due; completing advances cleanly to Jun 19 06:00Z!
        clock.SetUtc(new DateTimeOffset(2026, 6, 18, 7, 0, 0, TimeSpan.Zero));
        var dueAfterDowntime = useCases2.ListReminders("alice", "due", includeCompleted: false);
        var dailyDue = dueAfterDowntime.Items.Single(r => r.Id == daily.Reminder!.Id);
        Assert(dailyDue.MissedCount >= 2, $"Expected safe missedCount >= 2 after 3-day downtime, got {dailyDue.MissedCount}");
        var dailyDone = useCases2.CompleteReminder("alice", daily.Reminder!.Id);
        Assert(dailyDone.Success && dailyDone.Reminder is not null && dailyDone.Reminder.Status == "scheduled" && dailyDone.Reminder.MissedCount == 0,
            "Completing recurring daily clears missedCount and schedules next future occurrence");
        Assert(dailyDone.Reminder!.NextDueAtUtc == new DateTimeOffset(2026, 6, 19, 6, 0, 0, TimeSpan.Zero),
            $"Expected next daily 2026-06-19 06:00Z, got {dailyDone.Reminder!.NextDueAtUtc:O}");

        // Weekly (Mon=1, Wed=3) dismissed on Thu 2026-06-18 07:00Z -> advances cleanly to next Monday 2026-06-22 07:00Z
        var weeklyDismissed = useCases2.DismissReminder("alice", weekly.Reminder!.Id);
        Assert(weeklyDismissed.Success && weeklyDismissed.Reminder!.NextDueAtUtc == new DateTimeOffset(2026, 6, 22, 7, 0, 0, TimeSpan.Zero),
            $"Expected next weekly Mon 2026-06-22 07:00Z, got {weeklyDismissed.Reminder?.NextDueAtUtc:O}");

        // Disable, re-enable, delete
        var dis = useCases2.SetEnabled("alice", custom.Reminder!.Id, false);
        Assert(dis.Success && !dis.Reminder!.Enabled && dis.Reminder.Status == "disabled", "Disable custom reminder");
        var en = useCases2.SetEnabled("alice", custom.Reminder!.Id, true);
        Assert(en.Success && en.Reminder!.Enabled && en.Reminder.NextDueAtUtc > clock.GetUtcNow(), "Re-enable recomputes future due time");
        Assert(useCases2.DeleteReminder("alice", custom.Reminder!.Id), "Delete custom reminder");

        Console.WriteLine("[PASS] Deterministic schedules (once/daily/weekly/custom), snooze, dedup claim, restart recovery, missed-count, and isolation verified");
    }
}
