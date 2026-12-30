using System.Text.Json;
using MediCareAI.Application;
using MediCareAI.Domain;
using MediCareAI.Infrastructure.Persistence;
using MediCareAI.Infrastructure.Ai;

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
            TestP26ReminderCapacityConcurrencyAndReservation(Path.Combine(tempDir, "p26-rem.db"));
            TestP26ExamCapacityPolicyAndConcurrency(Path.Combine(tempDir, "p26-cap.db"));
            TestP27BleScaleAndWeightIntegration(Path.Combine(tempDir, "p27-scale.db"));
            TestP27B02DualEsp32StationAndAudio(Path.Combine(tempDir, "p27-b02-station.db"));
            TestP27B04HybridSummariesContinuityAndPrivacy(Path.Combine(tempDir, "p27-b04-hybrid.db"));
            TestP27B06UnifiedFullExamination(Path.Combine(tempDir, "p27-b06-full-exam.db"));
            TestP27B07DistanceAndPositioning(Path.Combine(tempDir, "p27-b07-distance.db"));
            TestP27B09ConversationContextAndMemory(Path.Combine(tempDir, "p27-b09-conv.db"));
            TestP27B10NaturalArabicSpeechAndProgressiveSegments();
            TestP28AuthoritativeExamRecallWithoutLinkedSummary(Path.Combine(tempDir, "p28-recall.db"));
            TestProjectCredits(Path.Combine(tempDir, "project-credits.db"));
            Console.WriteLine("PASS: P25/P26/P27/P28 deterministic clock, timezone/DST, concurrency, capacity, BLE scale weight/BMI, Dual-ESP32 station/audio, Hybrid summary memory, Unified 4-metric Full Exam, HC-SR04 Intelligent Positioning, P27-B09 Arabic/Yemeni Conversation Memory, P27-B10 Progressive Speech, P28 Authoritative Exam Recall, SQLite restart, and G0 backend fixture tests verified");
            return 0;
        }
        finally
        {
            try { Directory.Delete(tempDir, recursive: true); } catch { }
        }
    }

    private static void TestProjectCredits(string dbPath)
    {
        foreach (var question in new[] { "من مطوريك؟", "مَن طوّرك؟", "مين صممك", "من هم مطوريك", "ايش اسماء المطورين" })
            Assert(ProductIdentity.ProjectCreditsReply(question) == ProductIdentity.DevelopersReplyAr, $"Developer question: {question}");
        foreach (var question in new[] { "من مشرف التطوير عليك؟", "من المشرفة عليك", "مين مشرفك", "من أشرف على تطويرك" })
            Assert(ProductIdentity.ProjectCreditsReply(question) == ProductIdentity.SupervisorReplyAr, $"Supervisor question: {question}");
        Assert(ProductIdentity.ProjectCreditsReply("من مطوريك وعندي ألم شديد في الصدر") is null, "Mixed emergency not intercepted");
        Assert(ProductIdentity.ProjectCreditsReply("هل يمكن قياس وزني") is null, "Health queries not intercepted");
        var store = new SqliteSimulationStore(dbPath);
        var assistant = new AssistantUseCases(store, new UnavailableAiProvider("test"), TimeSpan.FromSeconds(2), TimeSpan.FromSeconds(60));
        var request = new VoiceConversationRequest("من مطوريك؟");
        var voice = assistant.VoiceAsync(request, CancellationToken.None).GetAwaiter().GetResult();
        Assert(voice.Status == AssistantChatStatus.Ok && voice.Response is { Persisted: false } voiceResponse && voiceResponse.Reply == ProductIdentity.DevelopersReplyAr, "Voice credits must work with unavailable provider and no consent");
        var stream = assistant.PrepareVoiceStream(new VoiceConversationRequest("من مشرف التطوير عليك؟"));
        Assert(stream.ImmediateOutcome?.Response?.Reply == ProductIdentity.SupervisorReplyAr && stream.PromptContext is null, "Stream credits bypass provider");
        var emergency = assistant.PrepareVoiceStream(new VoiceConversationRequest("عندي ألم شديد في الصدر وضيق تنفس من مطوريك"));
        Assert(emergency.ImmediateOutcome?.Response?.ProviderStatus == "emergency_override", "Preserve emergency priority");
        var telemetry = new TelemetryUseCases(store, TimeSpan.FromSeconds(60));
        Assert(telemetry.RegisterDevice("esp32-credits").Success, "Credits device registration");
        var session = telemetry.StartSession("esp32-credits", "alice", ExamScopeRule.Weight);
        Assert(session.Status == SessionChange.Success && session.Session is not null, "Credits text session");
        var chat = assistant.ChatAsync(new AssistantChatRequest(session.Session!.Id, "من مطوريك؟"), CancellationToken.None, "alice").GetAwaiter().GetResult();
        Assert(chat.Status == AssistantChatStatus.Ok && chat.Response is { Persisted: true } chatResponse && chatResponse.Reply == ProductIdentity.DevelopersReplyAr, "Text credits keep conversation persistence");
        var forbidden = assistant.ChatAsync(new AssistantChatRequest(session.Session!.Id, "من مطوريك؟"), CancellationToken.None, "bob").GetAwaiter().GetResult();
        Assert(forbidden.Status == AssistantChatStatus.NotFound, "Credits do not bypass session ownership");
        Console.WriteLine("[PASS] Project credits");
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

    private static void TestP26ReminderCapacityConcurrencyAndReservation(string dbPath)
    {
        var clock = new FakeClock(new DateTimeOffset(2026, 7, 1, 8, 0, 0, TimeSpan.Zero));
        var store = new SqliteSimulationStore(dbPath);
        var records = new HealthRecordsUseCases(store, TimeSpan.FromMinutes(5));
        var useCases = new RemindersAndFollowUpUseCases(store, records, events: null, clock: clock);

        // 1. G0-1: Atomic capacity enforcement WITH idempotency key (fills to 100; replay succeeds; 101st fails atomically)
        for (int i = 0; i < ReminderScheduleRule.MaxRemindersPerUser; i++)
        {
            var res = useCases.CreateReminder("capuser", new CreateReminderRequest(
                Title: $"تذكير {i}",
                Category: "custom",
                ScheduleType: "once",
                TimeZoneId: "UTC",
                ScheduledAtUtc: clock.GetUtcNow().AddHours(i + 1),
                IdempotencyKey: $"idem-{i}"));
            Assert(res.Success && res.Created, $"Expected reminder {i} to succeed");
        }
        // Legitimate replay of existing idempotency key MUST succeed even at full capacity!
        var replay = useCases.CreateReminder("capuser", new CreateReminderRequest(
            Title: "تذكير 0",
            Category: "custom",
            ScheduleType: "once",
            TimeZoneId: "UTC",
            ScheduledAtUtc: clock.GetUtcNow().AddHours(1),
            IdempotencyKey: "idem-0"));
        Assert(replay.Success && !replay.Created && !replay.CapacityExceeded, "Existing idempotency key replay must succeed at capacity");

        // Brand-new idempotency key at capacity MUST fail atomically with CapacityExceeded!
        var overflowWithIdem = useCases.CreateReminder("capuser", new CreateReminderRequest(
            Title: "تذكير 101",
            Category: "custom",
            ScheduleType: "once",
            TimeZoneId: "UTC",
            ScheduledAtUtc: clock.GetUtcNow().AddHours(200),
            IdempotencyKey: "idem-overflow-101"));
        Assert(!overflowWithIdem.Success && overflowWithIdem.CapacityExceeded,
            "P26-G0 VIOLATION: Idempotency key must NOT bypass per-user reminder capacity");
        Assert(store.ListReminders("capuser").Count == ReminderScheduleRule.MaxRemindersPerUser, "Row count must stay strictly at cap");

        // 2. G0-5: Metadata-only edits MUST preserve completed, dismissed, disabled, and snoozed states!
        var baseUtc = clock.GetUtcNow().AddMinutes(-5);
        var rComp = useCases.CreateReminder("metauser", new CreateReminderRequest("أ", ScheduleType: "once", ScheduledAtUtc: baseUtc)).Reminder!;
        useCases.CompleteReminder("metauser", rComp.Id);
        var rCompEdit = useCases.UpdateReminder("metauser", rComp.Id, new UpdateReminderRequest(Title: "أ معدّل", Notes: "ملاحظة"));
        Assert(rCompEdit.Success && rCompEdit.Reminder!.Status == "completed" && !rCompEdit.Reminder.Enabled,
            $"Metadata-only edit must preserve completed state, got {rCompEdit.Reminder?.Status}");

        var rDism = useCases.CreateReminder("metauser", new CreateReminderRequest("ب", ScheduleType: "once", ScheduledAtUtc: baseUtc)).Reminder!;
        useCases.DismissReminder("metauser", rDism.Id);
        var rDismEdit = useCases.UpdateReminder("metauser", rDism.Id, new UpdateReminderRequest(Title: "ب معدّل"));
        Assert(rDismEdit.Success && rDismEdit.Reminder!.Status == "dismissed" && !rDismEdit.Reminder.Enabled,
            $"Metadata-only edit must preserve dismissed state, got {rDismEdit.Reminder?.Status}");

        var rDis = useCases.CreateReminder("metauser", new CreateReminderRequest("ج", ScheduleType: "daily", LocalTime: "10:00", TimeZoneId: "UTC")).Reminder!;
        useCases.SetEnabled("metauser", rDis.Id, false);
        var rDisEdit = useCases.UpdateReminder("metauser", rDis.Id, new UpdateReminderRequest(Title: "ج معدّل"));
        Assert(rDisEdit.Success && rDisEdit.Reminder!.Status == "disabled" && !rDisEdit.Reminder.Enabled,
            $"Metadata-only edit must preserve disabled state, got {rDisEdit.Reminder?.Status}");

        var rSnz = useCases.CreateReminder("metauser", new CreateReminderRequest("د", ScheduleType: "daily", LocalTime: "10:00", TimeZoneId: "UTC")).Reminder!;
        var snzObj = useCases.SnoozeReminder("metauser", rSnz.Id, 20).Reminder!;
        var rSnzEdit = useCases.UpdateReminder("metauser", rSnz.Id, new UpdateReminderRequest(Title: "د معدّل"));
        Assert(rSnzEdit.Success && rSnzEdit.Reminder!.Status == "snoozed" && rSnzEdit.Reminder.SnoozedUntilUtc == snzObj.SnoozedUntilUtc,
            $"Metadata-only edit must preserve snoozed state, got {rSnzEdit.Reminder?.Status}");

        // 3. G0-2: Optimistic concurrency version conflict prevents stale writes
        var staleEdit = useCases.UpdateReminder("metauser", rSnz.Id, new UpdateReminderRequest(Title: "كتابة قديمة", ExpectedVersion: 1));
        Assert(!staleEdit.Success && staleEdit.VersionConflict, "Stale expectedVersion must return VersionConflict");
        Assert(store.GetReminder("metauser", rSnz.Id)!.Title == "د معدّل", "Stale write must not overwrite latest state");

        // Concurrent sweep vs snooze: background due sweep must NEVER overwrite a concurrent snooze!
        var rRace = useCases.CreateReminder("raceuser", new CreateReminderRequest("سباق", ScheduleType: "once", ScheduledAtUtc: baseUtc)).Reminder!;
        var raceTasks = Enumerable.Range(0, 8).Select(idx => Task.Run(() =>
        {
            if (idx % 2 == 0) useCases.EvaluateAllDueReminders();
            else useCases.SnoozeReminder("raceuser", rRace.Id, 30);
        })).ToArray();
        Task.WaitAll(raceTasks);
        var afterRace = store.GetReminder("raceuser", rRace.Id)!;
        Assert(afterRace.Status == "snoozed" && afterRace.SnoozedUntilUtc is not null,
            $"Concurrent sweep must never clobber snooze, got status={afterRace.Status}");

        // 4. G0-3: Recoverable reservation -> concurrent dedup -> release -> TTL expiry retry -> ack -> restart dedup
        var rDeliv = useCases.CreateReminder("delivuser", new CreateReminderRequest("تذكير توصيل", ScheduleType: "once", ScheduledAtUtc: baseUtc)).Reminder!;
        var res1 = useCases.ReserveDueReminders("delivuser", null, reservationSeconds: 30);
        Assert(res1.Reserved.Count == 1 && !string.IsNullOrEmpty(res1.ReservationToken), "First reserve claims reminder");
        var resConcurrent = useCases.ReserveDueReminders("delivuser", null, reservationSeconds: 30);
        Assert(resConcurrent.Reserved.Count == 0, "Second concurrent tab must NOT double-reserve within TTL");

        // Immediate release on priority change -> immediately reservable again!
        var released = useCases.ReleaseReminderReservation("delivuser", res1.ReservationToken);
        Assert(released.AcknowledgedIds.Count == 1, "Release frees reservation immediately");
        var res2 = useCases.ReserveDueReminders("delivuser", null, reservationSeconds: 30);
        Assert(res2.Reserved.Count == 1 && res2.ReservationToken != res1.ReservationToken, "Released reminder is safely retryable");

        // Simulated browser crash: advance clock past 30s TTL -> becomes reservable again!
        clock.Advance(TimeSpan.FromSeconds(35));
        var res3 = useCases.ReserveDueReminders("delivuser", null, reservationSeconds: 30);
        Assert(res3.Reserved.Count == 1, "Expired reservation safely retries after TTL");

        // Acknowledge actual playback start -> permanent for this occurrence (survives TTL & SQLite restart!)
        var acked = useCases.AcknowledgeReminderDelivery("delivuser", res3.ReservationToken);
        Assert(acked.AcknowledgedIds.Count == 1 && acked.AcknowledgedIds[0] == rDeliv.Id, "Ack succeeds for active token");
        clock.Advance(TimeSpan.FromMinutes(5));
        var storeRestarted = new SqliteSimulationStore(dbPath);
        var ucRestarted = new RemindersAndFollowUpUseCases(storeRestarted, new HealthRecordsUseCases(storeRestarted, TimeSpan.FromMinutes(5)), null, clock);
        Assert(ucRestarted.ReserveDueReminders("delivuser").Reserved.Count == 0, "Acked occurrence never repeats after restart");

        Console.WriteLine("[PASS] P26-G0 atomic reminder capacity, metadata state preservation, optimistic concurrency, and recoverable reserve/release/ack verified");
    }

    private static void TestP26ExamCapacityPolicyAndConcurrency(string dbPath)
    {
        var policy = new SessionCapacityPolicy(MaxSessionsPerOwner: 3, MaxSessionsGlobal: 5);
        var store = new SqliteSimulationStore(dbPath, events: null, deviceOnlineWindow: TimeSpan.FromSeconds(60), sessionCapacityPolicy: policy);
        var keyHash = System.Security.Cryptography.SHA256.HashData(System.Text.Encoding.UTF8.GetBytes("test-esp32-key"));
        Assert(store.Register("esp-cap-01", keyHash), "Register shared device");
        Assert(store.Register("esp-cap-02", keyHash), "Register second device");

        // 1. Legacy unattributed session counts toward global ceiling without being attributed to alice
        var (legSt, legSess) = store.StartSession("esp-cap-01", ownerUsername: null, examScope: "full");
        Assert(legSt == SessionChange.Success && legSess is not null, "Start legacy unattributed session");
        store.EndSession(legSess!.Id, "completed");

        // 2. Concurrent session start on same ESP32 by alice & bob -> exactly ONE succeeds, others get Conflict!
        var concurrentResults = new SessionChange[6];
        var tasks = Enumerable.Range(0, 6).Select(i => Task.Run(() =>
        {
            var owner = i % 2 == 0 ? "alice" : "bob";
            var (st, _) = store.StartSession("esp-cap-01", owner, "full");
            concurrentResults[i] = st;
        })).ToArray();
        Task.WaitAll(tasks);
        Assert(concurrentResults.Count(s => s == SessionChange.Success) == 1,
            $"Exactly 1 concurrent StartSession may win on shared device, got {concurrentResults.Count(s => s == SessionChange.Success)}");
        Assert(concurrentResults.Count(s => s == SessionChange.Conflict) == 5, "Losers must receive Conflict");

        // Close active session
        var active = store.Sessions("esp-cap-01").Single(s => s.Status == "active");
        store.EndSession(active.Id, "completed");

        // 3. Fill alice to per-owner cap (3) -> 4th returns OwnerCapacityExceeded & preserves all 3 old sessions!
        var aliceCount = store.Sessions(null, "alice").Count;
        while (aliceCount < 3)
        {
            var (st, s) = store.StartSession("esp-cap-01", "alice", "temperature");
            Assert(st == SessionChange.Success && s is not null, "Alice session within owner cap");
            store.EndSession(s!.Id, "completed");
            aliceCount++;
        }
        var (aliceOverflow, _) = store.StartSession("esp-cap-01", "alice", "temperature");
        Assert(aliceOverflow == SessionChange.OwnerCapacityExceeded, $"Expected OwnerCapacityExceeded, got {aliceOverflow}");
        Assert(store.Sessions(null, "alice").Count == 3, "Old sessions must NEVER be silently deleted");

        // 4. Fill remaining global ceiling (5 total: 1 legacy + 3 alice + 1 bob = 5) -> next user hits GlobalCapacityExceeded!
        while (store.Sessions(null).Count < 5)
        {
            var (st, s) = store.StartSession("esp-cap-02", "bob", "pulse");
            Assert(st == SessionChange.Success && s is not null, "Bob session within global cap");
            store.EndSession(s!.Id, "completed");
        }
        var (globalOverflow, _) = store.StartSession("esp-cap-02", "charlie", "full");
        Assert(globalOverflow == SessionChange.GlobalCapacityExceeded, $"Expected GlobalCapacityExceeded, got {globalOverflow}");
        Assert(store.Sessions(null).Count == 5, "Global session count preserved at ceiling with zero silent deletion");

        var snap = store.GetSessionCapacity("alice");
        Assert(snap.OwnerSessionCount == 3 && snap.MaxSessionsPerOwner == 3 && snap.RemainingForOwner == 0 && snap.GlobalCeilingReached,
            "SessionCapacitySnapshot reflects accurate owner and global ceiling state");

        Console.WriteLine("[PASS] P26-G1 configurable atomic exam capacity (per-owner + global + legacy + shared ESP32 concurrency) verified");
    }

    private static void TestP27BleScaleAndWeightIntegration(string dbPath)
    {
        var store = new SqliteSimulationStore(dbPath);
        var telemetry = new TelemetryUseCases(store);
        var records = new HealthRecordsUseCases(store, TimeSpan.FromMinutes(5));

        var reg = telemetry.RegisterDevice("esp32-scale-01");
        Assert(reg.Success && reg.DeviceKey is not null, "Register BLE scale ESP32 device");

        // 1. Heartbeat with additive scale metadata + backward compatibility
        var hb = telemetry.RecordHeartbeat("esp32-scale-01", reg.DeviceKey, new DeviceHeartbeatMetadata(
            ScaleConnected: true,
            ScaleProtocol: "ble_scale_if_fff0",
            ScaleSupportsWeight: true,
            ScaleSupportsBodyComp: false));
        Assert(hb is not null && hb.ScaleConnected == true && hb.ScaleProtocol == "ble_scale_if_fff0",
            "Heartbeat must persist scaleConnected and scaleProtocol");
        Assert(hb!.ScaleCapabilities is { Count: 1 } && hb.ScaleCapabilities[0] == "weight",
            "IF_B2A scale must expose weight capability only (never unverified body_composition)");

        // 2. Zero-weight frames (244 observed physically) and implausible weights MUST be rejected!
        var zeroErr = ReadingValidation.Validate(new ReadingInput("esp32-scale-01", null, null, null, null, WeightKg: 0.00m, WeightStable: false));
        Assert(zeroErr.ContainsKey("weightKg"), "Zero-weight live frame must be rejected");
        var zeroStableErr = ReadingValidation.Validate(new ReadingInput("esp32-scale-01", null, null, null, null, WeightKg: 0.00m, WeightStable: true));
        Assert(zeroStableErr.ContainsKey("weightKg"), "Zero-weight stable frame must be rejected");

        // 3. Start weight exam for alice, send live unstable (0xA0) -> NOT confirmed; send verified 59.45 kg stable (0xAA) -> confirmed!
        var (st1, sess1) = telemetry.StartSession("esp32-scale-01", "alice", "weight");
        Assert(st1 == SessionChange.Success && sess1 is not null && sess1.ExamScope == "weight", "Start weight exam");

        var liveIngest = telemetry.IngestReading(new ReadingInput(
            "esp32-scale-01", null, null, null, null,
            SessionId: sess1!.Id, MeasurementId: "scale-live-1",
            WeightKg: 59.10m, WeightStable: false, WeightSource: "ble_scale_if_fff0"), reg.DeviceKey);
        Assert(liveIngest.Status == IngestResult.Accepted, "Live frame accepted for telemetry");
        var snapLive = telemetry.GetSessionSnapshot(sess1.Id, "alice")!;
        Assert(!snapLive.HasConfirmedStableMeasurement && snapLive.WeightKg?.Provenance == "single_reading",
            "Unstable live weight frame must NEVER be confirmed_stable");

        var stableIngest = telemetry.IngestReading(new ReadingInput(
            "esp32-scale-01", null, null, null, null,
            SessionId: sess1.Id, MeasurementId: "scale-stable-1",
            WeightKg: 59.45m, WeightStable: true, WeightSource: "ble_scale_if_fff0"), reg.DeviceKey);
        Assert(stableIngest.Status == IngestResult.Accepted, "Confirmed stable 59.45 kg accepted");

        // Duplicate identical measurementId -> Duplicate; different weight same measurementId -> DuplicateConflict!
        var dupOk = telemetry.IngestReading(new ReadingInput(
            "esp32-scale-01", null, null, null, null,
            SessionId: sess1.Id, MeasurementId: "scale-stable-1",
            WeightKg: 59.45m, WeightStable: true, WeightSource: "ble_scale_if_fff0"), reg.DeviceKey);
        Assert(dupOk.Status == IngestResult.Duplicate, "Identical measurementId replay must return Duplicate");

        var dupConflict = telemetry.IngestReading(new ReadingInput(
            "esp32-scale-01", null, null, null, null,
            SessionId: sess1.Id, MeasurementId: "scale-stable-1",
            WeightKg: 18.15m, WeightStable: true, WeightSource: "ble_scale_if_fff0"), reg.DeviceKey);
        Assert(dupConflict.Status == IngestResult.DuplicateConflict, "Conflicting weight for same measurementId must return DuplicateConflict");

        telemetry.EndSession(sess1.Id, "completed", "alice");

        // 4. Without recorded height, BMI MUST be null (never fabricated!) and BodyComposition MUST be null!
        var detailNoHeight = records.GetPersonalExamDetail("alice", sess1.Id)!;
        Assert(detailNoHeight.Record.WeightKg?.Value == 59.45m && detailNoHeight.Record.WeightKg.Unit == "kg",
            "Confirmed weight must be 59.45 kg");
        Assert(detailNoHeight.Record.WeightKg!.MeasurementKind == "direct_measurement", "Weight kind must be direct_measurement");
        Assert(detailNoHeight.Record.Bmi is null, "BMI must NEVER be fabricated without recorded height");
        Assert(detailNoHeight.Record.BodyComposition is null, "Unverified body composition must stay null");

        // 5. Record alice height = 170.0 cm -> BMI = 59.45 / (1.70^2) = 20.6 kg/m² (server_calculated)!
        var saveProfile = records.SaveHealthProfile("alice", new UserHealthProfileUpdateRequest(HeightCm: 170.0m));
        Assert(saveProfile.Success && saveProfile.Profile?.HeightCm == 170.0m, "Save profile heightCm");
        var badHeight = records.SaveHealthProfile("alice", new UserHealthProfileUpdateRequest(HeightCm: 20.0m));
        Assert(!badHeight.Success && badHeight.ValidationErrors!.ContainsKey("heightCm"), "Reject implausible heightCm");

        var detailWithHeight = records.GetPersonalExamDetail("alice", sess1.Id)!;
        Assert(detailWithHeight.Record.Bmi is not null && detailWithHeight.Record.Bmi.Value == 20.6m &&
               detailWithHeight.Record.Bmi.Provenance == "server_calculated" &&
               detailWithHeight.Record.Bmi.MeasurementKind == "server_calculated",
            $"Expected server-calculated BMI 20.6, got {detailWithHeight.Record.Bmi?.Value}");

        // 6. Second confirmed weight exam (18.15 kg verified physical frame) + verified 0x181B optional body composition
        var (st2, sess2) = telemetry.StartSession("esp32-scale-01", "alice", "weight");
        Assert(st2 == SessionChange.Success && sess2 is not null, "Start second weight exam");
        telemetry.IngestReading(new ReadingInput(
            "esp32-scale-01", null, null, null, null,
            SessionId: sess2!.Id, MeasurementId: "scale-stable-2",
            WeightKg: 18.15m, WeightStable: true, WeightSource: "ble_scale_sig_181b",
            BodyComposition: new BodyCompositionMetrics(BodyFatPercent: 21.4m, MuscleMassKg: 32.5m, Source: "ble_scale_sig_181b")),
            reg.DeviceKey);
        telemetry.EndSession(sess2.Id, "completed", "alice");

        var detail2 = records.GetPersonalExamDetail("alice", sess2.Id)!;
        Assert(detail2.PreviousComparison?.WeightKg is not null &&
               detail2.PreviousComparison.WeightKg.Unit == "kg" &&
               detail2.PreviousComparison.WeightKg.Delta == -41.30m,
            $"Expected weight delta -41.30 kg, got {detail2.PreviousComparison?.WeightKg?.Delta}");
        Assert(detail2.Record.BodyComposition?.Provenance == "scale_estimate" &&
               detail2.Record.BodyComposition.BodyFatPercent == 21.4m &&
               detail2.Record.BodyComposition.BoneMassKg is null,
            "Verified body composition must keep scale_estimate provenance and never fabricate absent metrics");

        // 7. Strict two-user isolation + SQLite restart persistence + kg-only Arabic speech formatting
        Assert(records.GetPersonalExamDetail("bob", sess1.Id) is null, "Bob must NOT access Alice's weight exam");
        Assert(records.GetAnalytics("bob", "all", null, "weight").ConfirmedExamCount == 0, "Bob must see 0 weight exams");
        var storeRestarted = new SqliteSimulationStore(dbPath);
        Assert(storeRestarted.GetHealthProfile("alice")?.HeightCm == 170.0m, "HeightCm must persist across SQLite restart");
        var restartedDev = storeRestarted.Devices().Single(d => d.DeviceId == "esp32-scale-01");
        Assert(restartedDev.ScaleConnected == true && restartedDev.ScaleProtocol == "ble_scale_if_fff0",
            "Device scale metadata must persist across SQLite restart");

        var spokenAr = SpeechTextFormatter.FormatForSpeech("الوزن 59.45 kg ومؤشر BMI هو 20.6 kg/m²", "ar");
        Assert(spokenAr.Contains("59 فاصلة 45 كيلوغرام") && spokenAr.Contains("مؤشر كتلة الجسم") && !spokenAr.Contains("lb"),
            $"Unexpected Arabic speech formatting: {spokenAr}");

        // 8. P27-B01-R01 Regression: Never mix body composition across weight cycles or accept unverified/unstable body comp
        var (st3, sess3) = telemetry.StartSession("esp32-scale-01", "alice", "weight");
        Assert(st3 == SessionChange.Success && sess3 is not null, "Start R01 cycle-isolation weight exam");

        // 8a. Unstable live reading carrying bodyComposition MUST NOT attach body composition
        telemetry.IngestReading(new ReadingInput(
            "esp32-scale-01", null, null, null, null,
            SessionId: sess3!.Id, MeasurementId: "r01-live-bc",
            WeightKg: 60.0m, WeightStable: false, WeightSource: "ble_scale_sig_181b",
            BodyComposition: new BodyCompositionMetrics(BodyFatPercent: 22.0m, Source: "ble_scale_sig_181b", MeasurementCycleId: "gen-3-c1"),
            MeasurementCycleId: "gen-3-c1"), reg.DeviceKey);
        var snapR01Live = telemetry.GetSessionSnapshot(sess3.Id, "alice")!;
        Assert(snapR01Live.BodyComposition is null, "R01: Unstable reading must NEVER attach body composition");

        // 8b. Unverified source (ble_scale_if_fff0) carrying bodyComposition MUST be ignored
        telemetry.IngestReading(new ReadingInput(
            "esp32-scale-01", null, null, null, null,
            SessionId: sess3.Id, MeasurementId: "r01-unverified-bc",
            WeightKg: 59.45m, WeightStable: true, WeightSource: "ble_scale_if_fff0",
            BodyComposition: new BodyCompositionMetrics(BodyFatPercent: 19.5m, Source: "ble_scale_if_fff0", MeasurementCycleId: "gen-3-c2"),
            MeasurementCycleId: "gen-3-c2"), reg.DeviceKey);
        var snapR01Unver = telemetry.GetSessionSnapshot(sess3.Id, "alice")!;
        Assert(snapR01Unver.WeightKg?.Value == 59.45m && snapR01Unver.BodyComposition is null,
            "R01: Unverified IF source must NEVER attach body composition");

        // 8c. Verified 0x181B reading with matching cycle ID attaches atomically with ReadingId + CapturedAtUtc + MeasurementCycleId
        var bcOk = telemetry.IngestReading(new ReadingInput(
            "esp32-scale-01", null, null, null, null,
            SessionId: sess3.Id, MeasurementId: "r01-valid-bc",
            WeightKg: 70.00m, WeightStable: true, WeightSource: "ble_scale_sig_181b",
            BodyComposition: new BodyCompositionMetrics(BodyFatPercent: 21.4m, Source: "ble_scale_sig_181b", MeasurementCycleId: "gen-3-c3"),
            MeasurementCycleId: "gen-3-c3"), reg.DeviceKey);
        var snapR01Bc = telemetry.GetSessionSnapshot(sess3.Id, "alice")!;
        Assert(snapR01Bc.BodyComposition is not null &&
               snapR01Bc.BodyComposition.ReadingId == bcOk.Reading!.Id &&
               snapR01Bc.BodyComposition.MeasurementCycleId == "gen-3-c3" &&
               snapR01Bc.BodyComposition.CapturedAtUtc == bcOk.Reading.ReceivedAtUtc,
            "R01: Verified body composition must bind atomically to readingId, timestamp, and cycleId");

        // 8d. Newer confirmed stable weight WITHOUT body comp MUST clear prior cycle's body composition (zero cross-cycle mixing!)
        telemetry.IngestReading(new ReadingInput(
            "esp32-scale-01", null, null, null, null,
            SessionId: sess3.Id, MeasurementId: "r01-next-cycle-no-bc",
            WeightKg: 68.25m, WeightStable: true, WeightSource: "ble_scale_sig_181d",
            BodyComposition: null,
            MeasurementCycleId: "gen-3-c4"), reg.DeviceKey);
        var snapR01Cleared = telemetry.GetSessionSnapshot(sess3.Id, "alice")!;
        Assert(snapR01Cleared.WeightKg?.Value == 68.25m && snapR01Cleared.BodyComposition is null,
            "R01: Newer weight cycle without body composition MUST clear prior cycle's body composition");

        // 8e. Mismatched reading vs bodyComposition MeasurementCycleId MUST be rejected
        telemetry.IngestReading(new ReadingInput(
            "esp32-scale-01", null, null, null, null,
            SessionId: sess3.Id, MeasurementId: "r01-mismatch-cycle",
            WeightKg: 67.50m, WeightStable: true, WeightSource: "ble_scale_sig_181b",
            BodyComposition: new BodyCompositionMetrics(BodyFatPercent: 20.1m, Source: "ble_scale_sig_181b", MeasurementCycleId: "gen-3-c3"),
            MeasurementCycleId: "gen-3-c5"), reg.DeviceKey);
        var snapR01Mismatch = telemetry.GetSessionSnapshot(sess3.Id, "alice")!;
        Assert(snapR01Mismatch.WeightKg?.Value == 67.50m && snapR01Mismatch.BodyComposition is null,
            "R01: Mismatched bodyComposition cycleId MUST be rejected");

        telemetry.EndSession(sess3.Id, "completed", "alice");

        Console.WriteLine("[PASS] P27-B01 + R01 BLE scale weight, kg-only policy, BMI calculation, atomic cycle-bound body composition, dedup, and owner isolation verified");
    }

    private static void TestP27B02DualEsp32StationAndAudio(string dbPath)
    {
        var store = new SqliteSimulationStore(dbPath);
        var telemetry = new TelemetryUseCases(store);
        var stations = new StationUseCases(store, telemetry);

        // 1. Register Sensor Node (#1) and Audio Node (#2) with independent credentials
        var sensor = telemetry.RegisterDevice("yaraani-sensor-01");
        var audio = telemetry.RegisterDevice("yaraani-audio-01");
        Assert(sensor.Success && audio.Success && sensor.DeviceKey != audio.DeviceKey,
            "Both ESP32 nodes must register with distinct keys");

        // 2. Heartbeat metadata with hardware diagnostics (HC-SR04, LM386 bench_limited safety mode, Heap)
        var hbSensor = telemetry.RecordHeartbeat("yaraani-sensor-01", sensor.DeviceKey, new DeviceHeartbeatMetadata(
            ScaleConnected: true, ScaleProtocol: "ble_scale_if_fff0", ScaleSupportsWeight: true,
            NodeRole: "sensor", StationId: "station-01", FirmwareVersion: "0.14.2-p27b02-sensor",
            MlxReady: true, MaxReady: true, DistanceReady: true, FreeHeapBytes: 118400, MaxPulseGapMs: 42));
        var hbAudio = telemetry.RecordHeartbeat("yaraani-audio-01", audio.DeviceKey, new DeviceHeartbeatMetadata(
            NodeRole: "audio", StationId: "station-01", FirmwareVersion: "0.14.2-p27b02-audio",
            MicReady: true, SpeakerReady: true, AudioOutputSafetyMode: "bench_limited", SampleRateHz: 8000, FreeHeapBytes: 142000));
        Assert(hbSensor is not null && hbAudio is not null, "Both nodes must accept heartbeats");

        // 3. HC-SR04 positioning validation (complementary to HW-511, bounds 20..2000 mm, never a clinical vital sign)
        var invalidDist = ReadingValidation.Validate(new ReadingInput("yaraani-sensor-01", null, null, null, true, DistanceMm: 5, PositioningStatus: "too_close"));
        Assert(invalidDist.ContainsKey("distanceMm"), "Out-of-range distanceMm (<20) must be rejected");
        var validDist = ReadingValidation.Validate(new ReadingInput("yaraani-sensor-01", 34.1m, null, null, true, DistanceMm: 280, PositioningStatus: "in_range"));
        Assert(validDist.Count == 0, "Valid HC-SR04 positioning reading must pass validation");

        // 4. Dual-ESP32 station binding, strict cross-user isolation, and audioOwner arbitration + fallback
        var alice = new AuthenticatedActor("alice", AppRole.User, "cookie", DateTimeOffset.UtcNow.AddHours(1));
        var bob = new AuthenticatedActor("bob", AppRole.User, "cookie", DateTimeOffset.UtcNow.AddHours(1));
        var admin = new AuthenticatedActor("admin", AppRole.Admin, "cookie", DateTimeOffset.UtcNow.AddHours(1));
        var t0 = new DateTimeOffset(2026, 12, 28, 12, 0, 0, TimeSpan.Zero);

        var bindAlice = stations.BindStation("station-01", alice, new BindStationRequest(
            "yaraani-sensor-01", "yaraani-audio-01", StationRule.LeaseTimedSession, StationRule.AudioOwnerAuto, 60), t0);
        Assert(bindAlice.Success && bindAlice.Binding?.BoundUsername == "alice", "Alice must bind station-01 cleanly");

        // Bob must NOT steal Alice's active station binding or modify audioOwner
        var stealBob = stations.BindStation("station-01", bob, new BindStationRequest(), t0.AddMinutes(5));
        Assert(!stealBob.Success && stealBob.StatusCode == 409, "Bob must receive 409 Conflict on Alice's active station");
        var hijackAudio = stations.SetAudioOwnerPreference("station-01", bob, StationRule.AudioOwnerWeb, t0.AddMinutes(5));
        Assert(!hijackAudio.Success && hijackAudio.StatusCode == 403, "Bob must receive 403 on Alice's audioOwner");

        // audioOwner arbitration: when Audio Node WS is connected -> physical_device; when disconnected -> web_client fallback!
        var snapOnline = stations.ListStationsForActor(alice, id => id == "yaraani-audio-01", t0.AddMinutes(1)).Single();
        Assert(snapOnline.ActiveAudioOwner == StationRule.AudioOwnerPhysical && !snapOnline.AudioFallbackToBrowser,
            "Connected audio node under auto preference must own audio output");
        var snapFallback = stations.ListStationsForActor(alice, _ => false, t0.AddMinutes(1)).Single();
        Assert(snapFallback.ActiveAudioOwner == StationRule.AudioOwnerWeb && snapFallback.AudioFallbackToBrowser,
            "Disconnected audio node must seamlessly fall back to web_client");

        // Explicit web_client preference overrides physical device even when Audio Node is connected
        var setWeb = stations.SetAudioOwnerPreference("station-01", alice, StationRule.AudioOwnerWeb, t0.AddMinutes(2));
        Assert(setWeb.Success, "Alice can switch audioOwner to web_client");
        var snapWebPref = stations.ListStationsForActor(alice, id => id == "yaraani-audio-01", t0.AddMinutes(2)).Single();
        Assert(snapWebPref.ActiveAudioOwner == StationRule.AudioOwnerWeb && !snapWebPref.AudioFallbackToBrowser,
            "Explicit web_client preference must route audio to browser without duplicate physical playback");

        // Hybrid keeps browser input while routing output to the connected robot.
        var setHybrid = stations.SetAudioOwnerPreference("station-01", alice, StationRule.AudioOwnerHybrid, t0.AddMinutes(2));
        Assert(setHybrid.Success, "Alice can select hybrid audio");
        var hybridOnline = stations.ListStationsForActor(alice, _ => true, t0.AddMinutes(2)).Single();
        Assert(hybridOnline.ActiveAudioOwner == StationRule.AudioOwnerHybrid && !hybridOnline.AudioFallbackToBrowser, "Connected hybrid station must retain hybrid routing");
        var hybridOffline = stations.ListStationsForActor(alice, _ => false, t0.AddMinutes(2)).Single();
        Assert(hybridOffline.ActiveAudioOwner == StationRule.AudioOwnerWeb && hybridOffline.AudioFallbackToBrowser, "Hybrid must fall back on disconnect");

        // Masking for Bob: Bob must NOT see Alice's username on the station status snapshot
        var bobView = stations.ListStationsForActor(bob, id => id == "yaraani-audio-01", t0.AddMinutes(2)).Single();
        Assert(bobView.IsBound && !bobView.IsBoundToCurrentUser && bobView.BoundUsername is null,
            "Other non-admin users must not see bound owner's username");

        // Timed lease expiry (after 60 min) automatically revokes active owner resolution
        Assert(stations.ResolveActiveBoundUsername("yaraani-audio-01", "station-01", t0.AddMinutes(30)) == "alice",
            "Active lease must resolve alice");
        Assert(stations.ResolveActiveBoundUsername("yaraani-audio-01", "station-01", t0.AddMinutes(61)) is null,
            "Expired lease must resolve null");

        // SQLite restart persistence of station binding & hardware diagnostics
        var restartedStore = new SqliteSimulationStore(dbPath);
        var persistedStation = restartedStore.GetStation("station-01");
        Assert(persistedStation is not null && persistedStation.AudioDeviceId == "yaraani-audio-01",
            "Station binding must persist across SQLite restart");
        var persistedAudioDev = restartedStore.Devices().Single(d => d.DeviceId == "yaraani-audio-01");
        Assert(persistedAudioDev.NodeRole == "audio" &&
               persistedAudioDev.Diagnostics?.AudioOutputSafetyMode == "bench_limited" &&
               persistedAudioDev.Diagnostics?.SampleRateHz == 8000,
            "Audio Node diagnostics must persist across SQLite restart");

        // Admin unbind clears ownership
        var unbindAdmin = stations.UnbindStation("station-01", admin, t0.AddMinutes(5));
        Assert(unbindAdmin.Success && unbindAdmin.Binding?.BoundUsername is null, "Admin unbind must succeed");

        // 4b. P27-B02-R02: Real sensor ID auto-resolution (esp32-medical-demo heals stale yaraani-sensor-01 placeholder)
        var r02Db = Path.Combine(Path.GetDirectoryName(dbPath)!, "p27-b02-r02-heal.db");
        var r02Store = new SqliteSimulationStore(r02Db);
        var r02Tel = new TelemetryUseCases(r02Store);
        var r02Stations = new StationUseCases(r02Store, r02Tel);
        var realSensor = r02Tel.RegisterDevice("esp32-medical-demo");
        var realAudio = r02Tel.RegisterDevice("yaraani-audio-01");
        r02Tel.RecordHeartbeat("esp32-medical-demo", realSensor.DeviceKey, new DeviceHeartbeatMetadata(
            NodeRole: "sensor", StationId: "station-01", MlxReady: true, MaxReady: true));
        // Simulate stale station-01 row referencing nonexistent yaraani-sensor-01
        r02Store.UpsertStation(new PhysicalStationBinding(
            "station-01", "yaraani-sensor-01", "yaraani-audio-01", "alice",
            StationRule.LeaseTimedSession, StationRule.AudioOwnerAuto, t0, t0.AddHours(2), t0));
        var healedSnap = r02Stations.ListStationsForActor(alice, id => id == "yaraani-audio-01", t0.AddMinutes(1)).Single();
        Assert(healedSnap.SensorDeviceId == "esp32-medical-demo" &&
               healedSnap.SensorNode?.ConnectionStatus == DeviceConnectionStatus.Online &&
               healedSnap.ActiveAudioOwner == StationRule.AudioOwnerPhysical,
            $"Station must auto-heal to real active sensor esp32-medical-demo, got {healedSnap.SensorDeviceId}/{healedSnap.SensorNode?.ConnectionStatus}");
        Assert(r02Stations.FindStationForSensorDevice("esp32-medical-demo")?.StationId == "station-01",
            "FindStationForSensorDevice must resolve station-01 for esp32-medical-demo");

        // 5. PcmAudioProcessor: 8 kHz -> 16 kHz upsampling & 24 kHz WAV -> 8 kHz anti-aliased PCM16 conversion
        var pcm8k = new byte[800 * 2]; // 100 ms @ 8 kHz
        for (int i = 0; i < 800; i++)
        {
            var v = (short)Math.Round(12000 * Math.Sin(2 * Math.PI * 440.0 * i / 8000.0));
            System.Buffers.Binary.BinaryPrimitives.WriteInt16LittleEndian(pcm8k.AsSpan(i * 2, 2), v);
        }
        var pcm16k = PcmAudioProcessor.ResamplePcm16Mono(pcm8k, 8000, 16000);
        Assert(pcm16k.Length == 1600 * 2, $"Expected 3200 bytes for 100ms @ 16kHz, got {pcm16k.Length}");

        // Build synthetic 24 kHz mono WAV (100 ms = 2400 samples) -> convert to 8 kHz mono PCM16 (800 samples = 1600 B)
        var dataLen = 2400 * 2;
        var wav = new byte[44 + dataLen];
        "RIFF"u8.CopyTo(wav.AsSpan(0, 4));
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32LittleEndian(wav.AsSpan(4, 4), (uint)(36 + dataLen));
        "WAVEfmt "u8.CopyTo(wav.AsSpan(8, 8));
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32LittleEndian(wav.AsSpan(16, 4), 16);
        System.Buffers.Binary.BinaryPrimitives.WriteUInt16LittleEndian(wav.AsSpan(20, 2), 1); // PCM
        System.Buffers.Binary.BinaryPrimitives.WriteUInt16LittleEndian(wav.AsSpan(22, 2), 1); // mono
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32LittleEndian(wav.AsSpan(24, 4), 24000);
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32LittleEndian(wav.AsSpan(28, 4), 24000 * 2);
        System.Buffers.Binary.BinaryPrimitives.WriteUInt16LittleEndian(wav.AsSpan(32, 2), 2);
        System.Buffers.Binary.BinaryPrimitives.WriteUInt16LittleEndian(wav.AsSpan(34, 2), 16);
        "data"u8.CopyTo(wav.AsSpan(36, 4));
        System.Buffers.Binary.BinaryPrimitives.WriteUInt32LittleEndian(wav.AsSpan(40, 4), (uint)dataLen);
        for (int i = 0; i < 2400; i++)
        {
            var v = (short)Math.Round(10000 * Math.Sin(2 * Math.PI * 500.0 * i / 24000.0));
            System.Buffers.Binary.BinaryPrimitives.WriteInt16LittleEndian(wav.AsSpan(44 + i * 2, 2), v);
        }
        Assert(PcmAudioProcessor.TryConvertWavToPcm16Mono(wav, 8000, out var down8k, out var srcRate) &&
               srcRate == 24000 && down8k.Length == 800 * 2,
            "24 kHz SILMA WAV must decimate cleanly to 8 kHz PCM16 mono");
        Assert(PcmAudioProcessor.TryConvertWavToPcm16Mono(wav, 12000, out var down12k, out var srcRate12) &&
               srcRate12 == 24000 && down12k.Length == 1200 * 2,
            "24 kHz SILMA WAV must decimate cleanly 2:1 to 12 kHz PCM16 mono");
        Assert(PcmAudioProcessor.TryConvertWavToPcm16Mono(wav, 16000, out var down16k, out var srcRate16) &&
               srcRate16 == 24000 && down16k.Length == 1600 * 2,
            "24 kHz SILMA WAV must resample cleanly to 16 kHz PCM16 mono");

        // 6. P27-B02-R03: Anti-alias FIR rejection, speech DRC normalization for MAX_DAC=16, stats, and WAV round-trip
        var alias24k = new byte[2400 * 2];
        for (int i = 0; i < 2400; i++)
        {
            // 9 kHz out-of-band tone above 4 kHz Nyquist for 8 kHz target must be heavily attenuated by 15-tap FIR
            var v = (short)Math.Round(12000 * Math.Sin(2 * Math.PI * 9000.0 * i / 24000.0));
            System.Buffers.Binary.BinaryPrimitives.WriteInt16LittleEndian(alias24k.AsSpan(i * 2, 2), v);
        }
        var aliasDown = PcmAudioProcessor.ResamplePcm16Mono(alias24k, 24000, 8000);
        var aliasStats = PcmAudioProcessor.ComputePcm16Stats(aliasDown, 8000);
        Assert(aliasStats.Rms < 600.0, $"Expected 15-tap anti-alias FIR to reject 9 kHz tone (<600 RMS), got {aliasStats.Rms:0.0}");

        // Quiet SILMA-like speech (1000 Hz vocal tone + leading silence) must be boosted smoothly without hard clipping
        var quietSpeech = new byte[1200 * 2];
        for (int i = 0; i < 1200; i++)
        {
            var v = i < 200 ? (short)0 : (short)Math.Round(4500 * Math.Sin(2 * Math.PI * 1000.0 * i / 8000.0));
            System.Buffers.Binary.BinaryPrimitives.WriteInt16LittleEndian(quietSpeech.AsSpan(i * 2, 2), v);
        }
        var preDrc = PcmAudioProcessor.ComputePcm16Stats(quietSpeech, 8000);
        var postDrcBytes = PcmAudioProcessor.NormalizeSpeechForDacPcm16(quietSpeech, 8000);
        var postDrc = PcmAudioProcessor.ComputePcm16Stats(postDrcBytes, 8000);
        Assert(postDrc.Rms > preDrc.Rms * 2.0 && postDrc.PeakAbs <= 32000 && postDrc.ClippedSamples == 0,
            $"VocalBP+AGC normalization must raise speech loudness cleanly without clipping (preRms={preDrc.Rms:0}, postRms={postDrc.Rms:0}, peak={postDrc.PeakAbs})");
        // Leading silence must remain pure zero
        Assert(System.Buffers.Binary.BinaryPrimitives.ReadInt16LittleEndian(postDrcBytes.AsSpan(20, 2)) == 0,
            "VocalBP+AGC normalization must preserve pure silence");

        // 300 Hz HPF must heavily attenuate sub-bass rumble (80 Hz) relative to 1500 Hz speech
        var subBassMix = new byte[1600 * 2];
        for (int i = 0; i < 1600; i++)
        {
            var rumble = 12000 * Math.Sin(2 * Math.PI * 80.0 * i / 8000.0);
            var voice = 4000 * Math.Sin(2 * Math.PI * 1500.0 * i / 8000.0);
            System.Buffers.Binary.BinaryPrimitives.WriteInt16LittleEndian(subBassMix.AsSpan(i * 2, 2), (short)Math.Round(rumble + voice));
        }
        var filteredMix = PcmAudioProcessor.NormalizeSpeechForDacPcm16(subBassMix, 8000);
        // Check 80 Hz DFT magnitude vs 1500 Hz DFT magnitude in the second half (steady state)
        double re80 = 0, im80 = 0, re1500 = 0, im1500 = 0;
        for (int i = 800; i < 1600; i++)
        {
            double s = System.Buffers.Binary.BinaryPrimitives.ReadInt16LittleEndian(filteredMix.AsSpan(i * 2, 2));
            re80 += s * Math.Cos(2 * Math.PI * 80.0 * i / 8000.0);
            im80 += s * Math.Sin(2 * Math.PI * 80.0 * i / 8000.0);
            re1500 += s * Math.Cos(2 * Math.PI * 1500.0 * i / 8000.0);
            im1500 += s * Math.Sin(2 * Math.PI * 1500.0 * i / 8000.0);
        }
        var mag80 = Math.Sqrt(re80 * re80 + im80 * im80);
        var mag1500 = Math.Sqrt(re1500 * re1500 + im1500 * im1500);
        Assert(mag1500 > mag80 * 3.0,
            $"300 Hz vocal HPF + presence EQ must suppress 80 Hz LM386 rumble relative to 1500 Hz speech (mag1500={mag1500:0}, mag80={mag80:0})");

        // WrapPcm16AsWav -> TryConvertWavToPcm16Mono round-trip
        var wrappedWav = PcmAudioProcessor.WrapPcm16AsWav(postDrcBytes, 8000);
        Assert(PcmAudioProcessor.TryConvertWavToPcm16Mono(wrappedWav, 8000, out var unwrapped, out var wrappedSr) &&
               wrappedSr == 8000 && unwrapped.Length == postDrcBytes.Length,
            "WrapPcm16AsWav must produce a valid RIFF/WAVE round-trippable payload");

        Console.WriteLine("[PASS] P27-B02 Dual-ESP32 station binding, isolation, audioOwner arbitration/fallback, HC-SR04 validation, PCM FIR/DRC, and resampling verified");
    }

    private static void TestP27B04HybridSummariesContinuityAndPrivacy(string dbPath)
    {
        var store = new SqliteSimulationStore(dbPath);
        var memory = new ConversationMemoryUseCases(store, TimeSpan.FromMinutes(2));
        var tracker = new VoiceSummarySessionTracker(memory);
        var telemetry = new TelemetryUseCases(store, TimeSpan.FromSeconds(30), TimeSpan.FromMinutes(2));

        // Register a device & create owned sessions for alice and bob
        var reg = telemetry.RegisterDevice("esp32-medical-demo");
        Assert(reg.Success, "Device registration must succeed");
        var aliceExam = telemetry.StartSession("esp32-medical-demo", "alice", ExamScopeRule.Temperature);
        Assert(aliceExam.Status == SessionChange.Success && aliceExam.Session is not null, "Alice exam start must succeed");
        telemetry.EndSession(aliceExam.Session!.Id, "completed", "alice");
        var bobExam = telemetry.StartSession("esp32-medical-demo", "bob", ExamScopeRule.Temperature);
        Assert(bobExam.Status == SessionChange.Success && bobExam.Session is not null, "Bob exam start must succeed");
        telemetry.EndSession(bobExam.Session!.Id, "completed", "bob");

        // 1. Privacy opt-out default: autoSaveVoiceSummaries == false -> ZERO persisted summaries
        var optOutConvId = Guid.NewGuid();
        var optOutCp = tracker.RecordTurnAndCheckpoint("alice", optOutConvId, "عندي صداع وسخونة", "سلامتك، احرص على الراحة والماء.", aliceExam.Session.Id);
        Assert(optOutCp is null, "Opt-out default must NOT persist hybrid summary");
        Assert(tracker.FinalizeConversation("alice", optOutConvId, "completed") is null, "Opt-out finalize must NOT persist summary");
        Assert(memory.ListSummaries("alice").Count == 0, "Alice must have zero summaries while opt-out");

        // 2. Enable autoSaveVoiceSummaries for alice -> hybrid turn checkpoints + exam linking + finalization
        memory.UpdatePreferences("alice", new UserPreferencesUpdateRequest(AutoSaveVoiceSummaries: true));
        var hybridConvId = Guid.NewGuid();
        var cp1 = tracker.RecordTurnAndCheckpoint("alice", hybridConvId, "أشعر بصداع وإرهاق منذ الصباح", "سلامتك، احرص على الراحة وشرب السوائل وراجع الطبيب إذا استمر الصداع.", null);
        Assert(cp1 is not null && cp1.Status == "in_progress" && cp1.TurnCount == 1, "First hybrid turn must persist in_progress summary when opt-in");
        Assert(cp1!.ReportedSymptoms.Count >= 1, "Structured summary must extract reported symptoms");

        // Link alice's owned exam AND verify bob's exam ID is ignored (strict cross-user isolation)
        var linkedOwn = tracker.LinkExamAndCheckpoint("alice", hybridConvId, aliceExam.Session.Id);
        Assert(linkedOwn is not null && linkedOwn.LinkedExamIds.Contains(aliceExam.Session.Id), "Owned exam must link to hybrid summary");
        var linkedForeign = tracker.LinkExamAndCheckpoint("alice", hybridConvId, bobExam.Session.Id);
        Assert(linkedForeign is not null && !linkedForeign.LinkedExamIds.Contains(bobExam.Session.Id), "Foreign user exam must NEVER attach to Alice's summary");

        // Finalize transitions status to completed and clears in-memory tracker
        var finalized = tracker.FinalizeConversation("alice", hybridConvId, "completed");
        Assert(finalized is not null && finalized.Status == "completed", "FinalizeConversation must persist completed status");
        Assert(tracker.FinalizeConversation("alice", hybridConvId, "completed") is null, "Double finalize must be idempotent no-op");

        // 3. History continuity via continueSummaryId: alice gets her summary, bob gets empty!
        var aliceHist = memory.SelectHistoricalContext("alice", "كيف أتابع اليوم؟", hybridConvId);
        Assert(aliceHist.Count == 1 && aliceHist[0].SummaryId == hybridConvId, "Explicit continueSummaryId must inject owned hybrid summary");
        var bobHist = memory.SelectHistoricalContext("bob", "كيف أتابع اليوم؟", hybridConvId);
        Assert(bobHist.Count == 0, "Another user must NEVER access Alice's hybrid summary via continueSummaryId");
        Assert(memory.ListSummaries("bob").Count == 0, "Bob's summary list must remain isolated and empty");

        // 4. Logout / FinalizeAllForUser finalizes all remaining in-progress sessions for that user only
        var openConvId = Guid.NewGuid();
        tracker.RecordTurnAndCheckpoint("alice", openConvId, "عندي كحة خفيفة", "اشرب سوائل دافئة وراقب الأعراض.");
        Assert(tracker.FinalizeAllForUser("alice", "completed") == 1, "FinalizeAllForUser must finalize open hybrid conversation on logout");
        var detail = memory.GetSummaryDetail("alice", openConvId);
        Assert(detail is not null && detail.Summary.Status == "completed", "Persisted summary must be completed after FinalizeAllForUser");

        Console.WriteLine("[PASS] P27-B04 Hybrid conversation summaries, exam linking, continueSummaryId continuity, privacy opt-out, and isolation verified");
    }

    private static void TestP27B06UnifiedFullExamination(string dbPath)
    {
        var store = new SqliteSimulationStore(dbPath);
        var telemetry = new TelemetryUseCases(store, TimeSpan.FromSeconds(30), TimeSpan.FromMinutes(2));
        var records = new HealthRecordsUseCases(store, TimeSpan.FromMinutes(2));

        var reg = telemetry.RegisterDevice("esp32-p27b06");
        Assert(reg.Success && !string.IsNullOrWhiteSpace(reg.DeviceKey), "Device registration must succeed");
        var devKey = reg.DeviceKey!;

        // 1. Start full exam for alice & verify duplicate concurrent session returns Conflict (409)
        var start1 = telemetry.StartSession("esp32-p27b06", "alice", ExamScopeRule.Full);
        Assert(start1.Status == SessionChange.Success && start1.Session is not null, "Full exam start must succeed");
        var sid = start1.Session!.Id;
        var dupStart = telemetry.StartSession("esp32-p27b06", "alice", ExamScopeRule.Full);
        Assert(dupStart.Status == SessionChange.Conflict, "Concurrent duplicate exam start must be rejected with Conflict");

        // 2. Confirm Temp + HR + SpO2 WITHOUT weight -> MUST stay partial (never prematurely complete!)
        Assert(telemetry.IngestReading(new ReadingInput("esp32-p27b06", 36.6m, null, null, true, sid, "b06-t1"), devKey).Status == IngestResult.Accepted, "t1");
        Assert(telemetry.IngestReading(new ReadingInput("esp32-p27b06", 36.7m, null, null, true, sid, "b06-t2"), devKey).Status == IngestResult.Accepted, "t2");
        Assert(telemetry.IngestReading(new ReadingInput("esp32-p27b06", null, 75, 98m, false, sid, "b06-p1"), devKey).Status == IngestResult.Accepted, "p1");
        Assert(telemetry.IngestReading(new ReadingInput("esp32-p27b06", null, 76, 98m, false, sid, "b06-p2"), devKey).Status == IngestResult.Accepted, "p2");

        var preWeightSnap = telemetry.GetSessionSnapshot(sid, "alice");
        Assert(preWeightSnap is not null, "Pre-weight snapshot must exist");
        Assert(preWeightSnap!.CompletionStatus == "partial" && preWeightSnap.StabilityStatus == "partial_stable",
            $"Full exam without weight must stay partial/partial_stable, got {preWeightSnap.CompletionStatus}/{preWeightSnap.StabilityStatus}");
        Assert(preWeightSnap.MissingFields.SequenceEqual(["weightKg"]), "weightKg must be reported as missing");

        // 3. Unstable live weight (weightStable=false) must NEVER confirm weight or mark full exam complete
        Assert(telemetry.IngestReading(new ReadingInput("esp32-p27b06", null, null, null, null, sid, "b06-w-live", 60.10m, false, "ble_scale_if_fff0"), devKey).Status == IngestResult.Accepted, "w-live");
        var liveWeightSnap = telemetry.GetSessionSnapshot(sid, "alice")!;
        Assert(liveWeightSnap.StabilityStatus == "partial_stable" && !(liveWeightSnap.ConfirmedFields ?? []).Contains("weightKg"),
            "Unstable weight must NOT confirm weightKg");

        // 4. Confirmed stable weight + duplicate MQTT replay + trailing unstable weight -> confirmed weight preserved & deduped
        Assert(telemetry.IngestReading(new ReadingInput("esp32-p27b06", null, null, null, null, sid, "b06-w-stable", 60.20m, true, "ble_scale_if_fff0"), devKey).Status == IngestResult.Accepted, "w-stable");
        var dupWeight = telemetry.IngestReading(new ReadingInput("esp32-p27b06", null, null, null, null, sid, "b06-w-stable", 60.20m, true, "ble_scale_if_fff0"), devKey);
        Assert(dupWeight.Status == IngestResult.Duplicate && dupWeight.IsDuplicate, "Duplicate MQTT measurementId must be deduplicated");
        Assert(telemetry.IngestReading(new ReadingInput("esp32-p27b06", null, null, null, null, sid, "b06-w-trail", 58.90m, false, "ble_scale_if_fff0"), devKey).Status == IngestResult.Accepted, "w-trail");

        var fullSnap = telemetry.GetSessionSnapshot(sid, "alice")!;
        Assert(fullSnap.CompletionStatus == "complete" && fullSnap.StabilityStatus == "confirmed_stable",
            $"All 4 metrics confirmed must yield complete/confirmed_stable, got {fullSnap.CompletionStatus}/{fullSnap.StabilityStatus}");
        Assert(fullSnap.WeightKg?.Value == 60.20m && fullSnap.WeightKg.Provenance == "confirmed_stable",
            "Confirmed stable weight must never be overwritten by trailing unstable frame");
        Assert(fullSnap.Bmi is null, "BMI must remain null when no profile height is recorded");

        // 5. Complete session, verify report & owner isolation, and verify late reading after completion is rejected!
        var fin = telemetry.EndSession(sid, "completed", "alice");
        Assert(fin.Status == SessionChange.Success, "Finish full exam must succeed");
        var lateAfterFinish = telemetry.IngestReading(new ReadingInput("esp32-p27b06", null, null, null, null, sid, "b06-late", 61.00m, true, "ble_scale_if_fff0"), devKey);
        Assert(lateAfterFinish.Status == IngestResult.SessionConflict, "Late reading after completion must be rejected");

        var report = records.BuildExamReport("alice", sid);
        Assert(report is not null && report.Exam.CompletionStatus == "complete" && report.Exam.WeightKg?.Value == 60.20m,
            "Full exam report must contain all 4 confirmed metrics");
        Assert(records.BuildExamReport("bob", sid) is null, "Other user must NEVER access alice's full exam report");

        // 6. Cancelled session + late reading must stay cancelled and never complete!
        var cStart = telemetry.StartSession("esp32-p27b06", "alice", ExamScopeRule.Full);
        Assert(cStart.Status == SessionChange.Success && cStart.Session is not null, "Second session start must succeed");
        var cSid = cStart.Session!.Id;
        Assert(telemetry.EndSession(cSid, "cancelled", "alice").Status == SessionChange.Success, "Cancel must succeed");
        var lateAfterCancel = telemetry.IngestReading(new ReadingInput("esp32-p27b06", 36.8m, 74, 98m, true, cSid, "b06-cancel-late", 60.20m, true, "ble_scale_if_fff0"), devKey);
        Assert(lateAfterCancel.Status == IngestResult.SessionConflict, "Late reading after cancel must be rejected");
        var cDet = records.GetPersonalExamDetail("alice", cSid);
        Assert(cDet is not null && cDet.Record.SessionStatus == "cancelled" && cDet.Record.CompletionStatus == "cancelled",
            "Cancelled exam must remain cancelled after late reading attempt");

        Console.WriteLine("[PASS] P27-B06 Unified 4-metric full exam completeness, premature-completion guard, dedup, late-reading rejection, report, and isolation verified");
    }

    private static void TestP27B07DistanceAndPositioning(string dbPath)
    {
        var store = new SqliteSimulationStore(dbPath);
        var telemetry = new TelemetryUseCases(store, TimeSpan.FromSeconds(60));

        // 1. Validation accepts 20..4000 mm and all 11 semantic positioning states; rejects 0 mm, > 4000 mm, invalid status
        Assert(ReadingValidation.Validate(new ReadingInput("esp32-b07", null, null, null, null, DistanceMm: 0, PositioningStatus: "no_target")).ContainsKey("distanceMm"),
            "0 mm must be rejected (never convert No-Echo to 0)");
        Assert(ReadingValidation.Validate(new ReadingInput("esp32-b07", null, null, null, null, DistanceMm: 4500, PositioningStatus: "too_far")).ContainsKey("distanceMm"),
            ">4000 mm must be rejected");
        Assert(ReadingValidation.Validate(new ReadingInput("esp32-b07", null, null, null, null, DistanceMm: 300, PositioningStatus: "human_verified")).ContainsKey("positioningStatus"),
            "Unknown positioningStatus must be rejected");

        string[] validStatuses = ["unknown", "no_target", "target_detected", "approaching", "moving_away", "too_close", "in_range", "too_far", "unstable", "sensor_fault", "unavailable"];
        foreach (var st in validStatuses)
        {
            var errs = ReadingValidation.Validate(new ReadingInput("esp32-b07", null, null, null, true, DistanceMm: 2800, PositioningStatus: st));
            Assert(errs.Count == 0, $"Valid positioning status '{st}' and 2800 mm must pass validation");
        }

        // 2. Heartbeat diagnostics store and update idle proximity/positioning cleanly and clear stale distance on no_target/sensor_fault
        var reg = telemetry.RegisterDevice("esp32-b07");
        Assert(reg.Success && reg.DeviceKey is not null, "Device registration must succeed");
        var key = reg.DeviceKey!;

        var hb1 = telemetry.RecordHeartbeat("esp32-b07", key, new DeviceHeartbeatMetadata(
            NodeRole: "sensor", StationId: "station-01", FirmwareVersion: "0.16.0-p27b07-sensor",
            MlxReady: true, MaxReady: true, DistanceReady: true,
            DistanceMm: 620, PositioningStatus: "too_far", ProximityState: "target_detected", DistanceNoEchoCount: 0));
        Assert(hb1 is not null, "Heartbeat 1 must succeed");
        var dev1 = store.Devices().Single(d => d.DeviceId == "esp32-b07");
        Assert(dev1.Diagnostics?.DistanceMm == 620 && dev1.Diagnostics.PositioningStatus == "too_far" && dev1.Diagnostics.ProximityState == "target_detected",
            "Diagnostics must persist idle distance, positioningStatus, and proximityState");

        var hb2 = telemetry.RecordHeartbeat("esp32-b07", key, new DeviceHeartbeatMetadata(
            DistanceReady: true, PositioningStatus: "no_target", ProximityState: "no_target", DistanceNoEchoCount: 5));
        Assert(hb2 is not null, "Heartbeat 2 must succeed");
        var dev2 = store.Devices().Single(d => d.DeviceId == "esp32-b07");
        Assert(dev2.Diagnostics?.DistanceMm is null && dev2.Diagnostics?.PositioningStatus == "no_target" && dev2.Diagnostics.DistanceNoEchoCount == 5,
            "Transition to no_target must clear stale DistanceMm and persist noEchoCount");

        // 3. HC-SR04 fault/no_target never blocks pulse or weight exam completion
        var start = telemetry.StartSession("esp32-b07", "alice", ExamScopeRule.Pulse);
        Assert(start.Status == SessionChange.Success && start.Session is not null, "Pulse session start must succeed");
        var sid = start.Session!.Id;
        Assert(telemetry.IngestReading(new ReadingInput("esp32-b07", null, 74, 98m, false, sid, "b07-p1", PositioningStatus: "sensor_fault"), key).Status == IngestResult.Accepted, "p1");
        Assert(telemetry.IngestReading(new ReadingInput("esp32-b07", null, 75, 98m, false, sid, "b07-p2", PositioningStatus: "no_target"), key).Status == IngestResult.Accepted, "p2");
        var snap = telemetry.GetSessionSnapshot(sid, "alice")!;
        Assert(snap.CompletionStatus == "complete" && snap.StabilityStatus == "confirmed_stable",
            "Pulse exam must complete cleanly regardless of HC-SR04 sensor_fault/no_target");

        Console.WriteLine("[PASS] P27-B07 HC-SR04 validation (20..4000 mm, 11 semantic states), idle heartbeat diagnostics & stale clear, and pulse independence verified");
    }

    private static void TestP27B09ConversationContextAndMemory(string dbPath)
    {
        var store = new SqliteSimulationStore(dbPath);
        var telemetry = new TelemetryUseCases(store, TimeSpan.FromSeconds(60));
        var memory = new ConversationMemoryUseCases(store, TimeSpan.FromSeconds(60));
        var records = new HealthRecordsUseCases(store, TimeSpan.FromSeconds(60));

        // 1. Create a confirmed weight exam for Alice (59.30 kg) with height 170 cm -> BMI 20.5
        records.SaveHealthProfile("alice", new UserHealthProfileUpdateRequest(AgeYears: 25, HeightCm: 170.0m, ShareWithAiConsent: true));
        var reg = telemetry.RegisterDevice("esp32-b09");
        Assert(reg.Success && reg.DeviceKey is not null, "Device registration must succeed");
        var start = telemetry.StartSession("esp32-b09", "alice", ExamScopeRule.Weight);
        Assert(start.Status == SessionChange.Success && start.Session is not null, "Weight session must start");
        var sid = start.Session!.Id;
        Assert(telemetry.IngestReading(new ReadingInput("esp32-b09", null, null, null, null, sid, "b09-w1", 59.30m, true, "ble_scale_if_fff0"), reg.DeviceKey!).Status == IngestResult.Accepted, "Weight must be accepted");
        Assert(telemetry.EndSession(sid, "completed", "alice").Status == SessionChange.Success, "Session must complete");

        // Save Alice's summary with AutoSave enabled
        memory.UpdatePreferences("alice", new UserPreferencesUpdateRequest(AutoSaveVoiceSummaries: true, VoicePrivacyPromptCompleted: true));
        var convId = Guid.NewGuid();
        var saved = memory.TryPersistCheckpoint(
            "alice",
            convId,
            DateTimeOffset.UtcNow.AddMinutes(-10),
            DateTimeOffset.UtcNow.AddMinutes(-9),
            [
                new VoiceConversationTurn("user", "نشتي نقيس الوزن"),
                new VoiceConversationTurn("assistant", "تم تثبيت قياس وزنك بنجاح 59.30 كيلوغرام."),
            ],
            [sid],
            "completed");
        Assert(saved is not null, "Alice summary must persist");

        // 2. Yemeni/Arabic historical weight recall ("كم كان وزني أول؟") retrieves Alice's linked weight exam & BMI!
        var hits = memory.SelectHistoricalContext("alice", "كم كان وزني أول؟");
        Assert(hits.Count == 1, $"Expected 1 historical summary for 'كم كان وزني أول؟', got {hits.Count}");
        Assert(hits[0].LinkedExams.Count == 1, "Historical summary must include linked weight exam");
        Assert(hits[0].LinkedExams[0].WeightKg?.Value == 59.30m, "Linked historical exam must preserve confirmed 59.30 kg");
        Assert(hits[0].LinkedExams[0].Bmi?.Value is > 20.0m and < 21.0m, "Linked historical exam must compute BMI from stored height");
        Assert(hits[0].LinkedExams[0].IsLiveCurrent == false, "Historical linked exam must NEVER be marked live");

        // 3. Cross-user isolation: Bob asking the exact same query MUST receive 0 summaries!
        var bobHits = memory.SelectHistoricalContext("bob", "كم كان وزني أول؟");
        Assert(bobHits.Count == 0, "Cross-user isolation failed: Bob must never receive Alice's weight history");

        // 4. Non-historical ordinary symptom turn must NOT dump irrelevant summaries
        var unrelated = memory.SelectHistoricalContext("alice", "عندي صداع خفيف الآن");
        Assert(unrelated.Count == 0, "Fresh unrelated symptom turn must not pull historical weight summary");

        // 5. Privacy opt-out respected strictly
        memory.UpdatePreferences("bob", new UserPreferencesUpdateRequest(AutoSaveVoiceSummaries: false));
        var optOut = memory.TryPersistCheckpoint(
            "bob", Guid.NewGuid(), DateTimeOffset.UtcNow.AddMinutes(-2), DateTimeOffset.UtcNow,
            [new VoiceConversationTurn("user", "أشتي أفحص"), new VoiceConversationTurn("assistant", "حسنًا")],
            [], "completed");
        Assert(optOut is null, "Opt-out user must persist zero conversation summaries");

        Console.WriteLine("[PASS] P27-B09 Yemeni/Arabic historical weight recall, BMI linking, cross-user isolation, relevance gating, and privacy opt-out verified");
    }

    private static void TestP27B10NaturalArabicSpeechAndProgressiveSegments()
    {
        // 1. Time (HH:MM) & meter height formatting without breaking P18-R01 decimal/unit parity
        var formatted = SpeechTextFormatter.FormatForSpeech(
            "موعد الفحص الساعة 08:30، والطول 1.70 m، والحرارة 33.5 °C، والنبض 68 bpm، والأكسجين 96%، والوزن 59.30 kg.",
            "ar");
        Assert(formatted.Contains("8 و30 دقيقة", StringComparison.Ordinal), $"Expected natural time in '{formatted}'");
        Assert(formatted.Contains("1 فاصلة 70 متر", StringComparison.Ordinal), $"Expected meters in '{formatted}'");
        Assert(formatted.Contains("33 فاصلة 5 درجة مئوية", StringComparison.Ordinal), $"Expected temp in '{formatted}'");
        Assert(formatted.Contains("68 نبضة في الدقيقة", StringComparison.Ordinal), $"Expected bpm in '{formatted}'");
        Assert(formatted.Contains("96 بالمئة", StringComparison.Ordinal), $"Expected pct in '{formatted}'");
        Assert(formatted.Contains("59 فاصلة 30 كيلوغرام", StringComparison.Ordinal), $"Expected kg in '{formatted}'");

        // 2. Progressive segmenter splits multi-sentence exam summaries safely without breaking number-unit pairs or decimals
        var segs = SpeechTextFormatter.SplitProgressiveSegments(formatted, firstMaxChars: 85, maxSegmentChars: 135);
        Assert(segs.Count >= 2, $"Expected >=2 progressive segments for long exam summary, got {segs.Count}");
        Assert(segs[0].Length <= 90, $"Segment 0 must stay compact for low TTFA, got {segs[0].Length}");
        foreach (var seg in segs)
        {
            Assert(!seg.TrimEnd().EndsWith("فاصلة", StringComparison.Ordinal), $"Segment must never end on 'فاصلة': '{seg}'");
            Assert(!char.IsDigit(seg.TrimEnd()[^1]), $"Segment must never split number from its unit: '{seg}'");
        }
        var joined = string.Join(" ", segs);
        Assert(joined.Contains("59 فاصلة 30 كيلوغرام", StringComparison.Ordinal), "No trailing measurement may be lost across segments");

        Console.WriteLine("[PASS] P27-B10 Arabic time/meter formatting and progressive segment integrity verified");
    }

    private static void TestP28AuthoritativeExamRecallWithoutLinkedSummary(string dbPath)
    {
        var store = new SqliteSimulationStore(dbPath);
        var telemetry = new TelemetryUseCases(store, TimeSpan.FromSeconds(60));
        var memory = new ConversationMemoryUseCases(store, TimeSpan.FromSeconds(60));

        var reg = telemetry.RegisterDevice("esp32-p28");
        Assert(reg.Success && reg.DeviceKey is not null, "Device registration must succeed");

        // 1. Alice has an OLD voice summary from an earlier exam without weight
        memory.UpdatePreferences("alice", new UserPreferencesUpdateRequest(AutoSaveVoiceSummaries: true, VoicePrivacyPromptCompleted: true));
        var oldSess = telemetry.StartSession("esp32-p28", "alice", ExamScopeRule.Temperature);
        Assert(oldSess.Status == SessionChange.Success && oldSess.Session is not null, "Old temp session must start");
        var oldSid = oldSess.Session!.Id;
        Assert(telemetry.IngestReading(new ReadingInput("esp32-p28", 35.1m, null, null, true, oldSid, "p28-t-old"), reg.DeviceKey!).Status == IngestResult.Accepted, "Old temp accepted");
        Assert(telemetry.EndSession(oldSid, "completed", "alice").Status == SessionChange.Success, "Old temp completed");
        memory.TryPersistCheckpoint(
            "alice", Guid.NewGuid(), DateTimeOffset.UtcNow.AddHours(-2), DateTimeOffset.UtcNow.AddHours(-1.9),
            [new VoiceConversationTurn("user", "أشتي أقيس حرارتي"), new VoiceConversationTurn("assistant", "تم تسجيل حرارة السطح.")],
            [oldSid], "completed");

        // 2. Alice completes a NEW UI-started 4/4 full exam (59.55 kg) WITHOUT any linked voice summary!
        var newSess = telemetry.StartSession("esp32-p28", "alice", ExamScopeRule.Full);
        Assert(newSess.Status == SessionChange.Success && newSess.Session is not null, "New full session must start");
        var newSid = newSess.Session!.Id;
        Assert(telemetry.IngestReading(new ReadingInput("esp32-p28", 32.6m, 66, 94m, true, newSid, "p28-f1", 59.55m, true, "ble_scale_if_fff0"), reg.DeviceKey!).Status == IngestResult.Accepted, "4/4 reading accepted");
        Assert(telemetry.EndSession(newSid, "completed", "alice").Status == SessionChange.Success, "New full session completed");

        // 3. Alice asks about her last recorded weight WITHOUT passing sessionId -> MUST resolve authoritative 59.55 kg exam!
        var hits = memory.SelectHistoricalContext("alice", "كم كان وزني في آخر فحص مسجل؟");
        Assert(hits.Count >= 1 && hits[0].LinkedExams.Count == 1, $"Expected authoritative latest exam snippet first, got count={hits.Count}");
        Assert(hits[0].LinkedExams[0].SessionId == newSid && hits[0].LinkedExams[0].WeightKg?.Value == 59.55m,
            $"Expected authoritative 59.55 kg exam ({newSid}), got {hits[0].LinkedExams[0].SessionId} weight={hits[0].LinkedExams[0].WeightKg?.Value}");
        Assert(hits[0].LinkedExams[0].IsLiveCurrent == false, "Historical exam recall must never be marked live");

        // 4. Cross-user isolation: Bob asking the exact same query MUST receive 0 snippets!
        var bobHits = memory.SelectHistoricalContext("bob", "كم كان وزني في آخر فحص مسجل؟");
        Assert(bobHits.Count == 0, $"Cross-user leak! Bob received {bobHits.Count} snippets for Alice's exam");

        // 5. Unrelated wellness question must NOT inject historical exam records!
        var unrelated = memory.SelectHistoricalContext("alice", "ما نصيحتك لشرب الماء في الجو الحار؟");
        Assert(unrelated.Count == 0, "Unrelated non-history question must receive 0 historical snippets");

        Console.WriteLine("[PASS] P28 authoritative unlinked exam recall (59.55 kg), cross-user isolation, and relevance gating verified");
    }
}
