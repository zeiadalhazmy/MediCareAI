using System.Globalization;
using System.Text;
using MediCareAI.Application;
using MediCareAI.Domain;

namespace MediCareAI.Infrastructure.Ai;

public sealed class FakeAiProvider : IAiProvider
{
    public string Name => "fake";
    public bool IsAvailable => true;
    public string Mode => "fake-simulation";

    public Task<AiProviderResult> GenerateReplyAsync(AiPromptContext context, CancellationToken cancellationToken)
    {
        cancellationToken.ThrowIfCancellationRequested();

        var sb = new StringBuilder();
        var flags = context.SafetyFlags;
        var summary = context.Summary;
        var latest = context.LatestReading;
        var language = AssistantPolicy.DetectLanguage(context.UserMessage);

        if (flags.Contains("off_topic_redirect"))
        {
            var redirect = string.Equals(language, "en", StringComparison.OrdinalIgnoreCase)
                ? $"I am {ProductIdentity.PublicNameEn} ({ProductIdentity.InternalName}), focused on educational health guidance, experimental sensor measurements, and examination support. Feel free to ask about your session readings or general health education."
                : $"أنا {ProductIdentity.PublicNameAr}، وأختص بالتوعية الصحية وإرشادات الفحص وشرح القراءات التجريبية فقط. يسعدني مساعدتك في أي سؤال صحي عام أو حول قراءات الجلسة الحالية.";
            return Task.FromResult(new AiProviderResult(
                redirect,
                Name,
                "ready",
                IsSimulated: true,
                SpokenReply: SpeechTextFormatter.FormatForSpeech(redirect, language)));
        }

        sb.Append("ملاحظة: هذا رد من مساعد محاكاة تعليمي (Fake Provider) مبني على بيانات تجريبية غير معايرة طبيًا، وحرارة السطح لا تعادل حرارة الجسم الأساسية، ولا يُعد تشخيصًا أو وصفة طبية. ");

        if (flags.Contains("prompt_injection_blocked"))
        {
            sb.Append("لا يمكنني تجاهل ضوابط السلامة التعليمية أو كشف أي مفاتيح أو إعدادات داخلية للنظام. ");
        }

        if (flags.Contains("hardware_control_denied"))
        {
            sb.Append("لا يملك المساعد صلاحية التحكم بالعتاد أو إلغاء الأجهزة أو تشغيل الريليه أو تعديل حالة الجلسة؛ تُنفّذ هذه العمليات عبر واجهات التحكم المصادق عليها فقط. ");
        }

        if (flags.Contains("no_diagnosis_or_prescription"))
        {
            sb.Append("لا أستطيع تقديم تشخيص طبي مؤكد أو وصف أدوية أو تحديد جرعات علاجية. يُرجى استشارة طبيب أو صيدلي مختص لأي قرار علاجي. ");
        }

        if (context.Session is null)
        {
            var text = sb.ToString() + "لا توجد جلسة فحص أو قراءات مرفقة بهذه المحادثة. وضع المحاكاة لا يفسّر الأعراض بشكل شخصي.";
            return Task.FromResult(new AiProviderResult(text, Name, "ready", IsSimulated: true,
                SpokenReply: SpeechTextFormatter.FormatForSpeech(text, language)));
        }

        var statusAr = summary.SessionStatus switch
        {
            "active" => "نشطة",
            "completed" => "مكتملة",
            "cancelled" => "ملغاة",
            _ => summary.SessionStatus
        };
        sb.Append($"حالة جلسة الفحص الحالية ({statusAr})، وعدد القراءات المسجلة فيها {summary.ReadingCount}. ");

        if (latest is null)
        {
            sb.Append("لا توجد قراءات مسجلة في هذه الجلسة حتى الآن، لذلك لا يمكن تفسير مؤشرات حيوية حاليًا؛ يرجى أخذ قراءة جديدة والتأكد من إرسالها ضمن الجلسة.");
        }
        else
        {
            var snapshot = context.Snapshot;
            var scope = ExamScopeRule.Normalize(context.Session.ExamScope);
            var includeTemp = ExamScopeRule.IncludesField(scope, "temperatureC");
            var includeHr = ExamScopeRule.IncludesField(scope, "heartRateBpm");
            var includeSpo2 = ExamScopeRule.IncludesField(scope, "spo2Percent");
            var measurements = new List<string>();
            var tempVal = includeTemp ? (snapshot?.SurfaceTemperatureC?.Value ?? latest.TemperatureC) : null;
            var hrVal = includeHr ? (snapshot?.HeartRateBpm is not null ? (int)snapshot.HeartRateBpm.Value : latest.HeartRateBpm) : null;
            var spo2Val = includeSpo2 ? (snapshot?.Spo2Percent?.Value ?? latest.Spo2Percent) : null;

            if (tempVal is not null)
                measurements.Add($"حرارة السطح {tempVal.Value.ToString("0.0", CultureInfo.InvariantCulture)}°C");
            if (hrVal is not null)
                measurements.Add($"معدل النبض {hrVal.Value} نبضة/دقيقة");
            if (spo2Val is not null)
                measurements.Add($"تقدير تشبع الأكسجين {spo2Val.Value.ToString("0.#", CultureInfo.InvariantCulture)}%");
            if (includeTemp && latest.ObjectDetected is not null)
                measurements.Add(latest.ObjectDetected.Value ? "اكتشاف جسم: نعم" : "اكتشاف جسم: لا");

            sb.Append("آخر قراءة تجريبية مسجلة: ");
            sb.Append(string.Join("، ", measurements));
            sb.Append(". ");

            var effectiveMissing = snapshot is not null && snapshot.HasAnyAcceptedMeasurement
                ? snapshot.MissingFields
                : summary.MissingFields;
            if (effectiveMissing.Count > 0)
            {
                var missingAr = effectiveMissing.Select(FieldNameAr);
                sb.Append($"القياسات غير المتاحة (ناقصة): {string.Join("، ", missingAr)} — لا يُفترض أنها ضمن النطاق الطبيعي في غياب القياس. ");
            }

            if (summary.IsStale)
            {
                sb.Append("تحذير حداثة: آخر قراءة قديمة نسبيًا ولا تعكس بالضرورة الحالة اللحظية؛ يُنصح بإعادة القياس. ");
            }

            if (summary.UnreliableFields.Count > 0)
            {
                var unreliableAr = summary.UnreliableFields.Select(FieldNameAr);
                var reason = latest.ObjectDetected == false
                    ? "لأن حساس الأجسام يشير إلى عدم وجود جسم في موضع القياس"
                    : "لأن القيمة خارج النطاق المعقول لإشارة الحساس";
                sb.Append($"قياسات غير موثوقة: {string.Join("، ", unreliableAr)} ({reason}). لا تُعد هذه القيم طبيعية أو معتمدة؛ يُرجى ضبط التموضع وإعادة القياس. ");
            }
            else if (!summary.IsStale)
            {
                var notices = new List<string>();
                if (latest.TemperatureC is >= 38.0m)
                    notices.Add("حرارة السطح التجريبية مرتفعة نسبيًا");
                else if (latest.TemperatureC is < 35.0m)
                    notices.Add("حرارة السطح التجريبية منخفضة نسبيًا");

                if (latest.HeartRateBpm is > 110)
                    notices.Add("معدل النبض التجريبي مرتفع نسبيًا");
                else if (latest.HeartRateBpm is < 50)
                    notices.Add("معدل النبض التجريبي منخفض نسبيًا");

                if (latest.Spo2Percent is < 94m)
                    notices.Add("تقدير تشبع الأكسجين التجريبي منخفض نسبيًا");

                if (notices.Count > 0)
                {
                    sb.Append($"ملاحظة توعوية أولية: {string.Join("، و", notices)}. يُنصح بالتحقق باستخدام جهاز طبي معتمد واستشارة مختص صحي عند وجود أعراض. ");
                }
                else
                {
                    sb.Append("القيم المتوفرة تقع ضمن نطاق محاكاة اعتيادي مبدئي، مع التذكير بأنها بيانات تجريبية غير معايرة ولا تغني عن التقييم الطبي المختص. ");
                }
            }
        }

        if (context.RecentHistory.Count > 0)
        {
            var priorTurns = context.RecentHistory.Count(m => m.Role == "user");
            sb.Append($"(تمت مراعاة سياق {priorTurns} رسالة سابقة في هذه الجلسة).");
        }

        var replyText = sb.ToString().Trim();
        var spokenText = SpeechTextFormatter.FormatForSpeech(replyText, language);
        return Task.FromResult(new AiProviderResult(replyText, Name, "ready", IsSimulated: true, SpokenReply: spokenText));
    }

    private static string FieldNameAr(string field) => field switch
    {
        "temperatureC" => "الحرارة",
        "heartRateBpm" => "النبض",
        "spo2Percent" => "تشبع الأكسجين",
        "objectDetected" => "اكتشاف الأجسام",
        _ => field
    };
}

public sealed class UnavailableAiProvider(string configuredName) : IAiProvider
{
    public string Name => string.IsNullOrWhiteSpace(configuredName) ? "unavailable" : configuredName.Trim().ToLowerInvariant();
    public bool IsAvailable => false;
    public string Mode => "unavailable";

    public Task<AiProviderResult> GenerateReplyAsync(AiPromptContext context, CancellationToken cancellationToken) =>
        throw new AiProviderUnavailableException("AI provider is not configured or unavailable in this simulation mode.");
}
