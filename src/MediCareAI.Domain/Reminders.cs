using System.Globalization;

namespace MediCareAI.Domain;

public sealed record PersonalReminder(
    Guid Id,
    string OwnerUsername,
    string Title,
    string? Notes,
    string Category,
    string? ExamScope,
    string ScheduleType,
    string TimeZoneId,
    string? LocalTime,
    IReadOnlyList<int> DaysOfWeek,
    int? IntervalMinutes,
    DateTimeOffset NextDueAtUtc,
    DateTimeOffset? SnoozedUntilUtc,
    DateTimeOffset? LastTriggeredAtUtc,
    DateTimeOffset? LastAnnouncedAtUtc,
    DateTimeOffset? LastCompletedAtUtc,
    DateTimeOffset? LastDismissedAtUtc,
    int MissedCount,
    bool Enabled,
    string Status,
    Guid? LinkedSummaryId,
    string? LinkedSymptom,
    string? IdempotencyKey,
    DateTimeOffset CreatedAtUtc,
    DateTimeOffset UpdatedAtUtc,
    int Version = 1,
    DateTimeOffset? ReservedUntilUtc = null,
    string? ReservedToken = null,
    string? AnnouncedOccurrenceKey = null);

public sealed record ReminderListResponse(
    IReadOnlyList<PersonalReminder> Items,
    int DueCount,
    int UpcomingCount,
    DateTimeOffset ServerTimeUtc);

public sealed record ReminderDueClaimResult(
    IReadOnlyList<PersonalReminder> Claimed,
    int TotalDueCount,
    DateTimeOffset ServerTimeUtc);

public sealed record ReminderReservationResult(
    string? ReservationToken,
    DateTimeOffset? ExpiresAtUtc,
    IReadOnlyList<PersonalReminder> Reserved,
    int TotalDueCount,
    DateTimeOffset ServerTimeUtc);

public sealed record ReminderDeliveryAckResult(
    IReadOnlyList<Guid> AcknowledgedIds,
    DateTimeOffset ServerTimeUtc);

public sealed record SymptomFollowUpCheckIn(
    Guid Id,
    string OwnerUsername,
    string SymptomKey,
    string SymptomLabelAr,
    string Status,
    string? Note,
    Guid? SourceSummaryId,
    DateTimeOffset RecordedAtUtc);

public sealed record FollowUpSymptomItem(
    string SymptomKey,
    string SymptomLabelAr,
    DateTimeOffset ReportedAtUtc,
    Guid SourceSummaryId,
    string SourceSummaryTitle,
    string LatestStatus,
    DateTimeOffset? LatestCheckInAtUtc,
    string? LatestNote,
    string FollowUpPromptAr);

public sealed record PersonalFollowUpOverview(
    DateTimeOffset ServerTimeUtc,
    IReadOnlyList<FollowUpSymptomItem> RecentSymptoms,
    IReadOnlyList<SymptomFollowUpCheckIn> RecentCheckIns,
    LatestConfirmedExamResult LatestConfirmedExam,
    ExamComparison? PreviousComparison,
    IReadOnlyList<PersonalReminder> DueReminders,
    IReadOnlyList<PersonalReminder> UpcomingReminders,
    string EducationalNoteAr);

/// <summary>
/// Pure, deterministic scheduling, timezone conversion, recurrence advancement,
/// and validation rules for Personal Reminders (zero external dependencies).
/// </summary>
public static class ReminderScheduleRule
{
    public const int MaxTitleLength = 160;
    public const int MaxNotesLength = 500;
    public const int MaxRemindersPerUser = 100;
    public const int MinIntervalMinutes = 5;
    public const int MaxIntervalMinutes = 43200; // 30 days
    public const int MinSnoozeMinutes = 1;
    public const int MaxSnoozeMinutes = 1440; // 24 hours
    public const string DefaultTimeZoneId = "UTC";

    public static readonly string[] ValidCategories =
        ["examination", "symptom_followup", "appointment", "custom"];

    public static readonly string[] ValidScheduleTypes =
        ["once", "daily", "weekly", "custom"];

    public static readonly string[] ValidFollowUpStatuses =
        ["improved", "persisted", "changed", "worsened"];

    public static string? NormalizeCategory(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return "custom";
        var norm = raw.Trim().ToLowerInvariant();
        return ValidCategories.Contains(norm, StringComparer.Ordinal) ? norm : null;
    }

    public static string? NormalizeScheduleType(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return "once";
        var norm = raw.Trim().ToLowerInvariant();
        return ValidScheduleTypes.Contains(norm, StringComparer.Ordinal) ? norm : null;
    }

    public static string? NormalizeFollowUpStatus(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        var norm = raw.Trim().ToLowerInvariant();
        return ValidFollowUpStatuses.Contains(norm, StringComparer.Ordinal) ? norm : null;
    }

    public static bool TryParseLocalTime(string? localTime, out TimeOnly parsed)
    {
        parsed = default;
        if (string.IsNullOrWhiteSpace(localTime)) return false;
        return TimeOnly.TryParseExact(
            localTime.Trim(),
            ["HH:mm", "H:mm"],
            CultureInfo.InvariantCulture,
            DateTimeStyles.None,
            out parsed);
    }

    public static bool TryResolveTimeZone(string? rawTimeZoneId, out TimeZoneInfo tz, out string canonicalId)
    {
        var id = string.IsNullOrWhiteSpace(rawTimeZoneId) ? DefaultTimeZoneId : rawTimeZoneId.Trim();
        if (string.Equals(id, "UTC", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(id, "Etc/UTC", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(id, "Z", StringComparison.OrdinalIgnoreCase))
        {
            tz = TimeZoneInfo.Utc;
            canonicalId = "UTC";
            return true;
        }

        // Support fixed offset strings such as "+03:00", "-05:00", "UTC+03:00", "UTC+3"
        if (TryParseFixedOffset(id, out var offset, out var normalizedOffsetId))
        {
            tz = TimeZoneInfo.CreateCustomTimeZone(normalizedOffsetId, offset, normalizedOffsetId, normalizedOffsetId);
            canonicalId = normalizedOffsetId;
            return true;
        }

        if (TimeZoneInfo.TryFindSystemTimeZoneById(id, out var found))
        {
            tz = found;
            canonicalId = id;
            return true;
        }

        tz = TimeZoneInfo.Utc;
        canonicalId = DefaultTimeZoneId;
        return false;
    }

    private static bool TryParseFixedOffset(string raw, out TimeSpan offset, out string canonicalId)
    {
        offset = TimeSpan.Zero;
        canonicalId = "UTC";
        var s = raw.StartsWith("UTC", StringComparison.OrdinalIgnoreCase) ? raw[3..].Trim() : raw;
        if (s.Length < 2 || (s[0] != '+' && s[0] != '-'))
            return false;

        var sign = s[0] == '-' ? -1 : 1;
        var body = s[1..];
        int hours;
        int minutes = 0;
        var parts = body.Split(':');
        if (parts.Length == 1)
        {
            if (!int.TryParse(parts[0], NumberStyles.None, CultureInfo.InvariantCulture, out hours))
                return false;
        }
        else if (parts.Length == 2)
        {
            if (!int.TryParse(parts[0], NumberStyles.None, CultureInfo.InvariantCulture, out hours) ||
                !int.TryParse(parts[1], NumberStyles.None, CultureInfo.InvariantCulture, out minutes))
                return false;
        }
        else
        {
            return false;
        }

        if (hours > 14 || minutes > 59 || (hours == 14 && minutes > 0))
            return false;

        offset = new TimeSpan(sign * hours, sign * minutes, 0);
        canonicalId = $"{(sign < 0 ? "-" : "+")}{hours:00}:{minutes:00}";
        return true;
    }

    /// <summary>
    /// Converts a wall-clock local DateTime in the specified TimeZoneInfo into an unambiguous UTC DateTimeOffset.
    /// Invalid DST-gap times advance deterministically by 1 hour; ambiguous fall-back times pick the standard offset.
    /// </summary>
    public static DateTimeOffset ConvertLocalToUtc(DateTime unspecifiedLocal, TimeZoneInfo tz)
    {
        var local = DateTime.SpecifyKind(unspecifiedLocal, DateTimeKind.Unspecified);
        if (tz.IsInvalidTime(local))
        {
            local = local.AddHours(1);
        }

        TimeSpan offset;
        if (tz.IsAmbiguousTime(local))
        {
            var offsets = tz.GetAmbiguousTimeOffsets(local);
            offset = offsets.Min();
        }
        else
        {
            offset = tz.GetUtcOffset(local);
        }

        return new DateTimeOffset(local, offset).ToUniversalTime();
    }

    public static DateTimeOffset EffectiveDueAtUtc(PersonalReminder reminder) =>
        reminder.SnoozedUntilUtc ?? reminder.NextDueAtUtc;

    public static string BuildOccurrenceKey(PersonalReminder reminder) =>
        EffectiveDueAtUtc(reminder).ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);

    public static bool IsDueAt(PersonalReminder reminder, DateTimeOffset nowUtc)
    {
        if (!reminder.Enabled) return false;
        if (reminder.Status is "completed" or "dismissed" or "disabled") return false;
        return EffectiveDueAtUtc(reminder) <= nowUtc;
    }

    public static bool IsUnannouncedDueAt(PersonalReminder reminder, DateTimeOffset nowUtc)
    {
        if (!IsDueAt(reminder, nowUtc)) return false;
        var occurrenceKey = BuildOccurrenceKey(reminder);
        if (string.Equals(reminder.AnnouncedOccurrenceKey, occurrenceKey, StringComparison.Ordinal))
            return false;
        var effectiveDue = EffectiveDueAtUtc(reminder);
        return !reminder.LastAnnouncedAtUtc.HasValue || reminder.LastAnnouncedAtUtc.Value < effectiveDue;
    }

    public static bool IsReservableDueAt(PersonalReminder reminder, DateTimeOffset nowUtc)
    {
        if (!IsUnannouncedDueAt(reminder, nowUtc)) return false;
        return !reminder.ReservedUntilUtc.HasValue || reminder.ReservedUntilUtc.Value <= nowUtc;
    }

    /// <summary>
    /// Computes the first scheduled UTC timestamp from explicit UTC, local date+time, or recurring schedule rules.
    /// </summary>
    public static DateTimeOffset ComputeInitialDueUtc(
        string scheduleType,
        TimeZoneInfo tz,
        DateTimeOffset nowUtc,
        DateTimeOffset? scheduledAtUtc,
        string? localDate,
        TimeOnly? localTime,
        IReadOnlyList<int> daysOfWeek,
        int? intervalMinutes)
    {
        if (scheduledAtUtc.HasValue)
            return scheduledAtUtc.Value.ToUniversalTime();

        if (!string.IsNullOrWhiteSpace(localDate) && localTime.HasValue &&
            DateOnly.TryParseExact(localDate.Trim(), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out var dateOnly))
        {
            return ConvertLocalToUtc(dateOnly.ToDateTime(localTime.Value), tz);
        }

        if (scheduleType == "daily" && localTime.HasValue)
        {
            var localNow = TimeZoneInfo.ConvertTime(nowUtc, tz);
            var todayCandidate = ConvertLocalToUtc(DateOnly.FromDateTime(localNow.DateTime).ToDateTime(localTime.Value), tz);
            return todayCandidate > nowUtc
                ? todayCandidate
                : ConvertLocalToUtc(DateOnly.FromDateTime(localNow.DateTime).AddDays(1).ToDateTime(localTime.Value), tz);
        }

        if (scheduleType == "weekly" && localTime.HasValue && daysOfWeek.Count > 0)
        {
            var allowed = new HashSet<int>(daysOfWeek);
            var localNow = TimeZoneInfo.ConvertTime(nowUtc, tz);
            var startDate = DateOnly.FromDateTime(localNow.DateTime);
            for (int addDays = 0; addDays <= 7; addDays++)
            {
                var candidateDate = startDate.AddDays(addDays);
                if (!allowed.Contains((int)candidateDate.DayOfWeek)) continue;
                var utc = ConvertLocalToUtc(candidateDate.ToDateTime(localTime.Value), tz);
                if (utc > nowUtc) return utc;
            }
        }

        if (scheduleType == "custom" && intervalMinutes.HasValue && intervalMinutes.Value >= MinIntervalMinutes)
        {
            return nowUtc.AddMinutes(intervalMinutes.Value);
        }

        return nowUtc.AddHours(1);
    }

    /// <summary>
    /// Advances a recurring reminder strictly past <paramref name="afterUtc"/>, returning both the next
    /// future occurrence UTC and how many intermediate occurrences were skipped (safe missed-reminder handling).
    /// Returns null for one-time ('once') reminders.
    /// </summary>
    public static (DateTimeOffset? NextUtc, int SkippedCount) ComputeNextOccurrenceUtc(
        PersonalReminder reminder,
        DateTimeOffset afterUtc)
    {
        if (string.Equals(reminder.ScheduleType, "once", StringComparison.Ordinal))
            return (null, 0);

        TryResolveTimeZone(reminder.TimeZoneId, out var tz, out _);

        if (string.Equals(reminder.ScheduleType, "daily", StringComparison.Ordinal) &&
            TryParseLocalTime(reminder.LocalTime, out var dailyTime))
        {
            var localAnchor = TimeZoneInfo.ConvertTime(reminder.NextDueAtUtc, tz);
            var localAfter = TimeZoneInfo.ConvertTime(afterUtc, tz);
            var anchorDate = DateOnly.FromDateTime(localAnchor.DateTime);
            var afterDate = DateOnly.FromDateTime(localAfter.DateTime);

            var nextDate = afterDate >= anchorDate ? afterDate : anchorDate;
            var candidate = ConvertLocalToUtc(nextDate.ToDateTime(dailyTime), tz);
            while (candidate <= afterUtc)
            {
                nextDate = nextDate.AddDays(1);
                candidate = ConvertLocalToUtc(nextDate.ToDateTime(dailyTime), tz);
            }

            var daysBetween = nextDate.DayNumber - anchorDate.DayNumber;
            var skipped = Math.Max(0, daysBetween - 1);
            return (candidate, skipped);
        }

        if (string.Equals(reminder.ScheduleType, "weekly", StringComparison.Ordinal) &&
            TryParseLocalTime(reminder.LocalTime, out var weeklyTime) &&
            reminder.DaysOfWeek.Count > 0)
        {
            var allowed = new HashSet<int>(reminder.DaysOfWeek);
            var localAnchor = TimeZoneInfo.ConvertTime(reminder.NextDueAtUtc, tz);
            var localAfter = TimeZoneInfo.ConvertTime(afterUtc, tz);
            var anchorDate = DateOnly.FromDateTime(localAnchor.DateTime);
            var afterDate = DateOnly.FromDateTime(localAfter.DateTime);

            // Count skipped occurrences cleanly (bounded to 365 days for O(1) safety)
            int skipped = 0;
            if (afterDate > anchorDate)
            {
                var scanStart = anchorDate.AddDays(1);
                var scanDays = Math.Min(365, afterDate.DayNumber - scanStart.DayNumber + 1);
                for (int d = 0; d < scanDays; d++)
                {
                    var probeDate = scanStart.AddDays(d);
                    if (!allowed.Contains((int)probeDate.DayOfWeek)) continue;
                    var probeUtc = ConvertLocalToUtc(probeDate.ToDateTime(weeklyTime), tz);
                    if (probeUtc > reminder.NextDueAtUtc && probeUtc <= afterUtc)
                        skipped++;
                }
            }

            var startSearch = afterDate >= anchorDate ? afterDate : anchorDate;
            for (int addDays = 0; addDays <= 14; addDays++)
            {
                var candidateDate = startSearch.AddDays(addDays);
                if (!allowed.Contains((int)candidateDate.DayOfWeek)) continue;
                var candidate = ConvertLocalToUtc(candidateDate.ToDateTime(weeklyTime), tz);
                if (candidate > afterUtc)
                    return (candidate, skipped);
            }
            return (null, skipped);
        }

        if (string.Equals(reminder.ScheduleType, "custom", StringComparison.Ordinal) &&
            reminder.IntervalMinutes is int interval && interval >= MinIntervalMinutes)
        {
            var step = TimeSpan.FromMinutes(interval);
            if (afterUtc < reminder.NextDueAtUtc)
                return (reminder.NextDueAtUtc.Add(step), 0);

            var elapsedTicks = afterUtc.UtcTicks - reminder.NextDueAtUtc.UtcTicks;
            var wholeSteps = (elapsedTicks / step.Ticks) + 1;
            var next = reminder.NextDueAtUtc.AddTicks(wholeSteps * step.Ticks);
            var skipped = (int)Math.Clamp(wholeSteps - 1, 0, int.MaxValue);
            return (next, skipped);
        }

        return (null, 0);
    }

    /// <summary>
    /// Computes how many recurring occurrences were missed up to <paramref name="nowUtc"/> without advancing NextDueAtUtc yet.
    /// Used when displaying a due reminder after downtime/restart so the user sees one clean due notice, never a flood.
    /// </summary>
    public static int CountMissedOccurrences(PersonalReminder reminder, DateTimeOffset nowUtc)
    {
        if (string.Equals(reminder.ScheduleType, "once", StringComparison.Ordinal))
            return 0;
        var effectiveDue = EffectiveDueAtUtc(reminder);
        if (effectiveDue >= nowUtc) return 0;
        var (_, skipped) = ComputeNextOccurrenceUtc(reminder, nowUtc);
        return skipped;
    }
}
