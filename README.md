# يرعاني — نرعاك بين أهلك (`MediCareAI`)

مساعد وروبوت صحي تفاعلي جامعي ناطق بالعربية، يجمع بين **ASP.NET Core (.NET 10)** بعمارة نظيفة مبسطة، وواجهة ويب عربية RTL مستضافة محليًا بشخصية ثلاثية الأبعاد أصلية (`Three.js` + `yaraani-character.glb`)، ومحرك صوت محلي أنثوي عربي (**Silero VAD + Faster-Whisper + SILMA TTS**)، ومزود ذكاء اصطناعي متدفق (**Groq `openai/gpt-oss-20b`** مع بديل محاكاة حتمي للاختبارات)، وحساسات **ESP32** متصلة عبر **HTTPS/WSS** و**MQTT TLS**.

> **تنبيه تعليمي مهم:** **يرعاني** نموذج جامعي للتوعية الصحية وتوجيه القياسات التجريبية فقط. الحساسات غير معايرة سريريًا، وحرارة السطح (`MLX90614`) لا تعادل حرارة الجسم الأساسية، ولا يقدّم النظام تشخيصًا طبيًا قطعيًا أو وصفات دوائية أو تقييمًا بديلًا عن خدمات الطوارئ.

---

## 1. البنية المعمارية والتقنيات الفعلية

### الخادم الخلفي — Clean Architecture (.NET 10)
الحل (`MediCareAI.slnx`) مقسّم إلى أربع طبقات مستقلة الاتجاه دون MediatR أو CQRS أو تبعيات غير ضرورية (يُتحقق منها آليًا عبر `scripts/check_architecture.py`):

- **`src/MediCareAI.Domain`**: الكيانات (`DeviceInfo`, `Reading`, `ExamSession`, `ExamResultSnapshot`, `VoiceConversationSummary`, `ProductIdentity`) وقواعد التحقق والاستقرار الهندسي وتقييم الاتصال ومنع التكرار دون أي اعتماديات خارجية.
- **`src/MediCareAI.Application`**: العقود (`ISimulationStore`, `IAiProvider`, `ISpeechWorkerClient`, `IRealtimeEventBus`)، وحالات الاستخدام (`TelemetryUseCases`, `StationUseCases`, `HealthRecordsUseCases`, `RemindersAndFollowUpUseCases`, `AssistantUseCases`, `ConversationMemoryUseCases`, `VoiceSummarySessionTracker`)، ومعالجة PCM للسماعة (`PcmAudioProcessor`)، وسياسات السلامة (`AssistantPolicy`)، وموحّد النطق العربي (`SpeechTextFormatter`).
- **`src/MediCareAI.Infrastructure`**:
  - التخزين المحلي في **SQLite** (`SqliteSimulationStore` مع معاملات متوافقة رجعيًا منذ R01، وسجل `measurement_dedup` دائم، وملخصات محادثة معزولة لكل مستخدم مع tombstones لمنع الإحياء بعد الحذف).
  - وسيط **MQTT TLS** المدمج (`MQTTnet.Server 5.2.0` على المنفذ `8883` في وضع LAN).
  - مزود الذكاء الاصطناعي (`GroqAiProvider` ببث SSE حقيقي عبر `GROQ_API_KEY`، بالإضافة إلى `FakeAiProvider` و`UnavailableAiProvider`).
  - عميل محرك الصوت المحلي Loopback-only (`SpeechWorkerClient`) وعميل الصوت السحابي الاختياري (`GroqSpeechProvider`).
  - أمن الشبكة والشهادات (`NetworkSecurityConfig`: Loopback افتراضي أو LAN خاص ضمن RFC1918 فقط).
- **`src/MediCareAI.Api`**: نقطة التركيب (`Program.cs`)، وMinimal APIs، ومصادقة الكوكي والصلاحيات (`AppAuthService`)، و**SignalR** (`/hubs/simulation`)، وقناتي الصوت المشفرتين **WSS** (`/ws/voice` للمتصفح والوضع الهجين، و`/ws/device-audio` للوح الصوت `ESP32 #2`)، والاستضافة المباشرة للواجهة داخل `wwwroot`.

### الواجهة الأمامية (Hosted Vanilla RTL Web UI)
مستضافة مباشرة من `src/MediCareAI.Api/wwwroot` باستخدام **HTML5 + CSS3 + Vanilla JavaScript ES Modules** دون React أو Vite أو أي CDN خارجي:
- **الشخصية ثلاثية الأبعاد:** نموذج أصلي مستضاف محليًا (`wwwroot/models/yaraani-character.glb`) مع `Three.js` المحلي وآلة حالات تعبيرية (`robotStateMachine.js`, `robotScene.js`) ودعم `prefers-reduced-motion`.
- **التحديث اللحظي:** مكتبة `@microsoft/signalr` **`8.0.29`** المحلية (`wwwroot/vendor/signalr.min.js`).
- **التفاعل الصوتي التلقائي عبر الهاتف والحاسوب:** التقاط ميكروفون مستمر بذاكرة pre-roll `700 ms`، ومقاطعة طبيعية مضادة للصدى (`voiceSocket.js`)، وتشغيل صوتي متسلسل بلا فجوات (`cloudSpeech.js`)، وتزامن النص المعروض مع المقطع المنطوق، وتعليق تلقائي كامل للميكروفون أثناء نافذة القياس الفيزيائي (`micSuspension.js`, `guidedExam.js`).
- **توحيد النطق والأرقام عبر C# وJS وPython:** تحويل `SpO2` (تشبع الأكسجين) مستقلًا عن `O2` (الأكسجين)، وحفظ الأصفار العشرية المؤثرة (`36.05`) وإشارة السالب (`-2.05°C`) والفاصلة العشرية (`36,05°C`) والكسور الطويلة (`36.12345°C`).

### محرك الصوت المحلي المعزول (`speech_worker/worker.py`)
يعمل حصريًا على `127.0.0.1:5109` (لا يغادر الصوت الخام الجهاز):
- **VAD:** `Silero VAD v6 (ONNX)`.
- **STT:** `Faster-Whisper large-v3-turbo-ct2` (`int8_float16` على CUDA مع تهيئة مفردات عربية/يمنية، أو `int8` على CPU).
- **TTS:** `SILMA TTS v1` بصوت أنثوي عربي (`NFE=12`, `FP16` مع تثبيت مرجع الصوت في VRAM وذاكرة تخزين مؤقت في RAM للعبارات الثابتة دون تسجيل أي صوت على القرص).

### العتاد وبرمجية ESP32 (`firmware/esp32/MediCareAI`)
| المكوّن | المنفذ (GPIO) | الملاحظات الفعلية في Firmware |
|---|---|---|
| **I2C Bus (`MLX90614` + `MAX30100`)** | `SDA = 21`, `SCL = 22` | حرارة سطح (`MLX90614`) + نبض وتشبع أكسجين تجريبي (`MAX30100`) |
| **حساس وجود الأجسام (`HW-511` IR)** | `GPIO 27` | ثنائي (Active-LOW) لاكتشاف الحضور فقط — لا يُستنتج منه المسافة ولا يُقيّد `MAX30100` |
| **مصباح أزرق (حالة الاتصال)** | `GPIO 23` | Active-HIGH (وميض عند البدء، ثابت عند الجاهزية) |
| **مصباح أصفر (جلسة فحص نشطة)** | `GPIO 19` | Active-HIGH (وميض أثناء الفحص النشط) |
| **مصباح أحمر (انقطاع/عطل حساس)** | `GPIO 18` | Active-HIGH (وميض عند انقطاع الاتصال، ثابت عند فشل تهيئة الحساس) |
| **البازر الصوتي النشط (Active Buzzer)** | `GPIO 25` | Active-HIGH (`BuzzerEnabled = true`) — تنبيه قصير لمرة واحدة عند تأكيد اكتمال الفحص أو عطل تقني |

| **المسافة (`HC-SR04`)** | `TRIG = 32`, `ECHO = 35` | إرشاد تموضع مكمّل عبر مقسّم جهد `5V→3.3V` (`1k+2kΩ`) دون حجب القراءات |
| **الميزان الذكي BLE (`IF_B2A`)** | `BLE GATT (FFF0/FFF1)` | وزن بالكيلوجرام فقط (`kg-only`) مرتبط بـ NVS مع منع القراءات القديمة |

### لوح الصوت `ESP32 #2` (`firmware/esp32/YaraaniAudioNode` — `COM13`) والوضع الهجين (`Hybrid Audio`)
- **وضع التشغيل المعتمد حاليًا (`Hybrid`):** ميكروفون الهاتف أو الحاسوب عبر `/ws/voice` (مع `Faster-Whisper`) ← ذكاء **Groq** وملخصات المحادثة المعزولة ← **SILMA TTS** ببث تدرجي متوازٍ (`NFE=12`, `0` تشبع) ← بث `16 kHz → 64 kHz (4x)` + `Noise Shaping 8/16` عبر `/ws/device-audio` إلى **مضخمين مستقلين `LM386` وسماعتين** على `GPIO 26` بحد أمان صارم **`MAX_DAC = 16`** وإطفاء `DAC + GPIO26 = LOW` أثناء الصمت.
- **الليدات الأربعة المتفاعلة مع الصوت (`GPIO 18`):** قناة PWM فوق صوتية واحدة (`25 kHz`, 10-bit) تقود 4 ليدات بالتوازي بمقاومة مستقلة لكل ليد وأرضي مشترك، متزامنة مع مغلف RMS للصوت المنطوق وتنطفئ فور الصمت أو الإلغاء (معتمدة ميدانيًا في `P29-HW-01`: `45.91 s` متواصلة بـ `underruns=0`).
- **ميكروفون `MAX4466` (`GPIO 34`):** مستثنى مؤقتًا بعد إثبات عطل كهربائي داخلي في الوحدة الحالية؛ ويُعطَّل تلقائيًا في الوضع الهجين مع إبقاء وضع `physical_device` جاهزًا عند تركيب ميكروفون سليم لاحقًا، والعودة التلقائية لصوت المتصفح عند انقطاع `ESP32 #2`.

---

## 2. التثبيت والتشغيل المبسّط

### المتطلبات الأساسية
- **.NET 10 SDK**
- **Python 3.10–3.12** (لبيئة محرك الصوت المعزولة على القرص `D:\IoT Project\MediCareAI-Speech`)
- **OpenSSL** (لتشغيل وضع LAN المشفر `lan-demo`؛ متوفر عادة ضمن Git for Windows)
- **متغير البيئة `GROQ_API_KEY`** (للمحادثة الحية مع Groq؛ اختياري عند التشغيل بـ `Fake`)

### 1) إعداد محرك الصوت المحلي (مرة واحدة — يتطلب `-WithSilmaTts` و≥ 10 GB مساحة)
```powershell
.\scripts\speech\install_speech_env.ps1 -BaseDir "D:\IoT Project\MediCareAI-Speech" -WithSilmaTts
```
> عند أول تشغيل (`start_speech_worker.ps1` أو `Launch-Yaraani.bat --skip-flash`) مع توفر الإنترنت مرة واحدة، يحمّل `speech_worker/worker.py` تلقائيًا نماذج `deepdml/faster-whisper-large-v3-turbo-ct2` و`silma-ai/silma-tts` و`charactr/vocos-mel-24khz` داخل `hf-cache`، بينما يأتي `Silero VAD v6 ONNX` مدمجًا داخل `faster-whisper` ويأتي المرجع الصوتي `ar.ref.24k.wav` مدمجًا تلقائيًا داخل حزمة `silma-tts==1.0.5`.

### 2) فحص الجاهزية المسبق (دون كشف أي أسرار)
```powershell
.\scripts\start_yaraani.ps1 -CheckOnly -Mode loopback -AiProvider Groq
```

### 3) التشغيل الموحّد (الخادم + محرك الصوت تلقائيًا)

**أ) تشغيل محلي على نفس الجهاز (Loopback — الافتراضي الآمن):**
```powershell
# اختياري للذكاء الاصطناعي الحي (يُقرأ من البيئة فقط ولا يُخزّن في Git):
# $env:GROQ_API_KEY = "<your-groq-api-key>"

.\scripts\start_yaraani.ps1 -Mode loopback -AiProvider Groq
# أو بدون مفتاح خارجي:
.\scripts\start_yaraani.ps1 -Mode loopback -AiProvider Fake -SkipSpeechWorker
```
افتح المتصفح على: `http://127.0.0.1:5100`

**ب) تشغيل عرض شبكة محلية آمن مع الهاتف وESP32 (`lan-demo` — HTTPS/WSS + MQTT TLS):**
```powershell
.\scripts\start_yaraani.ps1 -Mode lan-demo -ServerIp 192.168.8.111 -AllowedCidr 192.168.8.0/24 -AiProvider Groq
```
افتح الواجهة من الحاسوب أو الهاتف على: `https://192.168.8.111:5443` (مع الحفاظ على `MQTT TLS` على المنفذ `8883`).

**ج) التشغيل الموحّد بنقرة مزدوجة مع اللوحين Dual-ESP32 (`Launch-Yaraani.bat`):**
```bat
:: بعد التهيئة الأولى للوحين (COM5 وCOM13)، شغّل الخدمات دون إعادة تفليش:
.\Launch-Yaraani.bat --skip-flash
:: أو لفحص الجاهزية فقط دون تشغيل أو تفليش:
.\Launch-Yaraani.bat --check-only --skip-flash
```
ثم افتح **الإعدادات ← محطة يرعاني ← طريقة المحادثة** واختر **«ميكروفون الهاتف / اللابتوب + سماعة الروبوت (موصى به)»**.

---

## 3. نقاط النهاية الرئيسية وضوابط الأمان

- **عامة (Loopback / CIDR المسموح):** `GET /health`، `GET /api/v1/capabilities`، `POST /api/v1/auth/login`، `POST /api/v1/auth/logout` (محمي بـ Same-Origin CSRF ويُنهي تلقائيًا ملخصات المحادثات الهجينة المفعّلة للمستخدم).
- **المشغّل (`User` أو `Admin` عبر كوكي `HttpOnly; SameSite=Strict`):** `GET /api/v1/auth/me`، `GET /api/v1/devices`، محطة الروبوت (`/api/v1/stations*` و`POST /stations/{id}/speak`)، إدارة الجلسات (`/api/v1/simulation/sessions*` و`/snapshot`)، السجل الصحي والتقارير (`/api/v1/health-records/*` و`/api/v1/health-profile`)، التذكيرات والمتابعة (`/api/v1/reminders*` و`/api/v1/health-followup*`)، المساعد (`/api/v1/assistant/chat`, `/voice`, `/local-speech`, `/speech-status`)، التفضيلات (`/api/v1/preferences`)، الملخصات المعزولة لكل مستخدم (`/api/v1/conversations/summaries*` مع `/finalize` و`/link-exam`)، وقناة `/hubs/simulation` و`/ws/voice`.
- **المسؤول فقط (`Admin`):** `POST /api/v1/devices` و`POST /api/v1/devices/{deviceId}/revoke`.
- **الجهاز فقط (`X-Device-Key` أو MQTT TLS):** `GET /api/v1/simulation/devices/{deviceId}/session`، `POST /api/v1/simulation/devices/{deviceId}/heartbeat`، `POST /api/v1/simulation/readings` (مع منع التكرار `measurementId` ورمز `409` عند التعارض).

---

## 4. الاختبارات الآلية والتحقق

```powershell
# 1. التحقق من حدود Clean Architecture وبناء ونشر الإصدار
python scripts/check_architecture.py
dotnet build MediCareAI.slnx -c Release
dotnet publish src/MediCareAI.Api/MediCareAI.Api.csproj -c Release -o ./publish

# 2. اختبارات الواجهة والأمان والتكافؤ العابر للغات والوضع الهجين وتجربة P29 (72 اختبارًا) + تقييم النوايا (71/71)
node --test tests/wwwroot/wwwroot.test.mjs
node tests/wwwroot/p27_b09_eval.mjs --strict

# 3. اختبارات .NET الحتمية (13 جناحًا) + التكامل والذكاء الاصطناعي والنطق واللوحين والتحقق النهائي
dotnet run --project tests/MediCareAI.Tests --no-launch-profile
$dll = "src/MediCareAI.Api/bin/Release/net10.0/MediCareAI.Api.dll"
python scripts/p27_dual_esp32_smoke.py --api-dll $dll
python scripts/p27_ble_scale_smoke.py --api-dll $dll
python scripts/p26_reliability_capacity_smoke.py --api-dll $dll
python scripts/p25_reminders_followup_smoke.py --api-dll $dll
python scripts/p24_companion_acceptance_smoke.py --api-dll $dll
python scripts/p23_health_records_smoke.py --api-dll $dll
python scripts/p18_speech_quality_smoke.py --api-dll $dll
python scripts/p20_validation_smoke.py --api-dll $dll
python scripts/p17_journey_smoke.py --api-dll $dll
python scripts/p16_exam_smoke.py --api-dll $dll
python scripts/groq_mock_smoke.py --api-dll $dll
python scripts/conversation_memory_smoke.py $dll
```

تُشغّل GitHub Actions (**Backend CI** و**P13 prototype UX**) جميع هذه الاختبارات تلقائيًا بالإضافة إلى `smoke.ps1` و`mqtt_smoke.py` و`session_smoke.py` و`realtime_smoke.py` و`assistant_smoke.py` و`device_sync_smoke.py` و`idempotency_smoke.py` و`r05_db_compat_smoke.py` و`security_smoke.py` واختبارات **Playwright E2E** على الحاسوب واللوحي والهاتف.

---

## 5. الوثائق والتقارير المرجعية (P30 · P30-D01 · P31 Final Delivery)

- **تقرير الإصلاحات الميدانية الحرجة والقبول النهائي (P31 — `COM5 0.16.6-p31-sensor`):** [`docs/P31-REAL-WORLD-PRODUCT-FIXES-REPORT.md`](docs/P31-REAL-WORLD-PRODUCT-FIXES-REPORT.md)
- **الدليل الهندسي والتعليمي الشامل (HTML عربي RTL يعمل محليًا بدون إنترنت):** [`Yaraani-Project-Guide.html`](Yaraani-Project-Guide.html)
- **عارض المخططات الهندسية النهائية (HTML تفاعلي بدون إنترنت + 7 مخططات بأسلوب Fritzing بصيغ `Draw.io` / `SVG` / `PNG` / `A3 PDF`):** [`Yaraani-Engineering-Diagrams.html`](Yaraani-Engineering-Diagrams.html) · [`docs/diagrams/`](docs/diagrams/) · [`كتيّب الطباعة A3 PDF`](docs/diagrams/Yaraani-All-Engineering-Diagrams-A3.pdf)
- **التوثيق النهائي للعتاد والتوصيلات والخرائط والسلامة الكهربائية:** [`docs/P30-HARDWARE-DOCUMENTATION.md`](docs/P30-HARDWARE-DOCUMENTATION.md)
- **دليل التثبيت والتشغيل والمستخدم والمسؤول باللقطات الحقيقية:** [`docs/P30-INSTALLATION-OPERATIONS-AND-GUIDES.md`](docs/P30-INSTALLATION-OPERATIONS-AND-GUIDES.md)
- **سيناريو العرض الجامعي وبنك أسئلة المناقشة:** [`docs/P30-UNIVERSITY-PRESENTATION-AND-QA.md`](docs/P30-UNIVERSITY-PRESENTATION-AND-QA.md)
- **التقرير النهائي لتسليم المنتج (P30):** [`docs/P30-FINAL-DELIVERY-REPORT.md`](docs/P30-FINAL-DELIVERY-REPORT.md)
- **تقارير القبول الميداني السابقة:** [`P28` (اختبار 31 دقيقة + فحص 4/4)](docs/P28-END-TO-END-PRODUCT-VALIDATION-REPORT.md)، [`P29` (تجربة المنتج)](docs/P29-FINAL-PRODUCT-UX-REPORT.md)، [`P29-HW-01` (السماعتين والليدات الأربعة)](docs/P29-HW-01-DUAL-SPEAKER-QUAD-LED-ACCEPTANCE.md)، [`P27-B10` (النطق التدريجي)](docs/P27-B10-NATURAL-ARABIC-VOICE-REPORT.md).
- **ترخيص المكونات المحلية:** [`src/MediCareAI.Api/wwwroot/vendor/SIGNALR-NOTICE.md`](src/MediCareAI.Api/wwwroot/vendor/SIGNALR-NOTICE.md)، [`src/MediCareAI.Api/wwwroot/vendor/THREE-LICENSE.txt`](src/MediCareAI.Api/wwwroot/vendor/THREE-LICENSE.txt)، [`src/MediCareAI.Api/wwwroot/models/YARAANI-MODEL-PROVENANCE.md`](src/MediCareAI.Api/wwwroot/models/YARAANI-MODEL-PROVENANCE.md).
