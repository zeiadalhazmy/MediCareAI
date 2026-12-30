# P13-01 — Interactive Medical Robot: UX and product specification

Status: implementation baseline for the approved P13 direction; visual assets, voice provider, thresholds and runtime implementation remain to be validated.
Base: `029acc4662b0b3116c4eb570543e315030d7bc29` (P12-02, Draft PR #13).
Branch: `feature/interactive-robot`.

## 1. Product goal and boundaries

MediCareAI is an Arabic-first, face-to-face virtual healthcare assistant and guided educational examination prototype, not a call screen or sensor administration dashboard. The authenticated user sees the robot first. The robot listens, responds naturally, guides one step at a time and presents actual captured results. No clinical diagnosis, prescriptions, invented measurements or claim of medical calibration. Preserve the existing four .NET layers, SQLite, authenticated HTTPS/WSS, MQTT TLS, ESP32 firmware and text-chat functionality. Keep frontend HTML/CSS/ES modules; only introduce a small isolated rendering dependency if the 3D prototype passes performance tests. No external speaker/microphone circuit in P13.

### Verified starting point
- `wwwroot/js/voice.js`: half-duplex adapter cancels recognition when speaking, uses individual browser utterances and ranks male/female names together. It cannot satisfy dependable interruption as implemented.
- `wwwroot/js/examGuidance.js`: evaluates current readings by priority, initially asks for finger and temperature placement together. It has a 15-second cooldown but not a sequential examination controller.
- `wwwroot/js/app.js`: dashboard state includes separate persisted voice messages and a mobile exam tab. P12-02 documentation confirms voice persistence and a 20-turn quota.
- `wwwroot/js/api.js`: authenticated device/session/measurement APIs already exist. Assistant chat is session-scoped; new general conversation must not silently create an exam. Do not assume that changing the UI prevents database persistence.
- `wwwroot/js/reliability.js`: generic 5-minute staleness/quality policy is not a stage-level live measurement acceptance rule. Separate fresh-stage checks from existing display/history policies.
- Reported successful P12 CI is not evidence of physical speech quality or P13 usability.

## 2. Information architecture

| Screen | Purpose and required content | Main actions |
|---|---|---|
| Login | Identity, credentials, friendly feedback | Sign in |
| Robot (default after authentication) | Large animated character, short current instruction, connection and microphone states, current stage/result when applicable | Speak naturally, mute/unmute, retry, stop examination, return to home |
| Home | Clear service cards: full exam, heart rate, oxygen, surface temperature, chat, who are you | Select a service; return to robot |
| Text chat | Separate persistent written health conversation; suitable when audio unavailable | Send, view history, select relevant exam context |
| Results | Saved examinations, date, measurement provenance and missing/partial status | Open result; repeat exam |
| Settings | Audio permission/test, voice choice, accessibility/reduced motion, selected device, privacy, sign out | Change settings |
| About | Project purpose, scope, verified team and supervisor credits | Return to previous screen |
| Admin/service | Existing authorized device registration/revocation and diagnostics | Existing role-gated operations |

Bottom navigation (RTL from right): Home — Chat — Robot — Results — Settings. Robot is visually primary; About is a home shortcut. Desktop uses the same logical destinations, responsive layout and keyboard navigation. Do not show protocol badges, API errors, raw IDs, provider names, tokens or sensor raw JSON in patient-facing screens. Preserve a concise educational/experimental measurement notice. Admin capabilities remain protected by server RBAC, not only hidden via CSS.

## 3. User journeys

### First interaction
1. Successful authentication opens Robot, not Home.
2. Display connectivity and a clear one-time enable-audio/microphone affordance if browser requires it. Explain microphone usage and external processing separately, before transmitting audio. Denial leaves text and navigation usable.
3. Once enabled and the selected device is ready, greet naturally once per authenticated experience/device online cycle; no repeats on reading/heartbeat/rerender/navigation. Reconnect after a genuine offline transition may give a short recovery greeting; never replay a greeting over an active exam instruction.
4. Robot listens without pressing a button for every turn while the user keeps the robot experience active. A muted/disabled microphone is never represented as listening.
5. Going to text, signing out, losing session authority or leaving/hiding the active experience stops microphone capture and outstanding speech/requests. Returning allows resumption only within browser permissions and the user's active consent.

### Asking questions
Support project identity, known developers, functionality, measurement explanation, symptoms and health education in Arabic; English when chosen. Use short natural spoken sentences, pronounce measures/units properly, politely redirect unrelated topics. If asked about symptoms, clarify and offer a relevant educational exam; do not start automatically or delay urgent-care guidance for a measurement. Do not claim every symptom requires a sensor. General voice and text questions do not require creating a fake exam; if the current API requires a session, introduce an explicit conversation context in a later approved implementation step, not an artificial measurement session. Never invent authors, university or supervisor. Populate public profile only from confirmed team details.

### Measurement
From Home select a service or ask the robot in speech. An explicit service action or unambiguous confirmation initiates the existing authorized exam action. If a session is already active, offer resume or confirmed cancellation; no second parallel exam. Selecting a pulse/oxygen service uses the shared MAX30100 acquisition; present the requested result and distinguish optional paired result. Temperature-only does not require pulse. Full exam begins with detection, then pulse and oxygen, then surface temperature. Do not request two physical placements simultaneously.

## 4. Examination state machine (implementation contract)

```mermaid
flowchart TD
 A[Ready] --> B[Confirm requested examination]
 B --> C[Start authorized exam]
 C --> D[Detect object]
 D --> E{Requested service}
 E -->|Full or pulse/oxygen| F[Fresh pulse and oxygen acquisition]
 E -->|Temperature only| G[Fresh surface temperature acquisition]
 F -->|Full| G
 F -->|Pulse/oxygen only| H[Review captured results]
 G --> H
 H --> I[Finish authorized exam]
 I --> J[Present saved result]
 D --> K[Pause or retry]
 F --> K
 G --> K
 K -->|Resume same stage| D
 K -->|Confirmed cancellation| L[Cancelled]
```

The resume arrow above is schematic: resume the exact previously active stage, not detection unconditionally.

| Step | Spoken instruction example | Gate to next step |
|---|---|---|
| Detection | اقترب من حساس الكشف حتى يرصد وجود جسم أمامه. | Fresh, debounced objectDetected=true from the selected device and current exam after entry |
| Pulse/oxygen | ضع إصبعك برفق على حساس النبض وابق ثابتًا. | Fresh valid paired estimates in full exam; for single service require its requested value, never label missing companion value as captured |
| Surface temperature | وجّه الجزء المطلوب قياسه أمام حساس الحرارة وحافظ على ثباته. | Fresh available stable surface reading for this stage |
| Review | انتهينا من القياسات المتاحة. هذه نتائج الفحص التجريبية. | Authorized successful finish; incomplete/omitted values explicitly marked |

Use a deterministic stage controller, not model-generated decisions. Input events are tagged with selected device, session, stage generation, received time and measurement IDs. Reject duplicate, late, stale, wrong-device/wrong-session events and values preceding stage entry. Reset stage sample window at stage changes, session switch, loss of signal or reconnect. Technical stability gates must be tuned and verified using actual firmware cadence and observed acquisition quality; never relabel numerical thresholds as clinical normal ranges. Preserve extreme valid observations without claiming normality. Hardware reports binary object presence only, not distance, person identity, precise alignment or motion. MAX30100 estimates pulse and oxygen, not blood pressure; MLX90614 measures surface temperature, not core temperature. Firmware validity signals and unavailable values remain authoritative; never replace null with zero or fabricated data.

If a step cannot finish, offer a calm retry, explicit skip (mark not measured) or cancel. Rate-limit repeat prompts without suppressing the first instruction of a new stage. Pause on device disconnect, do not advance from cached data, and announce recovery once. Results captured per stage remain separate from later live updates and must map to original accepted reading IDs. Persist stage results with provenance in a backward-compatible manner if existing session reading records are insufficient; design migration and tests before altering existing storage. Do not present successful save on a failed finish. Cancellation never masquerades as completion.

## 5. Robot visual and audio states

| State | Animation / on-screen feedback |
|---|---|
| Ready | Subtle idle, blinking, short prompt |
| Listening | Attentive expression, visible microphone indicator |
| Thinking | Quiet thoughtful movement and bounded wait feedback |
| Speaking | Audio-synchronized mouth/face; natural head/hand gestures |
| Guiding | Gesture toward an illustrated correct sensor; one short instruction |
| Measuring | Subtle progress indicator, no artificial result |
| Result | Present a legible result card adjacent to/in the robot's hand; keep result values real |
| Retry | Calm corrective gesture and clear instruction |
| Disconnected | neutral expression, simple reconnect message |
| Muted | microphone-off icon and honest state |
| Reduced motion | stable portrait or minimal transitions; same functionality |

Original character asset, consistent expressions, lightweight rendering, no stock-image montage as final product. Evaluate Blender rigged GLB/glTF + Three.js in P13-02/05; verify licenses, WebGL fallback, mobile performance, animations and mouth synchronization before selection. Motion must not block reading/touch or cause reflow. No camera access needed. Avoid an anthropomorphic claim that the robot is a clinician.

## 6. Voice conversation and privacy

Target continuous mic capture during active interaction with acoustic echo cancellation, noise suppression, automatic voice activity detection and barge-in: user speech cuts current playback, cancels pending reply, discards queued audio and continues naturally. Use generation/turn IDs to reject late responses. Do not trigger duplicate commands from echo; require explicit confirmation for consequential start/finish/cancel actions unless already explicitly authorized by a matching UI action. Never interpret uncertain transcript as consent.

P13-03 evaluates real Arabic samples on laptop and phone, including Yemen dialect and a female voice, against existing browser engine and a candidate Groq speech pipeline; compare a realtime alternative if the cascaded pipeline cannot meet goals. No fixed provider, new paid account, paid usage or patient audio transfer authorized by this document. Use synthetic/consented test phrases only. Evaluate first audible response latency, intelligibility, interruption latency, stability, rate limit and failure handling. Keep scripts/prompts for routine exam instructions local/cached where appropriate; do not send sensor ticks to a model. Provider API keys remain backend-only. Provide short user-facing messages, not Markdown, URLs or spoken formatting marks. No silent fallback to a misleading fake reply.

Default robot conversation: transient context only; no raw audio files, transcript rows, localStorage transcripts, analytics payloads or inclusion in text history. Existing stored P12 voice rows remain untouched until a separate retention decision is made. A new ephemeral conversation endpoint/provider adapter may be necessary; test no voice persistence at backend and disconnect cleanup. Existing written history remains separate. Before cloud audio or health data processing, disclose provider and retention policy and obtain explicit consent. Stop capture/processing on logout, permission loss, mute/exit as applicable. No real patient data in this educational prototype.

## 7. UI content and accessibility

Arabic-first RTL, coherent labels, readable type, consistent controls, focus order, keyboard navigation, screen-reader labels and visible focus. Use text/icon labels, not color alone, for every state/result. Design for narrow mobile and desktop without horizontal scrolling. Keep essential controls visible (microphone on/off, exit/stop, retry, navigate). Use calm short language.
- Instead of "MQTT TLS 8883": "الجهاز متصل".
- Instead of "HTTP 429": "الخدمة مشغولة الآن، حاول بعد قليل".
- Instead of "sessionId": "جلسة الفحص".
- Instead of "Invalid measurement": "لم تكتمل القراءة بعد. حاول تثبيت إصبعك".
- Show experimental/unavailable/stale/partial states accurately; never mark simulated measurement clinically normal.

## 8. Acceptance scenarios (planned, not yet executed)

| ID | Scenario | Pass condition |
|---|---|---|
| UX-01 | Sign-in, mobile and desktop | Robot selected first; each navigation target reachable; no raw tech labels |
| UX-02 | First microphone permission granted/denied | Greeting at most once per applicable cycle; denial leaves written path working |
| UX-03 | Repeated heartbeat/rerender | No repeated greeting, no focus loss |
| UX-04 | Full exam | Detection, paired pulse/oxygen, temperature in order; one instruction at a time |
| UX-05 | Missing/duplicate/stale/wrong-session reading | No false stage advance; actionable correction |
| UX-06 | Single measurement | Only required stages; correct requested result; missing companion never fabricated |
| UX-07 | Disconnect/reconnect | Pause, reject obsolete data, resume correct stage |
| UX-08 | User interrupts robot | Playback stops promptly and interrupted reply cannot restart; no duplicated command |
| UX-09 | Voice then text | Voice turns absent from text history and new persisted voice records; written history retained |
| UX-10 | Identity/off-topic/emergency | Verified project facts, polite redirection; urgent guidance not delayed by examination |
| UX-11 | Permission revocation/logout/tab exit | Capture stops, sensitive transient context cleared, late callbacks ignored |
| UX-12 | Result/display failure | Accurate partial/cancelled state; persistence confirmed; no false success |
| UX-13 | Accessibility and degraded performance | Responsive at 360px and desktop, keyboard navigation, reduced motion and 3D fallback |
| UX-14 | First-time participant walkthrough | Participant can start requested exam, follow directions, find result and return to robot without coaching |
| UX-15 | Regression | Existing auth/TLS/RBAC, firmware, data and legacy text flow tests pass |

Candidate engineering targets (not measured): local UI reaction within 150 ms, interruption to playback stop within 300 ms in normal conditions, median response start within 2 s and P95 within 4 s on the actual demo network, smooth avatar at 30 fps on target mobile; measure and report rather than claim guaranteed performance. Prefer readable, responsive fallback over a heavyweight character or deadlocked audio. User-test Arabic voice quality before provider lock-in.

## 9. Delivery sequence and checkpoints

- P13-01: UX, navigation, state and acceptance baseline (this document).
- P13-02: original visual design and clickable screen prototype, avatar concept/asset plan.
- P13-03: voice engine benchmark and female voice selection; cloud consent/budget decision.
- P13-04: realtime voice lifecycle, ephemeral history, identity and safe chat integration.
- P13-05: animated robot asset and renderer, state-driven motion and lip-sync.
- P13-06: deterministic staged guided examination and durable result provenance.
- P13-07: integrate new UI, avatar, audio and measurements; keep admin tools accessible.
- P13-08: automated regression + browser/device UX, latency, privacy and recovery tests.
- P13-09: final university demo package, setup and verified acceptance report.

Outstanding inputs: confirmed team names/roles, university/supervisor if displayed, selected voice after audition, explicit cloud audio processing decision and budget if paid, physical device benchmark. No runtime, dependency, firmware, schema or secrets changes in P13-01. No merge of prior draft branches.
