using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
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
/// Server-side authenticated Same-Origin WebSocket handler for continuous hands-free voice
/// conversation. Coordinates loopback speech worker (Silero VAD + Faster-Whisper + Local TTS),
/// optional Groq Orpheus, emergency escalation, and Groq GPT-OSS LLM with strict turn-ID
/// cancellation and zero persistent voice storage.
/// </summary>
public static class VoiceWebSocketEndpoint
{
    private const int MaxControlBytes = 8192;
    private const int MaxBinaryFrameBytes = 32768;
    private const int MaxPcmUtteranceBytes = 16000 * 2 * 25; // 25s @ 16kHz 16-bit mono
    private const int MaxHistoryMessages = 6;
    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web);

    public static async Task HandleAsync(
        HttpContext context,
        VoiceSocketRegistry registry,
        AppAuthService auth,
        AssistantUseCases assistant,
        ISpeechWorkerClient speechWorker,
        GroqSpeechProvider? groqSpeech,
        ILogger logger)
    {
        if (!context.WebSockets.IsWebSocketRequest)
        {
            context.Response.StatusCode = StatusCodes.Status400BadRequest;
            return;
        }

        // Strict Same-Origin verification on WebSocket upgrade.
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
            await RunSessionLoopAsync(ws, actor, sessionHash, auth, assistant, speechWorker, groqSpeech, logger, socketCts.Token);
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
        ISpeechWorkerClient speechWorker,
        GroqSpeechProvider? groqSpeech,
        ILogger logger,
        CancellationToken ct)
    {
        var sendLock = new SemaphoreSlim(1, 1);
        var stateLock = new object();
        long turnSeq = 0;
        CancellationTokenSource? activeTurnCts = null;
        CancellationTokenSource? activeSttCts = null;
        Guid? boundSessionId = null;
        bool externalAiConsent = false;
        bool cloudSpeechConsent = false;
        string ttsPreference = "auto"; // auto | local | groq
        string languageHint = "ar";
        bool clientHandlesTranscript = false;
        var ephemeralHistory = new List<VoiceConversationTurn>();

        // Bounded in-memory PCM buffer for client-VAD / utterance upload over WSS binary frames.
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

        long CancelActiveTurn()
        {
            CancellationTokenSource? prev;
            CancellationTokenSource? prevStt;
            long nextTurn;
            lock (stateLock)
            {
                prev = activeTurnCts;
                activeTurnCts = null;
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
                }
            }
            done?.Dispose();
        }

        (long TurnId, CancellationTokenSource Cts) StartNewTurn()
        {
            CancellationTokenSource? prev;
            var nextCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            long nextTurn;
            lock (stateLock)
            {
                prev = activeTurnCts;
                activeTurnCts = nextCts;
                nextTurn = ++turnSeq;
            }
            if (prev is not null)
            {
                try { prev.Cancel(); } catch { }
                prev.Dispose();
            }
            return (nextTurn, nextCts);
        }

        async Task SynthesizeAndStreamAsync(string text, string lang, long turnId, bool allowGroq, CancellationToken turnCt)
        {
            var cleaned = SpeechTextFormatter.FormatForSpeech(text, lang);
            if (string.IsNullOrWhiteSpace(cleaned)) return;

            // Split into complete, meaningful sentence segments so segment 0 plays early while
            // subsequent segments are synthesized and scheduled gaplessly on the client.
            var segments = SplitMeaningfulSegments(cleaned, maxSegmentChars: 95);

            // 1. Local-first TTS (SILMA / local worker) if available and preference != "groq"
            if (speechWorker.IsConfigured && !string.Equals(ttsPreference, "groq", StringComparison.OrdinalIgnoreCase))
            {
                var anyStreamed = false;
                var sentCount = 0;
                string? activeProvider = null;
                string? lastDiag = null;
                foreach (var segment in segments)
                {
                    turnCt.ThrowIfCancellationRequested();
                    SpeechSynthesisOutcome localRes = new(503, DiagnosticCode: "not_attempted");
                    // Bounded single retry on transient local worker errors (500/503/504) so valid replies are never silently dropped.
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
                        if (!anyStreamed)
                        {
                            anyStreamed = true;
                            activeProvider = localRes.Provider ?? "local-worker";
                            await SendJsonAsync(new
                            {
                                type = "audio_start",
                                turnId,
                                format = "wav",
                                provider = activeProvider,
                                totalSegments = segments.Count
                            }, turnCt);
                        }
                        await SendBinaryAsync(localRes.WavBytes, turnCt);
                        sentCount++;
                    }
                    else
                    {
                        lastDiag = localRes.DiagnosticCode ?? $"worker_http_{localRes.StatusCode}";
                        logger.LogWarning("Local speech segment {Idx}/{Total} failed after retry ({Diag}).", sentCount + 1, segments.Count, lastDiag);
                        break;
                    }
                }
                if (anyStreamed)
                {
                    await SendJsonAsync(new { type = "audio_end", turnId, provider = activeProvider, segmentsSent = sentCount, totalSegments = segments.Count }, turnCt);
                    return;
                }
                // Explicit failure code when local worker failed before segment 0.
                if (!(allowGroq && cloudSpeechConsent && groqSpeech is not null && string.Equals(lang, "ar", StringComparison.OrdinalIgnoreCase)))
                {
                    await SendJsonAsync(new { type = "tts_fallback", turnId, text = cleaned, language = lang, reason = lastDiag ?? "local_tts_unavailable" }, turnCt);
                    return;
                }
            }

            // 2. Optional Groq Orpheus (only with explicit consent and when <= 200 chars or chunked by sentence)
            if (allowGroq && cloudSpeechConsent && groqSpeech is not null && string.Equals(lang, "ar", StringComparison.OrdinalIgnoreCase))
            {
                var chunks = SplitMeaningfulSegments(cleaned, GroqSpeechProvider.MaxTextLength);
                var anyPlayed = false;
                var sentCount = 0;
                foreach (var chunk in chunks)
                {
                    turnCt.ThrowIfCancellationRequested();
                    var (status, wav, diag) = await groqSpeech.SynthesizeWithDiagnosticsAsync(chunk, turnCt);
                    if (status == 200 && wav is { Length: > 44 })
                    {
                        if (!anyPlayed)
                        {
                            anyPlayed = true;
                            await SendJsonAsync(new { type = "audio_start", turnId, format = "wav", provider = "groq-noura", totalSegments = chunks.Count }, turnCt);
                        }
                        await SendBinaryAsync(wav, turnCt);
                        sentCount++;
                    }
                    else
                    {
                        logger.LogWarning("Groq speech chunk failed with HTTP {Status} ({Diag}).", status, diag ?? "unknown");
                        break;
                    }
                }
                if (anyPlayed)
                {
                    await SendJsonAsync(new { type = "audio_end", turnId, provider = "groq-noura", segmentsSent = sentCount }, turnCt);
                    return;
                }
            }

            // 3. Explicit fallback signal so client knows server TTS was unavailable (never silent mystery).
            await SendJsonAsync(new { type = "tts_fallback", turnId, text = cleaned, language = lang, reason = "no_server_tts" }, turnCt);
        }

        async Task ProcessTranscriptTurnAsync(string transcript, long turnId, CancellationToken turnCt)
        {
            try
            {
                if (sessionHash is not null && !auth.IsSessionActive(sessionHash))
                {
                    await SendJsonAsync(new { type = "error", code = "unauthorized", message = "انتهت صلاحية الجلسة.", recoverable = false }, turnCt);
                    return;
                }

                await SendJsonAsync(new { type = "state", state = "thinking", turnId }, turnCt);

                Guid? sid;
                bool aiConsent;
                IReadOnlyList<VoiceConversationTurn> histCopy;
                lock (stateLock)
                {
                    sid = boundSessionId;
                    aiConsent = externalAiConsent;
                    histCopy = ephemeralHistory.ToArray();
                }

                var outcome = await assistant.VoiceAsync(
                    new VoiceConversationRequest(transcript, sid, aiConsent, histCopy),
                    turnCt);

                turnCt.ThrowIfCancellationRequested();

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
                if (!isEmergency)
                {
                    lock (stateLock)
                    {
                        ephemeralHistory.Add(new VoiceConversationTurn("user", transcript));
                        var trimmedReply = resp.Reply.Length > AssistantPolicy.MaxMessageLength
                            ? resp.Reply[..AssistantPolicy.MaxMessageLength]
                            : resp.Reply;
                        ephemeralHistory.Add(new VoiceConversationTurn("assistant", trimmedReply));
                        if (ephemeralHistory.Count > MaxHistoryMessages)
                            ephemeralHistory.RemoveRange(0, ephemeralHistory.Count - MaxHistoryMessages);
                    }
                }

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
                    examSnapshot = resp.ExamSnapshot
                }, turnCt);

                await SendJsonAsync(new { type = "state", state = "speaking", turnId }, turnCt);
                await SynthesizeAndStreamAsync(spoken, resp.Language, turnId, allowGroq: !isEmergency, turnCt);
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
            localSpeechAvailable = workerHealth.Available,
            sttEngine = workerHealth.Available ? workerHealth.SttEngine : "browser-fallback",
            ttsEngine = workerHealth.Available && workerHealth.TtsEngine != "disabled" ? workerHealth.TtsEngine : (groqSpeech is not null ? "groq-noura" : "browser-fallback"),
            vadEngine = workerHealth.Available ? workerHealth.VadEngine : "client-fallback",
            cloudSpeechAvailable = groqSpeech is not null,
            device = workerHealth.Device
        }, ct);

        var recvBuffer = new byte[MaxBinaryFrameBytes];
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

                if (result.MessageType == WebSocketMessageType.Close) break;
                if (oversized)
                {
                    await ws.CloseAsync(WebSocketCloseStatus.MessageTooBig, "Frame exceeds limit", CancellationToken.None);
                    break;
                }

                if (result.MessageType == WebSocketMessageType.Binary)
                {
                    // Append bounded 16kHz Int16 PCM frame from browser AudioWorklet.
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
                        lock (stateLock)
                        {
                            if (root.TryGetProperty("sessionId", out var sidProp))
                            {
                                boundSessionId = sidProp.ValueKind == JsonValueKind.String && Guid.TryParse(sidProp.GetString(), out var g) ? g : null;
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
                        lock (stateLock) ephemeralHistory.Clear();
                        await SendJsonAsync(new { type = "audio_stop", turnId = nextTurn }, ct);
                        await SendJsonAsync(new { type = "state", state = "muted", turnId = nextTurn }, ct);
                        break;
                    }

                    case "speech_end":
                    {
                        // Client VAD detected end-of-utterance on buffered 16kHz PCM -> transcribe locally via Speech Worker.
                        // CRITICAL (P13-08E): Do NOT cancel an in-flight AI reply / TTS turn BEFORE Faster-Whisper
                        // confirms the audio actually contains real non-empty speech. Ambient noise returning ""
                        // must never silently kill an active response!
                        var audioBytes = pcmBuffer.ToArray();
                        pcmBuffer.SetLength(0);
                        if (audioBytes.Length < 4800) break; // <150ms noise

                        var sttCts = StartNewSttAttempt();
                        var hadActiveReply = HasActiveReplyTurn();
                        _ = Task.Run(async () =>
                        {
                            try
                            {
                                if (!hadActiveReply)
                                    await SendJsonAsync(new { type = "state", state = "transcribing" }, sttCts.Token);
                                var stt = await speechWorker.TranscribePcm16Async(audioBytes, languageHint, sttCts.Token);
                                sttCts.Token.ThrowIfCancellationRequested();
                                var cleanText = (stt.Text ?? "").Trim();
                                if (stt.StatusCode != 200 || string.IsNullOrWhiteSpace(cleanText))
                                {
                                    if (!HasActiveReplyTurn())
                                    {
                                        if (stt.StatusCode != 200)
                                        {
                                            await SendJsonAsync(new { type = "error", code = stt.DiagnosticCode ?? "stt_error", message = "تعذر التعرف على الكلام محليًا.", recoverable = true }, sttCts.Token);
                                        }
                                        await SendJsonAsync(new { type = "state", state = "listening" }, sttCts.Token);
                                    }
                                    return;
                                }

                                // Real non-empty speech confirmed: now start a new authoritative turn.
                                var (turnId, turnCts) = StartNewTurn();
                                await SendJsonAsync(new { type = "transcript", turnId, text = cleanText, language = stt.Language ?? "ar", elapsedMs = stt.DurationMs }, turnCts.Token);
                                bool delegated;
                                lock (stateLock) delegated = clientHandlesTranscript;
                                if (!delegated)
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
                        var text = root.TryGetProperty("text", out var txtProp) ? (txtProp.GetString() ?? "").Trim() : "";
                        if (string.IsNullOrWhiteSpace(text) || text.Length > AssistantPolicy.MaxMessageLength) break;
                        if (root.TryGetProperty("sessionId", out var sidProp))
                        {
                            lock (stateLock)
                            {
                                boundSessionId = sidProp.ValueKind == JsonValueKind.String && Guid.TryParse(sidProp.GetString(), out var g) ? g : null;
                            }
                        }
                        var (turnId, turnCts) = StartNewTurn();
                        _ = Task.Run(() => ProcessTranscriptTurnAsync(text, turnId, turnCts.Token), CancellationToken.None);
                        break;
                    }

                    case "speak_local":
                    {
                        var text = root.TryGetProperty("text", out var txtProp) ? (txtProp.GetString() ?? "").Trim() : "";
                        var allowGroq = !root.TryGetProperty("allowGroq", out var agProp) || agProp.GetBoolean();
                        if (string.IsNullOrWhiteSpace(text) || text.Length > 700) break;
                        var (turnId, turnCts) = StartNewTurn();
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
            lock (stateLock) ephemeralHistory.Clear();
            pcmBuffer.SetLength(0);
            sendLock.Dispose();
        }
    }

    /// <summary>
    /// Splits speech into complete, natural sentence/clause segments without breaking mid-word.
    /// Keeps short sentences together only when very brief (&lt; 18 chars) and splits long clauses cleanly at punctuation.
    /// </summary>
    private static List<string> SplitMeaningfulSegments(string text, int maxSegmentChars)
    {
        var result = new List<string>();
        var rawSentences = new List<string>();
        var sb = new StringBuilder();
        for (int i = 0; i < text.Length; i++)
        {
            char c = text[i];
            sb.Append(c);
            bool isSentenceEnd = c is '.' or '!' or '?' or '؟' or '؛' or '\n';
            // Do not split decimal numbers like 26.2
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
                // Merge brief opening clauses (< 26 chars, e.g. "تم رصد وجودك.") with the next sentence if combined stays within budget.
                if (result.Count > 0 && (sentence.Length < 26 || result[^1].Length < 26) && result[^1].Length + 1 + sentence.Length <= maxSegmentChars)
                    result[^1] = result[^1] + " " + sentence;
                else
                    result.Add(sentence);
                continue;
            }

            // Long sentence: split cleanly at clause punctuation (، / ,) or word boundary
            var remaining = sentence;
            while (remaining.Length > maxSegmentChars)
            {
                var slice = remaining[..maxSegmentChars];
                var cut = slice.LastIndexOfAny(['،', ',', ':', '—', '-']);
                if (cut < maxSegmentChars / 3) cut = slice.LastIndexOf(' ');
                if (cut < 12) cut = maxSegmentChars;
                var piece = remaining[..cut].Trim();
                if (piece.Length > 0) result.Add(piece);
                remaining = remaining[cut..].TrimStart(' ', '،', ',', ':', '—', '-');
            }
            if (remaining.Length > 0) result.Add(remaining);
        }
        // Filter out any punctuation-only or symbol-only fragments that carry no speakable letters/digits.
        result.RemoveAll(s => !s.Any(char.IsLetterOrDigit));
        return result;
    }
}
