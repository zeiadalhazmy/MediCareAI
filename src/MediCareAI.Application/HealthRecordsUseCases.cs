using System.Globalization;
using MediCareAI.Domain;

namespace MediCareAI.Application;

public sealed record SaveHealthProfileOutcome(
    bool Success,
    UserHealthProfile? Profile = null,
    Dictionary<string, string[]>? ValidationErrors = null);

/// <summary>
/// Authoritative, strictly owner-isolated personal health records, analytics,
/// optional health profile, and report use cases.
/// Pre-P23 legacy unattributed sessions (OwnerUsername == null) are strictly excluded.
/// </summary>
public sealed class HealthRecordsUseCases(ISimulationStore store, TimeSpan staleThreshold)
{
    public const string EducationalReportDisclaimerAr =
        "تنبيه تعليمي مهم: هذا التقرير صادر عن النموذج الجامعي «يرعاني — نرعاك بين أهلك» لأغراض التوعية والمتابعة الأولية فقط. جميع القياسات تجريبية من حساسات غير معايرة طبيًا، وحرارة السطح لا تعادل حرارة الجسم الأساسية، ولا يُعد هذا التقرير تشخيصًا طبيًا أو بديلًا عن مراجعة الطبيب المختص.";

    public SessionCapacitySnapshot GetSessionCapacity(string ownerUsername) =>
        store.GetSessionCapacity(OwnershipRule.NormalizeUsername(ownerUsername));

    public LatestConfirmedExamResult GetLatestConfirmedExam(string ownerUsername, string? deviceId = null)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = DateTimeOffset.UtcNow;
        var ownedSessions = store.Sessions(deviceId, owner, includeUnownedLegacy: false, limit: SessionCapacityPolicy.DefaultHistoryScanLimit)
            .Where(s => string.Equals(s.Status, "completed", StringComparison.OrdinalIgnoreCase) && s.EndedAtUtc.HasValue)
            .OrderByDescending(s => s.EndedAtUtc!.Value)
            .ThenByDescending(s => s.StartedAtUtc)
            .ToArray();

        var summaryCounts = BuildLinkedSummaryCounts(owner);
        var profileHeightCm = store.GetHealthProfile(owner)?.HeightCm;
        int inspected = 0;

        foreach (var session in ownedSessions)
        {
            inspected++;
            var details = store.SessionDetails(session.Id);
            if (details is null || !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, owner, allowLegacyUnowned: false))
                continue;

            var snapshot = ExamResultSnapshotEvaluator.Build(details, nowUtc, staleThreshold, profileHeightCm);
            if (!snapshot.HasConfirmedStableMeasurement)
                continue;

            var record = ProjectSummary(details.Session, snapshot, summaryCounts.GetValueOrDefault(session.Id, 0));
            return new LatestConfirmedExamResult("found", VerifiedComplete: true, inspected, record);
        }

        return new LatestConfirmedExamResult("empty", VerifiedComplete: true, inspected, null);
    }

    public HealthExamPage ListPersonalExams(
        string ownerUsername,
        string? deviceId = null,
        string? status = null,
        string? examType = null,
        DateTimeOffset? fromUtc = null,
        DateTimeOffset? toUtc = null,
        string? query = null,
        int page = 1,
        int pageSize = 15)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = DateTimeOffset.UtcNow;
        var normalizedStatus = string.IsNullOrWhiteSpace(status) ? "all" : status.Trim().ToLowerInvariant();
        var normalizedType = string.IsNullOrWhiteSpace(examType) ? "all" : examType.Trim().ToLowerInvariant();
        var trimmedQuery = query?.Trim();
        var hasQuery = !string.IsNullOrEmpty(trimmedQuery);
        var safePage = Math.Max(1, page);
        var safePageSize = Math.Clamp(pageSize, 1, 50);

        var ownedSessions = store.Sessions(deviceId, owner, includeUnownedLegacy: false, limit: SessionCapacityPolicy.DefaultHistoryScanLimit);
        var summaries = store.ListConversationSummaries(owner, null, 100);
        var summariesByExam = BuildSummariesByExam(summaries);
        var profileHeightCm = store.GetHealthProfile(owner)?.HeightCm;

        // Pre-filter purely on session metadata before hydrating per-session readings (avoids N+1 on paginated reads).
        var prefiltered = ownedSessions
            .Where(session =>
                (!fromUtc.HasValue || (session.EndedAtUtc ?? session.StartedAtUtc) >= fromUtc.Value) &&
                (!toUtc.HasValue || session.StartedAtUtc <= toUtc.Value) &&
                (normalizedType == "all" || string.Equals(ExamScopeRule.Normalize(session.ExamScope), normalizedType, StringComparison.Ordinal)))
            .OrderByDescending(s => s.EndedAtUtc ?? s.StartedAtUtc)
            .ThenByDescending(s => s.StartedAtUtc)
            .ToArray();

        // Fast paginated path: when no status/text filter requires reading-level inspection, slice the page BEFORE loading SessionDetails!
        if (normalizedStatus == "all" && !hasQuery)
        {
            var fastTotal = prefiltered.Length;
            var fastSkip = (safePage - 1) * safePageSize;
            var fastSlice = fastSkip >= fastTotal ? [] : prefiltered.Skip(fastSkip).Take(safePageSize).ToArray();
            var fastItems = new List<HealthExamRecordSummary>(fastSlice.Length);
            foreach (var session in fastSlice)
            {
                var details = store.SessionDetails(session.Id);
                if (details is null || !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, owner, allowLegacyUnowned: false))
                    continue;
                var snapshot = ExamResultSnapshotEvaluator.Build(details, nowUtc, staleThreshold, profileHeightCm);
                var linked = summariesByExam.GetValueOrDefault(session.Id);
                fastItems.Add(ProjectSummary(details.Session, snapshot, linked?.Count ?? 0));
            }
            return new HealthExamPage(fastItems, fastTotal, safePage, safePageSize, fastSkip + fastItems.Count < fastTotal, nowUtc);
        }

        var projected = new List<HealthExamRecordSummary>(prefiltered.Length);
        foreach (var session in prefiltered)
        {
            var details = store.SessionDetails(session.Id);
            if (details is null || !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, owner, allowLegacyUnowned: false))
                continue;

            var snapshot = ExamResultSnapshotEvaluator.Build(details, nowUtc, staleThreshold, profileHeightCm);
            var linked = summariesByExam.GetValueOrDefault(session.Id);
            var item = ProjectSummary(details.Session, snapshot, linked?.Count ?? 0);

            if (!MatchesStatusFilter(item, normalizedStatus))
                continue;

            if (hasQuery && !MatchesSearchQuery(item, linked, trimmedQuery!))
                continue;

            projected.Add(item);
        }

        var ordered = projected.ToArray();

        var totalCount = ordered.Length;
        var skip = (safePage - 1) * safePageSize;
        var pageItems = skip >= totalCount ? [] : ordered.Skip(skip).Take(safePageSize).ToArray();
        var hasMore = skip + pageItems.Length < totalCount;

        return new HealthExamPage(pageItems, totalCount, safePage, safePageSize, hasMore, nowUtc);
    }

    public HealthExamRecordDetail? GetPersonalExamDetail(string ownerUsername, Guid sessionId)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var details = store.SessionDetails(sessionId);
        if (details is null || !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, owner, allowLegacyUnowned: false))
            return null;

        var nowUtc = DateTimeOffset.UtcNow;
        var profileHeightCm = store.GetHealthProfile(owner)?.HeightCm;
        var snapshot = ExamResultSnapshotEvaluator.Build(details, nowUtc, staleThreshold, profileHeightCm);
        var linkedSummaries = store.ListConversationSummaries(owner, null, 100)
            .Where(s => s.LinkedExamIds.Contains(sessionId))
            .OrderByDescending(s => s.UpdatedAtUtc)
            .ToArray();

        var record = ProjectSummary(details.Session, snapshot, linkedSummaries.Length);
        var comparison = FindPreviousComparison(owner, record, nowUtc, profileHeightCm);
        return new HealthExamRecordDetail(record, snapshot, details.Readings, comparison, linkedSummaries);
    }

    /// <summary>
    /// Returns the authoritative, strictly comparable previous confirmed examination delta for
    /// an owned session (or null when no earlier owned exam shares a confirmed metric).
    /// </summary>
    public ExamComparison? GetPreviousComparisonForSession(string ownerUsername, Guid sessionId)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var details = store.SessionDetails(sessionId);
        if (details is null || !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, owner, allowLegacyUnowned: false))
            return null;
        var nowUtc = DateTimeOffset.UtcNow;
        var profileHeightCm = store.GetHealthProfile(owner)?.HeightCm;
        var snapshot = ExamResultSnapshotEvaluator.Build(details, nowUtc, staleThreshold, profileHeightCm);
        if (!snapshot.HasConfirmedStableMeasurement)
            return null;
        var record = ProjectSummary(details.Session, snapshot, 0);
        return FindPreviousComparison(owner, record, nowUtc, profileHeightCm);
    }

    public HealthAnalyticsResponse GetAnalytics(
        string ownerUsername,
        string? range = "30d",
        string? deviceId = null,
        string? examType = null)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = DateTimeOffset.UtcNow;
        var normalizedRange = NormalizeRange(range);
        var normalizedType = string.IsNullOrWhiteSpace(examType) ? "all" : examType.Trim().ToLowerInvariant();
        DateTimeOffset? cutoffUtc = normalizedRange switch
        {
            "7d" => nowUtc.AddDays(-7),
            "30d" => nowUtc.AddDays(-30),
            "90d" => nowUtc.AddDays(-90),
            _ => null
        };

        var ownedCompleted = store.Sessions(deviceId, owner, includeUnownedLegacy: false, limit: SessionCapacityPolicy.DefaultHistoryScanLimit)
            .Where(s => string.Equals(s.Status, "completed", StringComparison.OrdinalIgnoreCase) && s.EndedAtUtc.HasValue)
            .Where(s => cutoffUtc is null || s.EndedAtUtc!.Value >= cutoffUtc.Value)
            .Where(s => normalizedType == "all" || string.Equals(ExamScopeRule.Normalize(s.ExamScope), normalizedType, StringComparison.Ordinal))
            .OrderBy(s => s.EndedAtUtc!.Value)
            .ThenBy(s => s.StartedAtUtc)
            .ToArray();

        var summaryCounts = BuildLinkedSummaryCounts(owner);
        var profileHeightCm = store.GetHealthProfile(owner)?.HeightCm;
        var confirmedRecords = new List<HealthExamRecordSummary>();

        foreach (var session in ownedCompleted)
        {
            var details = store.SessionDetails(session.Id);
            if (details is null || !OwnershipRule.CanAccessOwnedRecord(details.Session.OwnerUsername, owner, allowLegacyUnowned: false))
                continue;
            var snapshot = ExamResultSnapshotEvaluator.Build(details, nowUtc, staleThreshold, profileHeightCm);
            if (!snapshot.HasConfirmedStableMeasurement)
                continue;
            confirmedRecords.Add(ProjectSummary(details.Session, snapshot, summaryCounts.GetValueOrDefault(session.Id, 0)));
        }

        // Preserve explicit NULL points for missing metrics so charts render honest gaps (never interpolate/zero!).
        var tempSeries = new List<AnalyticsPoint>(confirmedRecords.Count);
        var hrSeries = new List<AnalyticsPoint>(confirmedRecords.Count);
        var spo2Series = new List<AnalyticsPoint>(confirmedRecords.Count);
        var weightSeries = new List<AnalyticsPoint>(confirmedRecords.Count);
        var bmiSeries = new List<AnalyticsPoint>(confirmedRecords.Count);

        foreach (var rec in confirmedRecords)
        {
            var ts = rec.EndedAtUtc ?? rec.StartedAtUtc;
            tempSeries.Add(new AnalyticsPoint(rec.SessionId, ts, rec.SurfaceTemperatureC?.Value, rec.Source));
            hrSeries.Add(new AnalyticsPoint(rec.SessionId, ts, rec.HeartRateBpm?.Value, rec.Source));
            spo2Series.Add(new AnalyticsPoint(rec.SessionId, ts, rec.Spo2Percent?.Value, rec.Source));
            weightSeries.Add(new AnalyticsPoint(rec.SessionId, ts, rec.WeightKg?.Value, rec.WeightKg?.Source ?? rec.Source));
            bmiSeries.Add(new AnalyticsPoint(rec.SessionId, ts, rec.Bmi?.Value, rec.Bmi?.Source ?? "server_calculated"));
        }

        var latestConfirmed = confirmedRecords.Count > 0 ? confirmedRecords[^1] : null;
        return new HealthAnalyticsResponse(
            normalizedRange,
            deviceId,
            normalizedType,
            ownedCompleted.Length,
            confirmedRecords.Count,
            latestConfirmed,
            tempSeries,
            hrSeries,
            spo2Series,
            BuildStats(tempSeries, "°C", decimals: 1),
            BuildStats(hrSeries, "نبضة/د", decimals: 0),
            BuildStats(spo2Series, "%", decimals: 0),
            nowUtc,
            weightSeries,
            BuildStats(weightSeries, "kg", decimals: 2),
            bmiSeries,
            BuildStats(bmiSeries, "kg/m²", decimals: 1));
    }

    public HealthReportPayload? BuildExamReport(
        string ownerUsername,
        Guid sessionId,
        bool includeSummary = false,
        bool includeProfile = false)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var detail = GetPersonalExamDetail(owner, sessionId);
        if (detail is null) return null;

        HealthReportUserInfo? profileInfo = null;
        if (includeProfile)
        {
            var profile = store.GetHealthProfile(owner);
            if (profile is not null)
            {
                profileInfo = new HealthReportUserInfo(
                    string.IsNullOrWhiteSpace(profile.PreferredName) ? owner : profile.PreferredName,
                    profile.AgeYears,
                    profile.BirthDate,
                    profile.ChronicConditions,
                    profile.Allergies,
                    profile.CurrentMedications,
                    profile.HeightCm);
            }
        }

        HealthReportSummarySection? summarySection = null;
        IReadOnlyList<string> reportedSymptoms = [];
        if (includeSummary && detail.LinkedSummaries.Count > 0)
        {
            var primary = detail.LinkedSummaries[0];
            summarySection = new HealthReportSummarySection(
                primary.Id,
                primary.StartedAtUtc,
                primary.Title,
                primary.Topic,
                primary.ConciseSummary,
                primary.ReportedSymptoms,
                primary.GuidanceProvided,
                primary.FollowUpRecommendations);
            reportedSymptoms = detail.LinkedSummaries
                .SelectMany(s => s.ReportedSymptoms)
                .Where(s => !string.IsNullOrWhiteSpace(s))
                .Distinct(StringComparer.Ordinal)
                .Take(8)
                .ToArray();
        }

        return new HealthReportPayload(
            ProductIdentity.PublicNameAr,
            ProductIdentity.SloganAr,
            DateTimeOffset.UtcNow,
            detail.Record,
            profileInfo,
            reportedSymptoms,
            summarySection,
            detail.PreviousComparison,
            detail.Record.MissingFields,
            EducationalReportDisclaimerAr,
            detail.Record.UnrequestedFields);
    }

    public UserHealthProfile? GetHealthProfile(string ownerUsername)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        return store.GetHealthProfile(owner);
    }

    public SaveHealthProfileOutcome SaveHealthProfile(string ownerUsername, UserHealthProfileUpdateRequest input)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var errors = HealthProfileValidation.Validate(
            input.PreferredName,
            input.AgeYears,
            input.BirthDate,
            input.ChronicConditions,
            input.Allergies,
            input.CurrentMedications,
            input.HeightCm);
        if (errors.Count > 0)
            return new SaveHealthProfileOutcome(false, null, errors);

        var existing = store.GetHealthProfile(owner);
        var profile = new UserHealthProfile(
            owner,
            NormalizeOptionalText(input.PreferredName),
            input.AgeYears,
            NormalizeOptionalText(input.BirthDate),
            NormalizeOptionalText(input.ChronicConditions),
            NormalizeOptionalText(input.Allergies),
            NormalizeOptionalText(input.CurrentMedications),
            input.ShareWithAiConsent ?? existing?.ShareWithAiConsent ?? false,
            DateTimeOffset.UtcNow,
            input.HeightCm.HasValue ? Math.Round(input.HeightCm.Value, 1, MidpointRounding.AwayFromZero) : null);

        var saved = store.SaveHealthProfile(profile);
        return new SaveHealthProfileOutcome(true, saved);
    }

    public bool DeleteHealthProfile(string ownerUsername)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        return store.DeleteHealthProfile(owner);
    }

    /// <summary>
    /// Returns optional user-consented health profile context ONLY when ShareWithAiConsent is explicitly enabled.
    /// Excludes structured identifiers (username, preferredName, birthDate), though free-text notes remain
    /// user-authored and are NOT claimed to be fully anonymized.
    /// </summary>
    public OptionalHealthProfileAiContext? GetOptionalAiProfileContext(string ownerUsername)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var profile = store.GetHealthProfile(owner);
        if (profile is null || !profile.ShareWithAiConsent)
            return null;
        if (profile.AgeYears is null &&
            profile.HeightCm is null &&
            string.IsNullOrWhiteSpace(profile.ChronicConditions) &&
            string.IsNullOrWhiteSpace(profile.Allergies) &&
            string.IsNullOrWhiteSpace(profile.CurrentMedications))
        {
            return null;
        }
        return new OptionalHealthProfileAiContext(
            profile.AgeYears,
            profile.ChronicConditions,
            profile.Allergies,
            profile.CurrentMedications,
            profile.HeightCm);
    }

    private ExamComparison? FindPreviousComparison(string owner, HealthExamRecordSummary current, DateTimeOffset nowUtc, decimal? profileHeightCm = null)
    {
        if (!current.HasConfirmedStableMeasurement)
            return null;

        var anchorTime = current.EndedAtUtc ?? current.StartedAtUtc;
        var earlierCompleted = store.Sessions(null, owner, includeUnownedLegacy: false, limit: 200)
            .Where(s => s.Id != current.SessionId &&
                        string.Equals(s.Status, "completed", StringComparison.OrdinalIgnoreCase) &&
                        s.EndedAtUtc.HasValue &&
                        s.EndedAtUtc.Value <= anchorTime)
            .OrderByDescending(s => s.EndedAtUtc!.Value)
            .ThenByDescending(s => s.StartedAtUtc);

        foreach (var prevSession in earlierCompleted)
        {
            var prevDetails = store.SessionDetails(prevSession.Id);
            if (prevDetails is null || !OwnershipRule.CanAccessOwnedRecord(prevDetails.Session.OwnerUsername, owner, allowLegacyUnowned: false))
                continue;
            var prevSnap = ExamResultSnapshotEvaluator.Build(prevDetails, nowUtc, staleThreshold, profileHeightCm);
            if (!prevSnap.HasConfirmedStableMeasurement)
                continue;
            var prevRec = ProjectSummary(prevDetails.Session, prevSnap, 0);
            var tempDelta = ComputeDelta(current.SurfaceTemperatureC, prevRec.SurfaceTemperatureC, 1, "°C");
            var hrDelta = ComputeDelta(current.HeartRateBpm, prevRec.HeartRateBpm, 0, "نبضة/د");
            var spo2Delta = ComputeDelta(current.Spo2Percent, prevRec.Spo2Percent, 0, "%");
            var weightDelta = ComputeDelta(current.WeightKg, prevRec.WeightKg, 2, "kg");
            var bmiDelta = ComputeDelta(current.Bmi, prevRec.Bmi, 1, "kg/m²");
            // Skip historical exams that share zero confirmed comparable metrics with the current exam.
            if (tempDelta is null && hrDelta is null && spo2Delta is null && weightDelta is null && bmiDelta is null)
                continue;
            return new ExamComparison(prevRec.SessionId, prevSession.EndedAtUtc!.Value, tempDelta, hrDelta, spo2Delta, weightDelta, bmiDelta);
        }
        return null;
    }

    private static ExamMetricDelta? ComputeDelta(CapturedMetric? current, CapturedMetric? previous, int decimals, string unit)
    {
        // Only compare shared, confirmed measurements; never fabricate deltas or substitute missing values with 0.
        if (current is null || previous is null) return null;
        var delta = Math.Round(current.Value - previous.Value, decimals, MidpointRounding.AwayFromZero);
        return new ExamMetricDelta(
            current.Value,
            previous.Value,
            delta,
            current.CapturedAtUtc,
            previous.CapturedAtUtc,
            unit);
    }

    private static HealthExamRecordSummary ProjectSummary(ExamSession session, ExamResultSnapshot snapshot, int linkedSummaryCount)
    {
        // Authoritative scope-aware, confirmed-only values:
        // - Never accept out-of-scope measurements into exam results.
        // - Never promote unconfirmed single_reading to confirmed.
        // - Never substitute 0 for missing metrics.
        // - Compute completion strictly against the requested scope's required fields.
        var scope = ExamScopeRule.Normalize(session.ExamScope);
        var requiredFields = ExamScopeRule.RequiredFields(scope);
        var unrequestedFields = ExamScopeRule.UnrequestedFields(scope);
        var includeTemp = ExamScopeRule.IncludesField(scope, "temperatureC");
        var includeHr = ExamScopeRule.IncludesField(scope, "heartRateBpm");
        var includeSpo2 = ExamScopeRule.IncludesField(scope, "spo2Percent");
        var includeWeight = ExamScopeRule.IncludesField(scope, "weightKg");

        var confirmedTemp = includeTemp && IsConfirmed(snapshot.SurfaceTemperatureC) ? snapshot.SurfaceTemperatureC : null;
        var confirmedHr = includeHr && IsConfirmed(snapshot.HeartRateBpm) ? snapshot.HeartRateBpm : null;
        var confirmedSpo2 = includeSpo2 && IsConfirmed(snapshot.Spo2Percent) ? snapshot.Spo2Percent : null;
        var confirmedWeight = includeWeight && IsConfirmed(snapshot.WeightKg) ? snapshot.WeightKg : null;
        var calculatedBmi = includeWeight && confirmedWeight is not null ? snapshot.Bmi : null;
        var confirmedBodyComp = includeWeight && confirmedWeight is not null ? snapshot.BodyComposition : null;

        var missingConfirmed = new List<string>(requiredFields.Count);
        var confirmedFields = new List<string>(requiredFields.Count);

        if (includeTemp)
        {
            if (confirmedTemp is not null) confirmedFields.Add("temperatureC");
            else missingConfirmed.Add("temperatureC");
        }
        if (includeHr)
        {
            if (confirmedHr is not null) confirmedFields.Add("heartRateBpm");
            else missingConfirmed.Add("heartRateBpm");
        }
        if (includeSpo2)
        {
            if (confirmedSpo2 is not null) confirmedFields.Add("spo2Percent");
            else missingConfirmed.Add("spo2Percent");
        }
        if (includeWeight)
        {
            if (confirmedWeight is not null) confirmedFields.Add("weightKg");
            else missingConfirmed.Add("weightKg");
        }

        var hasConfirmed = confirmedFields.Count > 0;
        var completionStatus = string.Equals(session.Status, "cancelled", StringComparison.OrdinalIgnoreCase)
            ? "cancelled"
            : string.Equals(session.Status, "active", StringComparison.OrdinalIgnoreCase)
                ? "active"
                : confirmedFields.Count == requiredFields.Count
                    ? "complete"
                    : hasConfirmed
                        ? "partial"
                        : "empty";

        return new HealthExamRecordSummary(
            session.Id,
            session.DeviceId,
            scope,
            session.Status,
            session.StartedAtUtc,
            session.EndedAtUtc,
            completionStatus,
            snapshot.StabilityStatus,
            hasConfirmed,
            confirmedTemp,
            confirmedHr,
            confirmedSpo2,
            missingConfirmed,
            confirmedFields,
            snapshot.TotalReadings,
            session.Source,
            linkedSummaryCount,
            unrequestedFields,
            confirmedWeight,
            calculatedBmi,
            confirmedBodyComp,
            snapshot.HeightCmUsedForBmi);
    }

    private static bool IsConfirmed(CapturedMetric? metric) =>
        metric is not null && string.Equals(metric.Provenance, "confirmed_stable", StringComparison.Ordinal);

    private static bool MatchesStatusFilter(HealthExamRecordSummary item, string filter) => filter switch
    {
        "all" => true,
        "completed" => item.SessionStatus == "completed" && item.CompletionStatus == "complete",
        "confirmed" => item.SessionStatus == "completed" && item.HasConfirmedStableMeasurement,
        "partial" => item.SessionStatus == "completed" && item.CompletionStatus == "partial",
        "cancelled" => item.SessionStatus == "cancelled",
        "active" => item.SessionStatus == "active",
        "empty" => item.SessionStatus == "completed" && item.CompletionStatus == "empty",
        _ => true
    };

    private static bool MatchesSearchQuery(
        HealthExamRecordSummary item,
        List<VoiceConversationSummary>? linked,
        string query)
    {
        var q = query.ToLowerInvariant();
        if (item.DeviceId.ToLowerInvariant().Contains(q, StringComparison.Ordinal)) return true;
        if (item.SessionId.ToString("D").Contains(q, StringComparison.OrdinalIgnoreCase)) return true;
        if (item.ExamScope.Contains(q, StringComparison.OrdinalIgnoreCase)) return true;
        if (item.SessionStatus.Contains(q, StringComparison.OrdinalIgnoreCase)) return true;
        var dateStr = (item.EndedAtUtc ?? item.StartedAtUtc).ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        if (dateStr.Contains(q, StringComparison.Ordinal)) return true;

        // Match Arabic scope / status terms naturally
        if ((q.Contains("حرارة") || q.Contains("الحرارة")) && (item.ExamScope == "temperature" || item.SurfaceTemperatureC is not null)) return true;
        if ((q.Contains("نبض") || q.Contains("أكسجين") || q.Contains("اكسجين")) && (item.ExamScope == "pulse" || item.HeartRateBpm is not null || item.Spo2Percent is not null)) return true;
        if ((q.Contains("وزن") || q.Contains("الوزن") || q.Contains("كتلة") || q.Contains("bmi")) && (item.ExamScope == "weight" || item.WeightKg is not null)) return true;
        if (q.Contains("شامل") && item.ExamScope == "full") return true;
        if ((q.Contains("مكتمل") || q.Contains("مكتملة")) && item.CompletionStatus == "complete") return true;
        if ((q.Contains("جزئ")) && item.CompletionStatus == "partial") return true;
        if ((q.Contains("ملغ")) && item.SessionStatus == "cancelled") return true;

        if (linked is not null)
        {
            foreach (var sum in linked)
            {
                if (sum.Title.ToLowerInvariant().Contains(q, StringComparison.Ordinal) ||
                    sum.Topic.ToLowerInvariant().Contains(q, StringComparison.Ordinal) ||
                    sum.ReportedSymptoms.Any(s => s.ToLowerInvariant().Contains(q, StringComparison.Ordinal)))
                {
                    return true;
                }
            }
        }
        return false;
    }

    private static AnalyticsMetricSummary BuildStats(IReadOnlyList<AnalyticsPoint> points, string unit, int decimals)
    {
        var values = points.Where(p => p.Value.HasValue).Select(p => p.Value!.Value).ToArray();
        if (values.Length == 0)
            return new AnalyticsMetricSummary(0, null, null, null, null, null, unit);

        var min = values.Min();
        var max = values.Max();
        var latest = values[^1];
        decimal? prev = values.Length >= 2 ? values[^2] : null;
        decimal? delta = prev.HasValue
            ? Math.Round(latest - prev.Value, decimals, MidpointRounding.AwayFromZero)
            : null;

        return new AnalyticsMetricSummary(values.Length, min, max, latest, prev, delta, unit);
    }

    private Dictionary<Guid, int> BuildLinkedSummaryCounts(string owner)
    {
        var map = new Dictionary<Guid, int>();
        foreach (var sum in store.ListConversationSummaries(owner, null, 100))
        {
            foreach (var examId in sum.LinkedExamIds)
            {
                map[examId] = map.GetValueOrDefault(examId, 0) + 1;
            }
        }
        return map;
    }

    private static Dictionary<Guid, List<VoiceConversationSummary>> BuildSummariesByExam(IReadOnlyList<VoiceConversationSummary> summaries)
    {
        var map = new Dictionary<Guid, List<VoiceConversationSummary>>();
        foreach (var sum in summaries)
        {
            foreach (var examId in sum.LinkedExamIds)
            {
                if (!map.TryGetValue(examId, out var list))
                {
                    list = [];
                    map[examId] = list;
                }
                list.Add(sum);
            }
        }
        return map;
    }

    private static string NormalizeRange(string? range) =>
        string.IsNullOrWhiteSpace(range)
            ? "30d"
            : range.Trim().ToLowerInvariant() switch
            {
                "7d" => "7d",
                "30d" => "30d",
                "90d" => "90d",
                "all" => "all",
                _ => "30d"
            };

    private static string? NormalizeOptionalText(string? value) =>
        string.IsNullOrWhiteSpace(value) ? null : value.Trim();
}
