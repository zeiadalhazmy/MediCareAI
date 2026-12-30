using System.Net;
using System.Security.Cryptography;
using System.Text;
using MediCareAI.Application;
using MediCareAI.Domain;
using MediCareAI.Infrastructure.Security;

namespace MediCareAI.Api;

public sealed record RequireRoleMetadata(AppRole MinimumRole);

public sealed class AppAuthService
{
    public const string SessionCookieName = "medicare_session";
    private const int MinPasswordLength = 12;
    private const int DefaultMaxActiveSessions = 64;
    private const int MaxFailedAttemptsPerWindow = 10;
    private static readonly TimeSpan DefaultSessionLifetime = TimeSpan.FromHours(8);
    private static readonly TimeSpan RateLimitWindow = TimeSpan.FromMinutes(5);

    private sealed record ConfiguredAccount(string Username, byte[] PasswordHash, AppRole Role);
    private sealed record ActiveSession(string TokenHashHex, string Username, AppRole Role, DateTimeOffset ExpiresAtUtc);

    private readonly byte[] _adminKeyHash;
    private readonly TimeSpan _sessionLifetime;
    private readonly int _maxActiveSessions;
    private readonly Action<string>? _onSessionInvalidated;
    private readonly List<ConfiguredAccount> _accounts = [];
    private readonly Dictionary<string, ActiveSession> _sessions = new(StringComparer.Ordinal);
    private readonly Dictionary<string, List<DateTimeOffset>> _failedAttempts = new(StringComparer.Ordinal);
    private readonly object _gate = new();

    public bool IsWebLoginEnabled => _accounts.Count > 0;

    private AppAuthService(
        byte[] adminKeyHash,
        TimeSpan sessionLifetime,
        int maxActiveSessions,
        Action<string>? onSessionInvalidated)
    {
        _adminKeyHash = adminKeyHash;
        _sessionLifetime = sessionLifetime;
        _maxActiveSessions = maxActiveSessions;
        _onSessionInvalidated = onSessionInvalidated;
    }

    public static AppAuthService Load(
        IConfiguration configuration,
        byte[] adminKeyHash,
        NetworkSecurityConfig security,
        Action<string>? onSessionInvalidated = null)
    {
        var ttlSeconds = Math.Clamp(
            configuration.GetValue<int?>("MEDICARE_SESSION_TTL_SECONDS") ?? (int)DefaultSessionLifetime.TotalSeconds,
            2,
            86400);
        var maxSessions = Math.Clamp(
            configuration.GetValue<int?>("MEDICARE_MAX_WEB_SESSIONS") ?? DefaultMaxActiveSessions,
            1,
            256);

        var service = new AppAuthService(
            adminKeyHash,
            TimeSpan.FromSeconds(ttlSeconds),
            maxSessions,
            onSessionInvalidated);

        service.TryAddAccount(
            configuration["MEDICARE_ADMIN_USERNAME"] ?? "admin",
            configuration["MEDICARE_ADMIN_PASSWORD"],
            AppRole.Admin,
            "MEDICARE_ADMIN_PASSWORD");

        service.TryAddAccount(
            configuration["MEDICARE_USER_USERNAME"] ?? "operator",
            configuration["MEDICARE_USER_PASSWORD"],
            AppRole.User,
            "MEDICARE_USER_PASSWORD");

        service.TryAddAccount(
            configuration["MEDICARE_USER2_USERNAME"] ?? "patient2",
            configuration["MEDICARE_USER2_PASSWORD"],
            AppRole.User,
            "MEDICARE_USER2_PASSWORD");

        if (security.IsLanDemo && !service.IsWebLoginEnabled)
        {
            throw new InvalidOperationException(
                "MEDICARE_NETWORK_MODE=lan-demo requires at least one web account (set MEDICARE_ADMIN_PASSWORD and/or MEDICARE_USER_PASSWORD, minimum 12 characters).");
        }

        return service;
    }

    private void TryAddAccount(string username, string? password, AppRole role, string envName)
    {
        if (string.IsNullOrWhiteSpace(password)) return;
        if (password.Length < MinPasswordLength)
            throw new InvalidOperationException($"{envName} must be at least {MinPasswordLength} characters.");
        var normalizedUser = username.Trim();
        if (normalizedUser.Length is < 1 or > 64)
            throw new InvalidOperationException($"Invalid username configured for {envName}.");
        if (_accounts.Any(a => string.Equals(a.Username, normalizedUser, StringComparison.OrdinalIgnoreCase)))
            throw new InvalidOperationException($"Duplicate web username '{normalizedUser}' configured.");

        _accounts.Add(new ConfiguredAccount(normalizedUser, Hash(password), role));
    }

    public bool IsLoginRateLimited(IPAddress? ip)
    {
        var key = ip?.ToString() ?? "unknown";
        var cutoff = DateTimeOffset.UtcNow - RateLimitWindow;
        lock (_gate)
        {
            if (!_failedAttempts.TryGetValue(key, out var list)) return false;
            list.RemoveAll(t => t < cutoff);
            return list.Count >= MaxFailedAttemptsPerWindow;
        }
    }

    private void RecordLoginFailure(IPAddress? ip)
    {
        var key = ip?.ToString() ?? "unknown";
        var now = DateTimeOffset.UtcNow;
        var cutoff = now - RateLimitWindow;
        lock (_gate)
        {
            if (!_failedAttempts.TryGetValue(key, out var list))
            {
                list = [];
                _failedAttempts[key] = list;
            }
            list.RemoveAll(t => t < cutoff);
            list.Add(now);
        }
    }

    public (string Token, AuthenticatedActor Actor)? TryLogin(string? username, string? password, IPAddress? ip)
    {
        if (string.IsNullOrWhiteSpace(username) || string.IsNullOrEmpty(password) || password.Length > 256)
        {
            RecordLoginFailure(ip);
            return null;
        }

        var trimmedUser = username.Trim();
        var suppliedHash = Hash(password);
        ConfiguredAccount? matched = null;
        foreach (var account in _accounts)
        {
            var userMatch = string.Equals(account.Username, trimmedUser, StringComparison.OrdinalIgnoreCase);
            var passMatch = CryptographicOperations.FixedTimeEquals(account.PasswordHash, suppliedHash);
            if (userMatch && passMatch)
            {
                matched = account;
            }
        }

        if (matched is null)
        {
            RecordLoginFailure(ip);
            return null;
        }

        var rawToken = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        var tokenHashHex = Convert.ToHexString(Hash(rawToken));
        var now = DateTimeOffset.UtcNow;
        var expires = now + _sessionLifetime;
        List<string> invalidated;

        lock (_gate)
        {
            invalidated = PruneExpiredLocked(now);
            while (_sessions.Count >= _maxActiveSessions)
            {
                var oldest = _sessions.Values.OrderBy(s => s.ExpiresAtUtc).First();
                _sessions.Remove(oldest.TokenHashHex);
                invalidated.Add(oldest.TokenHashHex);
            }
            _sessions[tokenHashHex] = new ActiveSession(tokenHashHex, matched.Username, matched.Role, expires);
        }

        NotifyInvalidated(invalidated);
        return (rawToken, new AuthenticatedActor(matched.Username, matched.Role, "cookie", expires, tokenHashHex));
    }

    public bool PassesLogoutCsrfCheck(HttpContext context)
    {
        if (!context.Request.Cookies.TryGetValue(SessionCookieName, out var token)
            || token is not { Length: > 0 and <= 128 })
        {
            return true;
        }
        return PassesSameOriginCookieCheck(context);
    }

    public void Logout(HttpContext context)
    {
        if (context.Request.Cookies.TryGetValue(SessionCookieName, out var token)
            && token is { Length: > 0 and <= 128 })
        {
            var hashHex = Convert.ToHexString(Hash(token));
            bool removed;
            lock (_gate)
            {
                removed = _sessions.Remove(hashHex);
            }
            if (removed)
            {
                _onSessionInvalidated?.Invoke(hashHex);
            }
        }
    }

    public bool IsSessionActive(string tokenHashHex)
    {
        bool expired = false;
        lock (_gate)
        {
            if (!_sessions.TryGetValue(tokenHashHex, out var session)) return false;
            if (session.ExpiresAtUtc <= DateTimeOffset.UtcNow)
            {
                _sessions.Remove(tokenHashHex);
                expired = true;
            }
        }
        if (expired)
        {
            _onSessionInvalidated?.Invoke(tokenHashHex);
            return false;
        }
        return true;
    }

    public void PurgeExpiredSessions()
    {
        List<string> expired;
        lock (_gate)
        {
            expired = PruneExpiredLocked(DateTimeOffset.UtcNow);
        }
        NotifyInvalidated(expired);
    }

    public AuthenticatedActor? AuthenticateRequest(HttpContext context, out bool csrfViolation)
    {
        csrfViolation = false;

        var hasCookie = context.Request.Cookies.TryGetValue(SessionCookieName, out var token)
            && token is { Length: > 0 and <= 128 };

        // Defense-in-depth: when web app login is active and the browser presents a session cookie,
        // never allow a proxy-injected X-Admin-Key header to elevate the cookie user's role.
        if (!(IsWebLoginEnabled && hasCookie)
            && context.Request.Headers.TryGetValue("X-Admin-Key", out var adminValues)
            && adminValues.Count == 1
            && adminValues[0] is { Length: > 0 and <= 256 } suppliedAdminKey)
        {
            if (CryptographicOperations.FixedTimeEquals(_adminKeyHash, Hash(suppliedAdminKey)))
                return new AuthenticatedActor("admin-key", AppRole.Admin, "admin-key", null, null);
            return null;
        }

        if (!hasCookie || token is null)
        {
            return null;
        }

        var hashHex = Convert.ToHexString(Hash(token));
        ActiveSession? session;
        var expiredNow = false;
        lock (_gate)
        {
            var now = DateTimeOffset.UtcNow;
            if (!_sessions.TryGetValue(hashHex, out session)) return null;
            if (session.ExpiresAtUtc <= now)
            {
                _sessions.Remove(hashHex);
                expiredNow = true;
            }
        }

        if (expiredNow)
        {
            _onSessionInvalidated?.Invoke(hashHex);
            return null;
        }

        if (!PassesSameOriginCookieCheck(context))
        {
            csrfViolation = true;
            return null;
        }

        return new AuthenticatedActor(session.Username, session.Role, "cookie", session.ExpiresAtUtc, hashHex);
    }

    public void AppendSessionCookie(HttpContext context, string token, bool forceSecure)
    {
        context.Response.Cookies.Append(SessionCookieName, token, new CookieOptions
        {
            HttpOnly = true,
            SameSite = SameSiteMode.Strict,
            Secure = forceSecure || context.Request.IsHttps,
            Path = "/",
            MaxAge = _sessionLifetime,
            IsEssential = true
        });
    }

    public static void ClearSessionCookie(HttpContext context, bool forceSecure)
    {
        context.Response.Cookies.Delete(SessionCookieName, new CookieOptions
        {
            HttpOnly = true,
            SameSite = SameSiteMode.Strict,
            Secure = forceSecure || context.Request.IsHttps,
            Path = "/"
        });
    }

    private static bool PassesSameOriginCookieCheck(HttpContext context)
    {
        var expectedOrigin = $"{context.Request.Scheme}://{context.Request.Host}";
        var secFetchSite = context.Request.Headers["Sec-Fetch-Site"].ToString();
        if (!string.IsNullOrEmpty(secFetchSite)
            && !string.Equals(secFetchSite, "same-origin", StringComparison.OrdinalIgnoreCase)
            && !string.Equals(secFetchSite, "none", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        var origin = context.Request.Headers.Origin.ToString();
        var isWebSocket = context.WebSockets.IsWebSocketRequest
            || context.Request.Path.StartsWithSegments("/hubs", StringComparison.OrdinalIgnoreCase);

        if (isWebSocket)
        {
            return !string.IsNullOrEmpty(origin)
                && string.Equals(origin, expectedOrigin, StringComparison.OrdinalIgnoreCase);
        }

        if (!string.IsNullOrEmpty(origin)
            && !string.Equals(origin, expectedOrigin, StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        var method = context.Request.Method;
        var isMutating = HttpMethods.IsPost(method) || HttpMethods.IsPut(method)
            || HttpMethods.IsPatch(method) || HttpMethods.IsDelete(method);
        if (isMutating)
        {
            return !string.IsNullOrEmpty(origin)
                && string.Equals(origin, expectedOrigin, StringComparison.OrdinalIgnoreCase);
        }

        return true;
    }

    private List<string> PruneExpiredLocked(DateTimeOffset now)
    {
        var expired = _sessions.Values.Where(s => s.ExpiresAtUtc <= now).Select(s => s.TokenHashHex).ToList();
        foreach (var key in expired) _sessions.Remove(key);
        return expired;
    }

    private void NotifyInvalidated(List<string> invalidated)
    {
        if (_onSessionInvalidated is null || invalidated.Count == 0) return;
        foreach (var hashHex in invalidated)
        {
            _onSessionInvalidated(hashHex);
        }
    }

    private static byte[] Hash(string value) => SHA256.HashData(Encoding.UTF8.GetBytes(value));
}
