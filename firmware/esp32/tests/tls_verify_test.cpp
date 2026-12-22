#include "../MediCareAI/TlsVerify.h"
#include <cassert>
#include <fstream>
#include <iostream>
#include <vector>

namespace {

std::vector<uint8_t> derTlv(uint8_t tag, const std::vector<uint8_t>& body) {
  std::vector<uint8_t> out;
  out.push_back(tag);
  const size_t n = body.size();
  if (n < 128) {
    out.push_back(static_cast<uint8_t>(n));
  } else if (n < 256) {
    out.push_back(0x81);
    out.push_back(static_cast<uint8_t>(n));
  } else {
    out.push_back(0x82);
    out.push_back(static_cast<uint8_t>((n >> 8) & 0xFF));
    out.push_back(static_cast<uint8_t>(n & 0xFF));
  }
  out.insert(out.end(), body.begin(), body.end());
  return out;
}

std::vector<uint8_t> concat(const std::vector<std::vector<uint8_t>>& parts) {
  std::vector<uint8_t> out;
  for (const auto& p : parts) out.insert(out.end(), p.begin(), p.end());
  return out;
}

// Builds a minimal syntactically valid RFC 5280 v3 DER Certificate containing the provided SAN GeneralName TLVs.
std::vector<uint8_t> buildSyntheticCert(const std::vector<std::vector<uint8_t>>& sanEntries,
                                        bool includeSanExt = true,
                                        bool criticalSan = false) {
  const auto version = derTlv(0xA0, derTlv(0x02, {0x02})); // v3
  const auto serial = derTlv(0x02, {0x01});
  const auto sigAlg = derTlv(0x30, {});
  const auto issuer = derTlv(0x30, {});
  const auto validity = derTlv(0x30, {});
  const auto subject = derTlv(0x30, {});
  const auto spki = derTlv(0x30, {});

  std::vector<std::vector<uint8_t>> tbsParts = {version, serial, sigAlg, issuer, validity, subject, spki};
  if (includeSanExt) {
    const auto sanOid = derTlv(0x06, {0x55, 0x1D, 0x11}); // 2.5.29.17
    const auto genNames = derTlv(0x30, concat(sanEntries));
    const auto extVal = derTlv(0x04, genNames);
    std::vector<std::vector<uint8_t>> extChildren = {sanOid};
    if (criticalSan) extChildren.push_back(derTlv(0x01, {0xFF}));
    extChildren.push_back(extVal);
    const auto sanExt = derTlv(0x30, concat(extChildren));
    const auto otherExt = derTlv(0x30, concat({derTlv(0x06, {0x55, 0x1D, 0x13}), derTlv(0x01, {0xFF}), derTlv(0x04, derTlv(0x30, {}))}));
    const auto exts = derTlv(0x30, concat({otherExt, sanExt}));
    tbsParts.push_back(derTlv(0xA3, exts));
  }

  const auto tbs = derTlv(0x30, concat(tbsParts));
  const auto sigBitStr = derTlv(0x03, {0x00, 0xAA});
  return derTlv(0x30, concat({tbs, sigAlg, sigBitStr}));
}

} // namespace

int main(int argc, char** argv) {
  using namespace TlsVerify;

  // 1. Strict IPv4 parser tests
  uint8_t ip[4]{};
  assert(parseIpv4("192.168.8.111", ip) && ip[0] == 192 && ip[1] == 168 && ip[2] == 8 && ip[3] == 111);
  assert(parseIpv4("0.0.0.0", ip) && ip[0] == 0 && ip[3] == 0);
  assert(parseIpv4("127.0.0.1", ip) && ip[0] == 127 && ip[3] == 1);
  assert(!parseIpv4(nullptr, ip));
  assert(!parseIpv4("", ip));
  assert(!parseIpv4("192.168.08.111", ip)); // leading zero rejected
  assert(!parseIpv4("192.168.8.256", ip));
  assert(!parseIpv4("192.168.8", ip));
  assert(!parseIpv4("192.168.8.111 ", ip));
  assert(!parseIpv4("medicare.local", ip));
  assert(!parseIpv4("::1", ip));

  const uint8_t targetIp[4] = {192, 168, 8, 111};
  const uint8_t otherIp[4] = {192, 168, 8, 112};

  // 2. Synthetic RFC 5280 DER certificates
  const auto ipSanCert = buildSyntheticCert({derTlv(0x87, {192, 168, 8, 111})});
  assert(certDerMatchesIpv4San(ipSanCert.data(), ipSanCert.size(), targetIp));
  assert(!certDerMatchesIpv4San(ipSanCert.data(), ipSanCert.size(), otherIp));

  // Critical SAN with multiple entries (DNS + IPv6 + IPv4)
  const auto multiSanCert = buildSyntheticCert(
      {
          derTlv(0x82, {'l', 'o', 'c', 'a', 'l', 'h', 'o', 's', 't'}),
          derTlv(0x87, {0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1}), // IPv6 ::1 (len 16)
          derTlv(0x87, {192, 168, 8, 111}),
      },
      true,
      true);
  assert(certDerMatchesIpv4San(multiSanCert.data(), multiSanCert.size(), targetIp));
  assert(!certDerMatchesIpv4San(multiSanCert.data(), multiSanCert.size(), otherIp));

  // DNS-only SAN (even if DNS text looks like IP) must NOT match iPAddress tag 0x87
  const auto dnsOnlyCert = buildSyntheticCert(
      {derTlv(0x82, {'1', '9', '2', '.', '1', '6', '8', '.', '8', '.', '1', '1', '1'})});
  assert(!certDerMatchesIpv4San(dnsOnlyCert.data(), dnsOnlyCert.size(), targetIp));

  // No SAN extension at all
  const auto noSanCert = buildSyntheticCert({}, false);
  assert(!certDerMatchesIpv4San(noSanCert.data(), noSanCert.size(), targetIp));

  // Truncated/corrupt DER must fail safely
  assert(!certDerMatchesIpv4San(ipSanCert.data(), ipSanCert.size() - 5, targetIp));
  assert(!certDerMatchesIpv4San(nullptr, 0, targetIp));

  // 3. applyIpv4SanVerification flag preservation rules
  constexpr uint32_t NotTrusted = 0x08u;
  constexpr uint32_t Future = 0x200u;
  constexpr uint32_t Expired = 0x01u;
  bool matched = false;

  // Leaf with CN_MISMATCH only + matching IPv4 SAN -> clears CN_MISMATCH -> 0
  assert(applyIpv4SanVerification(0, BadCertCnMismatch, ipSanCert.data(), ipSanCert.size(), true, targetIp, matched) == 0u);
  assert(matched);

  // Leaf with CN_MISMATCH + NOT_TRUSTED -> preserves NOT_TRUSTED (never bypasses CA trust!)
  assert(applyIpv4SanVerification(0, BadCertCnMismatch | NotTrusted, ipSanCert.data(), ipSanCert.size(), true, targetIp, matched) == NotTrusted);
  assert(matched);

  // Leaf with CN_MISMATCH + FUTURE/EXPIRED -> preserves validity flags!
  assert(applyIpv4SanVerification(0, BadCertCnMismatch | Future, ipSanCert.data(), ipSanCert.size(), true, targetIp, matched) == Future);
  assert(applyIpv4SanVerification(0, BadCertCnMismatch | Expired, ipSanCert.data(), ipSanCert.size(), true, targetIp, matched) == Expired);

  // Leaf with mismatched IP -> preserves CN_MISMATCH
  assert(applyIpv4SanVerification(0, BadCertCnMismatch, ipSanCert.data(), ipSanCert.size(), true, otherIp, matched) == BadCertCnMismatch);
  assert(!matched);

  // Non-IPv4 expected host -> preserves CN_MISMATCH
  assert(applyIpv4SanVerification(0, BadCertCnMismatch, ipSanCert.data(), ipSanCert.size(), false, targetIp, matched) == BadCertCnMismatch);
  assert(!matched);

  // CA cert (depth > 0) -> never clears flags
  assert(applyIpv4SanVerification(1, BadCertCnMismatch, ipSanCert.data(), ipSanCert.size(), true, targetIp, matched) == BadCertCnMismatch);
  assert(!matched);

  // 4. Optional real OpenSSL DER certificate check passed on command line: <cert.der> <expected_ipv4> <wrong_ipv4>
  if (argc == 4) {
    std::ifstream in(argv[1], std::ios::binary);
    assert(in.good());
    std::vector<uint8_t> der((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    uint8_t goodIp[4]{}, badIp[4]{};
    assert(parseIpv4(argv[2], goodIp));
    assert(parseIpv4(argv[3], badIp));
    assert(certDerMatchesIpv4San(der.data(), der.size(), goodIp));
    assert(!certDerMatchesIpv4San(der.data(), der.size(), badIp));
    std::cout << "PASS real DER certificate IPv4 SAN check (" << argv[2] << ")\n";
  }

  std::cout << "PASS TlsVerify IPv4 SAN DER parsing and mbedTLS flag preservation\n";
  return 0;
}
