# MediCareAI — Backend 0.2.0

مساعد صحي تفاعلي جامعي باستخدام ESP32 وإنترنت الأشياء. المرحلة الحالية محاكاة محلية فقط؛ يمنع إدخال بيانات مرضى حقيقية، ولا توجد تشخيصات طبية أو استضافة عامة.

## التشغيل المحلي

يتطلب .NET 10 SDK. من جذر المشروع في PowerShell:

```powershell
$env:MEDICARE_ADMIN_KEY = [guid]::NewGuid().ToString('N') + [guid]::NewGuid().ToString('N')
dotnet run --project src/MediCareAI.Api -- --urls http://127.0.0.1:5100
```

احتفظ بالمفتاح خارج Git، واستخدم نفس القيمة في نافذة الاختبار. الخادم يرفض البدء دون مفتاح لا يقل عن 32 حرفًا. يفضل مفتاح عشوائي 64 حرفًا؛ لا تطبعه أو تشاركه.

```powershell
pwsh -NoProfile -File scripts/smoke.ps1
```

استخدم قاعدة بيانات اختبار منفصلة بإعداد MEDICARE_DB_PATH. افتراضيًا تُحفظ البيانات في data/medicare.db تحت جذر تطبيق الخادم. الاختبار يضيف جهازين تجريبيين ويُلغي مفتاح أحدهما.

## API

| Method | Path | Authorization |
|---|---|---|
| GET | /health | Loopback |
| GET | /api/v1/capabilities | Loopback |
| POST | /api/v1/devices | X-Admin-Key |
| GET | /api/v1/devices | X-Admin-Key |
| POST | /api/v1/devices/{deviceId}/revoke | X-Admin-Key |
| POST | /api/v1/simulation/readings | X-Device-Key |
| GET | /api/v1/simulation/readings/{deviceId}/latest | X-Admin-Key |
| GET | /api/v1/simulation/readings/{deviceId}/history?limit=20 | X-Admin-Key |

التسجيل: أرسل {"deviceId":"esp32-medical-demo"} بمفتاح المسؤول. يعود مفتاح جهاز عشوائي مرة واحدة ويُخزن ملخص SHA-256 فقط. لكل جهاز مفتاح مستقل، ولا يمكن له إرسال قراءات باسم جهاز آخر أو قراءة السجل. الإلغاء نهائي في هذه النسخة. تدوير المفاتيح وإعادة تفعيل الأجهزة مرحلة لاحقة.

```json
{"deviceId":"esp32-medical-demo","temperatureC":36.8,"heartRateBpm":78,"spo2Percent":98,"objectDetected":true}
```

القياسات الغائبة null، ووسم المصدر simulation. تخزين SQLite محدود إلى 32 جهازًا مسجلًا (بما فيها المعطلة) وآخر 100 قراءة لكل جهاز. القيم التجريبية الأقدم تُحذف تلقائيًا. حدود الإدخال ليست حدودًا طبية.

الخادم مخصص لجهاز تطوير واحد وعملية خادم واحدة، وليس خلف reverse proxy. لا تفتح منافذ LAN أو الإنترنت. المصادقة الأولية ليست بديلًا عن TLS وإدارة الصلاحيات والخصوصية قبل أي نشر. لا تضع مفاتيح API أو قياسات حقيقية في GitHub.

## المراحل القادمة

- HTTPS ومصادقة الشبكة، MQTT وSignalR وإدارة جلسات الفحص.
- اختبار MLX90614 وMAX301xx وHW-511 والتحقق من جودة القياس.
- الصوت عبر ESP32 الثانية والميكروفون والسماعتين بعد تحديد دائرة التشغيل.
- الذكاء الاصطناعي والمحادثة العربية دون تشخيص نهائي أو وصف أدوية.

GitHub لحفظ الشفرة والاختبارات، وليس لتشغيل خادم ASP.NET دائمًا.
