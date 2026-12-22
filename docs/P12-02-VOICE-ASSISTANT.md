# P12-02 — Web Voice Assistant & Health Conversation

Branch: `feature/groq-ai-integration` (Draft PR #13).

## Overview
- **Independent Voice Assistant (`#voice-assistant-card`):** Dedicated responsive voice experience separate from Text Chat (`#chat-form`), with independent persisted conversation history (`channel="voice"` vs `channel="text"`) and independent 20-turn quotas per session.
- **Health Conversation Policy:** Specialized in health education, symptoms, experimental measurements, and examination guidance. Politely redirects off-topic questions, refuses definitive diagnoses/prescriptions, never equates MLX90614 surface temperature with core body temperature, and never fabricates missing readings or infers measurement validity/distance/movement from the binary IR `objectDetected` sensor.
- **Speech Quality (`SpeechTextFormatter.cs` + `speechFormat.js` + `voice.js`):**
  - Separates speech-friendly `spokenReply` from formatted text.
  - Strips Markdown (`**`, `#`, tables `|---|`, horizontal rules, raw URLs, code blocks, `<think>`) and normalizes Arabic/English numbers, decimals (`36 فاصلة 8`), and measurement units (`درجة مئوية`, `نبضة في الدقيقة`, `بالمئة`).
  - Uses `onvoiceschanged` Arabic voice ranking and sentence-chunked TTS playback to avoid desktop Chrome long-utterance stalls.
- **Voice Lifecycle & Safety:**
  - Explicit browser activation (`تفعيل المساعد الصوتي`) unlocks audio/microphone.
  - One-time automatic Arabic greeting per detected ESP32 connection lifecycle (persisted in `sessionStorage` while online; cleared only on offline transition so heartbeats and page refreshes never re-greet).
  - Half-duplex audio with 400 ms speaker echo-guard auto-resume after speaking, duplicate-transcript suppression, clear microphone/listening/processing/speaking/mute/stop states, and immediate cleanup on tab hide/logout.
- **Deterministic Exam Guidance (`examGuidance.js`) & Confirmed Voice Commands (`voiceCommands.js`):**
  - Local sensor/session state guidance with per-cue deduplication and 15 s cooldown (zero Groq calls on sensor updates).
  - Authorized voice commands (`ابدأ الفحص`, `أنهِ الفحص`, `ألغِ الفحص`) require explicit confirmation (`نعم`/`لا` or confirmation button) and execute strictly via existing Cookie-authenticated RBAC endpoints.
- **Backward Compatibility:** Additive SQLite migration (`ALTER TABLE assistant_messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'text'`) preserves all existing R01–P12 databases cleanly.

## Speech Engine Approach
Uses browser Web Speech API (`SpeechRecognition` + `speechSynthesis`) paired with deterministic speech normalization and concise `spokenReply` output (zero extra cost, zero raw microphone audio uploaded to MediCareAI or Groq). Revisit external STT/TTS only if live Arabic hardware testing indicates OS voice quality is insufficient.
