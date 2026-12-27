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
        ("fever", "ارتفاع الحرارة أو الحمى", ["حمى", "سخونة", "سخانة", "حرارة مرتفعة", "حرورة", "بردة", "قشعريرة", "fever", "chills"]),
        ("headache", "صداع", ["صداع", "مصدع", "راسي يوجعني", "رأسي يوجعني", "راسي يؤلمني", "رأسي يؤلمني", "ألم في الرأس", "الم في الراس", "headache"]),
        ("dizziness", "دوخة أو دوار", ["دوخة", "دوار", "دايخ", "دائخ", "مدوخ", "dizzy", "dizziness"]),
        ("cough", "سعال أو كحة", ["سعال", "كحة", "كحه", "بلغم", "cough"]),
        ("sore_throat", "ألم الحلق", ["ألم الحلق", "الم الحلق", "ألم في الحلق", "الم في الحلق", "حلقي يوجعني", "حلقي يؤلمني", "حلقي يحرقني", "التهاب الحلق", "احتقان الحلق", "لوز", "sore throat"]),
        ("fatigue", "إرهاق أو تعب عام", ["تعب", "تعبان", "إرهاق", "ارهاق", "خمول", "هزل", "هلكان", "فيني تعب", "fatigue", "tired"]),
        ("nausea", "غثيان أو اضطراب معدة", ["غثيان", "لوعة", "استفراغ", "تقيؤ", "معدتي توجعني", "معدتي تؤلمني", "بطني تمغصني", "بطني توجعني", "بطني يوجعني", "ألم المعدة", "الم المعدة", "ألم البطن", "الم البطن", "مغص", "تمغصني", "nausea", "stomach pain"]),
        ("palpitations", "شعور بخفقان أو تسارع نبض", ["خفقان", "نبضي سريع", "دقات قلبي", "تسارع النبض", "palpitation"]),
        ("sleep", "صعوبة في النوم أو أرق", ["أرق", "ارق", "صعوبة في النوم", "صعوبة النوم", "قلة النوم", "ما أنام", "ما انام", "لا أستطيع النوم", "لا استطيع النوم", "insomnia"]),
        ("pain", "ألم موضعي", ["ألم", "الم", "وجع", "يؤلمني", "يوجعني", "حرقة", "pain", "ache"]),
        ("congestion", "احتقان أو زكام", ["زكام", "زكمه", "رشح", "احتقان", "أنفي مسدود", "انفي مسدود", "congestion"]),
    ];

    private static readonly (string TopicAr, string[] Triggers)[] TopicCatalog =
    [
        ("متابعة قياسات الفحص التجريبي", ["فحص", "قياس", "قياسات", "نتائج", "نتيجة", "نبض", "أكسجين", "اكسجين", "حرارة السطح", "exam", "pulse", "spo2"]),
        ("توعية حول الأعراض التنفسية والحلق", ["سعال", "كحة", "حلق", "زكام", "رشح", "احتقان", "تنفس", "cough", "cold"]),
        ("توعية حول الحرارة والصداع والإرهاق", ["صداع", "حمى", "سخونة", "تعب", "إرهاق", "دوخة", "دوار", "headache", "fever", "fatigue"]),
        ("توعية حول النوم والتوتر ونمط الحياة", ["نوم", "أرق", "توتر", "قلق", "ماء", "سوائل", "تغذية", "رياضة", "sleep", "stress"]),
        ("توعية حول الهضم والمعدة", ["معدة", "بطن", "غثيان", "هضم", "استفراغ", "stomach", "nausea"]),
        ("إرشاد طوارئ وسلامة", ["ألم صدر", "ضيق تنفس", "إغماء", "نزيف", "emergency", "chest pain"]),
    ];

    private static readonly string[] HistoryReferenceTriggers =
    [
        "السابق", "السابقة", "المرة الماضية", "أمس", "امس", "تحدثنا", "قلنا", "ملخص",
        "سجلي", "تاريخي", "المحادثة السابقة", "قبل ذلك", "متابعة", "تذكر", "تتذكر",
        "previous", "last time", "earlier", "history", "summary", "follow up", "remember"
    ];

    public UserPreferencesRecord GetPreferences(string username)
    {
        var normalized = NormalizeUsername(username);
        return store.GetUserPreferences(normalized);
    }

    public UserPreferencesRecord UpdatePreferences(string username, UserPreferencesUpdateRequest input)
    {
        var normalized = NormalizeUsername(username);
        var current = store.GetUserPreferences(normalized);
        var updated = new UserPreferencesRecord(
            normalized,
            input.AutoSaveVoiceSummaries ?? current.AutoSaveVoiceSummaries,
            input.ExternalAiConsentDefault ?? current.ExternalAiConsentDefault,
            input.VoicePrivacyPromptCompleted ?? current.VoicePrivacyPromptCompleted,
            DateTimeOffset.UtcNow);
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

        if (continueSummaryId.HasValue)
        {
            var explicitSummary = store.GetConversationSummary(normalizedUser, continueSummaryId.Value);
            if (explicitSummary is not null)
                selected.Add(explicitSummary);
        }

        if (selected.Count == 0 && ShouldConsultHistory(userMessage))
        {
            var recent = store.ListConversationSummaries(normalizedUser, null, 12);
            var lower = userMessage.ToLowerInvariant();
            var ranked = recent
                .Select(s => (Summary: s, Score: ScoreRelevance(s, lower)))
                .OrderByDescending(x => x.Score)
                .ThenByDescending(x => x.Summary.UpdatedAtUtc)
                .Take(MaxHistoricalSnippets)
                .Select(x => x.Summary);
            selected.AddRange(ranked);
        }

        if (selected.Count == 0)
            return [];

        return selected
            .Take(MaxHistoricalSnippets)
            .Select(s => new HistoricalSummarySnippet(
                s.Id,
                s.StartedAtUtc,
                s.Title,
                s.Topic,
                s.ConciseSummary,
                s.ReportedSymptoms,
                s.GuidanceProvided,
                s.FollowUpRecommendations,
                ResolveLinkedExams(normalizedUser, s.LinkedExamIds, forceHistorical: true)))
            .ToArray();
    }

    private IReadOnlyList<ExamResultSnapshot> ResolveLinkedExams(string ownerUsername, IReadOnlyList<Guid> examIds, bool forceHistorical = false)
    {
        if (examIds.Count == 0) return [];
        var nowUtc = DateTimeOffset.UtcNow;
        var list = new List<ExamResultSnapshot>();
        foreach (var id in examIds)
        {
            var details = store.SessionDetails(id);
            if (details is null || !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, ownerUsername, allowLegacyUnowned: false))
                continue;
            var snap = ExamResultSnapshotEvaluator.Build(details, nowUtc, staleThreshold);
            list.Add(forceHistorical ? snap with { IsLiveCurrent = false } : snap);
        }
        return list;
    }

    private static bool ShouldConsultHistory(string message)
    {
        if (string.IsNullOrWhiteSpace(message)) return false;
        var lower = message.ToLowerInvariant();
        return HistoryReferenceTriggers.Any(t => lower.Contains(t, StringComparison.Ordinal));
    }

    private static int ScoreRelevance(VoiceConversationSummary summary, string lowerQuery)
    {
        int score = 1;
        foreach (var sym in summary.ReportedSymptoms)
        {
            if (lowerQuery.Contains(sym.ToLowerInvariant(), StringComparison.Ordinal))
                score += 4;
        }
        var topicWords = summary.Topic.Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        foreach (var w in topicWords)
        {
            if (w.Length >= 4 && lowerQuery.Contains(w.ToLowerInvariant(), StringComparison.Ordinal))
                score += 2;
        }
        return score;
    }

    private static string DetectTopic(string combinedUserText, bool hasExam)
    {
        var lower = combinedUserText.ToLowerInvariant();
        foreach (var (topicAr, triggers) in TopicCatalog)
        {
            if (triggers.Any(t => lower.Contains(t, StringComparison.Ordinal)))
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
        @"(?:^|\s)(?:و|ف)?(?:ما\s+(?:عندي|فيني|احس|أحس|اشعر|أشعر|في|يوجد|فيش|عنديش|حاسس|معي)|لا\s+(?:عندي|يوجد|اشعر|أشعر|احس|أحس|اعاني|أعاني)|ليس\s+(?:لدي|عندي|هناك)|لست\s+(?:مصدع|دايخ|تعبان|أشعر|اشعر)|مش\s+(?:عندي|حاسس|مصدع|دايخ|تعبان)|مو\s+(?:عندي|حاسس|مصدع|دايخ|تعبان)|مفيش|مافيش|ما\s+فيش|بدون|بلا|ولا|no\s+(?:longer\s+)?(?:have\s+)?|don't\s+have|do\s+not\s+have|not\s+feeling|without)(?=\s|$)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex GeneralQuestionPrefix = new(
        @"^(?:و|ف)?(?:هل|ايش|إيش|وش|شو|ما\s+(?:هو|هي|أسباب|اسباب|سبب|أعراض|اعراض)|كم\s+|ليش|لماذا|كيف|what\s+(?:is|are|causes)|why\s+does|how\s+(?:many|much|does)|can\s+a?)\s+",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Regex SelfAssertionHint = new(
        @"(?:^|\s)(?:عندي|لدي|فيني|أشعر|اشعر|أحس|احس|أعاني|اعاني|رأسي|راسي|بطني|معدتي|حلقي|نبضي|مصدع|دايخ|دائخ|تعبان|هلكان|i\s+have|i\s+feel|my\s+head|my\s+stomach)(?=\s|$)",
        RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static IReadOnlyList<string> ExtractReportedSymptoms(IReadOnlyList<VoiceConversationTurn> userTurns)
    {
        var found = new List<string>();
        foreach (var turn in userTurns)
        {
            var raw = turn.Content ?? "";
            if (string.IsNullOrWhiteSpace(raw)) continue;
            var endsWithQuestion = raw.TrimEnd().EndsWith('؟') || raw.TrimEnd().EndsWith('?');
            foreach (var rawClause in ClauseSplitter.Split(raw))
            {
                var trimmedClause = rawClause.Trim();
                if (string.IsNullOrEmpty(trimmedClause)) continue;
                var lower = trimmedClause.ToLowerInvariant();
                // Do not treat general educational questions ("هل الصداع خطير؟", "ما أسباب الدوخة؟",
                // "كم ساعة نوم يحتاج الإنسان؟") as user-reported personal symptoms unless self-asserted.
                var looksLikeGeneralQuestion =
                    (GeneralQuestionPrefix.IsMatch(lower) || (endsWithQuestion && rawClause.Length == raw.TrimEnd('؟', '?', ' ').Length))
                    && !SelfAssertionHint.IsMatch(lower);
                if (looksLikeGeneralQuestion) continue;

                foreach (var (_, labelAr, triggers) in SymptomCatalog)
                {
                    foreach (var trigger in triggers)
                    {
                        var idx = lower.IndexOf(trigger, StringComparison.Ordinal);
                        if (idx < 0) continue;
                        var before = lower[..idx].Trim();
                        if (!string.IsNullOrEmpty(before) && ClauseNegationPrefix.IsMatch(before))
                            continue;
                        if (!found.Contains(labelAr))
                            found.Add(labelAr);
                        break;
                    }
                    if (found.Count >= MaxSymptoms) break;
                }
                if (found.Count >= MaxSymptoms) break;
            }
            if (found.Count >= MaxSymptoms) break;
        }
        return found;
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
