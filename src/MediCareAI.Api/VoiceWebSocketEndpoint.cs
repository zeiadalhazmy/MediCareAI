using System.Diagnostics;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using MediCareAI.Application;
using MediCareAI.Domain;
using MediCareAI.Infrastructure.Ai;

namespace MediCareAI.Api;

/// <summary>
/// Tracks authenticated /ws/voice WebSocket sessions so logout, expiry, or eviction
/// immediately aborts active audio capture/playback and clears transient conversation state.
/// </summary>
public sealed class VoiceSocketRegistry
{
    private readonly object _gate = new();
    private readonly Dictionary<string, HashSet<CancellationTokenSource>> _bySession = new(StringComparer.Ordinal);
    private readonly SemaphoreSlim _concurrency = new(4, 4);

    public bool TryAcquireSlot() => _concurrency.Wait(0);
    public void ReleaseSlot() => _concurrency.Release();

    public void Register(string? sessionHashHex, CancellationTokenSource cts)
    {
        if (string.IsNullOrEmpty(sessionHashHex)) return;
        lock (_gate)
        {
            if (!_bySession.TryGetValue(sessionHashHex, out var set))
            {
                set = new HashSet<CancellationTokenSource>();
                _bySession[sessionHashHex] = set;
            }
            set.Add(cts);
        }
    }

    public void Unregister(string? sessionHashHex, CancellationTokenSource cts)
    {
        if (string.IsNullOrEmpty(sessionHashHex)) return;
        lock (_gate)
        {
            if (_bySession.TryGetValue(sessionHashHex, out var set))
            {
                set.Remove(cts);
                if (set.Count == 0) _bySession.Remove(sessionHashHex);
            }
        }
    }

    public void InvalidateSession(string sessionHashHex)
    {
        List<CancellationTokenSource>? toCancel = null;
        lock (_gate)
        {
            if (_bySession.Remove(sessionHashHex, out var set))
                toCancel = [.. set];
        }
        if (toCancel is null) return;
        foreach (var cts in toCancel)
        {
            try { cts.Cancel(); } catch { }
        }
    }
}

/// <summary>
/// Server-side authenticated Same-Origin WebSocket handler for real-time continuous hands-free
/// voice conversation. Streams Groq SSE tokens directly into sentence-pipelined SILMA TTS synthesis
/// with per-segment text/audio sync, bounded latency telemetry, strict turn-ID cancellation,
/// and consent-gated background structured summary checkpointing (zero raw audio / verbatim logs).
/// </summary>
public static class VoiceWebSocketEndpoint
{
    private const int MaxControlBytes = 8192;
    private const int MaxBinaryFrameBytes = 32768;
    private const int MaxPcmUtteranceBytes = 16000 * 2 * 25; // 25s @ 16kHz 16-bit mono
    private const int MaxHistoryMessages = 10;
    private const int MaxSummaryBufferTurns = 24;
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web);

    public static async Task HandleAsync(
        HttpContext context,
        VoiceSocketRegistry registry,
        AppAuthService auth,
        AssistantUseCases assistant,
        ConversationMemoryUseCases memory,
        TelemetryUseCases telemetry,
        HealthRecordsUseCases healthRecords,
        ISpeechWorkerClient speechWorker,
        GroqSpeechProvider? groqSpeech,
        ILogger logger,
        VoiceSummarySessionTracker? summaryTracker = null)
    {
        if (!context.WebSockets.IsWebSocketRequest)
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            return;
        }

        var origin = context.Request.Headers.Origin.ToString();
        if (!string.IsNullOrEmpty(origin))
        {
            var expectedOrigin = $"{context.Request.Scheme}://{context.Request.Host}";
            if (!string.Equals(origin, expectedOrigin, StringComparison.OrdinalIgnoreCase))
            {
                context.Response.StatusCode = StatusCodes.Status403Forbidden;
                return;
            }
        }

        if (!registry.TryAcquireSlot())
        {
            context.Response.StatusCode = StatusCodes.Status429TooManyRequests;
            return;
        }

        var actor = context.Items["medicare-actor"] as AuthenticatedActor;
        var sessionHash = actor?.SessionTokenHashHex;
        using var socketCts = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted);
        registry.Register(sessionHash, socketCts);

        try
        {
            if (sessionHash is not null && !auth.IsSessionActive(sessionHash))
            {
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                return;
            }

            using var ws = await context.WebSockets.AcceptWebSocketAsync();
            await RunSessionLoopAsync(ws, actor, sessionHash, auth, assistant, memory, telemetry, healthRecords, speechWorker, groqSpeech, logger, summaryTracker, socketCts.Token);
        }
        finally
        {
            registry.Unregister(sessionHash, socketCts);
            registry.ReleaseSlot();
        }
    }

    private static async Task RunSessionLoopAsync(
        WebSocket ws,
        AuthenticatedActor? actor,
        string? sessionHash,
        AppAuthService auth,
        AssistantUseCases assistant,
        ConversationMemoryUseCases memory,
        TelemetryUseCases telemetry,
        HealthRecordsUseCases healthRecords,
        ISpeechWorkerClient speechWorker,
        GroqSpeechProvider? groqSpeech,
        ILogger logger,
        VoiceSummarySessionTracker? summaryTracker,
        CancellationToken ct)
    {
        var ownerUsername = actor?.Username ?? "anonymous";
        var sendLock = new SemaphoreSlim(1, 1);
        var stateLock = new object();
        var summaryPersistLock = new object();
        long turnSeq = 0;
        CancellationTokenSource? activeTurnCts = null;
        bool activeTurnIsConversation = false;
        CancellationTokenSource? activeSttCts = null;
        bool micSuspended = false;
        Guid? boundSessionId = null;
        Guid? continueSummaryId = null;
        bool externalAiConsent = false;
        bool cloudSpeechConsent = false;
        string ttsPreference = "auto";
        string languageHint = "ar";
        bool clientHandlesTranscript = false;
        var ephemeralHistory = new List<VoiceConversationTurn>();

        // In-memory structured summary tracker (never stores raw audio or full verbatim transcripts in SQLite).
        var conversationId = Guid.NewGuid();
        var conversationStartedAt = DateTimeOffset.UtcNow;
        var summaryTurns = new List<VoiceConversationTurn>();
        var linkedExamIds = new HashSet<Guid>();
        int completedTurnsSinceCheckpoint = 0;
        bool summaryFinalized = false;
        double? lastSttQueueMs = null;
        double? lastSttInferMs = null;

        using var pcmBuffer = new MemoryStream(capacity: 65536);

        async Task SendJsonAsync(object payload, CancellationToken token)
        {
            if (ws.State != WebSocketState.Open) return;
            var bytes = JsonSerializer.SerializeToUtf8Bytes(payload, JsonOpts);
            await sendLock.WaitAsync(token);
            try
            {
                if (ws.State == WebSocketState.Open)
                    await ws.SendAsync(bytes, WebSocketMessageType.Text, endOfMessage: true, token);
            }
            finally { sendLock.Release(); }
        }

        async Task SendBinaryAsync(byte[] bytes, CancellationToken token)
        {
            if (ws.State != WebSocketState.Open) return;
            await sendLock.WaitAsync(token);
            try
            {
                if (ws.State == WebSocketState.Open)
                    await ws.SendAsync(bytes, WebSocketMessageType.Binary, endOfMessage: true, token);
            }
            finally { sendLock.Release(); }
        }

        void ScheduleBackgroundSummaryPersist(string status, bool resetAfter = false)
        {
            Guid convId;
            DateTimeOffset startedAt;
            VoiceConversationTurn[] turnsCopy;
            Guid[] examIdsCopy;
            lock (stateLock)
            {
                if (summaryTurns.Count == 0 && linkedExamIds.Count == 0) return;
                if (summaryFinalized && status != "in_progress") return;
                convId = conversationId;
                startedAt = conversationStartedAt;
                turnsCopy = summaryTurns.ToArray();
                examIdsCopy = linkedExamIds.ToArray();
                if (status != "in_progress")
                    summaryFinalized = true;
                if (resetAfter)
                {
                    conversationId = Guid.NewGuid();
                    conversationStartedAt = DateTimeOffset.UtcNow;
                    summaryTurns.Clear();
                    linkedExamIds.Clear();
                    completedTurnsSinceCheckpoint = 0;
                    summaryFinalized = false;
                }
            }

            _ = Task.Run(() =>
            {
                lock (summaryPersistLock)
                {
                    try
                    {
                        var ended = status == "in_progress" ? (DateTimeOffset?)null : DateTimeOffset.UtcNow;
                        memory.TryPersistCheckpoint(
                            ownerUsername,
                            convId,
                            startedAt,
                            ended,
                            turnsCopy,
                            examIdsCopy,
                            status);
                    }
                    catch (Exception ex)
                    {
                        logger.LogWarning("Background conversation summary persist failed ({Type}).", ex.GetType().Name);
                    }
                }
            }, CancellationToken.None);
        }

        void PersistSummarySynchronouslyIfPending(string status)
        {
            Guid convId;
            DateTimeOffset startedAt;
            VoiceConversationTurn[] turnsCopy;
            Guid[] examIdsCopy;
            lock (stateLock)
            {
                if (summaryFinalized || (summaryTurns.Count == 0 && linkedExamIds.Count == 0)) return;
                convId = conversationId;
                startedAt = conversationStartedAt;
                turnsCopy = summaryTurns.ToArray();
                examIdsCopy = linkedExamIds.ToArray();
                summaryFinalized = true;
            }
            lock (summaryPersistLock)
            {
                try
                {
                    memory.TryPersistCheckpoint(
                        ownerUsername,
                        convId,
                        startedAt,
                        DateTimeOffset.UtcNow,
                        turnsCopy,
                        examIdsCopy,
                        status);
                }
                catch (Exception ex)
                {
                    logger.LogWarning("Final conversation summary persist failed ({Type}).", ex.GetType().Name);
                }
            }
        }

        bool IsMicSuspended()
        {
            lock (stateLock) return micSuspended;
        }

        long? CancelActiveConversationAndStt()
        {
            CancellationTokenSource? prevStt;
            CancellationTokenSource? prevConv = null;
            long? cancelledTurn = null;
            lock (stateLock)
            {
                prevStt = activeSttCts;
                activeSttCts = null;
                if (activeTurnCts is not null && activeTurnIsConversation)
                {
                    prevConv = activeTurnCts;
                    activeTurnCts = null;
                    activeTurnIsConversation = false;
                    cancelledTurn = ++turnSeq;
                }
            }
            if (prevStt is not null)
            {
                try { prevStt.Cancel(); } catch { }
                prevStt.Dispose();
            }
            if (prevConv is not null)
            {
                try { prevConv.Cancel(); } catch { }
                prevConv.Dispose();
            }
            return cancelledTurn;
        }

        long CancelActiveTurn()
        {
            CancellationTokenSource? prev;
            CancellationTokenSource? prevStt;
            long nextTurn;
            lock (stateLock)
            {
                prev = activeTurnCts;
                activeTurnCts = null;
                activeTurnIsConversation = false;
                prevStt = activeSttCts;
                activeSttCts = null;
                nextTurn = ++turnSeq;
            }
            if (prev is not null)
            {
                try { prev.Cancel(); } catch { }
                prev.Dispose();
            }
            if (prevStt is not null)
            {
                try { prevStt.Cancel(); } catch { }
                prevStt.Dispose();
            }
            return nextTurn;
        }

        CancellationTokenSource StartNewSttAttempt()
        {
            CancellationTokenSource? prevStt;
            var nextStt = CancellationTokenSource.CreateLinkedTokenSource(ct);
            lock (stateLock)
            {
                prevStt = activeSttCts;
                activeSttCts = nextStt;
            }
            if (prevStt is not null)
            {
                try { prevStt.Cancel(); } catch { }
                prevStt.Dispose();
            }
            return nextStt;
        }

        bool HasActiveReplyTurn()
        {
            lock (stateLock)
                return activeTurnCts is not null && !activeTurnCts.IsCancellationRequested;
        }

        void CompleteTurn(long completedTurnId)
        {
            CancellationTokenSource? done = null;
            lock (stateLock)
            {
                if (turnSeq == completedTurnId && activeTurnCts is not null)
                {
                    done = activeTurnCts;
                    activeTurnCts = null;
                    activeTurnIsConversation = false;
                }
            }
            done?.Dispose();
        }

        (long TurnId, CancellationTokenSource Cts) StartNewTurn(bool isConversation = true)
        {
            CancellationTokenSource? prev;
            var nextCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            long nextTurn;
            lock (stateLock)
            {
                prev = activeTurnCts;
                activeTurnCts = nextCts;
                activeTurnIsConversation = isConversation;
                nextTurn = ++turnSeq;
            }
            if (prev is not null)
            {
                try { prev.Cancel(); } catch { }
                prev.Dispose();
            }
            return (nextTurn, nextCts);
        }

        async Task<(bool Streamed, int SegmentsSent, double? FirstTtsQueueMs, double? FirstTtsInferMs, double? FirstAudioAtMs, string? Provider, string? LastDiag)>
            SynthesizeSegmentAsync(
                string segment,
                int index,
                string lang,
                long turnId,
                bool allowGroq,
                bool audioStarted,
                Stopwatch turnSw,
                CancellationToken turnCt)
        {
            // 1. Local-first TTS (SILMA BF16 NFE=12) when configured and preference != "groq"
            if (speechWorker.IsConfigured && !string.Equals(ttsPreference, "groq", StringComparison.OrdinalIgnoreCase))
            {
                SpeechSynthesisOutcome localRes = new(503, DiagnosticCode: "not_attempted");
                for (int attempt = 0; attempt < 2; attempt++)
                {
                    turnCt.ThrowIfCancellationRequested();
                    localRes = await speechWorker.SynthesizeAsync(segment, lang, turnCt);
                    if (localRes.StatusCode == 200 && localRes.WavBytes is { Length: > 44 })
                        break;
                    if (localRes.StatusCode is 400 or 401 or 403 || attempt == 1)
                        break;
                    await Task.Delay(250, turnCt);
                }
                turnCt.ThrowIfCancellationRequested();

                if (localRes.StatusCode == 200 && localRes.WavBytes is { Length: > 44 })
                {
                    var prov = localRes.Provider ?? "local-worker";
                    if (!audioStarted)
                    {
                        await SendJsonAsync(new
                        {
                            type = "audio_start",
                            turnId,
                            format = "wav",
                            provider = prov,
                            streaming = true
                        }, turnCt);
                    }
                    // Send segment caption metadata right before binary WAV so client syncs text to playback start.
                    await SendJsonAsync(new
                    {
                        type = "audio_segment",
                        turnId,
                        index,
                        text = segment,
                        provider = prov
                    }, turnCt);
                    await SendBinaryAsync(localRes.WavBytes, turnCt);
                    return (true, 1, localRes.QueueWaitMs, localRes.InferenceMs, turnSw.Elapsed.TotalMilliseconds, prov, null);
                }

                var diag = localRes.DiagnosticCode ?? $"worker_http_{localRes.StatusCode}";
                logger.LogWarning("Local speech segment {Idx} failed after retry ({Diag}).", index + 1, diag);
                if (!(allowGroq && cloudSpeechConsent && groqSpeech is not null && string.Equals(lang, "ar", StringComparison.OrdinalIgnoreCase)))
                    return (false, 0, localRes.QueueWaitMs, localRes.InferenceMs, null, null, diag);
            }

            // 2. Optional Groq Orpheus (only with explicit consent)
            if (allowGroq && cloudSpeechConsent && groqSpeech is not null && string.Equals(lang, "ar", StringComparison.OrdinalIgnoreCase))
            {
                var subChunks = SplitMeaningfulSegments(segment, GroqSpeechProvider.MaxTextLength);
                var sent = 0;
                double? firstMs = null;
                foreach (var sub in subChunks)
                {
                    turnCt.ThrowIfCancellationRequested();
                    var (status, wav, diag) = await groqSpeech.SynthesizeWithDiagnosticsAsync(sub, turnCt);
                    if (status == 200 && wav is { Length: > 44 })
                    {
                        if (!audioStarted && sent == 0)
                        {
                            await SendJsonAsync(new { type = "audio_start", turnId, format = "wav", provider = "groq-noura", streaming = true }, turnCt);
                        }
                        await SendJsonAsync(new { type = "audio_segment", turnId, index = index + sent, text = sub, provider = "groq-noura" }, turnCt);
                        await SendBinaryAsync(wav, turnCt);
                        firstMs ??= turnSw.Elapsed.TotalMilliseconds;
                        sent++;
                    }
                    else
                    {
                        logger.LogWarning("Groq speech chunk failed with HTTP {Status} ({Diag}).", status, diag ?? "unknown");
                        break;
                    }
                }
                if (sent > 0)
                    return (true, sent, 0, null, firstMs, "groq-noura", null);
            }

            return (false, 0, null, null, null, null, "no_server_tts");
        }

        async Task SynthesizeAndStreamAsync(string text, string lang, long turnId, bool allowGroq, CancellationToken turnCt)
        {
            var cleaned = SpeechTextFormatter.FormatForSpeech(text, lang);
            if (string.IsNullOrWhiteSpace(cleaned)) return;

            var turnSw = Stopwatch.StartNew();
            var segments = SplitMeaningfulSegments(cleaned, maxSegmentChars: 95);
            var audioStarted = false;
            var sentCount = 0;
            string? activeProvider = null;
            string? lastDiag = null;

            var unsentSegments = new List<string>();
            for (int i = 0; i < segments.Count; i++)
            {
                turnCt.ThrowIfCancellationRequested();
                var res = await SynthesizeSegmentAsync(segments[i], i, lang, turnId, allowGroq, audioStarted, turnSw, turnCt);
                if (res.Streamed)
                {
                    audioStarted = true;
                    activeProvider ??= res.Provider;
                    sentCount += res.SegmentsSent;
                }
                else
                {
                    lastDiag = res.LastDiag;
                    for (int j = i; j < segments.Count; j++)
                        unsentSegments.Add(segments[j]);
                    break;
                }
            }

            if (audioStarted)
            {
                var unsentText = unsentSegments.Count > 0 ? string.Join(" ", unsentSegments) : null;
                await SendJsonAsync(new
                {
                    type = "audio_end",
                    turnId,
                    provider = activeProvider,
                    segmentsSent = sentCount,
                    totalSegments = segments.Count,
                    partial = unsentSegments.Count > 0,
                    unsentText
                }, turnCt);
                return;
            }

            await SendJsonAsync(new { type = "tts_fallback", turnId, text = cleaned, language = lang, reason = lastDiag ?? "no_server_tts" }, turnCt);
        }

        void RecordCompletedTurnAndMaybeCheckpoint(string userText, string assistantText, Guid? examSessionId)
        {
            bool shouldCheckpoint;
            lock (stateLock)
            {
                ephemeralHistory.Add(new VoiceConversationTurn("user", userText));
                var trimmedReply = assistantText.Length > AssistantPolicy.MaxMessageLength
                    ? assistantText[..AssistantPolicy.MaxMessageLength]
                    : assistantText;
                ephemeralHistory.Add(new VoiceConversationTurn("assistant", trimmedReply));
                if (ephemeralHistory.Count > MaxHistoryMessages)
                    ephemeralHistory.RemoveRange(0, ephemeralHistory.Count - MaxHistoryMessages);

                summaryTurns.Add(new VoiceConversationTurn("user", userText));
                summaryTurns.Add(new VoiceConversationTurn("assistant", trimmedReply));
                if (summaryTurns.Count > MaxSummaryBufferTurns)
                    summaryTurns.RemoveRange(0, summaryTurns.Count - MaxSummaryBufferTurns);

                if (examSessionId.HasValue)
                    linkedExamIds.Add(examSessionId.Value);

                completedTurnsSinceCheckpoint++;
                shouldCheckpoint = completedTurnsSinceCheckpoint >= 2;
                if (shouldCheckpoint) completedTurnsSinceCheckpoint = 0;
            }

            if (shouldCheckpoint)
            {
                ScheduleBackgroundSummaryPersist("in_progress");
            }
        }

        async Task ProcessTranscriptTurnAsync(string transcript, long turnId, CancellationToken turnCt)
        {
            var turnSw = Stopwatch.StartNew();
            try
            {
                if (sessionHash is not null && !auth.IsSessionActive(sessionHash))
                {
                    await SendJsonAsync(new { type = "error", code = "unauthorized", message = "انتهت صلاحية الجلسة.", recoverable = false }, turnCt);
                    return;
                }

                await SendJsonAsync(new { type = "state", state = "thinking", turnId }, turnCt);

                Guid? sid;
                Guid? contId;
                bool aiConsent;
                IReadOnlyList<VoiceConversationTurn> histCopy;
                double? sttQ;
                double? sttInf;
                lock (stateLock)
                {
                    sid = boundSessionId;
                    contId = continueSummaryId;
                    aiConsent = externalAiConsent;
                    histCopy = ephemeralHistory.ToArray();
                    sttQ = lastSttQueueMs;
                    sttInf = lastSttInferMs;
                    lastSttQueueMs = null;
                    lastSttInferMs = null;
                }

                // Selective authorized historical context (max 2 relevant user-owned summaries; never dumps entire history).
                var ctxSw = Stopwatch.StartNew();
                var historicalContext = memory.SelectHistoricalContext(ownerUsername, transcript, contId);
                var optionalProfile = healthRecords.GetOptionalAiProfileContext(ownerUsername);
                var previousComparison = sid.HasValue
                    ? healthRecords.GetPreviousComparisonForSession(ownerUsername, sid.Value)
                    : null;
                var contextBuildMs = ctxSw.Elapsed.TotalMilliseconds;

                var prepared = assistant.PrepareVoiceStream(
                    new VoiceConversationRequest(transcript, sid, aiConsent, histCopy),
                    historicalContext,
                    ownerUsername,
                    allowLegacyUnowned: false,
                    optionalProfile,
                    previousComparison);

                turnCt.ThrowIfCancellationRequested();
                if (IsMicSuspended()) return;

                // 1. Immediate outcome: validation error, consent required, rate limit, or deterministic emergency override.
                if (prepared.ImmediateOutcome is not null)
                {
                    var outcome = prepared.ImmediateOutcome;
                    if (outcome.Status != AssistantChatStatus.Ok || outcome.Response is null)
                    {
                        await SendJsonAsync(new
                        {
                            type = "error",
                            turnId,
                            code = outcome.Status == AssistantChatStatus.ConsentRequired ? "external_ai_consent_required" : outcome.ProviderStatus ?? "assistant_error",
                            message = outcome.ErrorMessage ?? "تعذر الحصول على رد المساعد.",
                            recoverable = true
                        }, turnCt);
                        await SendJsonAsync(new { type = "state", state = "listening", turnId }, turnCt);
                        return;
                    }

                    var resp = outcome.Response;
                    var isEmergency = resp.SafetyFlags.Contains("emergency_escalation") || resp.ProviderStatus == "emergency_override";
                    var spoken = string.IsNullOrWhiteSpace(resp.SpokenReply) ? resp.Reply : resp.SpokenReply;
                    await SendJsonAsync(new
                    {
                        type = "reply",
                        turnId,
                        reply = resp.Reply,
                        spokenReply = spoken,
                        language = resp.Language,
                        provider = resp.Provider,
                        isEmergency,
                        examSnapshot = resp.ExamSnapshot,
                        syncedWithAudio = true
                    }, turnCt);
                    await SendJsonAsync(new { type = "state", state = "speaking", turnId }, turnCt);
                    await SynthesizeAndStreamAsync(spoken, resp.Language, turnId, allowGroq: !isEmergency, turnCt);
                    return;
                }

                // 2. Real-time streaming pipeline: Groq SSE tokens -> incremental safe sentence segmentation -> SILMA TTS WAV chunks.
                using var lease = prepared.ConcurrencyLease;
                using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(turnCt);
                timeoutCts.CancelAfter(assistant.ProviderTimeout);

                var segmentChannel = Channel.CreateBounded<string>(new BoundedChannelOptions(12)
                {
                    SingleWriter = true,
                    SingleReader = true,
                    FullMode = BoundedChannelFullMode.Wait
                });

                var fullRawReply = new StringBuilder();
                double? llmTtftMs = null;
                double? llmTotalMs = null;
                Exception? producerError = null;
                var language = prepared.Language;

                var producerTask = Task.Run(async () =>
                {
                    // Tighter first-segment ceiling (64 chars) starts SILMA synthesis earlier for low TTFA
                    // while keeping subsequent segments natural (up to 95 chars) with gapless Web Audio scheduling.
                    var segmenter = new IncrementalSpeechSegmenter(language, maxSegmentChars: 95, firstMaxSegmentChars: 64);
                    try
                    {
                        await foreach (var token in assistant.Provider.StreamReplyTokensAsync(prepared.PromptContext!, timeoutCts.Token))
                        {
                            if (string.IsNullOrEmpty(token)) continue;
                            llmTtftMs ??= turnSw.Elapsed.TotalMilliseconds;
                            fullRawReply.Append(token);
                            foreach (var readySegment in segmenter.Append(token))
                            {
                                await segmentChannel.Writer.WriteAsync(readySegment, turnCt);
                            }
                        }
                        llmTotalMs = turnSw.Elapsed.TotalMilliseconds;
                        foreach (var tailSegment in segmenter.Flush())
                        {
                            await segmentChannel.Writer.WriteAsync(tailSegment, turnCt);
                        }
                        segmentChannel.Writer.TryComplete();
                    }
                    catch (Exception ex)
                    {
                        producerError = ex;
                        segmentChannel.Writer.TryComplete();
                    }
                }, CancellationToken.None);

                var audioStarted = false;
                var segmentsSent = 0;
                var segIndex = 0;
                double? firstTtsQueueMs = null;
                double? firstTtsInferMs = null;
                double? firstAudioMs = null;
                string? activeTtsProvider = null;
                string? lastTtsDiag = null;
                var spokenSegments = new List<string>();
                var unsentSegments = new List<string>();
                var ttsFailedMidStream = false;

                await foreach (var segment in segmentChannel.Reader.ReadAllAsync(turnCt))
                {
                    turnCt.ThrowIfCancellationRequested();
                    spokenSegments.Add(segment);
                    if (ttsFailedMidStream)
                    {
                        unsentSegments.Add(segment);
                        continue;
                    }
                    if (!audioStarted)
                    {
                        await SendJsonAsync(new { type = "state", state = "speaking", turnId }, turnCt);
                    }
                    var res = await SynthesizeSegmentAsync(segment, segIndex, language, turnId, allowGroq: true, audioStarted, turnSw, turnCt);
                    if (res.Streamed)
                    {
                        if (!audioStarted)
                        {
                            audioStarted = true;
                            activeTtsProvider = res.Provider;
                            firstTtsQueueMs = res.FirstTtsQueueMs;
                            firstTtsInferMs = res.FirstTtsInferMs;
                            firstAudioMs = res.FirstAudioAtMs;
                        }
                        segmentsSent += res.SegmentsSent;
                        segIndex += res.SegmentsSent;
                    }
                    else
                    {
                        lastTtsDiag = res.LastDiag;
                        ttsFailedMidStream = true;
                        unsentSegments.Add(segment);
                    }
                }

                await producerTask;
                turnCt.ThrowIfCancellationRequested();

                if (producerError is not null)
                {
                    if (producerError is OperationCanceledException && turnCt.IsCancellationRequested)
                        return;
                    var mapped = assistant.MapStreamingFailure(producerError);
                    if (audioStarted)
                    {
                        await SendJsonAsync(new
                        {
                            type = "audio_end",
                            turnId,
                            provider = activeTtsProvider,
                            segmentsSent,
                            totalSegments = spokenSegments.Count,
                            partial = true,
                            unsentText = (string?)null
                        }, turnCt);
                    }
                    await SendJsonAsync(new
                    {
                        type = "error",
                        turnId,
                        code = mapped.ProviderStatus ?? "assistant_error",
                        message = mapped.ErrorMessage ?? "تعذر إكمال رد المساعد مؤقتًا.",
                        recoverable = true
                    }, turnCt);
                    await SendJsonAsync(new { type = "state", state = "listening", turnId }, turnCt);
                    return;
                }

                var rawReplyText = fullRawReply.ToString().Trim();
                var fullSpoken = SpeechTextFormatter.FormatForSpeech(rawReplyText, language);

                if (audioStarted)
                {
                    var unsentText = unsentSegments.Count > 0 ? string.Join(" ", unsentSegments) : null;
                    await SendJsonAsync(new
                    {
                        type = "audio_end",
                        turnId,
                        provider = activeTtsProvider,
                        segmentsSent,
                        totalSegments = spokenSegments.Count,
                        partial = unsentSegments.Count > 0,
                        unsentText
                    }, turnCt);
                }
                else if (!string.IsNullOrWhiteSpace(fullSpoken))
                {
                    await SendJsonAsync(new
                    {
                        type = "tts_fallback",
                        turnId,
                        text = fullSpoken,
                        language,
                        reason = lastTtsDiag ?? "no_server_tts"
                    }, turnCt);
                }

                if (!string.IsNullOrWhiteSpace(rawReplyText))
                {
                    // Clear explicit continuation pin only after a successful reply turn completes.
                    if (contId.HasValue)
                    {
                        lock (stateLock) { if (continueSummaryId == contId) continueSummaryId = null; }
                    }
                    RecordCompletedTurnAndMaybeCheckpoint(transcript, fullSpoken.Length > 0 ? fullSpoken : rawReplyText, prepared.SessionId);
                }

                await SendJsonAsync(new
                {
                    type = "reply",
                    turnId,
                    reply = fullSpoken.Length > 0 ? fullSpoken : rawReplyText,
                    spokenReply = fullSpoken,
                    language,
                    provider = assistant.Provider.Name,
                    isEmergency = false,
                    examSnapshot = prepared.Snapshot,
                    syncedWithAudio = true
                }, turnCt);

                // Safe performance telemetry (zero private speech content).
                await SendJsonAsync(new
                {
                    type = "metrics",
                    turnId,
                    sttQueueMs = sttQ,
                    sttInferMs = sttInf,
                    contextBuildMs = Math.Round(contextBuildMs, 1),
                    llmTtftMs = llmTtftMs is null ? (double?)null : Math.Round(llmTtftMs.Value, 1),
                    llmTotalMs = llmTotalMs is null ? (double?)null : Math.Round(llmTotalMs.Value, 1),
                    ttsQueueMs = firstTtsQueueMs,
                    ttsFirstInferMs = firstTtsInferMs,
                    firstAudioMs = firstAudioMs is null ? (double?)null : Math.Round(firstAudioMs.Value, 1),
                    totalSegments = segmentsSent
                }, turnCt);
            }
            catch (OperationCanceledException)
            {
                // Turn was cancelled by barge-in, mute, or disconnect — drop silently.
            }
            catch (Exception ex)
            {
                logger.LogWarning("Voice WebSocket turn {TurnId} failed: {Type}", turnId, ex.GetType().Name);
                try
                {
                    await SendJsonAsync(new { type = "error", turnId, code = "internal_error", message = "تعذر إتمام الدور الصوتي حاليًا.", recoverable = true }, ct);
                }
                catch { }
            }
            finally
            {
                CompleteTurn(turnId);
            }
        }

        // Initial capability handshake
        var workerHealth = await speechWorker.GetHealthAsync(ct);
        await SendJsonAsync(new
        {
            type = "ready",
            conversationId,
            localSpeechAvailable = workerHealth.Available,
            sttEngine = workerHealth.Available ? workerHealth.SttEngine : "browser-fallback",
            ttsEngine = workerHealth.Available && workerHealth.TtsEngine != "disabled" ? workerHealth.TtsEngine : (groqSpeech is not null ? "groq-noura" : "browser-fallback"),
            vadEngine = workerHealth.Available ? workerHealth.VadEngine : "client-fallback",
            cloudSpeechAvailable = groqSpeech is not null,
            streamingAi = assistant.Provider.SupportsStreaming,
            device = workerHealth.Device
        }, ct);

        var recvBuffer = new byte[MaxBinaryFrameBytes];
        var cleanCloseRequested = false;
        try
        {
            while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
            {
                if (sessionHash is not null && !auth.IsSessionActive(sessionHash))
                {
                    await ws.CloseAsync(WebSocketCloseStatus.PolicyViolation, "Session invalidated", CancellationToken.None);
                    break;
                }

                using var msgStream = new MemoryStream();
                WebSocketReceiveResult result;
                var oversized = false;
                do
                {
                    result = await ws.ReceiveAsync(recvBuffer, ct);
                    if (result.MessageType == WebSocketMessageType.Close) break;
                    var limit = result.MessageType == WebSocketMessageType.Binary ? MaxBinaryFrameBytes : MaxControlBytes;
                    if (msgStream.Length + result.Count > limit)
                    {
                        oversized = true;
                        break;
                    }
                    msgStream.Write(recvBuffer, 0, result.Count);
                } while (!result.EndOfMessage);

                if (result.MessageType == WebSocketMessageType.Close)
                {
                    cleanCloseRequested = true;
                    break;
                }
                if (oversized)
                {
                    await ws.CloseAsync(WebSocketCloseStatus.MessageTooBig, "Frame exceeds limit", CancellationToken.None);
                    break;
                }

                if (result.MessageType == WebSocketMessageType.Binary)
                {
                    if (IsMicSuspended()) continue;
                    var chunk = msgStream.ToArray();
                    if (pcmBuffer.Length + chunk.Length <= MaxPcmUtteranceBytes)
                        pcmBuffer.Write(chunk, 0, chunk.Length);
                    continue;
                }

                var jsonText = Encoding.UTF8.GetString(msgStream.ToArray());
                using var doc = JsonDocument.Parse(jsonText);
                var root = doc.RootElement;
                var type = root.TryGetProperty("type", out var tProp) ? tProp.GetString() : null;

                switch (type)
                {
                    case "config":
                    {
                        Guid? validatedSid = null;
                        bool hasSidProp = root.TryGetProperty("sessionId", out var cfgSidProp);
                        if (hasSidProp && cfgSidProp.ValueKind == JsonValueKind.String && Guid.TryParse(cfgSidProp.GetString(), out var cfgSid))
                        {
                            // Strictly verify session ownership on the server before binding!
                            if (telemetry.GetSessionDetails(cfgSid, ownerUsername, allowLegacyUnowned: false) is not null)
                                validatedSid = cfgSid;
                        }
                        Guid? validatedLinkExam = null;
                        if (root.TryGetProperty("linkExamId", out var linkProp) && linkProp.ValueKind == JsonValueKind.String && Guid.TryParse(linkProp.GetString(), out var linkedExam))
                        {
                            if (telemetry.GetSessionDetails(linkedExam, ownerUsername, allowLegacyUnowned: false) is not null)
                                validatedLinkExam = linkedExam;
                        }
                        lock (stateLock)
                        {
                            if (hasSidProp)
                            {
                                boundSessionId = validatedSid;
                                if (validatedSid.HasValue) linkedExamIds.Add(validatedSid.Value);
                            }
                            if (validatedLinkExam.HasValue)
                            {
                                linkedExamIds.Add(validatedLinkExam.Value);
                            }
                            if (root.TryGetProperty("continueSummaryId", out var csidProp))
                            {
                                Guid? validatedSummaryId = null;
                                if (csidProp.ValueKind == JsonValueKind.String && Guid.TryParse(csidProp.GetString(), out var cg))
                                {
                                    if (memory.GetSummaryDetail(ownerUsername, cg) is not null)
                                        validatedSummaryId = cg;
                                }
                                continueSummaryId = validatedSummaryId;
                            }
                            if (root.TryGetProperty("externalAiConsent", out var aiProp) && aiProp.ValueKind is JsonValueKind.True or JsonValueKind.False)
                                externalAiConsent = aiProp.GetBoolean();
                            if (root.TryGetProperty("cloudSpeechConsent", out var csProp) && csProp.ValueKind is JsonValueKind.True or JsonValueKind.False)
                                cloudSpeechConsent = csProp.GetBoolean();
                            if (root.TryGetProperty("ttsPreference", out var tpProp) && tpProp.ValueKind == JsonValueKind.String)
                                ttsPreference = tpProp.GetString() ?? "auto";
                            if (root.TryGetProperty("language", out var lgProp) && lgProp.ValueKind == JsonValueKind.String)
                                languageHint = lgProp.GetString() ?? "ar";
                            if (root.TryGetProperty("clientHandlesTranscript", out var chProp) && chProp.ValueKind is JsonValueKind.True or JsonValueKind.False)
                                clientHandlesTranscript = chProp.GetBoolean();
                        }
                        break;
                    }

                    case "end_conversation":
                    {
                        var nextTurn = CancelActiveTurn();
                        pcmBuffer.SetLength(0);
                        ScheduleBackgroundSummaryPersist("completed", resetAfter: true);
                        summaryTracker?.FinalizeAllForUser(ownerUsername, "completed");
                        lock (stateLock) ephemeralHistory.Clear();
                        await SendJsonAsync(new { type = "audio_stop", turnId = nextTurn }, ct);
                        await SendJsonAsync(new { type = "state", state = "listening", turnId = nextTurn }, ct);
                        break;
                    }

                    case "barge_in":
                    case "cancel":
                    {
                        var nextTurn = CancelActiveTurn();
                        pcmBuffer.SetLength(0);
                        await SendJsonAsync(new { type = "audio_stop", turnId = nextTurn }, ct);
                        await SendJsonAsync(new { type = "state", state = "listening", turnId = nextTurn }, ct);
                        break;
                    }

                    case "mute":
                    {
                        var nextTurn = CancelActiveTurn();
                        pcmBuffer.SetLength(0);
                        ScheduleBackgroundSummaryPersist("completed", resetAfter: true);
                        summaryTracker?.FinalizeAllForUser(ownerUsername, "completed");
                        lock (stateLock) ephemeralHistory.Clear();
                        await SendJsonAsync(new { type = "audio_stop", turnId = nextTurn }, ct);
                        await SendJsonAsync(new { type = "state", state = "muted", turnId = nextTurn }, ct);
                        break;
                    }

                    case "suspend_mic":
                    {
                        lock (stateLock) micSuspended = true;
                        pcmBuffer.SetLength(0);
                        var cancelledConvTurn = CancelActiveConversationAndStt();
                        if (cancelledConvTurn.HasValue)
                        {
                            await SendJsonAsync(new { type = "audio_stop", turnId = cancelledConvTurn.Value }, ct);
                        }
                        break;
                    }

                    case "resume_mic":
                    {
                        lock (stateLock) micSuspended = false;
                        pcmBuffer.SetLength(0);
                        break;
                    }

                    case "speech_end":
                    {
                        if (IsMicSuspended())
                        {
                            pcmBuffer.SetLength(0);
                            break;
                        }
                        var audioBytes = pcmBuffer.ToArray();
                        pcmBuffer.SetLength(0);
                        if (audioBytes.Length < 4800) break;

                        var sttCts = StartNewSttAttempt();
                        var hadActiveReply = HasActiveReplyTurn();
                        _ = Task.Run(async () =>
                        {
                            try
                            {
                                if (IsMicSuspended()) return;
                                if (!hadActiveReply)
                                    await SendJsonAsync(new { type = "state", state = "transcribing" }, sttCts.Token);
                                var stt = await speechWorker.TranscribePcm16Async(audioBytes, languageHint, sttCts.Token);
                                sttCts.Token.ThrowIfCancellationRequested();
                                if (IsMicSuspended()) return;
                                var cleanText = (stt.Text ?? "").Trim();
                                if (stt.StatusCode != 200 || string.IsNullOrWhiteSpace(cleanText))
                                {
                                    if (!HasActiveReplyTurn() && !IsMicSuspended())
                                    {
                                        if (stt.StatusCode != 200)
                                        {
                                            await SendJsonAsync(new { type = "error", code = stt.DiagnosticCode ?? "stt_error", message = "تعذر التعرف على الكلام محليًا.", recoverable = true }, sttCts.Token);
                                        }
                                        await SendJsonAsync(new { type = "state", state = "listening" }, sttCts.Token);
                                    }
                                    return;
                                }

                                lock (stateLock)
                                {
                                    if (micSuspended) return;
                                    lastSttQueueMs = stt.QueueWaitMs;
                                    lastSttInferMs = stt.InferenceMs ?? stt.DurationMs;
                                }

                                var (turnId, turnCts) = StartNewTurn(isConversation: true);
                                await SendJsonAsync(new
                                {
                                    type = "transcript",
                                    turnId,
                                    text = cleanText,
                                    language = stt.Language ?? "ar",
                                    elapsedMs = stt.DurationMs,
                                    queueWaitMs = stt.QueueWaitMs,
                                    inferenceMs = stt.InferenceMs
                                }, turnCts.Token);
                                bool delegated;
                                lock (stateLock) delegated = clientHandlesTranscript;
                                if (!delegated && !IsMicSuspended())
                                {
                                    await ProcessTranscriptTurnAsync(cleanText, turnId, turnCts.Token);
                                }
                            }
                            catch (OperationCanceledException) { }
                        }, CancellationToken.None);
                        break;
                    }

                    case "utterance_text":
                    {
                        if (IsMicSuspended()) break;
                        var text = root.TryGetProperty("text", out var txtProp) ? (txtProp.GetString() ?? "").Trim() : "";
                        if (string.IsNullOrWhiteSpace(text) || text.Length > AssistantPolicy.MaxMessageLength) break;
                        if (root.TryGetProperty("sessionId", out var sidProp))
                        {
                            Guid? validatedUtteranceSid = null;
                            if (sidProp.ValueKind == JsonValueKind.String && Guid.TryParse(sidProp.GetString(), out var g))
                            {
                                // Strictly verify server-side ownership before binding or recording linkedExamIds!
                                if (telemetry.GetSessionDetails(g, ownerUsername, allowLegacyUnowned: false) is not null)
                                    validatedUtteranceSid = g;
                            }
                            lock (stateLock)
                            {
                                boundSessionId = validatedUtteranceSid;
                                if (validatedUtteranceSid.HasValue) linkedExamIds.Add(validatedUtteranceSid.Value);
                            }
                        }
                        var (turnId, turnCts) = StartNewTurn(isConversation: true);
                        _ = Task.Run(() => ProcessTranscriptTurnAsync(text, turnId, turnCts.Token), CancellationToken.None);
                        break;
                    }

                    case "speak_local":
                    {
                        var text = root.TryGetProperty("text", out var txtProp) ? (txtProp.GetString() ?? "").Trim() : "";
                        var allowGroq = !root.TryGetProperty("allowGroq", out var agProp) || agProp.GetBoolean();
                        if (string.IsNullOrWhiteSpace(text) || text.Length > SpeechTextFormatter.MaxSpokenCharacters) break;
                        var (turnId, turnCts) = StartNewTurn(isConversation: false);
                        _ = Task.Run(async () =>
                        {
                            try
                            {
                                await SendJsonAsync(new { type = "state", state = "speaking", turnId }, turnCts.Token);
                                var lang = AssistantPolicy.DetectLanguage(text);
                                await SynthesizeAndStreamAsync(text, lang, turnId, allowGroq, turnCts.Token);
                            }
                            catch (OperationCanceledException) { }
                            finally
                            {
                                CompleteTurn(turnId);
                            }
                        }, CancellationToken.None);
                        break;
                    }
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (WebSocketException) { }
        catch (JsonException)
        {
            if (ws.State == WebSocketState.Open)
                await ws.CloseAsync(WebSocketCloseStatus.InvalidPayloadData, "Invalid JSON", CancellationToken.None);
        }
        finally
        {
            CancelActiveTurn();
            // Finalize any unsaved structured summary on close/logout/disconnect (consent-checked inside TryPersistCheckpoint).
            var finalStatus = cleanCloseRequested ? "completed" : "incomplete";
            PersistSummarySynchronouslyIfPending(finalStatus);
            summaryTracker?.FinalizeAllForUser(ownerUsername, finalStatus);
            lock (stateLock)
            {
                ephemeralHistory.Clear();
                summaryTurns.Clear();
                linkedExamIds.Clear();
            }
            pcmBuffer.SetLength(0);
            sendLock.Dispose();
        }
    }

    /// <summary>
    /// Incrementally emits safe, complete, speakable sentence/clause segments from streamed LLM tokens
    /// so TTS begins synthesizing Segment 0 immediately without cutting off decimal numbers, units,
    /// or partial medical phrases.
    /// </summary>
    internal sealed class IncrementalSpeechSegmenter(string language, int maxSegmentChars = 95, int? firstMaxSegmentChars = null)
    {
        private readonly StringBuilder _buf = new();
        private readonly int _firstMaxChars = firstMaxSegmentChars ?? maxSegmentChars;
        private bool _firstEmitted;

        public IEnumerable<string> Append(string token)
        {
            _buf.Append(token);
            return DrainReady(flushAll: false);
        }

        public IEnumerable<string> Flush() => DrainReady(flushAll: true);

        private List<string> DrainReady(bool flushAll)
        {
            var emitted = new List<string>();
            while (true)
            {
                var current = _buf.ToString();
                if (string.IsNullOrWhiteSpace(current))
                {
                    if (flushAll) _buf.Clear();
                    break;
                }

                if (flushAll)
                {
                    var cleanedTail = SpeechTextFormatter.FormatForSpeech(current, language);
                    foreach (var seg in SplitMeaningfulSegments(cleanedTail, maxSegmentChars))
                    {
                        if (seg.Any(char.IsLetterOrDigit))
                            emitted.Add(seg);
                    }
                    _buf.Clear();
                    break;
                }

                var activeMax = _firstEmitted ? maxSegmentChars : _firstMaxChars;
                var cutIdx = FindSafeCutIndex(current, _firstEmitted ? 22 : 16, activeMax);
                if (cutIdx < 0) break;

                var rawPiece = current[..(cutIdx + 1)].Trim();
                _buf.Remove(0, cutIdx + 1);
                while (_buf.Length > 0 && char.IsWhiteSpace(_buf[0])) _buf.Remove(0, 1);

                var cleaned = SpeechTextFormatter.FormatForSpeech(rawPiece, language);
                if (!string.IsNullOrWhiteSpace(cleaned) && cleaned.Any(char.IsLetterOrDigit))
                {
                    emitted.Add(cleaned);
                    _firstEmitted = true;
                }
            }
            return emitted;
        }

        private static int FindSafeCutIndex(string text, int minChars, int maxChars)
        {
            // Scan for sentence boundaries first (., !, ?, ؟, ؛, \n) while protecting decimals like 36.5 and ٣٦٫٥.
            for (int i = minChars; i < text.Length; i++)
            {
                char c = text[i];
                bool isEnd = c is '.' or '!' or '?' or '؟' or '؛' or '\n';
                if (!isEnd) continue;
                if (c == '.')
                {
                    // Wait for the next char after '.' if it follows a digit so "36." never splits before "5" or "05".
                    if (i > 0 && IsAnyDigit(text[i - 1]))
                    {
                        if (i + 1 >= text.Length) return -1;
                        if (IsAnyDigit(text[i + 1])) continue;
                    }
                }
                if (EndsWithIncompleteNumberOrUnit(text.AsSpan(0, i + 1))) continue;
                return i;
            }

            // If a single sentence is long (>= maxChars), split at natural clause punctuation (، / , / :)
            // or clean word boundary without cutting a number/unit pair, comma-decimal, or medical abbreviation.
            if (text.Length >= maxChars)
            {
                var limit = Math.Min(text.Length - 1, maxChars);
                for (int i = limit; i >= minChars; i--)
                {
                    if (text[i] == ',' && i > 0 && IsAnyDigit(text[i - 1]) && (i + 1 >= text.Length || IsAnyDigit(text[i + 1])))
                        continue;
                    if (text[i] is '،' or ',' or ':' or '—' && !EndsWithIncompleteNumberOrUnit(text.AsSpan(0, i + 1)))
                        return i;
                }
                for (int i = limit; i >= minChars; i--)
                {
                    if (char.IsWhiteSpace(text[i]) && !EndsWithIncompleteNumberOrUnit(text.AsSpan(0, i)))
                        return i;
                }
            }

            return -1;
        }

        private static bool IsAnyDigit(char c) =>
            char.IsDigit(c) || c is (>= '٠' and <= '٩') or (>= '۰' and <= '۹');

        private static bool EndsWithIncompleteNumberOrUnit(ReadOnlySpan<char> slice)
        {
            var trimmed = slice.TrimEnd();
            if (trimmed.Length == 0) return true;
            char last = trimmed[^1];
            // Never end a streamed segment on a bare digit, decimal/thousands separator, degree/percent/minus prefix,
            // or mid-abbreviation Latin token (e.g. "SpO", "BP", "HR") before its unit/value completes.
            if (IsAnyDigit(last) || last is '°' or '%' or '٪' or '٫' or '٬' or '/' or '-' or '−' or '–' or '—')
                return true;
            if (last == ',' && trimmed.Length >= 2 && IsAnyDigit(trimmed[^2]))
                return true;
            if (last is (>= 'A' and <= 'Z') or (>= 'a' and <= 'z'))
            {
                int start = trimmed.Length - 1;
                while (start > 0 && trimmed[start - 1] is (>= 'A' and <= 'Z') or (>= 'a' and <= 'z') or (>= '0' and <= '9'))
                    start--;
                var tailWord = trimmed[start..];
                if (tailWord.Length <= 4)
                    return true;
            }
            return false;
        }
    }

    internal static List<string> SplitMeaningfulSegments(string text, int maxSegmentChars)
    {
        var result = new List<string>();
        var rawSentences = new List<string>();
        var sb = new StringBuilder();
        for (int i = 0; i < text.Length; i++)
        {
            char c = text[i];
            sb.Append(c);
            bool isSentenceEnd = c is '.' or '!' or '?' or '؟' or '؛' or '\n';
            if (c == '.' && i > 0 && i + 1 < text.Length && char.IsDigit(text[i - 1]) && char.IsDigit(text[i + 1]))
                isSentenceEnd = false;
            if (isSentenceEnd)
            {
                var s = sb.ToString().Trim();
                if (s.Length > 0) rawSentences.Add(s);
                sb.Clear();
            }
        }
        var tail = sb.ToString().Trim();
        if (tail.Length > 0) rawSentences.Add(tail);

        foreach (var sentence in rawSentences)
        {
            if (sentence.Length <= maxSegmentChars)
            {
                if (result.Count > 0 && (sentence.Length < 26 || result[^1].Length < 26) && result[^1].Length + 1 + sentence.Length <= maxSegmentChars)
                    result[^1] = result[^1] + " " + sentence;
                else
                    result.Add(sentence);
                continue;
            }

            var remaining = sentence;
            while (remaining.Length > maxSegmentChars)
            {
                var slice = remaining[..maxSegmentChars];
                var cut = -1;
                for (int i = slice.Length - 1; i >= maxSegmentChars / 3; i--)
                {
                    var ch = slice[i];
                    if (ch is not ('،' or ',' or ':' or '—' or '-')) continue;
                    if ((ch == ',' || ch == '-') && i > 0 && char.IsDigit(slice[i - 1]) && (i + 1 < remaining.Length && char.IsDigit(remaining[i + 1])))
                        continue;
                    if (ch == '-' && i + 1 < remaining.Length && char.IsDigit(remaining[i + 1]))
                        continue;
                    cut = i;
                    break;
                }
                if (cut < maxSegmentChars / 3) cut = slice.LastIndexOf(' ');
                if (cut < 12) cut = maxSegmentChars;
                var piece = remaining[..cut].Trim();
                if (piece.Length > 0) result.Add(piece);
                remaining = remaining[cut..].TrimStart(' ', '،', ',', ':', '—');
            }
            if (remaining.Length > 0) result.Add(remaining);
        }
        result.RemoveAll(s => !s.Any(char.IsLetterOrDigit));
        return result;
    }
}
