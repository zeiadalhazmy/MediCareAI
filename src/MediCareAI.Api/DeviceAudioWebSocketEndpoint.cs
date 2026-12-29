using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using MediCareAI.Application;
using MediCareAI.Domain;

namespace MediCareAI.Api;

/// <summary>
/// Tracks authenticated hardware ESP32 Audio Node WebSocket connections (/ws/device-audio).
/// Supports immediate disconnect on device revocation or station unbind, active audioOwner arbitration,
/// and deterministic exam_measurement microphone suspension synchronized with Sensor Node exams.
/// </summary>
public sealed class DeviceAudioSocketRegistry
{
    private sealed record ActiveAudioLink(
        string DeviceId,
        string StationId,
        CancellationTokenSource Cts,
        Func<object, CancellationToken, Task> SendJsonAsync,
        Func<string, string, CancellationToken, Task<StationSpeakResult>> SpeakAsync);

    private readonly object _gate = new();
    private readonly Dictionary<string, ActiveAudioLink> _byDevice = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim _slots = new(4, 4);

    public bool TryAcquireSlot() => _slots.Wait(0);
    public void ReleaseSlot() => _slots.Release();

    public bool IsDeviceConnected(string deviceId)
    {
        lock (_gate) return _byDevice.ContainsKey(deviceId);
    }

    public void Register(
        string deviceId,
        string stationId,
        CancellationTokenSource cts,
        Func<object, CancellationToken, Task> sendJsonAsync,
        Func<string, string, CancellationToken, Task<StationSpeakResult>> speakAsync)
    {
        CancellationTokenSource? replaced = null;
        lock (_gate)
        {
            if (_byDevice.TryGetValue(deviceId, out var old))
                replaced = old.Cts;
            _byDevice[deviceId] = new ActiveAudioLink(deviceId, stationId, cts, sendJsonAsync, speakAsync);
        }
        if (replaced is not null)
        {
            try { replaced.Cancel(); } catch { }
        }
    }

    public async Task<StationSpeakResult> SpeakToAudioDeviceAsync(
        string audioDeviceId,
        string text,
        string language,
        CancellationToken ct = default)
    {
        ActiveAudioLink? link;
        lock (_gate) _byDevice.TryGetValue(audioDeviceId, out link);
        if (link is null)
            return new StationSpeakResult(false, StationRule.AudioOwnerWeb, true, Reason: "audio_node_disconnected");
        try
        {
            return await link.SpeakAsync(text, language, ct);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return new StationSpeakResult(false, StationRule.AudioOwnerWeb, true, Reason: "audio_node_disconnected");
        }
        catch
        {
            return new StationSpeakResult(false, StationRule.AudioOwnerWeb, true, Reason: "audio_node_send_failed");
        }
    }

    public void Unregister(string deviceId, CancellationTokenSource cts)
    {
        lock (_gate)
        {
            if (_byDevice.TryGetValue(deviceId, out var current) && ReferenceEquals(current.Cts, cts))
                _byDevice.Remove(deviceId);
        }
    }

    public void DisconnectDevice(string deviceId)
    {
        CancellationTokenSource? toCancel = null;
        lock (_gate)
        {
            if (_byDevice.Remove(deviceId, out var link))
                toCancel = link.Cts;
        }
        if (toCancel is not null)
        {
            try { toCancel.Cancel(); } catch { }
        }
    }

    public void DisconnectStation(string stationId)
    {
        List<CancellationTokenSource> toCancel = [];
        lock (_gate)
        {
            var keys = _byDevice.Values
                .Where(l => string.Equals(l.StationId, stationId, StringComparison.Ordinal))
                .Select(l => l.DeviceId)
                .ToArray();
            foreach (var k in keys)
            {
                if (_byDevice.Remove(k, out var link))
                    toCancel.Add(link.Cts);
            }
        }
        foreach (var cts in toCancel)
        {
            try { cts.Cancel(); } catch { }
        }
    }

    public async Task NotifyMicSuspendedAsync(string audioDeviceId, bool suspended, string reason, CancellationToken ct = default)
    {
        ActiveAudioLink? link;
        lock (_gate) _byDevice.TryGetValue(audioDeviceId, out link);
        if (link is null) return;
        try
        {
            await link.SendJsonAsync(new
            {
                type = suspended ? "suspend_mic" : "resume_mic",
                reason
            }, ct);
        }
        catch
        {
            // Ignore transient transport close; device re-syncs on reconnect.
        }
    }

    public async Task NotifyStationStateAsync(string audioDeviceId, bool bound, string activeAudioOwner, bool micSuspended, CancellationToken ct = default)
    {
        ActiveAudioLink? link;
        lock (_gate) _byDevice.TryGetValue(audioDeviceId, out link);
        if (link is null) return;
        try
        {
            await link.SendJsonAsync(new
            {
                type = "ready",
                bound,
                activeAudioOwner,
                micSuspended = micSuspended || activeAudioOwner == StationRule.AudioOwnerHybrid
            }, ct);
        }
        catch
        {
        }
    }
}

/// <summary>
/// Authenticated hardware WebSocket endpoint (WSS /ws/device-audio) for ESP32 #2 Audio Node (yaraani-audio-01).
/// Preserves strict X-Device-Key authentication, explicit station-to-user ownership isolation,
/// deterministic emergency precedence, server-side 8 kHz <-> 16 kHz / 24 kHz resampling,
/// and half-duplex progressive SILMA playback streaming.
/// </summary>
public static class DeviceAudioWebSocketEndpoint
{
    private const int MaxControlBytes = 8192;
    private const int MaxBinaryFrameBytes = 16384;
    private const int MaxPcmUtteranceBytes = 16000 * 2 * 16; // 16 s max utterance @ 16 kHz mono
    private const int DownlinkPcmChunkBytes = 1280;          // 40 ms @ 16 kHz or 80 ms @ 8 kHz
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web);

    public static async Task HandleAsync(
        HttpContext context,
        DeviceAudioSocketRegistry registry,
        ISimulationStore store,
        StationUseCases stations,
        TelemetryUseCases telemetry,
        AssistantUseCases assistant,
        HealthRecordsUseCases healthRecords,
        ConversationMemoryUseCases memory,
        ISpeechWorkerClient speechWorker,
        IRealtimeEventBus realtime,
        ILogger logger,
        VoiceSummarySessionTracker? summaryTracker = null)
    {
        if (!context.WebSockets.IsWebSocketRequest)
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            return;
        }

        var deviceId = context.Request.Headers["X-Device-Id"].FirstOrDefault()?.Trim();
        var deviceKey = context.Request.Headers["X-Device-Key"].FirstOrDefault();
        var stationHint = context.Request.Headers["X-Station-Id"].FirstOrDefault()?.Trim();

        if (!DeviceIdRule.IsValid(deviceId) || string.IsNullOrEmpty(deviceKey))
        {
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            return;
        }

        var keyHash = SHA256.HashData(Encoding.UTF8.GetBytes(deviceKey));
        if (!store.Authenticate(deviceId!, keyHash))
        {
            context.Response.StatusCode = StatusCodes.Status401Unauthorized;
            return;
        }

        if (!registry.TryAcquireSlot())
        {
            context.Response.StatusCode = StatusCodes.Status429TooManyRequests;
            return;
        }

        var stationId = StationRule.IsValidStationId(stationHint)
            ? stationHint!
            : (stations.FindStationForAudioDevice(deviceId!)?.StationId ?? StationRule.DefaultStationId);

        using var socketCts = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted);
        var sendLock = new SemaphoreSlim(1, 1);

        try
        {
            using var ws = await context.WebSockets.AcceptWebSocketAsync();

            async Task SendJsonAsync(object payload, CancellationToken ct)
            {
                if (ws.State != WebSocketState.Open) return;
                var bytes = JsonSerializer.SerializeToUtf8Bytes(payload, JsonOpts);
                await sendLock.WaitAsync(ct);
                try
                {
                    if (ws.State == WebSocketState.Open)
                        await ws.SendAsync(bytes, WebSocketMessageType.Text, endOfMessage: true, ct);
                }
                finally { sendLock.Release(); }
            }

            async Task SendBinaryAsync(ReadOnlyMemory<byte> payload, CancellationToken ct)
            {
                if (ws.State != WebSocketState.Open) return;
                await sendLock.WaitAsync(ct);
                try
                {
                    if (ws.State == WebSocketState.Open)
                        await ws.SendAsync(payload, WebSocketMessageType.Binary, endOfMessage: true, ct);
                }
                finally { sendLock.Release(); }
            }

            Func<string, string, CancellationToken, Task<StationSpeakResult>>? speakHandler = null;
            Task<StationSpeakResult> DispatchSpeakAsync(string text, string lang, CancellationToken reqCt) =>
                speakHandler is null
                    ? Task.FromResult(new StationSpeakResult(false, StationRule.AudioOwnerWeb, true, Reason: "audio_node_initializing"))
                    : speakHandler(text, lang, reqCt);

            registry.Register(deviceId!, stationId, socketCts, SendJsonAsync, DispatchSpeakAsync);
            PublishOwnerStationStatus(stations, realtime, deviceId!, stationId, "connected", audioConnected: true);

            await RunLoopAsync(
                ws,
                deviceId!,
                stationId,
                SendJsonAsync,
                SendBinaryAsync,
                handler => speakHandler = handler,
                store,
                stations,
                telemetry,
                assistant,
                healthRecords,
                memory,
                speechWorker,
                realtime,
                logger,
                summaryTracker,
                socketCts.Token);
        }
        finally
        {
            registry.Unregister(deviceId!, socketCts);
            PublishOwnerStationStatus(stations, realtime, deviceId!, stationId, "disconnected", audioConnected: false);
            registry.ReleaseSlot();
            // Pending speak requests may still be unwinding; cancel their linked tokens.
            socketCts.Cancel();
            // The semaphore is reclaimed once all pending send closures are released.
        }
    }

    private static void PublishOwnerStationStatus(
        StationUseCases stations,
        IRealtimeEventBus realtime,
        string audioDeviceId,
        string stationId,
        string state,
        bool audioConnected,
        string? transcript = null,
        string? spokenCaption = null,
        string? examScope = null)
    {
        var now = DateTimeOffset.UtcNow;
        var binding = stations.FindStationForAudioDevice(audioDeviceId, stationId);
        if (!StationRule.IsLeaseActive(binding, now)) return;

        var activeOwner = StationRule.ResolveEffectiveAudioOwner(binding, audioConnected, now);
        realtime.PublishStationEvent(binding!.BoundUsername, new
        {
            stationId = binding.StationId,
            audioDeviceId,
            state,
            audioNodeSocketConnected = audioConnected,
            activeAudioOwner = activeOwner,
            audioFallbackToBrowser = !audioConnected && !string.Equals(binding.AudioOwnerPreference, StationRule.AudioOwnerWeb, StringComparison.OrdinalIgnoreCase),
            transcript,
            spokenCaption,
            examScope,
            timestampUtc = now
        });
    }

    private static async Task RunLoopAsync(
        WebSocket ws,
        string deviceId,
        string stationId,
        Func<object, CancellationToken, Task> sendJsonAsync,
        Func<ReadOnlyMemory<byte>, CancellationToken, Task> sendBinaryAsync,
        Action<Func<string, string, CancellationToken, Task<StationSpeakResult>>> registerSpeakHandler,
        ISimulationStore store,
        StationUseCases stations,
        TelemetryUseCases telemetry,
        AssistantUseCases assistant,
        HealthRecordsUseCases healthRecords,
        ConversationMemoryUseCases memory,
        ISpeechWorkerClient speechWorker,
        IRealtimeEventBus realtime,
        ILogger logger,
        VoiceSummarySessionTracker? summaryTracker,
        CancellationToken ct)
    {
        int uplinkRateHz = 8000;
        int playbackRateHz = 8000;
        string safetyMode = "bench_limited";
        long turnSeq = 0;
        var speakSerializeLock = new SemaphoreSlim(1, 1);
        var playbackCompletions = new ConcurrentDictionary<long, (int ExpectedSamples, TaskCompletionSource<bool> Completion)>();

        bool IsHybridOwner() => StationRule.ResolveEffectiveAudioOwner(
            stations.FindStationForAudioDevice(deviceId, stationId), true, DateTimeOffset.UtcNow) == StationRule.AudioOwnerHybrid;
        var ephemeralHistory = new List<VoiceConversationTurn>();
        string? activeDeviceSummaryOwner = null;
        Guid activeDeviceConversationId = Guid.NewGuid();
        using var pcmBuffer = new MemoryStream(capacity: 32768);
        bool capturingUtterance = false;
        int utteranceFrames = 0;
        var recvBuf = new byte[MaxBinaryFrameBytes];
        using var msgBuffer = new MemoryStream();

        bool IsExamActiveForStation()
        {
            var binding = stations.FindStationForAudioDevice(deviceId, stationId);
            var sensorId = stations.ResolveEffectiveSensorDeviceIdForStation(binding);
            return telemetry.ListSessions(sensorId).Any(s => string.Equals(s.Status, "active", StringComparison.OrdinalIgnoreCase));
        }

        async Task SendReadyAsync()
        {
            var now = DateTimeOffset.UtcNow;
            var binding = stations.FindStationForAudioDevice(deviceId, stationId);
            var bound = StationRule.IsLeaseActive(binding, now);
            var activeOwner = StationRule.ResolveEffectiveAudioOwner(binding, audioNodeSocketConnected: true, now);
            var micSuspended = IsExamActiveForStation() || activeOwner == StationRule.AudioOwnerHybrid;
            await sendJsonAsync(new
            {
                type = "ready",
                stationId,
                deviceId,
                bound,
                activeAudioOwner = activeOwner,
                micSuspended,
                uplinkRateHz,
                playbackRateHz,
                audioOutputSafetyMode = safetyMode
            }, ct);
        }

        await SendReadyAsync();

        async Task<StationSpeakResult> SpeakReplyAsync(string spokenText, string lang, string? boundUser, long turnId, string? transcriptForUi = null, string? startedScope = null, CancellationToken? overrideCt = null, bool awaitPlayback = false)
        {
            var token = overrideCt ?? ct;
            var formatted = SpeechTextFormatter.FormatForSpeech(spokenText, lang);
            if (string.IsNullOrWhiteSpace(formatted))
                return new StationSpeakResult(false, StationRule.AudioOwnerPhysical, false, turnId, Reason: "empty_text");

            await speakSerializeLock.WaitAsync(token);
            bool audioStarted = false;
            string activeOwner = StationRule.AudioOwnerWeb;
            try
            {
                PublishOwnerStationStatus(stations, realtime, deviceId, stationId, "speaking", true, transcriptForUi, formatted, startedScope);
                await sendJsonAsync(new
                {
                    type = "reply_caption",
                    turnId,
                    text = formatted,
                    language = lang
                }, token);

                // Check audioOwner: if user explicitly routed audio to web_client, do not play duplicate audio on ESP32 #2.
                var now = DateTimeOffset.UtcNow;
                var binding = stations.FindStationForAudioDevice(deviceId, stationId);
                activeOwner = StationRule.ResolveEffectiveAudioOwner(binding, audioNodeSocketConnected: true, now);
                var isEmergency = string.IsNullOrEmpty(boundUser) && formatted.Contains("الطوارئ", StringComparison.Ordinal);
                if (!isEmergency && boundUser is not null && string.Equals(activeOwner, StationRule.AudioOwnerWeb, StringComparison.OrdinalIgnoreCase))
                {
                    await sendJsonAsync(new
                    {
                        type = "audio_skipped",
                        turnId,
                        reason = "audio_owner_web_client"
                    }, token);
                    return new StationSpeakResult(false, StationRule.AudioOwnerWeb, true, turnId, Reason: "audio_owner_web_client");
                }

                if (!speechWorker.IsConfigured)
                {
                    await sendJsonAsync(new { type = "audio_unavailable", turnId, reason = "speech_worker_not_configured" }, token);
                    return new StationSpeakResult(false, activeOwner, true, turnId, Reason: "speech_worker_not_configured");
                }

                // P27-B10: True pipelined progressive linguistic segment synthesis & streaming to ESP32 #2 (COM13).
                // Starts audio_start + Segment 0 immediately (low TTFA), while concurrently synthesizing
                // Segment k+1 in the background as COM13 plays Segment k -> zero underruns and zero frames > 2048 B.
                var segments = SpeechTextFormatter.SplitProgressiveSegments(formatted, firstMaxChars: 68, maxSegmentChars: 135);
                if (segments.Count == 0)
                    return new StationSpeakResult(false, activeOwner, false, turnId, Reason: "empty_text");

                var speakSw = System.Diagnostics.Stopwatch.StartNew();
                var completion = awaitPlayback ? new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously) : null;
                var totalStreamedSamples = 0;
                double totalDurMs = 0;
                double ttfaMs = 0;
                string? activeProvider = null;
                var interSegmentSilenceBytes = new byte[(playbackRateHz * 140 / 1000) * 2]; // 140 ms clean pause

                async Task StreamPcmChunkedAsync(byte[] bytes, CancellationToken ctSend)
                {
                    for (int offset = 0; offset < bytes.Length; offset += DownlinkPcmChunkBytes)
                    {
                        ctSend.ThrowIfCancellationRequested();
                        var len = Math.Min(DownlinkPcmChunkBytes, bytes.Length - offset);
                        await sendBinaryAsync(bytes.AsMemory(offset, len), ctSend);
                    }
                }

                using var segCts = CancellationTokenSource.CreateLinkedTokenSource(token);
                var nextTtsTask = speechWorker.SynthesizeAsync(segments[0], lang, segCts.Token);
                try
                {
                    for (var segIdx = 0; segIdx < segments.Count; segIdx++)
                    {
                        token.ThrowIfCancellationRequested();
                        var tts = await nextTtsTask;
                        nextTtsTask = null!;
                        if (tts.StatusCode != 200 || tts.WavBytes is null ||
                            !PcmAudioProcessor.TryConvertWavToPcm16Mono(tts.WavBytes, playbackRateHz, out var rawPcmBytes, out var srcRate))
                        {
                            logger.LogWarning("Device audio TTS failed for {DeviceId} seg={Seg}/{Total} (status={Status}, diag={Diag}).",
                                deviceId, segIdx + 1, segments.Count, tts.StatusCode, tts.DiagnosticCode);
                            if (!audioStarted)
                            {
                                await sendJsonAsync(new { type = "audio_unavailable", turnId, reason = tts.DiagnosticCode ?? "tts_failed" }, token);
                                return new StationSpeakResult(false, activeOwner, true, turnId, Reason: tts.DiagnosticCode ?? "tts_failed");
                            }
                            throw new InvalidOperationException($"Mid-stream TTS failed at segment {segIdx + 1}");
                        }

                        // Pipeline lookahead: synthesize next segment concurrently while COM13 plays current segment.
                        if (segIdx + 1 < segments.Count)
                            nextTtsTask = speechWorker.SynthesizeAsync(segments[segIdx + 1], lang, segCts.Token);

                        activeProvider ??= tts.Provider ?? "local-worker";

                        // Vocal bandpass (280-3400 Hz) + presence + dynamic AGC maximizes 0..16 LM386 clarity
                        // without ever exceeding MAX_DAC=16 on the ESP32 side.
                        var preStats = PcmAudioProcessor.ComputePcm16Stats(rawPcmBytes, playbackRateHz);
                        var pcmBytes = PcmAudioProcessor.NormalizeSpeechForDacPcm16(rawPcmBytes, playbackRateHz);
                        var postStats = PcmAudioProcessor.ComputePcm16Stats(pcmBytes, playbackRateHz);
                        if (segIdx == 0)
                            TryWriteOptInDiagWav("latest_silma_tx.wav", pcmBytes, playbackRateHz, logger);

                        if (!audioStarted)
                        {
                            if (awaitPlayback)
                            {
                                var latest = stations.FindStationForAudioDevice(deviceId, stationId);
                                if (!StationRule.IsLeaseActive(latest, DateTimeOffset.UtcNow) || latest?.BoundUsername != boundUser || !IsHybridOwner())
                                    return new StationSpeakResult(false, activeOwner, false, turnId, Reason: "station_route_changed");
                            }
                            if (completion is not null) playbackCompletions[turnId] = (-1, completion);
                            audioStarted = true;
                            ttfaMs = speakSw.Elapsed.TotalMilliseconds;
                            await sendJsonAsync(new
                            {
                                type = "audio_start",
                                turnId,
                                sampleRateHz = playbackRateHz,
                                format = "pcm16_le_mono",
                                byteLength = segments.Count == 1 ? pcmBytes.Length : 0,
                                progressive = segments.Count > 1,
                                segmentCount = segments.Count,
                                provider = activeProvider
                            }, token);
                        }
                        else
                        {
                            // Natural 140 ms silence pad chunked strictly <= DownlinkPcmChunkBytes (2048 B < 4096 B ESP32 rxBuf).
                            await StreamPcmChunkedAsync(interSegmentSilenceBytes, token);
                            totalStreamedSamples += interSegmentSilenceBytes.Length / 2;
                            totalDurMs += 140.0;
                        }

                        await StreamPcmChunkedAsync(pcmBytes, token);

                        totalStreamedSamples += pcmBytes.Length / 2;
                        totalDurMs += postStats.DurationMs;

                        logger.LogInformation(
                            "Device audio TTS streamed to {DeviceId}: turn={TurnId} seg={Seg}/{Total} wavRate={SrcRate}Hz -> pcmRate={DstRate}Hz pcmBytes={Bytes} durMs={DurMs:0} ttfaMs={TtfaMs:0} rms={PreRms:0}->{PostRms:0} peak={PrePeak}->{PostPeak} safety={Safety}",
                            deviceId, turnId, segIdx + 1, segments.Count, srcRate, playbackRateHz, pcmBytes.Length, postStats.DurationMs, ttfaMs, preStats.Rms, postStats.Rms, preStats.PeakAbs, postStats.PeakAbs, safetyMode);
                    }
                }
                finally
                {
                    segCts.Cancel();
                    if (nextTtsTask is not null)
                    {
                        try { await nextTtsTask; } catch { /* Expected cancellation on abort/error. */ }
                    }
                }

                // Commit exact streamed sample total BEFORE audio_end so playback_ended matches to the sample.
                if (completion is not null) playbackCompletions[turnId] = (totalStreamedSamples, completion);
                await sendJsonAsync(new { type = "audio_end", turnId }, token);
                if (completion is not null && !await completion.Task.WaitAsync(TimeSpan.FromMilliseconds(Math.Clamp(totalDurMs + 5000, 5000, 120000)), token))
                    return new StationSpeakResult(false, activeOwner, false, turnId, Reason: "playback_incomplete");
                return new StationSpeakResult(true, activeOwner, false, turnId, activeProvider ?? "local-worker");
            }
            catch (Exception) when (audioStarted)
            {
                // Do not replay a possibly partially heard response on the browser.
                try
                {
                    using var stop = CancellationTokenSource.CreateLinkedTokenSource(ct);
                    stop.CancelAfter(TimeSpan.FromSeconds(2));
                    await sendJsonAsync(new { type = "audio_stop", turnId }, stop.Token);
                }
                catch { /* Connection already closed or unavailable. */ }
                return new StationSpeakResult(false, activeOwner, false, turnId, Reason: "playback_not_confirmed");
            }
            finally
            {
                playbackCompletions.TryRemove(turnId, out _);
                speakSerializeLock.Release();
            }
        }

        registerSpeakHandler(async (text, lang, reqCt) =>
        {
            var tid = Interlocked.Increment(ref turnSeq);
            var now = DateTimeOffset.UtcNow;
            var binding = stations.FindStationForAudioDevice(deviceId, stationId);
            var boundUser = StationRule.IsLeaseActive(binding, now) ? binding!.BoundUsername : null;
            using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, reqCt);
            return await SpeakReplyAsync(text, string.IsNullOrWhiteSpace(lang) ? "ar" : lang, boundUser, tid, null, null, linked.Token, IsHybridOwner());
        });

        async Task HandleTranscriptAsync(string transcript)
        {
            var cleaned = transcript.Trim();
            if (string.IsNullOrEmpty(cleaned)) return;

            var turnId = Interlocked.Increment(ref turnSeq);
            var lang = AssistantPolicy.DetectLanguage(cleaned);

            // 1. Deterministic Emergency Precedence ALWAYS works FIRST (even if station is unbound, 0 Groq calls!).
            var safety = AssistantPolicy.Assess(cleaned);
            if (safety.IsEmergency)
            {
                var emergencyReply = AssistantPolicy.BuildEmergencyReply(lang);
                await SpeakReplyAsync(emergencyReply, lang, boundUser: null, turnId, cleaned);
                return;
            }

            // 2. Strict Station-to-User Isolation: personal records & exams require active authenticated binding!
            var now = DateTimeOffset.UtcNow;
            var binding = stations.FindStationForAudioDevice(deviceId, stationId);
            if (!StationRule.IsLeaseActive(binding, now))
            {
                var unboundMsg = string.Equals(lang, "en", StringComparison.Ordinal)
                    ? "Hello, I am Yaraani. Please bind your account to this station in the app before starting a personal examination."
                    : "مرحبًا، أنا يرعاني. يرجى ربط حسابك بهذه المحطة من الواجهة أولًا قبل بدء الفحص الشخصي أو الوصول إلى سجلك الصحي.";
                await SpeakReplyAsync(unboundMsg, lang, boundUser: null, turnId);
                return;
            }

            var ownerUsername = binding!.BoundUsername!;
            var sensorId = stations.ResolveEffectiveSensorDeviceIdForStation(binding);
            PublishOwnerStationStatus(stations, realtime, deviceId, stationId, "thinking", true, cleaned);

            // 3. Deterministic Voice Commands for Bound Owner (Exam Start / Latest Exam Result / Identity)
            var commandScope = TryParseArabicExamStartScope(cleaned);
            if (commandScope is not null)
            {
                var started = telemetry.StartSession(sensorId, ownerUsername, commandScope);
                if (started.Status == SessionChange.Success && started.Session is not null)
                {
                    await sendJsonAsync(new { type = "suspend_mic", reason = "exam_measurement", sessionId = started.Session.Id }, ct);
                    var guide = BuildExamStartGuidanceAr(commandScope);
                    await SpeakReplyAsync(guide, "ar", ownerUsername, turnId, cleaned, commandScope);
                    return;
                }
                if (started.Status == SessionChange.Conflict)
                {
                    await SpeakReplyAsync("توجد جلسة فحص نشطة حاليًا على جهاز الحساسات. تابع القياس أو اطلب إنهاء الجلسة الحالية.", "ar", ownerUsername, turnId, cleaned);
                    return;
                }
                await SpeakReplyAsync("تعذر بدء الفحص حاليًا؛ يرجى التحقق من تسجيل واتصال جهاز الحساسات.", "ar", ownerUsername, turnId, cleaned);
                return;
            }

            if (IsLatestResultQuery(cleaned))
            {
                var latest = healthRecords.GetLatestConfirmedExam(ownerUsername, sensorId);
                var resultReply = BuildLatestExamNarrationAr(latest);
                await SpeakReplyAsync(resultReply, "ar", ownerUsername, turnId, cleaned);
                return;
            }

            // 4. Conversational Assistant Pipeline (reuses AssistantUseCases, Groq/Fake, preferences, consent, summaries)
            var prefs = store.GetUserPreferences(ownerUsername);
            var activeSession = telemetry.ListSessions(sensorId, ownerUsername, allowLegacyUnowned: false)
                .FirstOrDefault(s => string.Equals(s.Status, "active", StringComparison.OrdinalIgnoreCase));
            var historyForPrompt = ephemeralHistory.TakeLast(6).ToArray();
            var profile = store.GetHealthProfile(ownerUsername);
            OptionalHealthProfileAiContext? optProfile = profile is { ShareWithAiConsent: true }
                ? new OptionalHealthProfileAiContext(profile.AgeYears, profile.ChronicConditions, profile.Allergies, profile.CurrentMedications, profile.HeightCm)
                : null;
            var historical = memory.SelectHistoricalContext(ownerUsername, cleaned, null);

            var outcome = await assistant.VoiceAsync(
                new VoiceConversationRequest(cleaned, activeSession?.Id, prefs.ExternalAiConsentDefault, historyForPrompt),
                ct,
                historical,
                ownerUsername,
                allowLegacyUnowned: false,
                optProfile);

            string replyText;
            if (outcome.Status == AssistantChatStatus.Ok && outcome.Response is not null)
            {
                replyText = outcome.Response.SpokenReply ?? outcome.Response.Reply;
                ephemeralHistory.Add(new VoiceConversationTurn("user", cleaned));
                ephemeralHistory.Add(new VoiceConversationTurn("assistant", outcome.Response.Reply));
                if (ephemeralHistory.Count > 12) ephemeralHistory.RemoveRange(0, ephemeralHistory.Count - 12);
                var isEmergencyReply = outcome.Response.SafetyFlags.Contains("emergency_escalation") ||
                                       string.Equals(outcome.Response.ProviderStatus, "emergency_override", StringComparison.OrdinalIgnoreCase);
                if (!isEmergencyReply && summaryTracker is not null)
                {
                    if (!string.Equals(activeDeviceSummaryOwner, ownerUsername, StringComparison.OrdinalIgnoreCase))
                    {
                        if (activeDeviceSummaryOwner is not null)
                            summaryTracker.FinalizeConversation(activeDeviceSummaryOwner, activeDeviceConversationId, "completed");
                        activeDeviceSummaryOwner = ownerUsername;
                        activeDeviceConversationId = Guid.NewGuid();
                    }
                    summaryTracker.RecordTurnAndCheckpoint(ownerUsername, activeDeviceConversationId, cleaned, replyText, activeSession?.Id);
                }
            }
            else if (outcome.Status == AssistantChatStatus.ConsentRequired)
            {
                replyText = "يرجى تفعيل موافقة المحادثة الذكية من إعدادات حسابك في واجهة يرعاني للمتابعة. إرشادات الطوارئ والفحص المحلي متاحة دائمًا.";
            }
            else
            {
                replyText = "أواجه صعوبة مؤقتة في معالجة الرد الآن. حاول مجددًا بعد قليل، وإذا كانت لديك أعراض طارئة فاتصل بالإسعاف فورًا.";
            }

            await SpeakReplyAsync(replyText, lang, ownerUsername, turnId, cleaned);
        }

        try
        {
        while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
        {
            msgBuffer.SetLength(0);
            WebSocketReceiveResult result;
            do
            {
                result = await ws.ReceiveAsync(recvBuf, ct);
                if (result.MessageType == WebSocketMessageType.Close)
                    return;
                msgBuffer.Write(recvBuf, 0, result.Count);
                if ((result.MessageType == WebSocketMessageType.Text && msgBuffer.Length > MaxControlBytes) ||
                    (result.MessageType == WebSocketMessageType.Binary && msgBuffer.Length > MaxBinaryFrameBytes))
                {
                    await ws.CloseAsync(WebSocketCloseStatus.MessageTooBig, "Frame too large", ct);
                    return;
                }
            } while (!result.EndOfMessage);

            if (result.MessageType == WebSocketMessageType.Binary)
            {
                if (!capturingUtterance || IsHybridOwner()) continue;
                var bytes = msgBuffer.ToArray();
                utteranceFrames++;
                if (pcmBuffer.Length + bytes.Length <= MaxPcmUtteranceBytes)
                    pcmBuffer.Write(bytes, 0, bytes.Length);
                continue;
            }

            if (result.MessageType != WebSocketMessageType.Text) continue;

            using var doc = JsonDocument.Parse(msgBuffer.GetBuffer().AsMemory(0, (int)msgBuffer.Length));
            var root = doc.RootElement;
            var type = root.TryGetProperty("type", out var tEl) ? tEl.GetString() ?? "" : "";

            switch (type)
            {
                case "hello":
                    if (root.TryGetProperty("sampleRateHz", out var srEl) && srEl.TryGetInt32(out var sr) &&
                        sr is >= PcmAudioProcessor.MinSupportedRateHz and <= PcmAudioProcessor.MaxSupportedRateHz)
                        uplinkRateHz = sr;
                    if (root.TryGetProperty("playbackSampleRateHz", out var prEl) && prEl.TryGetInt32(out var pr) &&
                        pr is >= PcmAudioProcessor.MinSupportedRateHz and <= PcmAudioProcessor.MaxSupportedRateHz)
                        playbackRateHz = pr;
                    if (root.TryGetProperty("audioOutputSafetyMode", out var smEl) && smEl.GetString() is string sm && sm.Length <= 32)
                        safetyMode = sm;
                    await SendReadyAsync();
                    break;

                case "ping":
                    await sendJsonAsync(new { type = "pong", serverTimeUtc = DateTimeOffset.UtcNow }, ct);
                    break;

                case "speech_start":
                    if (IsHybridOwner() || IsExamActiveForStation())
                    {
                        await sendJsonAsync(new { type = "suspend_mic", reason = IsHybridOwner() ? "hybrid_browser_mic" : "exam_measurement" }, ct);
                        capturingUtterance = false;
                        utteranceFrames = 0;
                        pcmBuffer.SetLength(0);
                    }
                    else
                    {
                        capturingUtterance = true;
                        utteranceFrames = 0;
                        pcmBuffer.SetLength(0);
                        logger.LogInformation("Device audio speech_start from {DeviceId} (uplinkRate={Rate}Hz)", deviceId, uplinkRateHz);
                        PublishOwnerStationStatus(stations, realtime, deviceId, stationId, "listening", true);
                    }
                    break;

                case "speech_end":
                    capturingUtterance = false;
                    var capturedFrames = utteranceFrames;
                    utteranceFrames = 0;
                    if (IsHybridOwner()) { pcmBuffer.SetLength(0); break; }
                    if (pcmBuffer.Length < 1600)
                    {
                        logger.LogInformation("Device audio speech_end ignored (too short: bytes={Bytes}, frames={Frames}) from {DeviceId}", pcmBuffer.Length, capturedFrames, deviceId);
                        pcmBuffer.SetLength(0);
                        PublishOwnerStationStatus(stations, realtime, deviceId, stationId, "idle", true);
                        break;
                    }
                    var rawPcm = pcmBuffer.ToArray();
                    pcmBuffer.SetLength(0);
                    var rawStats = PcmAudioProcessor.ComputePcm16Stats(rawPcm, uplinkRateHz);
                    var pcm16k = PcmAudioProcessor.ResamplePcm16Mono(rawPcm, uplinkRateHz, PcmAudioProcessor.WhisperSampleRateHz);
                    TryWriteOptInDiagWav("latest_esp32_mic_16k.wav", pcm16k, PcmAudioProcessor.WhisperSampleRateHz, logger);
                    logger.LogInformation(
                        "Device audio utterance captured from {DeviceId}: frames={Frames} samples={Samples} durMs={DurMs:0} rms={Rms:0.0} peak={Peak} clipped={Clipped} ({Rate}Hz -> 16kHz bytes={Pcm16k})",
                        deviceId, capturedFrames, rawStats.SampleCount, rawStats.DurationMs, rawStats.Rms, rawStats.PeakAbs, rawStats.ClippedSamples, uplinkRateHz, pcm16k.Length);
                    if (!speechWorker.IsConfigured)
                    {
                        await sendJsonAsync(new { type = "error", code = "speech_worker_not_configured" }, ct);
                        PublishOwnerStationStatus(stations, realtime, deviceId, stationId, "idle", true);
                        break;
                    }
                    PublishOwnerStationStatus(stations, realtime, deviceId, stationId, "thinking", true);
                    var sttSw = System.Diagnostics.Stopwatch.StartNew();
                    var stt = await speechWorker.TranscribePcm16Async(pcm16k, "ar", ct);
                    sttSw.Stop();
                    logger.LogInformation(
                        "Device audio STT result for {DeviceId}: status={Status} hasText={HasText} lang={Lang} elapsedMs={ElapsedMs:0.0} diag={Diag}",
                        deviceId, stt.StatusCode, !string.IsNullOrWhiteSpace(stt.Text), stt.Language ?? "ar", sttSw.Elapsed.TotalMilliseconds, stt.DiagnosticCode ?? "ok");
                    if (stt.StatusCode == 200 && !string.IsNullOrWhiteSpace(stt.Text))
                    {
                        await sendJsonAsync(new { type = "transcript", text = stt.Text, language = stt.Language ?? "ar" }, ct);
                        await HandleTranscriptAsync(stt.Text);
                    }
                    else
                    {
                        await sendJsonAsync(new { type = "error", code = stt.DiagnosticCode ?? "stt_empty" }, ct);
                        PublishOwnerStationStatus(stations, realtime, deviceId, stationId, "idle", true);
                    }
                    break;

                case "text_turn":
                    // Deterministic authenticated device turn hook (used for automated protocol verification).
                    if (!IsHybridOwner() && root.TryGetProperty("text", out var txtEl) && txtEl.GetString() is string textTurn && !string.IsNullOrWhiteSpace(textTurn))
                    {
                        await HandleTranscriptAsync(textTurn);
                    }
                    break;

                case "playback_started":
                    PublishOwnerStationStatus(stations, realtime, deviceId, stationId, "speaking", true);
                    break;

                case "playback_ended":
                    if (root.TryGetProperty("turnId", out var playedTurn) && playedTurn.TryGetInt64(out var playedId) && playbackCompletions.TryGetValue(playedId, out var played))
                        played.Completion.TrySetResult(root.TryGetProperty("completed", out var completedEl) && completedEl.ValueKind == JsonValueKind.True &&
                            root.TryGetProperty("playedSamples", out var samplesEl) && samplesEl.TryGetInt32(out var samples) && samples == played.ExpectedSamples);
                    PublishOwnerStationStatus(stations, realtime, deviceId, stationId, "idle", true);
                    break;
            }
        }
        }
        finally
        {
            if (activeDeviceSummaryOwner is not null)
                summaryTracker?.FinalizeConversation(activeDeviceSummaryOwner, activeDeviceConversationId, "completed");
        }
    }

    private static string? TryParseArabicExamStartScope(string text)
    {
        var t = text.Trim();
        // Reject negations / treatment / explanation questions deterministically.
        if (t.Contains("لا أريد", StringComparison.Ordinal) || t.Contains("ما أريد", StringComparison.Ordinal) ||
            t.Contains("ما اشتي", StringComparison.Ordinal) || t.Contains("مش عايز", StringComparison.Ordinal) ||
            t.Contains("علاج", StringComparison.Ordinal) || t.Contains("لماذا", StringComparison.Ordinal) ||
            t.Contains("كيف كانت", StringComparison.Ordinal) || t.Contains("نتيجة", StringComparison.Ordinal))
        {
            return null;
        }

        var wantsMeasure =
            t.Contains("فحص", StringComparison.Ordinal) ||
            t.Contains("أفحص", StringComparison.Ordinal) ||
            t.Contains("افحص", StringComparison.Ordinal) ||
            t.Contains("أقيس", StringComparison.Ordinal) ||
            t.Contains("اقيس", StringComparison.Ordinal) ||
            t.Contains("قيس", StringComparison.Ordinal) ||
            t.Contains("قياس", StringComparison.Ordinal);

        if (!wantsMeasure) return null;

        if (t.Contains("شامل", StringComparison.Ordinal)) return ExamScopeRule.Full;
        if (t.Contains("وزن", StringComparison.Ordinal) || t.Contains("ميزان", StringComparison.Ordinal)) return ExamScopeRule.Weight;
        if (t.Contains("حرار", StringComparison.Ordinal) || t.Contains("سخون", StringComparison.Ordinal)) return ExamScopeRule.Temperature;
        if (t.Contains("نبض", StringComparison.Ordinal) || t.Contains("أكسجين", StringComparison.Ordinal) || t.Contains("اكسجين", StringComparison.Ordinal))
            return ExamScopeRule.Pulse;
        if (t.Contains("ابدأ الفحص", StringComparison.Ordinal) || t.Contains("ابدا الفحص", StringComparison.Ordinal) ||
            t.Contains("اشتي أفحص", StringComparison.Ordinal) || t.Contains("اشتي افحص", StringComparison.Ordinal))
            return ExamScopeRule.Full;
        return null;
    }

    private static bool IsLatestResultQuery(string text) =>
        text.Contains("كيف كانت نتيجة", StringComparison.Ordinal) ||
        text.Contains("نتيجة الفحص", StringComparison.Ordinal) ||
        text.Contains("آخر فحص", StringComparison.Ordinal) ||
        text.Contains("اخر فحص", StringComparison.Ordinal);

    private static string BuildExamStartGuidanceAr(string scope) => scope switch
    {
        ExamScopeRule.Temperature => "حسنًا، بدأت قياس حرارة السطح. اقترب قليلًا ووجّه الهدف أمام حساس الحرارة وابقَ ثابتًا حتى تثبت القراءة.",
        ExamScopeRule.Pulse => "حسنًا، بدأت قياس النبض وتشبع الأكسجين. ضع إصبعك برفق وثبات على حساس النبض وانتظر قليلًا.",
        ExamScopeRule.Weight => "حسنًا، بدأت قياس الوزن. تفضل بالوقوف ثابتًا على الميزان حتى تستقر القراءة بالكيلوجرام.",
        _ => "حسنًا، بدأت الفحص الشامل. اقترب أمام حساس الأجسام ووجّه الهدف لحساس الحرارة أولًا، وسأرشدك خطوة بخطوة."
    };

    private static string BuildLatestExamNarrationAr(LatestConfirmedExamResult latest)
    {
        if (latest.Record is null)
            return "لا توجد نتيجة فحص مكتملة ومؤكدة في سجلك الصحي حتى الآن. يمكنك قول ابدأ الفحص الشامل لإجراء فحص جديد.";

        var r = latest.Record;
        var parts = new List<string>();
        if (r.SurfaceTemperatureC is not null)
            parts.Add($"حرارة السطح التجريبية {r.SurfaceTemperatureC.Value:0.0} درجة مئوية");
        if (r.HeartRateBpm is not null)
            parts.Add($"معدل النبض {r.HeartRateBpm.Value:0} نبضة في الدقيقة");
        if (r.Spo2Percent is not null)
            parts.Add($"تشبع الأكسجين {r.Spo2Percent.Value:0} بالمئة");
        if (r.WeightKg is not null)
            parts.Add($"الوزن {r.WeightKg.Value:0.00} كيلوجرام");
        if (r.Bmi is not null)
            parts.Add($"ومؤشر كتلة الجسم {r.Bmi.Value:0.0}");

        if (parts.Count == 0)
            return "آخر فحص محفوظ لم يحتوي على قياسات مؤكدة مكتملة. يمكنك إعادة الفحص في أي وقت.";

        return $"آخر نتيجة فحص مؤكدة لديك كانت: {string.Join("، و", parts)}. هذه قراءات تعليمية تجريبية وليست تشخيصًا طبيًا.";
    }

    /// <summary>
    /// Strictly opt-in temporary diagnostic WAV capture (OFF by default; zero disk writes unless
    /// the operator explicitly sets YARAANI_DIAG_CAPTURE_WAV_DIR for bench verification).
    /// </summary>
    private static void TryWriteOptInDiagWav(string fileName, ReadOnlySpan<byte> pcm16Mono, int sampleRateHz, ILogger logger)
    {
        var dir = Environment.GetEnvironmentVariable("YARAANI_DIAG_CAPTURE_WAV_DIR")?.Trim();
        if (string.IsNullOrEmpty(dir)) return;
        try
        {
            Directory.CreateDirectory(dir);
            var fullPath = Path.Combine(dir, Path.GetFileName(fileName));
            var wavBytes = PcmAudioProcessor.WrapPcm16AsWav(pcm16Mono, sampleRateHz);
            File.WriteAllBytes(fullPath, wavBytes);
            logger.LogInformation("Opt-in diagnostic WAV saved: {Path} ({Bytes} bytes, {Rate}Hz)", fullPath, wavBytes.Length, sampleRateHz);
        }
        catch (Exception ex)
        {
            logger.LogWarning("Opt-in diagnostic WAV write skipped: {Message}", ex.Message);
        }
    }
}
