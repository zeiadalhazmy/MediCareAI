using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using MediCareAI.Application;

namespace MediCareAI.Infrastructure.Ai;

/// <summary>
/// Loopback-only client for the isolated local Python speech worker (Silero VAD + Faster-Whisper + Local TTS).
/// Rejects any non-loopback endpoint so raw microphone audio never leaves the local server host.
/// </summary>
public sealed class SpeechWorkerClient : ISpeechWorkerClient, IDisposable
{
    private const int MaxWavBytes = 8 * 1024 * 1024;
    private const int MaxPcmBytes = 16000 * 2 * 30; // 30s of 16kHz 16-bit mono PCM
    private const int MaxTtsChars = SpeechTextFormatter.MaxSpokenCharacters;

    private readonly Uri? _baseUri;
    private readonly HttpClient _http;

    public SpeechWorkerClient(string? configuredBaseUrl)
    {
        if (!string.IsNullOrWhiteSpace(configuredBaseUrl))
        {
            if (!Uri.TryCreate(configuredBaseUrl.Trim().TrimEnd('/') + "/", UriKind.Absolute, out var uri) ||
                !uri.IsLoopback ||
                uri.Scheme != Uri.UriSchemeHttp)
            {
                throw new InvalidOperationException("MEDICARE_SPEECH_WORKER_URL must be an http://127.0.0.1 or http://localhost loopback endpoint.");
            }
            _baseUri = uri;
        }

        _http = new HttpClient(new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            ConnectTimeout = TimeSpan.FromSeconds(2),
            PooledConnectionLifetime = TimeSpan.FromMinutes(2)
        })
        {
            Timeout = Timeout.InfiniteTimeSpan
        };
    }

    public bool IsConfigured => _baseUri is not null;
    public Uri? BaseUri => _baseUri;

    public async Task<SpeechWorkerHealth> GetHealthAsync(CancellationToken cancellationToken)
    {
        if (_baseUri is null)
            return new SpeechWorkerHealth(false, "disabled", "disabled", "disabled", "none");

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        cts.CancelAfter(TimeSpan.FromSeconds(2));
        try
        {
            using var resp = await _http.GetAsync(new Uri(_baseUri, "health"), cts.Token);
            if (!resp.IsSuccessStatusCode)
                return new SpeechWorkerHealth(false, "unavailable", "unavailable", "unavailable", "none");

            var body = await resp.Content.ReadAsStringAsync(cts.Token);
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            var ok = root.TryGetProperty("status", out var st) && st.GetString() == "ready";
            return new SpeechWorkerHealth(
                ok,
                root.TryGetProperty("stt", out var s) ? s.GetString() ?? "unknown" : "unknown",
                root.TryGetProperty("tts", out var t) ? t.GetString() ?? "unknown" : "unknown",
                root.TryGetProperty("vad", out var v) ? v.GetString() ?? "unknown" : "unknown",
                root.TryGetProperty("device", out var d) ? d.GetString() ?? "cpu" : "cpu");
        }
        catch
        {
            return new SpeechWorkerHealth(false, "unavailable", "unavailable", "unavailable", "none");
        }
    }

    public async Task<SpeechTranscriptionOutcome> TranscribePcm16Async(
        byte[] pcm16Bytes,
        string languageHint,
        CancellationToken cancellationToken)
    {
        if (_baseUri is null)
            return new SpeechTranscriptionOutcome(503, DiagnosticCode: "worker_not_configured");
        if (pcm16Bytes is null || pcm16Bytes.Length < 3200 || pcm16Bytes.Length > MaxPcmBytes)
            return new SpeechTranscriptionOutcome(400, DiagnosticCode: "invalid_audio_length");

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        cts.CancelAfter(TimeSpan.FromSeconds(12));
        try
        {
            var lang = string.Equals(languageHint, "en", StringComparison.OrdinalIgnoreCase) ? "en" : "ar";
            using var req = new HttpRequestMessage(HttpMethod.Post, new Uri(_baseUri, $"stt?lang={lang}"))
            {
                Content = new ByteArrayContent(pcm16Bytes)
            };
            req.Content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
            using var resp = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
            if (!resp.IsSuccessStatusCode)
                return new SpeechTranscriptionOutcome((int)resp.StatusCode, DiagnosticCode: $"worker_http_{(int)resp.StatusCode}");

            var body = await resp.Content.ReadAsStringAsync(cts.Token);
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            var text = root.TryGetProperty("text", out var txt) ? txt.GetString() ?? "" : "";
            var detectedLang = root.TryGetProperty("language", out var l) ? l.GetString() ?? lang : lang;
            double? dur = root.TryGetProperty("elapsedMs", out var ms) && ms.TryGetDouble(out var v) ? v : null;
            double? qMs = root.TryGetProperty("queueWaitMs", out var q) && q.TryGetDouble(out var qv) ? qv : null;
            double? infMs = root.TryGetProperty("inferenceMs", out var inf) && inf.TryGetDouble(out var iv) ? iv : null;
            return new SpeechTranscriptionOutcome(200, text, detectedLang, dur, QueueWaitMs: qMs, InferenceMs: infMs);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return new SpeechTranscriptionOutcome(504, DiagnosticCode: "worker_timeout");
        }
        catch (HttpRequestException)
        {
            return new SpeechTranscriptionOutcome(503, DiagnosticCode: "worker_unreachable");
        }
    }

    public async Task<SpeechSynthesisOutcome> SynthesizeAsync(
        string text,
        string language,
        CancellationToken cancellationToken)
    {
        if (_baseUri is null)
            return new SpeechSynthesisOutcome(503, DiagnosticCode: "worker_not_configured");
        if (string.IsNullOrWhiteSpace(text) || text.Length > MaxTtsChars || text.Any(c => char.IsControl(c) && c is not ('\n' or '\r' or '\t')))
            return new SpeechSynthesisOutcome(400, DiagnosticCode: "invalid_text");

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        cts.CancelAfter(TimeSpan.FromSeconds(30));
        try
        {
            var payload = JsonSerializer.Serialize(new { text, language = string.IsNullOrWhiteSpace(language) ? "ar" : language });
            using var req = new HttpRequestMessage(HttpMethod.Post, new Uri(_baseUri, "tts"))
            {
                Content = new StringContent(payload, Encoding.UTF8, "application/json")
            };
            using var resp = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, cts.Token);
            if (!resp.IsSuccessStatusCode)
                return new SpeechSynthesisOutcome((int)resp.StatusCode, DiagnosticCode: $"worker_http_{(int)resp.StatusCode}");
            if (resp.Content.Headers.ContentLength > MaxWavBytes)
                return new SpeechSynthesisOutcome(502, DiagnosticCode: "wav_too_large");

            using var ms = new MemoryStream();
            await using var stream = await resp.Content.ReadAsStreamAsync(cts.Token);
            var buf = new byte[8192];
            int read;
            while ((read = await stream.ReadAsync(buf, cts.Token)) > 0)
            {
                if (ms.Length + read > MaxWavBytes)
                    return new SpeechSynthesisOutcome(502, DiagnosticCode: "wav_too_large");
                ms.Write(buf, 0, read);
            }
            var bytes = ms.ToArray();
            if (bytes.Length < 44 || !bytes.AsSpan(0, 4).SequenceEqual("RIFF"u8) || !bytes.AsSpan(8, 4).SequenceEqual("WAVE"u8))
                return new SpeechSynthesisOutcome(502, DiagnosticCode: "invalid_wav");

            var providerHeader = resp.Headers.TryGetValues("X-Speech-Provider", out var vals) ? vals.FirstOrDefault() : "local-worker";
            double? qMs = TryParseHeaderDouble(resp, "X-Queue-Wait-Ms");
            double? infMs = TryParseHeaderDouble(resp, "X-Inference-Ms");
            return new SpeechSynthesisOutcome(200, bytes, providerHeader, QueueWaitMs: qMs, InferenceMs: infMs);
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested)
        {
            return new SpeechSynthesisOutcome(504, DiagnosticCode: "worker_timeout");
        }
        catch (HttpRequestException)
        {
            return new SpeechSynthesisOutcome(503, DiagnosticCode: "worker_unreachable");
        }
    }

    private static double? TryParseHeaderDouble(HttpResponseMessage resp, string name) =>
        resp.Headers.TryGetValues(name, out var vals) &&
        double.TryParse(vals.FirstOrDefault(), NumberStyles.Float, CultureInfo.InvariantCulture, out var parsed)
            ? parsed
            : null;

    public void Dispose() => _http.Dispose();
}
