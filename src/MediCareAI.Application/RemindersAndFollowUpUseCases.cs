using System.Globalization;
using MediCareAI.Domain;

namespace MediCareAI.Application;

public sealed record ReminderMutationOutcome(
    bool Success,
    PersonalReminder? Reminder = null,
    bool Created = false,
    bool NotFound = false,
    bool CapacityExceeded = false,
    bool VersionConflict = false,
    Dictionary<string, string[]>? ValidationErrors = null);

public sealed record FollowUpCheckInOutcome(
    bool Success,
    SymptomFollowUpCheckIn? CheckIn = null,
    Dictionary<string, string[]>? ValidationErrors = null);

/// <summary>
/// Deterministic, strictly owner-isolated personal reminders and health follow-up use cases.
/// All capacity checks, due transitions, user mutations, and delivery reservations/acks execute
/// atomically inside serialized persistence transactions with version checks so stale writes
/// can never overwrite concurrent snooze, completion, dismissal, deletion, or schedule edits.
/// </summary>
public sealed class RemindersAndFollowUpUseCases(
    ISimulationStore store,
    HealthRecordsUseCases records,
    IRealtimeEventBus? events = null,
    TimeProvider? clock = null)
{
    public const string EducationalFollowUpNoteAr =
        "هذه المتابعة والتذكيرات أداة تنظيمية وتوعوية ضمن النموذج الجامعي «يرعاني — نرعاك بين أهلك». لا تُعد القراءات التجريبية تشخيصًا طبيًا أو دليلًا سريريًا على التحسن، ولا يضع التطبيق جداول أدوية أو جرعات.";

    public const int DefaultReservationSeconds = 45;
    public const int MinReservationSeconds = 5;
    public const int MaxReservationSeconds = 120;

    private readonly TimeProvider _clock = clock ?? TimeProvider.System;

    public DateTimeOffset NowUtc() => _clock.GetUtcNow();

    public ReminderListResponse ListReminders(string ownerUsername, string? statusFilter = null, bool includeCompleted = true)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = NowUtc();
        var raw = store.ListReminders(owner);
        var evaluated = new List<PersonalReminder>(raw.Count);
        foreach (var item in raw)
        {
            // G5: Skip per-row DB write check when reminder is not currently due (avoids N+1 transactions).
            if (ReminderScheduleRule.IsDueAt(item, nowUtc))
            {
                var latest = EvaluateAndPersistDueState(owner, item.Id, nowUtc, publishDueEvent: false) ?? item;
                evaluated.Add(latest);
            }
            else
            {
                evaluated.Add(item);
            }
        }

        var dueCount = evaluated.Count(r => ReminderScheduleRule.IsDueAt(r, nowUtc));
        var upcomingCount = evaluated.Count(r =>
            r.Enabled &&
            r.Status is "scheduled" or "snoozed" &&
            ReminderScheduleRule.EffectiveDueAtUtc(r) > nowUtc);

        IEnumerable<PersonalReminder> filtered = evaluated;
        if (!includeCompleted)
            filtered = filtered.Where(r => r.Status is not ("completed" or "dismissed"));

        var normFilter = statusFilter?.Trim().ToLowerInvariant();
        if (!string.IsNullOrEmpty(normFilter) && normFilter != "all")
        {
            filtered = normFilter == "due"
                ? filtered.Where(r => ReminderScheduleRule.IsDueAt(r, nowUtc))
                : normFilter == "upcoming"
                    ? filtered.Where(r => r.Enabled && ReminderScheduleRule.EffectiveDueAtUtc(r) > nowUtc && r.Status is "scheduled" or "snoozed")
                    : filtered.Where(r => string.Equals(r.Status, normFilter, StringComparison.OrdinalIgnoreCase));
        }

        var ordered = filtered
            .OrderByDescending(r => ReminderScheduleRule.IsDueAt(r, nowUtc))
            .ThenByDescending(r => r.Enabled)
            .ThenBy(r => ReminderScheduleRule.EffectiveDueAtUtc(r))
            .ToArray();

        return new ReminderListResponse(ordered, dueCount, upcomingCount, nowUtc);
    }

    public ReminderListResponse GetDueReminders(string ownerUsername, bool unannouncedOnly = false)
    {
        var list = ListReminders(ownerUsername, "due", includeCompleted: false);
        if (!unannouncedOnly) return list;

        var nowUtc = list.ServerTimeUtc;
        var filtered = list.Items.Where(r => ReminderScheduleRule.IsUnannouncedDueAt(r, nowUtc)).ToArray();
        return new ReminderListResponse(filtered, list.DueCount, list.UpcomingCount, nowUtc);
    }

    /// <summary>
    /// Backward-compatible atomic immediate claim for due reminders (marks occurrence announced).
    /// Prefer ReserveDueReminders -> AcknowledgeReminderDelivery / ReleaseReminderReservation
    /// for recoverable proactive voice delivery.
    /// </summary>
    public ReminderDueClaimResult ClaimDueReminders(string ownerUsername, IReadOnlyList<Guid>? reminderIds = null)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = NowUtc();
        var existing = store.ListReminders(owner);
        int totalDue = 0;
        foreach (var item in existing)
        {
            var evaluated = EvaluateAndPersistDueState(owner, item.Id, nowUtc, publishDueEvent: false) ?? item;
            if (ReminderScheduleRule.IsDueAt(evaluated, nowUtc)) totalDue++;
        }

        var claimed = store.ClaimUnannouncedDueReminders(owner, nowUtc, reminderIds);
        return new ReminderDueClaimResult(claimed, totalDue, nowUtc);
    }

    /// <summary>
    /// Atomically reserves currently due, unannounced, unreserved reminders with a bounded TTL
    /// and unique reservation token. If playback is preempted or the tab crashes before ack,
    /// the reservation can be released immediately or expires safely for retry.
    /// </summary>
    public ReminderReservationResult ReserveDueReminders(
        string ownerUsername,
        IReadOnlyList<Guid>? reminderIds = null,
        int? reservationSeconds = null)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = NowUtc();
        var ttlSeconds = Math.Clamp(reservationSeconds ?? DefaultReservationSeconds, MinReservationSeconds, MaxReservationSeconds);
        foreach (var item in store.ListReminders(owner))
        {
            EvaluateAndPersistDueState(owner, item.Id, nowUtc, publishDueEvent: false);
        }

        return store.ReserveDueReminders(owner, nowUtc, TimeSpan.FromSeconds(ttlSeconds), reminderIds);
    }

    /// <summary>
    /// Confirms that an audible/visible proactive announcement started for the reserved occurrence,
    /// stamping AnnouncedOccurrenceKey and LastAnnouncedAtUtc atomically.
    /// </summary>
    public ReminderDeliveryAckResult AcknowledgeReminderDelivery(
        string ownerUsername,
        string? reservationToken,
        IReadOnlyList<Guid>? reminderIds = null)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = NowUtc();
        if (string.IsNullOrWhiteSpace(reservationToken))
            return new ReminderDeliveryAckResult([], nowUtc);

        var acked = store.AcknowledgeReminderDelivery(owner, reservationToken.Trim(), nowUtc, reminderIds);
        return new ReminderDeliveryAckResult(acked, nowUtc);
    }

    /// <summary>
    /// Releases an active reservation immediately when priority changes before announcement
    /// (e.g. emergency, exam start, mic suspension, active conversation, mute) so the reminder
    /// remains safely retryable once the user is idle again.
    /// </summary>
    public ReminderDeliveryAckResult ReleaseReminderReservation(
        string ownerUsername,
        string? reservationToken,
        IReadOnlyList<Guid>? reminderIds = null)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = NowUtc();
        if (string.IsNullOrWhiteSpace(reservationToken))
            return new ReminderDeliveryAckResult([], nowUtc);

        var released = store.ReleaseReminderReservation(owner, reservationToken.Trim(), nowUtc, reminderIds);
        return new ReminderDeliveryAckResult(released, nowUtc);
    }

    public ReminderMutationOutcome CreateReminder(string ownerUsername, CreateReminderRequest input)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = NowUtc();
        var errors = new Dictionary<string, string[]>();

        var title = input.Title?.Trim();
        if (string.IsNullOrEmpty(title))
            errors["title"] = ["Reminder title is required."];
        else if (title.Length > ReminderScheduleRule.MaxTitleLength)
            errors["title"] = [$"Title must not exceed {ReminderScheduleRule.MaxTitleLength} characters."];
        else if (ContainsControlChars(title))
            errors["title"] = ["Title contains disallowed control characters."];

        var notes = string.IsNullOrWhiteSpace(input.Notes) ? null : input.Notes.Trim();
        if (notes is not null && notes.Length > ReminderScheduleRule.MaxNotesLength)
            errors["notes"] = [$"Notes must not exceed {ReminderScheduleRule.MaxNotesLength} characters."];
        else if (notes is not null && ContainsControlChars(notes))
            errors["notes"] = ["Notes contain disallowed control characters."];

        var category = ReminderScheduleRule.NormalizeCategory(input.Category);
        if (category is null)
            errors["category"] = ["Category must be examination, symptom_followup, appointment, or custom."];

        var scheduleType = ReminderScheduleRule.NormalizeScheduleType(input.ScheduleType);
        if (scheduleType is null)
            errors["scheduleType"] = ["ScheduleType must be once, daily, weekly, or custom."];

        var requestedTz = string.IsNullOrWhiteSpace(input.TimeZoneId)
            ? store.GetUserPreferences(owner).PreferredTimeZoneId ?? ReminderScheduleRule.DefaultTimeZoneId
            : input.TimeZoneId.Trim();
        if (!ReminderScheduleRule.TryResolveTimeZone(requestedTz, out var tz, out var canonicalTzId))
            errors["timeZoneId"] = ["Unsupported or invalid timezone identifier."];

        TimeOnly? parsedLocalTime = null;
        string? normalizedLocalTime = null;
        if (!string.IsNullOrWhiteSpace(input.LocalTime))
        {
            if (!ReminderScheduleRule.TryParseLocalTime(input.LocalTime, out var t))
                errors["localTime"] = ["LocalTime must be formatted as HH:mm."];
            else
            {
                parsedLocalTime = t;
                normalizedLocalTime = t.ToString("HH:mm", CultureInfo.InvariantCulture);
            }
        }

        var daysOfWeek = (input.DaysOfWeek ?? Array.Empty<int>())
            .Distinct()
            .OrderBy(d => d)
            .ToArray();
        if (daysOfWeek.Any(d => d < 0 || d > 6))
            errors["daysOfWeek"] = ["DaysOfWeek values must be 0 (Sunday) through 6 (Saturday)."];

        if (scheduleType == "once")
        {
            var hasExplicitUtc = input.ScheduledAtUtc.HasValue;
            var hasLocalDateTime = !string.IsNullOrWhiteSpace(input.LocalDate) && parsedLocalTime.HasValue;
            if (!hasExplicitUtc && !hasLocalDateTime)
                errors["scheduledAtUtc"] = ["One-time reminders require scheduledAtUtc or both localDate (yyyy-MM-dd) and localTime (HH:mm)."];
            if (!string.IsNullOrWhiteSpace(input.LocalDate) &&
                !DateOnly.TryParseExact(input.LocalDate.Trim(), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _))
                errors["localDate"] = ["LocalDate must be formatted as yyyy-MM-dd."];
        }
        else if (scheduleType == "daily")
        {
            if (!parsedLocalTime.HasValue && !input.ScheduledAtUtc.HasValue)
                errors["localTime"] = ["Daily reminders require localTime (HH:mm) or scheduledAtUtc."];
            if (!parsedLocalTime.HasValue && input.ScheduledAtUtc.HasValue)
            {
                var local = TimeZoneInfo.ConvertTime(input.ScheduledAtUtc.Value.ToUniversalTime(), tz);
                parsedLocalTime = TimeOnly.FromDateTime(local.DateTime);
                normalizedLocalTime = parsedLocalTime.Value.ToString("HH:mm", CultureInfo.InvariantCulture);
            }
        }
        else if (scheduleType == "weekly")
        {
            if (daysOfWeek.Length == 0)
                errors["daysOfWeek"] = ["Weekly reminders require at least one day of week (0-6)."];
            if (!parsedLocalTime.HasValue && !input.ScheduledAtUtc.HasValue)
                errors["localTime"] = ["Weekly reminders require localTime (HH:mm) or scheduledAtUtc."];
            if (!parsedLocalTime.HasValue && input.ScheduledAtUtc.HasValue)
            {
                var local = TimeZoneInfo.ConvertTime(input.ScheduledAtUtc.Value.ToUniversalTime(), tz);
                parsedLocalTime = TimeOnly.FromDateTime(local.DateTime);
                normalizedLocalTime = parsedLocalTime.Value.ToString("HH:mm", CultureInfo.InvariantCulture);
            }
        }
        else if (scheduleType == "custom")
        {
            if (input.IntervalMinutes is null or < ReminderScheduleRule.MinIntervalMinutes or > ReminderScheduleRule.MaxIntervalMinutes)
                errors["intervalMinutes"] = [$"Custom reminders require intervalMinutes between {ReminderScheduleRule.MinIntervalMinutes} and {ReminderScheduleRule.MaxIntervalMinutes}."];
        }

        string? examScope = null;
        if (category == "examination")
        {
            examScope = ExamScopeRule.Normalize(input.ExamScope);
        }

        Guid? validatedSummaryId = null;
        if (input.LinkedSummaryId is Guid sid && sid != Guid.Empty)
        {
            var ownedSummary = store.GetConversationSummary(owner, sid);
            if (ownedSummary is null)
                errors["linkedSummaryId"] = ["Linked conversation summary was not found."];
            else
                validatedSummaryId = sid;
        }

        var idemKey = string.IsNullOrWhiteSpace(input.IdempotencyKey) ? null : input.IdempotencyKey.Trim();
        if (idemKey is not null && idemKey.Length > 128)
            errors["idempotencyKey"] = ["IdempotencyKey must not exceed 128 characters."];

        if (errors.Count > 0)
            return new ReminderMutationOutcome(false, ValidationErrors: errors);

        var nextDueUtc = ReminderScheduleRule.ComputeInitialDueUtc(
            scheduleType!,
            tz,
            nowUtc,
            input.ScheduledAtUtc,
            input.LocalDate,
            parsedLocalTime,
            daysOfWeek,
            input.IntervalMinutes);

        var initialStatus = !input.Enabled
            ? "disabled"
            : nextDueUtc <= nowUtc
                ? "due"
                : "scheduled";

        var entity = new PersonalReminder(
            Id: Guid.NewGuid(),
            OwnerUsername: owner,
            Title: title!,
            Notes: notes,
            Category: category!,
            ExamScope: examScope,
            ScheduleType: scheduleType!,
            TimeZoneId: canonicalTzId,
            LocalTime: normalizedLocalTime,
            DaysOfWeek: daysOfWeek,
            IntervalMinutes: scheduleType == "custom" ? input.IntervalMinutes : null,
            NextDueAtUtc: nextDueUtc,
            SnoozedUntilUtc: null,
            LastTriggeredAtUtc: initialStatus == "due" ? nowUtc : null,
            LastAnnouncedAtUtc: null,
            LastCompletedAtUtc: null,
            LastDismissedAtUtc: null,
            MissedCount: 0,
            Enabled: input.Enabled,
            Status: initialStatus,
            LinkedSummaryId: validatedSummaryId,
            LinkedSymptom: string.IsNullOrWhiteSpace(input.LinkedSymptom) ? null : input.LinkedSymptom.Trim(),
            IdempotencyKey: idemKey,
            CreatedAtUtc: nowUtc,
            UpdatedAtUtc: nowUtc,
            Version: 1);

        // Atomic capacity + idempotency replay check inside the persistence transaction.
        var (stored, created, capacityExceeded) = store.CreateReminder(entity, ReminderScheduleRule.MaxRemindersPerUser);
        if (capacityExceeded || stored is null)
            return new ReminderMutationOutcome(false, CapacityExceeded: true);

        if (created)
        {
            events?.PublishReminder(stored, isDueNotification: initialStatus == "due");
        }
        return new ReminderMutationOutcome(true, stored, Created: created);
    }

    public ReminderMutationOutcome UpdateReminder(string ownerUsername, Guid id, UpdateReminderRequest input)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = NowUtc();
        Dictionary<string, string[]>? validationErrors = null;

        var result = store.MutateReminder(owner, id, existing =>
        {
            var errors = new Dictionary<string, string[]>();

            var title = input.Title is null ? existing.Title : input.Title.Trim();
            if (string.IsNullOrEmpty(title))
                errors["title"] = ["Reminder title cannot be blank."];
            else if (title.Length > ReminderScheduleRule.MaxTitleLength)
                errors["title"] = [$"Title must not exceed {ReminderScheduleRule.MaxTitleLength} characters."];
            else if (ContainsControlChars(title))
                errors["title"] = ["Title contains disallowed control characters."];

            var notes = input.Notes is null
                ? existing.Notes
                : string.IsNullOrWhiteSpace(input.Notes) ? null : input.Notes.Trim();
            if (notes is not null && notes.Length > ReminderScheduleRule.MaxNotesLength)
                errors["notes"] = [$"Notes must not exceed {ReminderScheduleRule.MaxNotesLength} characters."];
            else if (notes is not null && ContainsControlChars(notes))
                errors["notes"] = ["Notes contain disallowed control characters."];

            var category = input.Category is null
                ? existing.Category
                : ReminderScheduleRule.NormalizeCategory(input.Category);
            if (category is null)
                errors["category"] = ["Invalid category."];

            var scheduleType = input.ScheduleType is null
                ? existing.ScheduleType
                : ReminderScheduleRule.NormalizeScheduleType(input.ScheduleType);
            if (scheduleType is null)
                errors["scheduleType"] = ["Invalid scheduleType."];

            var tzRaw = input.TimeZoneId ?? existing.TimeZoneId;
            if (!ReminderScheduleRule.TryResolveTimeZone(tzRaw, out var tz, out var canonicalTzId))
                errors["timeZoneId"] = ["Unsupported or invalid timezone identifier."];

            var localTimeStr = input.LocalTime is null ? existing.LocalTime : input.LocalTime.Trim();
            TimeOnly? parsedLocalTime = null;
            if (!string.IsNullOrWhiteSpace(localTimeStr))
            {
                if (!ReminderScheduleRule.TryParseLocalTime(localTimeStr, out var t))
                    errors["localTime"] = ["LocalTime must be formatted as HH:mm."];
                else
                {
                    parsedLocalTime = t;
                    localTimeStr = t.ToString("HH:mm", CultureInfo.InvariantCulture);
                }
            }
            else
            {
                localTimeStr = null;
            }

            var daysOfWeek = input.DaysOfWeek is null
                ? existing.DaysOfWeek
                : input.DaysOfWeek.Distinct().OrderBy(d => d).ToArray();
            if (daysOfWeek.Any(d => d < 0 || d > 6))
                errors["daysOfWeek"] = ["DaysOfWeek values must be 0 through 6."];

            var intervalMinutes = input.IntervalMinutes ?? existing.IntervalMinutes;
            if (scheduleType == "weekly" && daysOfWeek.Count == 0)
                errors["daysOfWeek"] = ["Weekly reminders require at least one day of week."];
            if (scheduleType == "custom" &&
                (intervalMinutes is null || intervalMinutes < ReminderScheduleRule.MinIntervalMinutes || intervalMinutes > ReminderScheduleRule.MaxIntervalMinutes))
                errors["intervalMinutes"] = [$"Custom reminders require intervalMinutes between {ReminderScheduleRule.MinIntervalMinutes} and {ReminderScheduleRule.MaxIntervalMinutes}."];

            if (!string.IsNullOrWhiteSpace(input.LocalDate) &&
                !DateOnly.TryParseExact(input.LocalDate.Trim(), "yyyy-MM-dd", CultureInfo.InvariantCulture, DateTimeStyles.None, out _))
                errors["localDate"] = ["LocalDate must be formatted as yyyy-MM-dd."];

            if (errors.Count > 0)
            {
                validationErrors = errors;
                return null;
            }

            var scheduleChanged =
                (input.ScheduleType is not null && !string.Equals(scheduleType, existing.ScheduleType, StringComparison.Ordinal)) ||
                (input.TimeZoneId is not null && !string.Equals(canonicalTzId, existing.TimeZoneId, StringComparison.Ordinal)) ||
                input.ScheduledAtUtc.HasValue ||
                !string.IsNullOrWhiteSpace(input.LocalDate) ||
                (input.LocalTime is not null && !string.Equals(localTimeStr, existing.LocalTime, StringComparison.Ordinal)) ||
                (input.DaysOfWeek is not null && !daysOfWeek.SequenceEqual(existing.DaysOfWeek)) ||
                (input.IntervalMinutes.HasValue && input.IntervalMinutes != existing.IntervalMinutes);

            var enabledToggled = input.Enabled.HasValue && input.Enabled.Value != existing.Enabled;
            var enabled = input.Enabled ?? existing.Enabled;

            // P26-G0: Metadata-only edits MUST preserve completed, dismissed, disabled, and snoozed states!
            if (!scheduleChanged && !enabledToggled)
            {
                return existing with
                {
                    Title = title,
                    Notes = notes,
                    Category = category!,
                    ExamScope = category == "examination" ? ExamScopeRule.Normalize(input.ExamScope ?? existing.ExamScope) : null,
                    UpdatedAtUtc = nowUtc
                };
            }

            DateTimeOffset nextDueUtc = existing.NextDueAtUtc;
            if (scheduleChanged)
            {
                nextDueUtc = ReminderScheduleRule.ComputeInitialDueUtc(
                    scheduleType!,
                    tz,
                    nowUtc,
                    input.ScheduledAtUtc,
                    input.LocalDate,
                    parsedLocalTime,
                    daysOfWeek,
                    intervalMinutes);
            }
            else if (enabledToggled && enabled && existing.ScheduleType != "once" && nextDueUtc <= nowUtc)
            {
                var (futureUtc, _) = ReminderScheduleRule.ComputeNextOccurrenceUtc(existing, nowUtc);
                if (futureUtc.HasValue) nextDueUtc = futureUtc.Value;
            }

            string nextStatus;
            if (!enabled)
            {
                nextStatus = existing.Status is "completed" or "dismissed" && !scheduleChanged && !enabledToggled
                    ? existing.Status
                    : "disabled";
            }
            else if (scheduleChanged)
            {
                nextStatus = nextDueUtc <= nowUtc ? "due" : "scheduled";
            }
            else
            {
                // Enabled toggled false -> true without changing schedule
                nextStatus = nextDueUtc <= nowUtc ? "due" : "scheduled";
            }

            return existing with
            {
                Title = title,
                Notes = notes,
                Category = category!,
                ExamScope = category == "examination" ? ExamScopeRule.Normalize(input.ExamScope ?? existing.ExamScope) : null,
                ScheduleType = scheduleType!,
                TimeZoneId = canonicalTzId,
                LocalTime = localTimeStr,
                DaysOfWeek = daysOfWeek,
                IntervalMinutes = scheduleType == "custom" ? intervalMinutes : null,
                NextDueAtUtc = nextDueUtc,
                SnoozedUntilUtc = null,
                LastAnnouncedAtUtc = scheduleChanged ? null : existing.LastAnnouncedAtUtc,
                AnnouncedOccurrenceKey = scheduleChanged ? null : existing.AnnouncedOccurrenceKey,
                ReservedUntilUtc = null,
                ReservedToken = null,
                MissedCount = 0,
                Enabled = enabled,
                Status = nextStatus,
                UpdatedAtUtc = nowUtc
            };
        }, expectedVersion: input.ExpectedVersion);

        if (!result.Found) return new ReminderMutationOutcome(false, NotFound: true);
        if (result.VersionConflict) return new ReminderMutationOutcome(false, VersionConflict: true);
        if (validationErrors is not null) return new ReminderMutationOutcome(false, ValidationErrors: validationErrors);
        if (result.Reminder is null) return new ReminderMutationOutcome(false, NotFound: true);

        events?.PublishReminder(result.Reminder, isDueNotification: false);
        return new ReminderMutationOutcome(true, result.Reminder);
    }

    public ReminderMutationOutcome CompleteReminder(string ownerUsername, Guid id)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = NowUtc();
        var result = store.MutateReminder(owner, id, existing =>
        {
            var (nextUtc, _) = ReminderScheduleRule.ComputeNextOccurrenceUtc(existing, nowUtc);
            return nextUtc.HasValue
                ? existing with
                {
                    NextDueAtUtc = nextUtc.Value,
                    SnoozedUntilUtc = null,
                    LastCompletedAtUtc = nowUtc,
                    LastAnnouncedAtUtc = null,
                    AnnouncedOccurrenceKey = null,
                    ReservedUntilUtc = null,
                    ReservedToken = null,
                    MissedCount = 0,
                    Enabled = true,
                    Status = "scheduled",
                    UpdatedAtUtc = nowUtc
                }
                : existing with
                {
                    SnoozedUntilUtc = null,
                    LastCompletedAtUtc = nowUtc,
                    ReservedUntilUtc = null,
                    ReservedToken = null,
                    MissedCount = 0,
                    Enabled = false,
                    Status = "completed",
                    UpdatedAtUtc = nowUtc
                };
        });

        if (!result.Found || result.Reminder is null) return new ReminderMutationOutcome(false, NotFound: true);
        events?.PublishReminder(result.Reminder, isDueNotification: false);
        return new ReminderMutationOutcome(true, result.Reminder);
    }

    public ReminderMutationOutcome SnoozeReminder(string ownerUsername, Guid id, int minutes)
    {
        if (minutes < ReminderScheduleRule.MinSnoozeMinutes || minutes > ReminderScheduleRule.MaxSnoozeMinutes)
        {
            return new ReminderMutationOutcome(false, ValidationErrors: new Dictionary<string, string[]>
            {
                ["minutes"] = [$"Snooze duration must be between {ReminderScheduleRule.MinSnoozeMinutes} and {ReminderScheduleRule.MaxSnoozeMinutes} minutes."]
            });
        }

        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = NowUtc();
        var snoozeUntil = nowUtc.AddMinutes(minutes);
        var result = store.MutateReminder(owner, id, existing => existing with
        {
            SnoozedUntilUtc = snoozeUntil,
            LastAnnouncedAtUtc = null,
            AnnouncedOccurrenceKey = null,
            ReservedUntilUtc = null,
            ReservedToken = null,
            Enabled = true,
            Status = "snoozed",
            UpdatedAtUtc = nowUtc
        });

        if (!result.Found || result.Reminder is null) return new ReminderMutationOutcome(false, NotFound: true);
        events?.PublishReminder(result.Reminder, isDueNotification: false);
        return new ReminderMutationOutcome(true, result.Reminder);
    }

    public ReminderMutationOutcome DismissReminder(string ownerUsername, Guid id)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = NowUtc();
        var result = store.MutateReminder(owner, id, existing =>
        {
            var (nextUtc, _) = ReminderScheduleRule.ComputeNextOccurrenceUtc(existing, nowUtc);
            return nextUtc.HasValue
                ? existing with
                {
                    NextDueAtUtc = nextUtc.Value,
                    SnoozedUntilUtc = null,
                    LastDismissedAtUtc = nowUtc,
                    LastAnnouncedAtUtc = null,
                    AnnouncedOccurrenceKey = null,
                    ReservedUntilUtc = null,
                    ReservedToken = null,
                    MissedCount = 0,
                    Enabled = true,
                    Status = "scheduled",
                    UpdatedAtUtc = nowUtc
                }
                : existing with
                {
                    SnoozedUntilUtc = null,
                    LastDismissedAtUtc = nowUtc,
                    ReservedUntilUtc = null,
                    ReservedToken = null,
                    MissedCount = 0,
                    Enabled = false,
                    Status = "dismissed",
                    UpdatedAtUtc = nowUtc
                };
        });

        if (!result.Found || result.Reminder is null) return new ReminderMutationOutcome(false, NotFound: true);
        events?.PublishReminder(result.Reminder, isDueNotification: false);
        return new ReminderMutationOutcome(true, result.Reminder);
    }

    public ReminderMutationOutcome SetEnabled(string ownerUsername, Guid id, bool enabled)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = NowUtc();
        var result = store.MutateReminder(owner, id, existing =>
        {
            if (!enabled)
            {
                return existing with
                {
                    Enabled = false,
                    SnoozedUntilUtc = null,
                    ReservedUntilUtc = null,
                    ReservedToken = null,
                    Status = "disabled",
                    UpdatedAtUtc = nowUtc
                };
            }

            var nextDue = existing.NextDueAtUtc;
            if (existing.ScheduleType != "once" && nextDue <= nowUtc)
            {
                var (futureUtc, _) = ReminderScheduleRule.ComputeNextOccurrenceUtc(existing, nowUtc);
                if (futureUtc.HasValue) nextDue = futureUtc.Value;
            }
            return existing with
            {
                Enabled = true,
                NextDueAtUtc = nextDue,
                SnoozedUntilUtc = null,
                ReservedUntilUtc = null,
                ReservedToken = null,
                MissedCount = 0,
                Status = nextDue <= nowUtc ? "due" : "scheduled",
                UpdatedAtUtc = nowUtc
            };
        });

        if (!result.Found || result.Reminder is null) return new ReminderMutationOutcome(false, NotFound: true);
        events?.PublishReminder(result.Reminder, isDueNotification: false);
        return new ReminderMutationOutcome(true, result.Reminder);
    }

    public bool DeleteReminder(string ownerUsername, Guid id)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var existing = store.GetReminder(owner, id);
        if (existing is null) return false;
        var deleted = store.DeleteReminder(owner, id);
        if (deleted)
        {
            events?.PublishReminder(existing with { Enabled = false, Status = "deleted", UpdatedAtUtc = NowUtc() }, isDueNotification: false);
        }
        return deleted;
    }

    /// <summary>
    /// Periodic background sweep: transitions due reminders atomically inside MutateReminder
    /// so concurrent user snooze/complete/dismiss/delete/edit operations can NEVER be overwritten.
    /// </summary>
    public int EvaluateAllDueReminders()
    {
        var nowUtc = NowUtc();
        var enabled = store.ListAllEnabledReminders();
        int newlyDue = 0;
        foreach (var reminder in enabled)
        {
            if (!ReminderScheduleRule.IsDueAt(reminder, nowUtc)) continue;
            var effectiveDue = ReminderScheduleRule.EffectiveDueAtUtc(reminder);
            var alreadyTriggeredThisOccurrence =
                reminder.LastTriggeredAtUtc.HasValue && reminder.LastTriggeredAtUtc.Value >= effectiveDue;
            if (alreadyTriggeredThisOccurrence && reminder.Status == "due")
                continue;

            var transitioned = EvaluateAndPersistDueState(reminder.OwnerUsername, reminder.Id, nowUtc, publishDueEvent: true);
            if (transitioned is not null && transitioned.Status == "due")
                newlyDue++;
        }
        return newlyDue;
    }

    private PersonalReminder? EvaluateAndPersistDueState(string ownerUsername, Guid id, DateTimeOffset nowUtc, bool publishDueEvent)
    {
        bool transitionedToDue = false;
        var res = store.MutateReminder(ownerUsername, id, item =>
        {
            if (!item.Enabled || item.Status is "completed" or "dismissed" or "disabled")
                return null;

            if (!ReminderScheduleRule.IsDueAt(item, nowUtc))
                return null;

            var effectiveDue = ReminderScheduleRule.EffectiveDueAtUtc(item);
            var missed = ReminderScheduleRule.CountMissedOccurrences(item, nowUtc);
            var needsUpdate =
                item.Status != "due" ||
                !item.LastTriggeredAtUtc.HasValue ||
                item.LastTriggeredAtUtc.Value < effectiveDue ||
                item.MissedCount != missed;

            if (!needsUpdate) return null;

            transitionedToDue = true;
            return item with
            {
                Status = "due",
                LastTriggeredAtUtc = nowUtc,
                MissedCount = missed,
                UpdatedAtUtc = nowUtc
            };
        });

        if (transitionedToDue && publishDueEvent && res.Changed && res.Reminder is not null)
        {
            events?.PublishReminder(res.Reminder, isDueNotification: true);
        }
        return res.Found ? res.Reminder : null;
    }

    public PersonalFollowUpOverview GetPersonalFollowUp(string ownerUsername, string? deviceId = null)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var nowUtc = NowUtc();

        var summaries = store.ListConversationSummaries(owner, null, 15);
        var checkIns = store.ListFollowUpCheckIns(owner, 30);

        var latestCheckInByKey = new Dictionary<string, SymptomFollowUpCheckIn>(StringComparer.OrdinalIgnoreCase);
        foreach (var ci in checkIns.OrderByDescending(c => c.RecordedAtUtc))
        {
            if (!latestCheckInByKey.ContainsKey(ci.SymptomKey))
                latestCheckInByKey[ci.SymptomKey] = ci;
        }

        var seenSymptoms = new Dictionary<string, FollowUpSymptomItem>(StringComparer.OrdinalIgnoreCase);
        foreach (var summary in summaries.OrderByDescending(s => s.UpdatedAtUtc))
        {
            foreach (var rawSymptom in summary.ReportedSymptoms)
            {
                var label = rawSymptom?.Trim();
                if (string.IsNullOrEmpty(label)) continue;
                var key = NormalizeSymptomKey(label);
                if (seenSymptoms.ContainsKey(key)) continue;

                latestCheckInByKey.TryGetValue(key, out var ci);
                var reportedAt = summary.EndedAtUtc ?? summary.StartedAtUtc;
                var hasNewerCheckIn = ci is not null && ci.RecordedAtUtc >= reportedAt;
                var latestStatus = hasNewerCheckIn ? ci!.Status : "pending";
                var promptAr = latestStatus switch
                {
                    "improved" => $"سجّلتَ أن عرض «{label}» قد تحسن سابقًا — هل ما زال الوضع مستقرًا؟",
                    "persisted" => $"ذكرتَ أن عرض «{label}» ما زال مستمرًا — هل لاحظت أي تغير جديد؟",
                    "changed" => $"ذكرتَ أن عرض «{label}» تغيّر — كيف تشعر به الآن؟",
                    "worsened" => $"ذكرتَ أن عرض «{label}» ازداد — يُفضّل مراجعة طبيب مختص إذا استمر، كيف تشعر الآن؟",
                    _ => $"ذكرتَ سابقًا «{label}» — هل تحسن هذا العرض أم ما زال مستمرًا أم تغيّر؟"
                };

                seenSymptoms[key] = new FollowUpSymptomItem(
                    SymptomKey: key,
                    SymptomLabelAr: label,
                    ReportedAtUtc: reportedAt,
                    SourceSummaryId: summary.Id,
                    SourceSummaryTitle: summary.Title,
                    LatestStatus: latestStatus,
                    LatestCheckInAtUtc: hasNewerCheckIn ? ci!.RecordedAtUtc : null,
                    LatestNote: hasNewerCheckIn ? ci!.Note : null,
                    FollowUpPromptAr: promptAr);

                if (seenSymptoms.Count >= 6) break;
            }
            if (seenSymptoms.Count >= 6) break;
        }

        var latestExam = records.GetLatestConfirmedExam(owner, deviceId);
        ExamComparison? comparison = latestExam.Record is not null
            ? records.GetPreviousComparisonForSession(owner, latestExam.Record.SessionId)
            : null;

        var remindersList = ListReminders(owner, "all", includeCompleted: false);
        var dueReminders = remindersList.Items
            .Where(r => ReminderScheduleRule.IsDueAt(r, nowUtc))
            .ToArray();
        var upcomingReminders = remindersList.Items
            .Where(r => r.Enabled && !ReminderScheduleRule.IsDueAt(r, nowUtc) && r.Status is "scheduled" or "snoozed")
            .Take(6)
            .ToArray();

        return new PersonalFollowUpOverview(
            ServerTimeUtc: nowUtc,
            RecentSymptoms: seenSymptoms.Values.ToArray(),
            RecentCheckIns: checkIns.Take(10).ToArray(),
            LatestConfirmedExam: latestExam,
            PreviousComparison: comparison,
            DueReminders: dueReminders,
            UpcomingReminders: upcomingReminders,
            EducationalNoteAr: EducationalFollowUpNoteAr);
    }

    public FollowUpCheckInOutcome RecordSymptomCheckIn(string ownerUsername, SymptomFollowUpCheckInRequest input)
    {
        var owner = OwnershipRule.NormalizeUsername(ownerUsername);
        var errors = new Dictionary<string, string[]>();

        var label = input.SymptomLabelAr?.Trim();
        if (string.IsNullOrEmpty(label) || label.Length > 120 || ContainsControlChars(label))
            errors["symptomLabelAr"] = ["Symptom label is required (1-120 chars)."];

        var status = ReminderScheduleRule.NormalizeFollowUpStatus(input.Status);
        if (status is null)
            errors["status"] = ["Status must be improved, persisted, changed, or worsened."];

        var note = string.IsNullOrWhiteSpace(input.Note) ? null : input.Note.Trim();
        if (note is not null && (note.Length > 300 || ContainsControlChars(note)))
            errors["note"] = ["Note must not exceed 300 characters."];

        Guid? validatedSummaryId = null;
        if (input.SourceSummaryId is Guid sid && sid != Guid.Empty)
        {
            if (store.GetConversationSummary(owner, sid) is null)
                errors["sourceSummaryId"] = ["Source summary not found."];
            else
                validatedSummaryId = sid;
        }

        if (errors.Count > 0)
            return new FollowUpCheckInOutcome(false, ValidationErrors: errors);

        var key = string.IsNullOrWhiteSpace(input.SymptomKey)
            ? NormalizeSymptomKey(label!)
            : NormalizeSymptomKey(input.SymptomKey);

        var checkIn = new SymptomFollowUpCheckIn(
            Id: Guid.NewGuid(),
            OwnerUsername: owner,
            SymptomKey: key,
            SymptomLabelAr: label!,
            Status: status!,
            Note: note,
            SourceSummaryId: validatedSummaryId,
            RecordedAtUtc: NowUtc());

        var stored = store.AddFollowUpCheckIn(checkIn);
        return new FollowUpCheckInOutcome(true, stored);
    }

    private static string NormalizeSymptomKey(string raw)
    {
        var norm = AssistantPolicy.NormalizeArabic(raw);
        return norm.Length > 64 ? norm[..64] : norm;
    }

    private static bool ContainsControlChars(string value)
    {
        foreach (var ch in value)
        {
            if (char.IsControl(ch) && ch is not ('\n' or '\r' or '\t'))
                return true;
        }
        return false;
    }
}
