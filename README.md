# MediCareAI — Backend foundation

مشروع جامعي لمساعد صحي تفاعلي باستخدام ESP32 وإنترنت الأشياء. هذه المرحلة محاكاة محلية فقط، لا تستخدم بيانات مرضى أو تشخيصًا طبيًا.

## التشغيل

يتطلب .NET 10 SDK. من جذر المشروع:

```powershell
dotnet run --project src/MediCareAI.Api -- --urls http://127.0.0.1:5100
```

في نافذة PowerShell أخرى:

```powershell
pwsh -NoProfile -File scripts/smoke.ps1
```

يمكن استخدام `powershell` بدل `pwsh` على Windows إن لم يكن PowerShell 7 مثبتًا.

## API

- `GET /health` — حالة الخادم.
- `GET /api/v1/capabilities` — الميزات الفعلية.
- `POST /api/v1/simulation/readings` — إرسال بيانات افتراضية فقط.
- `GET /api/v1/simulation/readings/{deviceId}/latest` — آخر قراءة افتراضية.

```json
{"deviceId":"esp32-medical-demo","temperatureC":36.8,"heartRateBpm":78,"spo2Percent":98,"objectDetected":true}
```

القيم الغائبة تبقى null، والقراءات تحمل وسم simulation. الذاكرة مؤقتة ومحدودة إلى 32 جهازًا، وتضيع عند إعادة التشغيل. حدود المدخلات ليست قواعد طبية. لا تعرض الخادم على الإنترنت أو الشبكة المحلية في هذه المرحلة؛ لا توجد مصادقة أو TLS بعد.

## المراحل التالية المقترحة

1. تعريف هوية الجهاز والمصادقة، وإضافة HTTPS قبل استقبال القياسات الفعلية.
2. MQTT للقياسات والأوامر وSignalR لواجهة الهاتف، ثم SQLite مع سياسة احتفاظ مناسبة.
3. اختبار MLX90614 وMAX301xx وHW-511 ومعايرة القراءات وفصل القراءات غير الصالحة.
4. الميكروفون والسماعتان عبر ESP32 الثانية، بعد التحقق من دوائر التشغيل والصوت.
5. الذكاء الاصطناعي والمحادثة العربية عبر خدمة خلفية، دون تشخيص نهائي أو وصف أدوية.

لا تضع مفاتيح API أو بيانات صحية حقيقية في GitHub. GitHub لحفظ الشفرة وCI، وليس استضافة خادم ASP.NET دائمًا.
