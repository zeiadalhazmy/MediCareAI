# P13-02 — Visual interaction prototype

Offline design reference, not part of the authenticated application. Open through a local HTTP server (from this directory: `python -m http.server 8765 --bind 127.0.0.1`, then http://127.0.0.1:8765). No connection to microphone, medical device, API, external AI, or storage. All readings are clearly labelled examples. Text chat is a local UI sample, not a medical assistant.

- Robot-first layout, Arabic RTL, responsive five-destination navigation, Home services, independent written chat, result cards, settings and About.
- Original articulated CSS avatar for visual evaluation: blinking, idle, greeting, listening pose, thinking, talking animation, guide gesture, retry and result presentation. It is **not** a rigged 3D model or lip-sync. Final avatar is still a P13-05 deliverable.
- Full/single exam demonstration with manual sample events; no sensor acceptance or medical claim. The detection gate cannot be bypassed into subsequent simulated measurements. Missing/retry, explicit skip, cancellation and partial result states are demonstrated.
- No credentials, team names, clinical claims or invented actual results.
- UI uses local CSS and functional inline icon paths without a remote library. Production auth, data contracts, firmware and existing CI remain unchanged.

## Verification
`pip install playwright`, `python -m playwright install chromium`. Start a local HTTP server as described above; run `python verify.py` from this directory. Optional CHROMIUM_PATH selects an existing browser binary. Tests exercise desktop (1280×900) and narrow mobile (360×800), produce screenshots and cover core navigation, preview states, step order, retry/skip/cancel, independent local text, HTML escaping and no horizontal overflow. CI workflow runs this suite and uploads screenshot artifacts. Device microphone, actual hardware, clinical validity, 3D and network behavior remain untested by this UI prototype.
