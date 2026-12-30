using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;

namespace MediCareAI.Infrastructure.Ai;

// Optional, request-scoped synthesis. No audio or text is stored.
public sealed class GroqSpeechProvider : IDisposable
{
    public const string Model = "canopylabs/orpheus-arabic-saudi";
    public const string Voice = "noura";
    public const int MaxTextLength = 200;
    private const int MaxBytes = 4 * 1024 * 1024;
    private const string OfficialEndpoint = "https://api.groq.com/openai/v1/audio/speech";
    private readonly string key;
    private readonly Uri endpoint;
    private readonly HttpClient http = new(new SocketsHttpHandler
    {
        AllowAutoRedirect = false,
        ConnectTimeout = TimeSpan.FromSeconds(4),
        PooledConnectionLifetime = TimeSpan.FromMinutes(2)
    }) { Timeout = Timeout.InfiniteTimeSpan };
    private readonly SemaphoreSlim concurrency = new(2, 2);
    private readonly object budgetGate = new();
    private DateTimeOffset window = DateTimeOffset.MinValue;
    private int used;

    public GroqSpeechProvider(string apiKey, string? configuredEndpoint = null)
    {
        key = apiKey;
        var value = configuredEndpoint ?? OfficialEndpoint;
        if (!Uri.TryCreate(value, UriKind.Absolute, out var uri) ||
            !(uri.AbsoluteUri == OfficialEndpoint || (uri.IsLoopback &&
              (uri.Scheme == "http" || uri.Scheme == "https"))))
            throw new InvalidOperationException("Speech endpoint must be official Groq or a loopback test endpoint.");
        endpoint = uri;
    }

    public async Task<(int Status, byte[]? Audio, string? DiagnosticCode)> SynthesizeWithDiagnosticsAsync(string input, CancellationToken cancelled)
    {
        if (string.IsNullOrWhiteSpace(input) || input.Length > MaxTextLength || input.Any(char.IsControl))
            return (400, null, "invalid_input");
        if (!concurrency.Wait(0)) return (429, null, "local_concurrency_limit");
        try
        {
            lock (budgetGate)
            {
                var now = DateTimeOffset.UtcNow;
                if (now - window >= TimeSpan.FromMinutes(1)) { window = now; used = 0; }
                if (used >= 24) return (429, null, "local_rpm_budget");
                used++;
            }
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancelled);
            timeout.CancelAfter(TimeSpan.FromSeconds(7));
            using var request = new HttpRequestMessage(HttpMethod.Post, endpoint)
            {
                Content = new StringContent(JsonSerializer.Serialize(new { model = Model, voice = Voice, input, response_format = "wav" }), Encoding.UTF8, "application/json")
            };
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", key);
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if (!response.IsSuccessStatusCode)
            {
                var diag = await ReadSafeErrorCodeAsync(response, timeout.Token);
                return (response.StatusCode == System.Net.HttpStatusCode.TooManyRequests ? 429 : 503, null, diag);
            }
            if (response.Content.Headers.ContentLength > MaxBytes) return (502, null, "response_too_large");
            using var data = new MemoryStream();
            await using var audio = await response.Content.ReadAsStreamAsync(timeout.Token);
            var buffer = new byte[8192];
            int read;
            while ((read = await audio.ReadAsync(buffer, timeout.Token)) > 0)
            {
                if (data.Length + read > MaxBytes) return (502, null, "response_too_large");
                data.Write(buffer, 0, read);
            }
            var bytes = data.ToArray();
            if (bytes.Length < 44 || !bytes.AsSpan(0, 4).SequenceEqual("RIFF"u8) ||
                !bytes.AsSpan(8, 4).SequenceEqual("WAVE"u8)) return (502, null, "invalid_wav");
            return (200, bytes, null);
        }
        catch (OperationCanceledException) when (!cancelled.IsCancellationRequested) { return (504, null, "upstream_timeout"); }
        catch (HttpRequestException) { return (503, null, "network_error"); }
        catch (IOException) { return (503, null, "io_error"); }
        finally { concurrency.Release(); }
    }

    public async Task<(int Status, byte[]? Audio)> SynthesizeAsync(string input, CancellationToken cancelled)
    {
        var (status, audio, _) = await SynthesizeWithDiagnosticsAsync(input, cancelled);
        return (status, audio);
    }

    private static async Task<string> ReadSafeErrorCodeAsync(HttpResponseMessage response, CancellationToken ct)
    {
        var status = (int)response.StatusCode;
        try
        {
            var raw = await response.Content.ReadAsStringAsync(ct);
            if (raw.Length > 2048) raw = raw[..2048];
            using var doc = JsonDocument.Parse(raw);
            if (doc.RootElement.TryGetProperty("error", out var err) && err.ValueKind == JsonValueKind.Object)
            {
                var code = err.TryGetProperty("code", out var c) && c.ValueKind == JsonValueKind.String ? c.GetString() : null;
                var type = err.TryGetProperty("type", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() : null;
                if (!string.IsNullOrWhiteSpace(code)) return $"http_{status}:{code}";
                if (!string.IsNullOrWhiteSpace(type)) return $"http_{status}:{type}";
            }
        }
        catch
        {
            // Never fail or log raw upstream text; return status code only.
        }
        return $"http_{status}";
    }

    public void Dispose() => http.Dispose();
}
