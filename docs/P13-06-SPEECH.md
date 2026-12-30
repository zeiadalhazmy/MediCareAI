# P13-06 — Optional Arabic cloud speech

The product continues to use browser speech recognition. Browser synthesis is the default; local exam instructions, greetings and emergency-policy replies continue to use browser synthesis without a new cloud request.

For normal Groq AI replies, a separate optional voice uses Groq Orpheus Arabic Saudi (Noura). Enable on the **server** only if the operator accepts the provider's terms, usage limits and potential charges:

```powershell
$env:MEDICARE_GROQ_SPEECH_ENABLED = "true"
# GROQ_API_KEY must already be set in this server shell; do not commit it.
.\scripts\start_lan_demo.ps1 -ServerIp 192.168.8.111 -AllowedCidr 192.168.8.0/24
```

After login, select the voice consent option on the robot page and activate voice. The option is not shown when the endpoint is disabled. Text AI consent and synthesis consent are separate. Only the normalized reply text is sent to synthesis; no raw microphone audio, session IDs or device IDs are sent by the synthesis endpoint. Do not include identifying information in the conversation. Browser speech recognition and Groq processing are subject to their own service policies.

The authenticated same-origin endpoint limits text to 200 characters and response to 4 MiB, uses a fixed model/voice, rejects external endpoint overrides other than official Groq and loopback testing, disallows redirects, has a seven-second timeout, and uses a shared 24-request/minute budget and two concurrent requests. No automatic retries or disk audio cache. The browser prepares Web Audio after a user gesture, decodes WAV in memory, prefetches at most one subsequent chunk, and falls back to browser TTS for unplayed content. Disabling consent, navigating away, muting or logout cancels active work.

The avatar's mouth responds to playback amplitude for cloud WAV and to browser word-boundary events for native TTS. This is amplitude/word timing animation, not phoneme/viseme lip sync. Acoustic interruption is best-effort with echo cancellation and does not continuously transcribe while the robot talks. A button remains as an accessible alternative. Naturalness, latency, echo, and available female browser voices require physical-device testing.

For acceptance, compare the same short Arabic sentence on the laptop and phone, record request-to-first-audio and end-to-listening time, check interruption while speaking and thinking, then test a connection loss, consent revocation and an emergency reply. Do not present experimental readings as clinical measurements. The automated mock verifies API contract and audio format, not listening quality or actual Groq account access.

Provider documentation: https://console.groq.com/docs/text-to-speech/orpheus and https://console.groq.com/docs/model/canopylabs/orpheus-arabic-saudi.
