# P27-B03 — Hybrid audio checkpoint (29 December 2026)

## Product decision
Temporarily use the browser/phone microphone and robot LM386 speaker. The MAX4466 is deferred; do not treat its electrical status as a successful test. No new component, no COM5 firmware change, no DAC-limit or existing speaker conditioning changes. Retain the existing full-physical and full-browser modes. New station bindings select hybrid by default; existing users select it explicitly in Settings → Station Yaraani → طريقة المحادثة.

## Behavior
- `hybrid` is an explicit persisted audio preference. Online: browser microphone + ESP32 #2 speaker; offline: browser input/output.
- Existing authenticated voice conversation API handles transcripts, deterministic commands, consent, emergency policy and context. The browser's WSS is retained for microphone/STT; normal browser TTS is bypassed while hybrid is active.
- Browser capture is held during the hybrid turn; resume respects other suspension reasons. A matching device `playback_ended` report containing `completed: true` and the expected `playedSamples` is required before a successful response. A timeout or partially played response is not replayed automatically.
- Audio firmware 0.14.8 retains R06 DAC configuration and disables its mic while hybrid is active; incoming hybrid ESP32 speech is ignored server-side. Full-physical operation requires explicitly selecting that mode with a functional microphone.
- Station speaker API remains authenticated and ownership checked. Do not expose secrets or recordings.

## Deployment and acceptance
1. On the Windows project, ensure clean git state and update feature/interactive-robot to the reviewed checkpoint. Run Release build and backend tests, frontend tests, `scripts/p27_dual_esp32_smoke.py`, and actual ESP32 core 2.0.17 audio firmware compile.
2. Flash **only COM13** with `firmware/esp32/YaraaniAudioNode/YaraaniAudioNode.ino` via the existing ESP32 toolchain, using existing AudioSecrets.h and CA; close Serial Monitor first. COM5 remains unchanged. If the local microphone/ADC diagnostic sketch was flashed, this step restores project firmware. Keep MAX4466 disconnected (power off first) if faulty.
3. Restart the updated Release Backend and local CUDA speech worker. Reconnect to the existing HTTPS LAN UI; hard refresh. Select hybrid on the bound station. Grant microphone permission to the browser.
4. Speak and verify multiple Arabic turns, greeting, text reply playback, mute/stop, exam guidance, result narration and automatic browser fallback on COM13 disconnect/reconnect. Confirm no duplicate laptop speech or self-triggering. Confirm playback ended with actual sample count and no unacceptable underruns. Verify COM5, MLX90614, MAX30100 and BLE scale with real readings, including invalid/disconnected states. Do not change safety limits or fabricate health readings.
5. Confirm phone LAN HTTPS and microphone permission, ownership isolation, restart recovery and clear Arabic UI. This remains an educational prototype, not clinically validated medical equipment.

## Verification status
- Source-level and frontend tests ran in a partial checkout: 64 of 65 passed, including all three P27-B02/P27-B03 scenarios. The unrelated original GLB test could not load the absent vendored Three.js file/model asset in this environment; it requires the full checkout.
- Python smoke script syntax compilation passed; its newly added hybrid protocol scenario requires running the real backend.
- No .NET SDK, ESP32 compiler or Windows COM ports were available in this environment. Build/CI and field acceptance must be verified separately. No claim of a flash or physical test.
