using System.Text.RegularExpressions;
using MediCareAI.Domain;

namespace MediCareAI.Application;

/// <summary>
/// Manages informed-consent user preferences and structured, non-verbatim voice conversation
/// summaries. Never persists raw audio or full transcripts, never fabricates symptoms or
/// diagnoses, enforces strict per-user isolation, and resolves linked exam snapshots live
/// from authoritative exam records.
/// </summary>
public sealed class ConversationMemoryUseCases(ISimulationStore store, TimeSpan staleThreshold)
{
    private const int MaxSymptoms = 6;
    private const int MaxFollowUps = 4;
    private const int MaxHistoricalSnippets = 2;

    private static readonly (string Key, string LabelAr, string[] Triggers)[] SymptomCatalog =
    [
        ("fever", "ارتفاع الحرارة أو الحمى", ["حمي", "سخونه", "سخانه", "حراره مرتفعه", "حروره", "برده", "قشعريره", "حرارتي مرتفعه", "فيني سخونه", "fever", "chills"]),
        ("headache", "صداع", ["صداع", "مصدع", "راسي يوجعني", "راسي يؤلمني", "راسي يعورني", "راسي ثقيل", "الم في الراس", "وجع في الراس", "headache"]),
        ("dizziness", "دوخة أو دوار", ["دوخه", "دوار", "دايخ", "دائخ", "مدوخ", "راسي يدور", "dizzy", "dizziness"]),
        ("cough", "سعال أو كحة", ["سعال", "كحه", "بلغم", "اكح", "cough"]),
        ("sore_throat", "ألم الحلق", ["الم الحلق", "الم في الحلق", "حلقي يوجعني", "حلقي يؤلمني", "حلقي يحرقني", "حلقي يعورني", "التهاب الحلق", "احتقان الحلق", "لوز", "sore throat"]),
        ("fatigue", "إرهاق أو تعب عام", ["تعب", "تعبان", "ارهاق", "خمول", "هزل", "هلكان", "فيني تعب", "مالي حيل", "ما لي حيل", "جسمي مكسر", "fatigue", "tired"]),
        ("nausea", "غثيان أو اضطراب معدة", ["غثيان", "لوعه", "استفراغ", "تقيؤ", "معدتي توجعني", "معدتي تؤلمني", "بطني تمغصني", "بطني توجعني", "بطني يوجعني", "بطني يعورني", "الم المعده", "الم البطن", "مغص", "تمغصني", "nausea", "stomach pain"]),
        ("palpitations", "شعور بخفقان أو تسارع نبض", ["خفقان", "نبضي سريع", "دقات قلبي", "تسارع النبض", "قلبي يدق بسرعه", "palpitation"]),
        ("sleep", "صعوبة في النوم أو أرق", ["ارق", "صعوبه في النوم", "صعوبه النوم", "قله النوم", "ما انام", "ما انامش", "لا استطيع النوم", "سهر", "insomnia"]),
        ("pain", "ألم موضعي", ["الم", "وجع", "يؤلمني", "يوجعني", "يعورني", "حرقه", "pain", "ache"]),
        ("congestion", "احتقان أو زكام", ["زكام", "زكمه", "رشح", "احتقان", "انفي مسدود", "خشمي مسدود", "congestion"]),
    ];

    private static readonly (string TopicAr, string[] Triggers)[] TopicCatalog =
    [
        ("متابعة قياسات الفحص التجريبي", ["فحص", "قياس", "قياسات", "نتائج", "نتيجه", "نبض", "اكسجين", "حراره السطح", "وزن", "وزني", "الوزن", "ميزان", "الميزان", "كتله الجسم", "شليت قياس", "exam", "pulse", "spo2", "weight", "bmi", "scale"]),
        ("توعية حول الأعراض التنفسية والحلق", ["سعال", "كحه", "حلق", "زكام", "زكمه", "رشح", "احتقان", "تنفس", "لوز", "cough", "cold"]),
        ("توعية حول الحرارة والصداع والإرهاق", ["صداع", "مصدع", "حمي", "سخونه", "سخانه", "حروره", "تعب", "ارهاق", "مالي حيل", "دوخه", "دوار", "دايخ", "headache", "fever", "fatigue"]),
        ("توعية حول النوم والتوتر ونمط الحياة", ["نوم", "ارق", "توتر", "قلق", "ماء", "سوائل", "تغذيه", "رياضه", "sleep", "stress"]),
        ("توعية حول الهضم والمعدة", ["معده", "بطن", "مغص", "تمغصني", "غثيان", "لوعه", "هضم", "استفراغ", "stomach", "nausea"]),
        ("إرشاد طوارئ وسلامة", ["الم صدر", "صدري يوجعني", "ضيق تنفس", "اغماء", "نزيف", "emergency", "chest pain"]),
    ];

    private static readonly string[] HistoryReferenceTriggers =
    [
        "السابق", "السابقه", "المره الماضيه", "امس", "البارح", "البارحه", "تحدثنا", "حكينا", "قلنا", "ملخص",
        "سجلي", "تاريخي", "المحادثه السابقه", "قبل ذلك", "من قبل", "قبل كذا", "اول", "كم كان",
        "متابعه", "تذكر", "تتذكر", "الماضي", "الماضيه",
        "اخر محادثه", "اخر فحص", "اخر وزن", "اخر مره", "فحصي السابق", "وزني السابق", "الوزن السابق",
        "مقارنه", "مقارنه بالفحص", "هل تحسن", "هل ارتفع", "هل نزل", "هل تغير",
        "previous", "last time", "earlier", "history", "summary", "follow up", "remember", "yesterday", "compared"
    ];

    private static readonly string[] GenericRecallOnlyPhrases =
    [
        "عن ماذا تحدثنا", "عن ايش تكلمنا", "ايش تكلمنا", "ايش قلنا", "ايش حكينا", "ماذا قلنا",
        "ملخص اخر محادثه", "اخر محادثه", "اخر ملخص", "المحادثه السابقه", "المحادثه الماضيه",
        "سجلي السابق", "تاريخ محادثاتي", "what did we talk about", "last conversation",
        "previous summary", "latest summary"
    ];

    private static readonly HashSet<string> StopWords = new(StringComparer.Ordinal)
    {
        // Unstemmed AND stemmed generic question, conjunction, time, and conversation-recall words
        // so generic recall queries ("آخر محادثة", "ملخص آخر محادثة", "عن ماذا تحدثنا المرة الماضية؟",
        // "إيش قلنا؟") cleanly enter the latest-summary fallback while specific topic words remain gated.
        "ماذا", "كيف", "متي", "هل", "اين", "لماذا", "ليش", "ايش", "وش", "شو", "علي", "في", "من", "الي",
        "عن", "مع", "هذا", "هذه", "تلك", "ذلك", "التي", "الذي", "اللي", "كانت", "كان", "يكون", "تكون",
        "السابق", "السابقه", "سابق", "سابقه", "المره", "مره", "مر", "الماضيه", "الماضي", "ماضيه", "ماضي",
        "امس", "البارح", "البارحه", "بارح", "بارحه", "اخر", "اخير", "اخيره", "قبل",
        "تحدثنا", "تحدث", "تكلمنا", "تكلم", "حكينا", "حكي", "قلنا", "قول", "ناقشنا", "تذكر", "تتذكر",
        "ملخص", "محادثه", "محادثات", "محادث", "المحادثه", "المحادثات", "سجل", "سجلي", "تاريخ", "تاريخي",
        "حديث", "حوار", "موضوع", "مواضيع",
        "the", "and", "for", "with", "that", "this", "what", "when", "where", "from", "about",
        "last", "latest", "previous", "earlier", "yesterday", "conversation", "summary", "history",
        "talk", "talked", "said", "remember", "recall"
    };

    public UserPreferencesRecord GetPreferences(string username)
    {
        var normalized = NormalizeUsername(username);
        return store.GetUserPreferences(normalized);
    }

    public UserPreferencesRecord UpdatePreferences(string username, UserPreferencesUpdateRequest input)
    {
        var normalized = NormalizeUsername(username);
        var current = store.GetUserPreferences(normalized);
        var preferredTz = current.PreferredTimeZoneId;
        if (input.PreferredTimeZoneId is not null)
        {
            if (string.IsNullOrWhiteSpace(input.PreferredTimeZoneId))
                preferredTz = null;
            else if (ReminderScheduleRule.TryResolveTimeZone(input.PreferredTimeZoneId, out _, out var canonical))
                preferredTz = canonical;
        }
        var updated = new UserPreferencesRecord(
            normalized,
            input.AutoSaveVoiceSummaries ?? current.AutoSaveVoiceSummaries,
            input.ExternalAiConsentDefault ?? current.ExternalAiConsentDefault,
            input.VoicePrivacyPromptCompleted ?? current.VoicePrivacyPromptCompleted,
            DateTimeOffset.UtcNow,
            input.ProactiveRemindersEnabled ?? current.ProactiveRemindersEnabled,
            input.BrowserNotificationsEnabled ?? current.BrowserNotificationsEnabled,
            input.SensitiveNotificationPreview ?? current.SensitiveNotificationPreview,
            input.ShareRemindersWithAiConsent ?? current.ShareRemindersWithAiConsent,
            preferredTz);
        return store.SaveUserPreferences(updated);
    }

    public VoiceConversationSummary? TryPersistCheckpoint(
        string ownerUsername,
        Guid conversationId,
        DateTimeOffset startedAtUtc,
        DateTimeOffset? endedAtUtc,
        IReadOnlyList<VoiceConversationTurn> transientTurns,
        IReadOnlyCollection<Guid> linkedExamIds,
        string status)
    {
        var normalizedUser = NormalizeUsername(ownerUsername);
        var prefs = store.GetUserPreferences(normalizedUser);
        if (!prefs.AutoSaveVoiceSummaries)
            return null;

        var validTurns = transientTurns
            .Where(t => !string.IsNullOrWhiteSpace(t.Content) && t.Role is "user" or "assistant")
            .ToList();
        var userTurns = validTurns.Where(t => t.Role == "user").ToList();
        if (userTurns.Count == 0 && linkedExamIds.Count == 0)
            return null;

        var now = DateTimeOffset.UtcNow;
        var effectiveEnd = endedAtUtc ?? (status == "in_progress" ? null : now);
        var durationSeconds = Math.Max(0, (int)Math.Round(((effectiveEnd ?? now) - startedAtUtc).TotalSeconds));
        var normalizedStatus = status is "completed" or "incomplete" or "in_progress" ? status : "completed";

        var combinedUserText = string.Join(" ", userTurns.Select(t => t.Content!.Trim()));
        var assistantTurns = validTurns.Where(t => t.Role == "assistant").ToList();
        var topic = DetectTopic(combinedUserText, linkedExamIds.Count > 0);
        var title = BuildConciseTitle(topic, userTurns.FirstOrDefault()?.Content);
        var symptoms = ExtractReportedSymptoms(userTurns);
        var validExamIds = linkedExamIds
            .Where(id =>
            {
                if (id == Guid.Empty) return false;
                var details = store.SessionDetails(id);
                return details is not null &&
                       OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, normalizedUser, allowLegacyUnowned: false);
            })
            .Distinct()
            .Take(5)
            .ToArray();
        var guidance = BuildGuidanceSummary(assistantTurns);
        var followUps = ExtractFollowUpRecommendations(assistantTurns, symptoms.Count > 0, validExamIds.Length > 0);
        var conciseSummary = BuildConciseOverview(topic, userTurns.Count, symptoms, validExamIds.Length, normalizedStatus);

        var summary = new VoiceConversationSummary(
            conversationId,
            normalizedUser,
            startedAtUtc,
            effectiveEnd,
            durationSeconds,
            userTurns.Count,
            title,
            topic,
            conciseSummary,
            symptoms,
            validExamIds,
            guidance,
            followUps,
            normalizedStatus,
            now);

        return store.UpsertConversationSummary(summary);
    }

    public IReadOnlyList<VoiceConversationSummary> ListSummaries(string ownerUsername, string? query = null, int limit = 50)
    {
        var normalizedUser = NormalizeUsername(ownerUsername);
        var bounded = Math.Clamp(limit, 1, 100);
        return store.ListConversationSummaries(normalizedUser, query?.Trim(), bounded);
    }

    public VoiceConversationSummaryDetail? GetSummaryDetail(string ownerUsername, Guid id)
    {
        var normalizedUser = NormalizeUsername(ownerUsername);
        var summary = store.GetConversationSummary(normalizedUser, id);
        if (summary is null) return null;
        return new VoiceConversationSummaryDetail(summary, ResolveLinkedExams(normalizedUser, summary.LinkedExamIds));
    }

    public bool DeleteSummary(string ownerUsername, Guid id)
    {
        var normalizedUser = NormalizeUsername(ownerUsername);
        return store.DeleteConversationSummary(normalizedUser, id);
    }

    /// <summary>
    /// Selectively retrieves at most 2 relevant user-owned conversation summaries for context
    /// injection without dumping entire history into every LLM request. Linked exam snapshots
    /// are always marked historical (IsLiveCurrent = false) to prevent stale-as-live confusion.
    /// </summary>
    public IReadOnlyList<HistoricalSummarySnippet> SelectHistoricalContext(
        string ownerUsername,
        string userMessage,
        Guid? continueSummaryId = null)
    {
        var normalizedUser = NormalizeUsername(ownerUsername);
        var selected = new List<VoiceConversationSummary>();
        var normalizedQuery = string.IsNullOrWhiteSpace(userMessage)
            ? string.Empty
            : AssistantPolicy.NormalizeArabic(userMessage);
        var asksExamHistory = false;

        if (continueSummaryId.HasValue)
        {
            var explicitSummary = store.GetConversationSummary(normalizedUser, continueSummaryId.Value);
            if (explicitSummary is not null)
                selected.Add(explicitSummary);
        }

        if (selected.Count == 0 && ShouldConsultHistory(userMessage))
        {
            var recent = store.ListConversationSummaries(normalizedUser, null, 20);
            var queryConcepts = ExtractConceptKeys(normalizedQuery);
            var queryTokens = ExtractContentTokens(normalizedQuery);
            asksExamHistory = queryConcepts.Contains("exam");

            var scored = recent
                .Select(s => (Summary: s, Score: ScoreRelevance(s, normalizedQuery, queryConcepts, queryTokens, asksExamHistory)))
                .OrderByDescending(x => x.Score)
                .ThenByDescending(x => x.Summary.UpdatedAtUtc)
                .ToList();

            // Strict relevance gating (P24 Track B):
            // Never retrieve irrelevant summaries merely because they are recent!
            if (queryConcepts.Count > 0 || queryTokens.Count > 0)
            {
                selected.AddRange(scored
                    .Where(x => x.Score >= 3)
                    .Take(MaxHistoricalSnippets)
                    .Select(x => x.Summary));
            }
            else if (IsGenericRecallQuery(normalizedQuery) && scored.Count > 0)
            {
                // Purely generic recall ("عن ماذا تحدثنا المرة الماضية؟"): return at most 1 latest summary.
                selected.Add(scored[0].Summary);
            }
        }

        var checkIns = selected.Count > 0
            ? store.ListFollowUpCheckIns(normalizedUser, 20)
            : [];
        var latestCheckInByKey = new Dictionary<string, SymptomFollowUpCheckIn>(StringComparer.OrdinalIgnoreCase);
        foreach (var ci in checkIns.OrderByDescending(c => c.RecordedAtUtc))
        {
            if (!latestCheckInByKey.ContainsKey(ci.SymptomKey))
                latestCheckInByKey[ci.SymptomKey] = ci;
        }

        var snippets = selected
            .Take(MaxHistoricalSnippets)
            .Select(s =>
            {
                var summaryAnchor = s.EndedAtUtc ?? s.StartedAtUtc;
                var updatedFollowUps = s.FollowUpRecommendations.ToList();
                var summaryText = s.ConciseSummary;
                foreach (var symptom in s.ReportedSymptoms)
                {
                    var key = AssistantPolicy.NormalizeArabic(symptom);
                    if (key.Length > 64) key = key[..64];
                    if (latestCheckInByKey.TryGetValue(key, out var ci) && ci.RecordedAtUtc >= summaryAnchor)
                    {
                        var statusAr = ci.Status switch
                        {
                            "improved" => "تحسّن",
                            "persisted" => "ما زال مستمرًا",
                            "changed" => "تغيّر",
                            "worsened" => "ازداد",
                            _ => ci.Status
                        };
                        var updateLine = $"تحديث متابعة أحدث ({ci.RecordedAtUtc:yyyy-MM-dd HH:mm} UTC): أفاد المستخدم أن «{ci.SymptomLabelAr}» {statusAr}" +
                            (string.IsNullOrWhiteSpace(ci.Note) ? "." : $" ({ci.Note}).");
                        updatedFollowUps.Insert(0, updateLine);
                        summaryText = $"{summaryText} {updateLine}";
                    }
                }
                return new HistoricalSummarySnippet(
                    s.Id,
                    s.StartedAtUtc,
                    s.Title,
                    s.Topic,
                    summaryText,
                    s.ReportedSymptoms,
                    s.GuidanceProvided,
                    updatedFollowUps,
                    ResolveLinkedExams(normalizedUser, s.LinkedExamIds, forceHistorical: true));
            })
            .ToList();

        // P28 P1 Fix: When the user explicitly asks about their past exam/weight/vitals,
        // consult their own authoritative completed health records (strictly owner-isolated,
        // never legacy unowned) so UI-initiated exams without a linked voice summary are never missed.
        if (asksExamHistory)
        {
            var authoritativeSnippet = TryBuildAuthoritativeExamSnippet(normalizedUser, normalizedQuery, snippets);
            if (authoritativeSnippet is not null)
            {
                snippets.Insert(0, authoritativeSnippet);
                if (snippets.Count > MaxHistoricalSnippets)
                    snippets.RemoveRange(MaxHistoricalSnippets, snippets.Count - MaxHistoricalSnippets);
            }
        }

        return snippets;
    }

    private HistoricalSummarySnippet? TryBuildAuthoritativeExamSnippet(
        string normalizedUser,
        string normalizedQuery,
        IReadOnlyList<HistoricalSummarySnippet> existingSnippets)
    {
        var alreadyIncludedIds = existingSnippets
            .SelectMany(s => s.LinkedExams)
            .Select(e => e.SessionId)
            .ToHashSet();

        var ownedCompleted = store.Sessions(deviceId: null, ownerUsername: normalizedUser, includeUnownedLegacy: false, limit: 15)
            .Where(s => string.Equals(s.Status, "completed", StringComparison.OrdinalIgnoreCase) && s.EndedAtUtc.HasValue)
            .OrderByDescending(s => s.EndedAtUtc!.Value)
            .ThenByDescending(s => s.StartedAtUtc)
            .ToArray();
        if (ownedCompleted.Length == 0) return null;

        var asksWeight = normalizedQuery.Contains("وزن", StringComparison.Ordinal) ||
                         normalizedQuery.Contains("ميزان", StringComparison.Ordinal) ||
                         normalizedQuery.Contains("كتله الجسم", StringComparison.Ordinal) ||
                         normalizedQuery.Contains("weight", StringComparison.Ordinal) ||
                         normalizedQuery.Contains("bmi", StringComparison.Ordinal);
        var asksTemp = normalizedQuery.Contains("حرار", StringComparison.Ordinal) ||
                       normalizedQuery.Contains("سخون", StringComparison.Ordinal) ||
                       normalizedQuery.Contains("temperature", StringComparison.Ordinal);
        var asksPulse = normalizedQuery.Contains("نبض", StringComparison.Ordinal) ||
                        normalizedQuery.Contains("قلب", StringComparison.Ordinal) ||
                        normalizedQuery.Contains("اكسجين", StringComparison.Ordinal) ||
                        normalizedQuery.Contains("pulse", StringComparison.Ordinal) ||
                        normalizedQuery.Contains("spo2", StringComparison.Ordinal);

        var nowUtc = DateTimeOffset.UtcNow;
        var profileHeightCm = store.GetHealthProfile(normalizedUser)?.HeightCm;
        ExamResultSnapshot? latestAnyConfirmed = null;
        ExamResultSnapshot? bestMetricMatch = null;

        foreach (var session in ownedCompleted)
        {
            var details = store.SessionDetails(session.Id);
            if (details is null || !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, normalizedUser, allowLegacyUnowned: false))
                continue;
            var snap = ExamResultSnapshotEvaluator.Build(details, nowUtc, staleThreshold, profileHeightCm);
            if (!snap.HasConfirmedStableMeasurement)
                continue;
            var histSnap = snap with { IsLiveCurrent = false };
            latestAnyConfirmed ??= histSnap;

            var matchesRequested =
                (asksWeight && histSnap.WeightKg is not null) ||
                (asksTemp && histSnap.SurfaceTemperatureC is not null) ||
                (asksPulse && (histSnap.HeartRateBpm is not null || histSnap.Spo2Percent is not null));
            if (matchesRequested)
            {
                bestMetricMatch = histSnap;
                break;
            }
        }

        var chosen = bestMetricMatch ?? latestAnyConfirmed;
        if (chosen is null || alreadyIncludedIds.Contains(chosen.SessionId))
            return null;

        var anchor = chosen.EndedAtUtc ?? chosen.StartedAtUtc;
        return new HistoricalSummarySnippet(
            chosen.SessionId,
            anchor,
            "آخر فحص مؤكد في السجل الصحي",
            "متابعة قياسات الفحص التجريبي",
            $"أحدث فحص تجريبي مؤكد مسجل في السجل الصحي الشخصي بتاريخ {anchor:yyyy-MM-dd HH:mm} UTC.",
            [],
            "قياسات تجريبية تاريخية محفوظة في السجل الصحي الشخصي للمتابعة الأولية فقط.",
            [],
            [chosen]);
    }

    private IReadOnlyList<ExamResultSnapshot> ResolveLinkedExams(string ownerUsername, IReadOnlyList<Guid> examIds, bool forceHistorical = false)
    {
        if (examIds.Count == 0) return [];
        var nowUtc = DateTimeOffset.UtcNow;
        var profileHeightCm = store.GetHealthProfile(ownerUsername)?.HeightCm;
        var list = new List<ExamResultSnapshot>();
        foreach (var id in examIds)
        {
            var details = store.SessionDetails(id);
            if (details is null || !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, ownerUsername, allowLegacyUnowned: false))
                continue;
            var snap = ExamResultSnapshotEvaluator.Build(details, nowUtc, staleThreshold, profileHeightCm);
            list.Add(forceHistorical ? snap with { IsLiveCurrent = false } : snap);
        }
        return list;
    }

    private static bool ShouldConsultHistory(string message)
    {
        if (string.IsNullOrWhiteSpace(message)) return false;
        var norm = AssistantPolicy.NormalizeArabic(message);
        return HistoryReferenceTriggers.Any(t => norm.Contains(t, StringComparison.Ordinal));
    }

    private static bool IsGenericRecallQuery(string normalizedQuery) =>
        GenericRecallOnlyPhrases.Any(p => normalizedQuery.Contains(p, StringComparison.Ordinal));

    private static HashSet<string> ExtractConceptKeys(string normalizedText)
    {
        var keys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (key, _, triggers) in SymptomCatalog)
        {
            if (triggers.Any(t => normalizedText.Contains(t, StringComparison.Ordinal)))
                keys.Add($"sym:{key}");
        }
        if (normalizedText.Contains("حراره", StringComparison.Ordinal) ||
            normalizedText.Contains("سخونه", StringComparison.Ordinal) ||
            normalizedText.Contains("حمي", StringComparison.Ordinal) ||
            normalizedText.Contains("temperature", StringComparison.Ordinal))
        {
            keys.Add("sym:fever");
        }
        foreach (var (topicAr, triggers) in TopicCatalog)
        {
            if (triggers.Any(t => normalizedText.Contains(t, StringComparison.Ordinal)))
            {
                if (topicAr.Contains("قياسات", StringComparison.Ordinal))
                    keys.Add("exam");
                else
                    keys.Add($"topic:{topicAr}");
            }
        }
        return keys;
    }

    private static HashSet<string> ExtractContentTokens(string normalizedText)
    {
        var tokens = new HashSet<string>(StringComparer.Ordinal);
        foreach (var raw in normalizedText.Split([' ', '،', ',', '.', '؟', '?', '!', ':', ';', '-', '—', '(', ')'], StringSplitOptions.RemoveEmptyEntries))
        {
            if (StopWords.Contains(raw)) continue;
            var stem = NormalizeArabicTokenStem(raw);
            if (stem.Length >= 3 && !StopWords.Contains(stem))
                tokens.Add(stem);
        }
        return tokens;
    }

    private static string NormalizeArabicTokenStem(string token)
    {
        var t = token.Trim();
        if (t.Length > 4 && (t.StartsWith("وال", StringComparison.Ordinal) || t.StartsWith("بال", StringComparison.Ordinal) || t.StartsWith("فال", StringComparison.Ordinal) || t.StartsWith("لل", StringComparison.Ordinal)))
            t = t.StartsWith("لل", StringComparison.Ordinal) ? t[2..] : t[3..];
        else if (t.Length > 3 && t.StartsWith("ال", StringComparison.Ordinal))
            t = t[2..];
        else if (t.Length > 4 && t[0] is 'و' or 'ف' or 'ب' or 'ل')
            t = t[1..];

        if (t.Length > 4 && (t.EndsWith("تي", StringComparison.Ordinal) || t.EndsWith("ها", StringComparison.Ordinal) || t.EndsWith("هم", StringComparison.Ordinal) || t.EndsWith("كم", StringComparison.Ordinal) || t.EndsWith("ات", StringComparison.Ordinal)))
            t = t[..^2];
        else if (t.Length > 3 && t[^1] is 'ي' or 'ه' or 'ك')
            t = t[..^1];
        return t;
    }

    private static int ScoreRelevance(
        VoiceConversationSummary summary,
        string normalizedQuery,
        HashSet<string> queryConcepts,
        HashSet<string> queryTokens,
        bool asksExamHistory)
    {
        int score = 0;
        var summaryBlob = AssistantPolicy.NormalizeArabic(
            $"{summary.Title} {summary.Topic} {summary.ConciseSummary} {string.Join(' ', summary.ReportedSymptoms)}");
        var summaryConcepts = ExtractConceptKeys(summaryBlob);
        var summaryTokens = ExtractContentTokens(summaryBlob);

        foreach (var concept in queryConcepts)
        {
            if (summaryConcepts.Contains(concept))
                score += concept.StartsWith("sym:", StringComparison.Ordinal) ? 5 : 3;
        }

        if (asksExamHistory && summary.LinkedExamIds.Count > 0)
            score += 4;

        foreach (var sym in summary.ReportedSymptoms)
        {
            var symNorm = AssistantPolicy.NormalizeArabic(sym);
            if (symNorm.Length >= 3 && normalizedQuery.Contains(symNorm, StringComparison.Ordinal))
                score += 4;
        }

        int tokenOverlap = 0;
        foreach (var tok in queryTokens)
        {
            if (summaryTokens.Contains(tok))
                tokenOverlap++;
        }
        score += Math.Min(6, tokenOverlap * 2);

        return score;
    }

    private static string DetectTopic(string combinedUserText, bool hasExam)
    {
        var norm = AssistantPolicy.NormalizeArabic(combinedUserText);
        foreach (var (topicAr, triggers) in TopicCatalog)
        {
            if (triggers.Any(t => norm.Contains(t, StringComparison.Ordinal)))
                return topicAr;
        }
        return hasExam ? "متابعة قياسات الفحص التجريبي" : "محادثة توعوية صحية عامة";
    }

    private static string BuildConciseTitle(string topic, string? firstUserTurn)
    {
        if (string.IsNullOrWhiteSpace(firstUserTurn))
            return topic;
        var cleaned = Regex.Replace(firstUserTurn.Trim(), @"\s+", " ");
        cleaned = cleaned.Trim('؟', '?', '.', '!', '،', ',');
        if (cleaned.Length <= 42 && cleaned.Length >= 6)
            return $"{topic} — {cleaned}";
        return topic;
    }

    private static readonly Regex ClauseSplitter = new(
        @"(?:[.!؟?،,;]+|(?:^|\s)(?:لكن|ولكن|بس|غير\s+ان|إلا\s+أن|الا\s+ان|however|but)(?=\s|$))",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex ClauseNegationPrefix = new(
        @"(?:^|\s)(?:و|ف)?(?:ما\s+(?:عندي|فيني|احس|اشعر|في|يوجد|فيش|عنديش|حاسس|معي|بقاش|عاد|صار)|لا\s+(?:عندي|يوجد|اشعر|احس|اعاني)|ليس\s+(?:لدي|عندي|هناك)|لست\s+(?:مصدع|دايخ|تعبان|اشعر)|مش\s+(?:عندي|حاسس|مصدع|دايخ|تعبان)|مو\s+(?:عندي|حاسس|مصدع|دايخ|تعبان)|مفيش|مافيش|مافي|ماعندي|ماعنديش|راحت|راح|اختفي|اختفت|زالت|زال|تحسنت|انتهي|انتهت|بدون|بلا|ولا|no\s+(?:longer\s+)?(?:have\s+)?|don't\s+have|do\s+not\s+have|not\s+feeling|without|gone)(?=\s|$)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex GeneralQuestionPrefix = new(
        @"^(?:و|ف)?(?:هل|ايش|وش|شو|ما\s+(?:هو|هي|اسباب|سبب|اعراض)|كم\s+|ليش|لماذا|كيف|what\s+(?:is|are|causes)|why\s+does|how\s+(?:many|much|does)|can\s+a?)\s+",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex SelfAssertionHint = new(
        @"(?:^|\s)(?:عندي|لدي|فيني|اشعر|احس|اعاني|راسي|بطني|معدتي|حلقي|نبضي|مصدع|دايخ|دائخ|تعبان|هلكان|مالي\s+حيل|i\s+have|i\s+feel|my\s+head|my\s+stomach)(?=\s|$)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    /// <summary>
    /// Extracts user-reported symptoms chronologically across turns while respecting
    /// Arabic/Yemeni negations and allowing later user corrections to remove previously
    /// reported symptoms (outdated info never overrides newer user corrections).
    /// </summary>
    internal static IReadOnlyList<string> ExtractReportedSymptoms(IReadOnlyList<VoiceConversationTurn> userTurns)
    {
        var active = new List<string>();
        foreach (var turn in userTurns)
        {
            var raw = turn.Content ?? "";
            if (string.IsNullOrWhiteSpace(raw)) continue;
            var endsWithQuestion = raw.TrimEnd().EndsWith('؟') || raw.TrimEnd().EndsWith('?');
            foreach (var rawClause in ClauseSplitter.Split(raw))
            {
                var trimmedClause = rawClause.Trim();
                if (string.IsNullOrEmpty(trimmedClause)) continue;
                var normClause = AssistantPolicy.NormalizeArabic(trimmedClause);
                if (string.IsNullOrEmpty(normClause)) continue;

                // Do not treat general educational questions as user-reported personal symptoms unless self-asserted.
                var looksLikeGeneralQuestion =
                    (GeneralQuestionPrefix.IsMatch(normClause) || (endsWithQuestion && rawClause.Length == raw.TrimEnd('؟', '?', ' ').Length))
                    && !SelfAssertionHint.IsMatch(normClause);
                if (looksLikeGeneralQuestion) continue;

                foreach (var (_, labelAr, triggers) in SymptomCatalog)
                {
                    foreach (var trigger in triggers)
                    {
                        var idx = normClause.IndexOf(trigger, StringComparison.Ordinal);
                        if (idx < 0) continue;
                        var before = normClause[..idx].Trim();
                        var isNegated = !string.IsNullOrEmpty(before) && ClauseNegationPrefix.IsMatch(before);
                        if (isNegated)
                        {
                            // Newer user correction/negation overrides any earlier turn!
                            active.Remove(labelAr);
                        }
                        else if (!active.Contains(labelAr) && active.Count < MaxSymptoms)
                        {
                            active.Add(labelAr);
                        }
                        break;
                    }
                }
            }
        }
        return active;
    }

    private static string BuildGuidanceSummary(IReadOnlyList<VoiceConversationTurn> assistantTurns)
    {
        if (assistantTurns.Count == 0)
            return "لم يكتمل تقديم توجيه صوتي بعد.";
        var lastClean = SpeechTextFormatter.FormatForSpeech(assistantTurns[^1].Content ?? "", "ar");
        var sentences = lastClean
            .Split(['.', '!', '؟', '?', '\n'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Where(s => s.Length >= 8)
            .Take(2)
            .ToList();
        var merged = sentences.Count > 0 ? string.Join(". ", sentences) + "." : lastClean;
        return merged.Length > 260 ? merged[..257].TrimEnd() + "..." : merged;
    }

    private static IReadOnlyList<string> ExtractFollowUpRecommendations(
        IReadOnlyList<VoiceConversationTurn> assistantTurns,
        bool hasSymptoms,
        bool hasExam)
    {
        var recs = new List<string>();
        var joined = string.Join(" ", assistantTurns.Select(t => (t.Content ?? "").ToLowerInvariant()));

        if (joined.Contains("طوارئ") || joined.Contains("إسعاف") || joined.Contains("emergency"))
            recs.Add("التوجه الفوري للرعاية الطبية الطارئة عند ظهور أعراض تحذيرية.");
        if (joined.Contains("طبيب") || joined.Contains("مختص") || joined.Contains("doctor") || hasSymptoms)
            recs.Add("مراجعة طبيب مختص إذا استمرت الأعراض المبلغ عنها أو تفاقمت.");
        if (joined.Contains("ماء") || joined.Contains("سوائل") || joined.Contains("راحة") || joined.Contains("rest") || joined.Contains("water"))
            recs.Add("الحرص على الراحة وشرب السوائل ومراقبة تحسن الأعراض.");
        if (hasExam)
            recs.Add("التحقق من القياسات بجهاز طبي معاير عند الحاجة لقرار سريري.");
        if (recs.Count == 0)
            recs.Add("متابعة التوعية الصحية واستشارة مختص عند أي استفسار طبي شخصي.");

        return recs.Take(MaxFollowUps).ToArray();
    }

    private static string BuildConciseOverview(
        string topic,
        int userTurnCount,
        IReadOnlyList<string> reportedSymptoms,
        int linkedExamCount,
        string status)
    {
        var parts = new List<string>
        {
            $"{topic} ({userTurnCount} {(userTurnCount == 1 ? "سؤال" : "أسئلة")} صوتية)"
        };
        if (reportedSymptoms.Count > 0)
            parts.Add($"أعراض ذكرها المستخدم: {string.Join("، ", reportedSymptoms)}");
        if (linkedExamCount > 0)
            parts.Add($"مرتبطة بـ {linkedExamCount} {(linkedExamCount == 1 ? "جلسة فحص تجريبية" : "جلسات فحص تجريبية")}");
        if (status == "incomplete")
            parts.Add("انتهت قبل الاكتمال الكامل");
        var summary = string.Join(" — ", parts) + ".";
        return summary.Length > 360 ? summary[..357] + "..." : summary;
    }

    private static string NormalizeUsername(string username) =>
        string.IsNullOrWhiteSpace(username) ? "anonymous" : username.Trim();
}

/// <summary>
/// Thread-safe, bounded, in-memory accumulator for consent-gated structured voice conversation
/// summaries across Hybrid Audio (HTTP /api/v1/assistant/voice + ESP32 speaker) and physical
/// device audio turns. Never writes raw audio or full verbatim transcripts to SQLite, enforces
/// strict per-user isolation, and always delegates opt-in checks to ConversationMemoryUseCases.
/// </summary>
public sealed class VoiceSummarySessionTracker(ConversationMemoryUseCases memory)
{
    private const int MaxTrackedSessions = 128;
    private const int MaxTurnsPerSession = 24;
    private static readonly TimeSpan IdleExpiry = TimeSpan.FromHours(2);

    private sealed class TrackedConversation
    {
        public required string OwnerUsername { get; init; }
        public required Guid ConversationId { get; init; }
        public DateTimeOffset StartedAtUtc { get; init; }
        public DateTimeOffset LastActivityUtc { get; set; }
        public List<VoiceConversationTurn> Turns { get; } = [];
        public HashSet<Guid> LinkedExamIds { get; } = [];
    }

    private readonly object _gate = new();
    private readonly Dictionary<(string Owner, Guid ConversationId), TrackedConversation> _sessions = [];

    public VoiceConversationSummary? RecordTurnAndCheckpoint(
        string ownerUsername,
        Guid conversationId,
        string userText,
        string assistantText,
        Guid? linkedExamId = null)
    {
        if (conversationId == Guid.Empty || string.IsNullOrWhiteSpace(userText))
            return null;

        var normalizedOwner = NormalizeOwner(ownerUsername);
        var trimmedUser = userText.Trim();
        var trimmedAssistant = (assistantText ?? "").Trim();
        if (trimmedAssistant.Length > AssistantPolicy.MaxMessageLength)
            trimmedAssistant = trimmedAssistant[..AssistantPolicy.MaxMessageLength];

        DateTimeOffset startedAt;
        VoiceConversationTurn[] turnsCopy;
        Guid[] examsCopy;
        lock (_gate)
        {
            PruneExpiredLocked(DateTimeOffset.UtcNow);
            var key = (normalizedOwner, conversationId);
            if (!_sessions.TryGetValue(key, out var tracked))
            {
                EnsureCapacityLocked();
                var now = DateTimeOffset.UtcNow;
                tracked = new TrackedConversation
                {
                    OwnerUsername = normalizedOwner,
                    ConversationId = conversationId,
                    StartedAtUtc = now,
                    LastActivityUtc = now
                };
                _sessions[key] = tracked;
            }
            tracked.LastActivityUtc = DateTimeOffset.UtcNow;
            tracked.Turns.Add(new VoiceConversationTurn("user", trimmedUser));
            if (!string.IsNullOrWhiteSpace(trimmedAssistant))
                tracked.Turns.Add(new VoiceConversationTurn("assistant", trimmedAssistant));
            if (tracked.Turns.Count > MaxTurnsPerSession)
                tracked.Turns.RemoveRange(0, tracked.Turns.Count - MaxTurnsPerSession);
            if (linkedExamId is Guid eid && eid != Guid.Empty)
                tracked.LinkedExamIds.Add(eid);

            startedAt = tracked.StartedAtUtc;
            turnsCopy = tracked.Turns.ToArray();
            examsCopy = tracked.LinkedExamIds.ToArray();
        }

        return memory.TryPersistCheckpoint(
            normalizedOwner,
            conversationId,
            startedAt,
            endedAtUtc: null,
            turnsCopy,
            examsCopy,
            status: "in_progress");
    }

    public VoiceConversationSummary? LinkExamAndCheckpoint(
        string ownerUsername,
        Guid conversationId,
        Guid examSessionId)
    {
        if (conversationId == Guid.Empty || examSessionId == Guid.Empty)
            return null;

        var normalizedOwner = NormalizeOwner(ownerUsername);
        DateTimeOffset startedAt;
        VoiceConversationTurn[] turnsCopy;
        Guid[] examsCopy;
        lock (_gate)
        {
            PruneExpiredLocked(DateTimeOffset.UtcNow);
            var key = (normalizedOwner, conversationId);
            if (!_sessions.TryGetValue(key, out var tracked))
                return null;
            tracked.LastActivityUtc = DateTimeOffset.UtcNow;
            tracked.LinkedExamIds.Add(examSessionId);
            startedAt = tracked.StartedAtUtc;
            turnsCopy = tracked.Turns.ToArray();
            examsCopy = tracked.LinkedExamIds.ToArray();
        }

        return memory.TryPersistCheckpoint(
            normalizedOwner,
            conversationId,
            startedAt,
            endedAtUtc: null,
            turnsCopy,
            examsCopy,
            status: "in_progress");
    }

    public VoiceConversationSummary? FinalizeConversation(
        string ownerUsername,
        Guid conversationId,
        string status = "completed")
    {
        if (conversationId == Guid.Empty) return null;
        var normalizedOwner = NormalizeOwner(ownerUsername);
        TrackedConversation? tracked;
        lock (_gate)
        {
            var key = (normalizedOwner, conversationId);
            if (!_sessions.Remove(key, out tracked))
                return null;
        }
        return PersistFinal(tracked, status);
    }

    public int FinalizeAllForUser(string ownerUsername, string status = "completed")
    {
        var normalizedOwner = NormalizeOwner(ownerUsername);
        List<TrackedConversation>? removed = null;
        lock (_gate)
        {
            var keys = _sessions.Keys.Where(k => string.Equals(k.Owner, normalizedOwner, StringComparison.OrdinalIgnoreCase)).ToList();
            if (keys.Count == 0) return 0;
            removed = new List<TrackedConversation>(keys.Count);
            foreach (var key in keys)
            {
                if (_sessions.Remove(key, out var item))
                    removed.Add(item);
            }
        }
        int finalized = 0;
        foreach (var item in removed)
        {
            if (PersistFinal(item, status) is not null)
                finalized++;
        }
        return finalized;
    }

    private VoiceConversationSummary? PersistFinal(TrackedConversation tracked, string status)
    {
        if (tracked.Turns.Count == 0 && tracked.LinkedExamIds.Count == 0)
            return null;
        return memory.TryPersistCheckpoint(
            tracked.OwnerUsername,
            tracked.ConversationId,
            tracked.StartedAtUtc,
            DateTimeOffset.UtcNow,
            tracked.Turns.ToArray(),
            tracked.LinkedExamIds.ToArray(),
            status is "completed" or "incomplete" ? status : "completed");
    }

    private void PruneExpiredLocked(DateTimeOffset nowUtc)
    {
        if (_sessions.Count == 0) return;
        var expired = _sessions.Where(kv => nowUtc - kv.Value.LastActivityUtc > IdleExpiry).Select(kv => kv.Key).ToList();
        foreach (var key in expired) _sessions.Remove(key);
    }

    private void EnsureCapacityLocked()
    {
        if (_sessions.Count < MaxTrackedSessions) return;
        var oldestKey = _sessions.OrderBy(kv => kv.Value.LastActivityUtc).First().Key;
        _sessions.Remove(oldestKey);
    }

    private static string NormalizeOwner(string username) =>
        OwnershipRule.NormalizeUsername(username);
}
