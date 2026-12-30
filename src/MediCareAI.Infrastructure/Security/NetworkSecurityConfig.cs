using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography.X509Certificates;

namespace MediCareAI.Infrastructure.Security;

public sealed class CidrRange
{
    private readonly byte[] _networkBytes;
    private readonly int _prefixLength;
    private readonly AddressFamily _family;

    private CidrRange(byte[] networkBytes, int prefixLength, AddressFamily family)
    {
        _networkBytes = networkBytes;
        _prefixLength = prefixLength;
        _family = family;
    }

    public static CidrRange ParsePrivateOrLoopback(string text)
    {
        var trimmed = text.Trim();
        var slash = trimmed.IndexOf('/');
        if (slash <= 0 || slash == trimmed.Length - 1)
            throw new InvalidOperationException($"Invalid CIDR '{trimmed}'. Expected address/prefix (e.g. 192.168.1.0/24).");

        var ipPart = trimmed[..slash];
        var prefixPart = trimmed[(slash + 1)..];
        if (!IPAddress.TryParse(ipPart, out var parsedIp))
            throw new InvalidOperationException($"Invalid IP in CIDR '{trimmed}'.");

        var ip = parsedIp.IsIPv4MappedToIPv6 ? parsedIp.MapToIPv4() : parsedIp;
        if (!int.TryParse(prefixPart, out var prefix))
            throw new InvalidOperationException($"Invalid prefix length in CIDR '{trimmed}'.");

        if (ip.AddressFamily == AddressFamily.InterNetwork)
        {
            if (prefix is < 8 or > 32)
                throw new InvalidOperationException($"CIDR '{trimmed}' prefix must be between /8 and /32.");
            var bytes = Mask(ip.GetAddressBytes(), prefix);
            if (!IsPrivateOrLoopbackIPv4(bytes, prefix))
                throw new InvalidOperationException($"CIDR '{trimmed}' is not a private RFC1918 or loopback network. Public internet CIDRs are forbidden.");
            return new CidrRange(bytes, prefix, AddressFamily.InterNetwork);
        }

        if (ip.AddressFamily == AddressFamily.InterNetworkV6)
        {
            if (prefix is < 64 or > 128)
                throw new InvalidOperationException($"IPv6 CIDR '{trimmed}' prefix must be between /64 and /128.");
            var bytes = Mask(ip.GetAddressBytes(), prefix);
            var isLoopbackV6 = prefix == 128 && ip.Equals(IPAddress.IPv6Loopback);
            var isUniqueLocal = (bytes[0] & 0xFE) == 0xFC;
            if (!isLoopbackV6 && !isUniqueLocal)
                throw new InvalidOperationException($"IPv6 CIDR '{trimmed}' must be loopback (::1/128) or Unique Local (fc00::/7).");
            return new CidrRange(bytes, prefix, AddressFamily.InterNetworkV6);
        }

        throw new InvalidOperationException($"Unsupported address family in CIDR '{trimmed}'.");
    }

    public bool Contains(IPAddress address)
    {
        var normalized = address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address;
        if (normalized.AddressFamily != _family) return false;
        var candidate = Mask(normalized.GetAddressBytes(), _prefixLength);
        return candidate.AsSpan().SequenceEqual(_networkBytes);
    }

    private static byte[] Mask(byte[] bytes, int prefixLength)
    {
        var result = new byte[bytes.Length];
        var fullBytes = prefixLength / 8;
        var remBits = prefixLength % 8;
        for (var i = 0; i < fullBytes; i++) result[i] = bytes[i];
        if (remBits > 0 && fullBytes < bytes.Length)
        {
            var mask = (byte)(0xFF << (8 - remBits));
            result[fullBytes] = (byte)(bytes[fullBytes] & mask);
        }
        return result;
    }

    private static bool IsPrivateOrLoopbackIPv4(byte[] masked, int prefix)
    {
        if (masked[0] == 127 && prefix >= 8) return true;
        if (masked[0] == 10 && prefix >= 8) return true;
        if (masked[0] == 172 && (masked[1] & 0xF0) == 16 && prefix >= 12) return true;
        if (masked[0] == 192 && masked[1] == 168 && prefix >= 16) return true;
        return false;
    }

    public static bool IsPrivateOrLoopbackHostAddress(IPAddress ip)
    {
        var normalized = ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip;
        if (IPAddress.IsLoopback(normalized)) return true;
        if (normalized.Equals(IPAddress.Any) || normalized.Equals(IPAddress.IPv6Any)) return false;
        if (normalized.AddressFamily == AddressFamily.InterNetwork)
        {
            var b = normalized.GetAddressBytes();
            return b[0] == 10 || (b[0] == 172 && (b[1] & 0xF0) == 16) || (b[0] == 192 && b[1] == 168);
        }
        if (normalized.AddressFamily == AddressFamily.InterNetworkV6)
        {
            var b = normalized.GetAddressBytes();
            return (b[0] & 0xFE) == 0xFC;
        }
        return false;
    }
}

public sealed class NetworkSecurityConfig
{
    public string NetworkMode { get; }
    public bool IsLanDemo => NetworkMode == "lan-demo";
    public bool RequireHttps { get; }
    public X509Certificate2? TlsCertificate { get; }
    public bool HasTlsCertificate => TlsCertificate is not null;
    public IReadOnlyList<CidrRange> AllowedLanCidrs { get; }
    public IPAddress MqttBindIPv4 { get; }
    public bool MqttEnabled { get; }
    public bool MqttTlsEnabled { get; }
    public int MqttPort { get; }
    public int MqttTlsPort { get; }

    private NetworkSecurityConfig(
        string networkMode,
        bool requireHttps,
        X509Certificate2? tlsCertificate,
        IReadOnlyList<CidrRange> allowedLanCidrs,
        IPAddress mqttBindIPv4,
        bool mqttEnabled,
        bool mqttTlsEnabled,
        int mqttPort,
        int mqttTlsPort)
    {
        NetworkMode = networkMode;
        RequireHttps = requireHttps;
        TlsCertificate = tlsCertificate;
        AllowedLanCidrs = allowedLanCidrs;
        MqttBindIPv4 = mqttBindIPv4;
        MqttEnabled = mqttEnabled;
        MqttTlsEnabled = mqttTlsEnabled;
        MqttPort = mqttPort;
        MqttTlsPort = mqttTlsPort;
    }

    public static NetworkSecurityConfig Load(Func<string, string?> getSetting)
    {
        var rawMode = (getSetting("MEDICARE_NETWORK_MODE") ?? "loopback").Trim().ToLowerInvariant();
        if (rawMode is not ("loopback" or "lan-demo"))
            throw new InvalidOperationException("MEDICARE_NETWORK_MODE must be 'loopback' (default) or 'lan-demo'.");

        var isLanDemo = rawMode == "lan-demo";
        var cert = TryLoadTlsCertificate(getSetting);

        var allowedCidrs = new List<CidrRange>();
        var rawCidrs = getSetting("MEDICARE_LAN_ALLOWED_CIDRS");
        if (!string.IsNullOrWhiteSpace(rawCidrs))
        {
            foreach (var token in rawCidrs.Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
            {
                allowedCidrs.Add(CidrRange.ParsePrivateOrLoopback(token));
            }
        }

        if (isLanDemo)
        {
            if (cert is null)
                throw new InvalidOperationException("MEDICARE_NETWORK_MODE=lan-demo requires a TLS certificate (set MEDICARE_TLS_CERT_PATH + MEDICARE_TLS_KEY_PATH or MEDICARE_TLS_PFX_PATH).");
            if (allowedCidrs.Count == 0)
                throw new InvalidOperationException("MEDICARE_NETWORK_MODE=lan-demo requires MEDICARE_LAN_ALLOWED_CIDRS with private RFC1918/loopback CIDRs.");
        }

        var mqttEnabled = ParseBool(getSetting("MEDICARE_MQTT_ENABLED"), defaultValue: false);
        var mqttTlsEnabled = ParseOptionalBool(getSetting("MEDICARE_MQTT_TLS_ENABLED")) ?? isLanDemo;
        if (isLanDemo && mqttEnabled && !mqttTlsEnabled)
            throw new InvalidOperationException("MEDICARE_NETWORK_MODE=lan-demo forbids plaintext MQTT. Set MEDICARE_MQTT_TLS_ENABLED=true.");
        if (mqttEnabled && mqttTlsEnabled && cert is null)
            throw new InvalidOperationException("MEDICARE_MQTT_TLS_ENABLED=true requires a TLS certificate.");

        var mqttPort = ParsePort(getSetting("MEDICARE_MQTT_PORT"), 1883, "MEDICARE_MQTT_PORT");
        var mqttTlsPort = ParsePort(getSetting("MEDICARE_MQTT_TLS_PORT"), 8883, "MEDICARE_MQTT_TLS_PORT");

        var bindIp = IPAddress.Loopback;
        var rawBindIp = getSetting("MEDICARE_LAN_BIND_IP");
        if (!string.IsNullOrWhiteSpace(rawBindIp))
        {
            if (!isLanDemo)
                throw new InvalidOperationException("MEDICARE_LAN_BIND_IP is only permitted when MEDICARE_NETWORK_MODE=lan-demo.");
            if (!IPAddress.TryParse(rawBindIp.Trim(), out var parsedBind)
                || parsedBind.AddressFamily != AddressFamily.InterNetwork
                || !CidrRange.IsPrivateOrLoopbackHostAddress(parsedBind))
            {
                throw new InvalidOperationException("MEDICARE_LAN_BIND_IP must be a specific private RFC1918 or loopback IPv4 address (never 0.0.0.0 or a public IP).");
            }
            bindIp = parsedBind;
        }

        var requireHttps = isLanDemo || ParseBool(getSetting("MEDICARE_REQUIRE_HTTPS"), defaultValue: false);
        if (requireHttps && cert is null)
            throw new InvalidOperationException("MEDICARE_REQUIRE_HTTPS=true requires a TLS certificate.");

        return new NetworkSecurityConfig(
            rawMode,
            requireHttps,
            cert,
            allowedCidrs,
            bindIp,
            mqttEnabled,
            mqttTlsEnabled,
            mqttPort,
            mqttTlsPort);
    }

    public bool IsIpAllowed(IPAddress? ip)
    {
        if (ip is null) return false;
        var normalized = ip.IsIPv4MappedToIPv6 ? ip.MapToIPv4() : ip;
        if (IPAddress.IsLoopback(normalized)) return true;
        if (!IsLanDemo) return false;
        foreach (var cidr in AllowedLanCidrs)
        {
            if (cidr.Contains(normalized)) return true;
        }
        return false;
    }

    private static bool ParseBool(string? raw, bool defaultValue) =>
        bool.TryParse(raw?.Trim(), out var parsed) ? parsed : defaultValue;

    private static bool? ParseOptionalBool(string? raw) =>
        bool.TryParse(raw?.Trim(), out var parsed) ? parsed : null;

    private static int ParsePort(string? raw, int defaultPort, string name)
    {
        if (string.IsNullOrWhiteSpace(raw)) return defaultPort;
        if (!int.TryParse(raw.Trim(), out var port) || port is < 1 or > 65535)
            throw new InvalidOperationException($"{name} must be a valid TCP port (1-65535).");
        return port;
    }

    private static X509Certificate2? TryLoadTlsCertificate(Func<string, string?> getSetting)
    {
        var pfxPath = getSetting("MEDICARE_TLS_PFX_PATH");
        var certPath = getSetting("MEDICARE_TLS_CERT_PATH");
        var keyPath = getSetting("MEDICARE_TLS_KEY_PATH");

        if (!string.IsNullOrWhiteSpace(pfxPath))
        {
            if (!File.Exists(pfxPath))
                throw new InvalidOperationException($"TLS PFX file not found: {pfxPath}");
            var cert = X509CertificateLoader.LoadPkcs12FromFile(pfxPath, getSetting("MEDICARE_TLS_PFX_PASSWORD"));
            if (!cert.HasPrivateKey)
                throw new InvalidOperationException("TLS PFX certificate must include a private key.");
            return cert;
        }

        if (!string.IsNullOrWhiteSpace(certPath) || !string.IsNullOrWhiteSpace(keyPath))
        {
            if (string.IsNullOrWhiteSpace(certPath) || string.IsNullOrWhiteSpace(keyPath))
                throw new InvalidOperationException("Provide both MEDICARE_TLS_CERT_PATH and MEDICARE_TLS_KEY_PATH for PEM TLS certificates.");
            if (!File.Exists(certPath) || !File.Exists(keyPath))
                throw new InvalidOperationException("Configured PEM TLS certificate or key file does not exist.");
            using var pem = X509Certificate2.CreateFromPemFile(certPath, keyPath);
            var exported = pem.Export(X509ContentType.Pkcs12);
            return X509CertificateLoader.LoadPkcs12(exported, null);
        }

        return null;
    }
}
