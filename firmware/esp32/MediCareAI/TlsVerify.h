#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>

// RFC 5280 IPv4 Subject Alternative Name (SAN) verification helper for
// ESP32 Arduino Core 2.0.17 (Mbed TLS 2.28.7), whose built-in
// mbedtls_x509_crt_verify() only matches dNSName SAN entries and sets
// MBEDTLS_X509_BADCERT_CN_MISMATCH (0x04) on IP-only SAN certificates.
namespace TlsVerify {

constexpr uint32_t BadCertCnMismatch = 0x04u;

struct Tlv {
  uint8_t tag;
  const uint8_t* val;
  size_t len;
  const uint8_t* next;
};

// Strictly parses canonical dotted-quad IPv4 (no whitespace, signs, or leading zeros).
inline bool parseIpv4(const char* text, uint8_t out[4]) {
  if (!text || !text[0]) return false;
  const char* p = text;
  for (int part = 0; part < 4; ++part) {
    if (*p < '0' || *p > '9') return false;
    if (*p == '0' && p[1] >= '0' && p[1] <= '9') return false; // reject leading zeros
    uint32_t value = 0;
    int digits = 0;
    while (*p >= '0' && *p <= '9') {
      value = value * 10u + static_cast<uint32_t>(*p - '0');
      if (value > 255u || ++digits > 3) return false;
      ++p;
    }
    out[part] = static_cast<uint8_t>(value);
    if (part < 3) {
      if (*p != '.') return false;
      ++p;
    }
  }
  return *p == '\0';
}

inline bool readTlv(const uint8_t* cur, const uint8_t* end, Tlv& out) {
  if (!cur || !end || cur + 2 > end) return false;
  out.tag = *cur++;
  const uint8_t firstLen = *cur++;
  size_t length = 0;
  if ((firstLen & 0x80u) == 0) {
    length = firstLen;
  } else {
    const uint8_t count = static_cast<uint8_t>(firstLen & 0x7Fu);
    if (count == 0 || count > 4 || cur + count > end) return false;
    if (*cur == 0) return false; // non-minimal DER length
    for (uint8_t i = 0; i < count; ++i) {
      length = (length << 8) | static_cast<size_t>(*cur++);
    }
    if (length < 128u) return false; // non-minimal DER length
  }
  if (length > static_cast<size_t>(end - cur)) return false;
  out.val = cur;
  out.len = length;
  out.next = cur + length;
  return true;
}

inline bool generalNamesHasIpv4(const uint8_t* der, size_t len, const uint8_t expectedIp[4]) {
  const uint8_t* const end = der + len;
  Tlv seq{};
  if (!readTlv(der, end, seq) || seq.tag != 0x30u || seq.next != end) return false;
  const uint8_t* cur = seq.val;
  const uint8_t* const seqEnd = seq.val + seq.len;
  while (cur < seqEnd) {
    Tlv name{};
    if (!readTlv(cur, seqEnd, name)) return false;
    // RFC 5280 GeneralName: iPAddress [7] IMPLICIT OCTET STRING -> tag 0x87, 4 bytes for IPv4.
    if (name.tag == 0x87u && name.len == 4u && memcmp(name.val, expectedIp, 4u) == 0) {
      return true;
    }
    cur = name.next;
  }
  return false;
}

inline bool extensionsHasIpv4San(const uint8_t* der, size_t len, const uint8_t expectedIp[4]) {
  static constexpr uint8_t SanOid[3] = {0x55u, 0x1Du, 0x11u}; // 2.5.29.17 id-ce-subjectAltName
  const uint8_t* const end = der + len;
  Tlv extsSeq{};
  if (!readTlv(der, end, extsSeq) || extsSeq.tag != 0x30u || extsSeq.next != end) return false;
  const uint8_t* cur = extsSeq.val;
  const uint8_t* const extsEnd = extsSeq.val + extsSeq.len;
  while (cur < extsEnd) {
    Tlv ext{};
    if (!readTlv(cur, extsEnd, ext) || ext.tag != 0x30u) return false;
    const uint8_t* eCur = ext.val;
    const uint8_t* const eEnd = ext.val + ext.len;
    Tlv oid{};
    if (!readTlv(eCur, eEnd, oid) || oid.tag != 0x06u) return false;
    eCur = oid.next;
    if (eCur < eEnd && *eCur == 0x01u) { // optional critical BOOLEAN
      Tlv crit{};
      if (!readTlv(eCur, eEnd, crit)) return false;
      eCur = crit.next;
    }
    Tlv extVal{};
    if (!readTlv(eCur, eEnd, extVal) || extVal.tag != 0x04u || extVal.next != eEnd) return false;
    if (oid.len == sizeof(SanOid) && memcmp(oid.val, SanOid, sizeof(SanOid)) == 0) {
      if (generalNamesHasIpv4(extVal.val, extVal.len, expectedIp)) return true;
    }
    cur = ext.next;
  }
  return false;
}

// Verifies RFC 5280 Subject Alternative Name iPAddress directly from the signed DER X.509 certificate.
inline bool certDerMatchesIpv4San(const uint8_t* certDer, size_t certLen, const uint8_t expectedIp[4]) {
  if (!certDer || certLen == 0) return false;
  const uint8_t* const end = certDer + certLen;
  Tlv certSeq{};
  if (!readTlv(certDer, end, certSeq) || certSeq.tag != 0x30u || certSeq.next != end) return false;

  const uint8_t* const certEnd = certSeq.val + certSeq.len;
  Tlv tbs{};
  if (!readTlv(certSeq.val, certEnd, tbs) || tbs.tag != 0x30u) return false;

  const uint8_t* cur = tbs.val;
  const uint8_t* const tbsEnd = tbs.val + tbs.len;
  Tlv field{};

  // Optional [0] EXPLICIT version
  if (cur < tbsEnd && *cur == 0xA0u) {
    if (!readTlv(cur, tbsEnd, field)) return false;
    cur = field.next;
  }
  // serialNumber (INTEGER), signature (SEQUENCE), issuer (SEQUENCE),
  // validity (SEQUENCE), subject (SEQUENCE), subjectPublicKeyInfo (SEQUENCE)
  static constexpr uint8_t RequiredTags[6] = {0x02u, 0x30u, 0x30u, 0x30u, 0x30u, 0x30u};
  for (size_t i = 0; i < sizeof(RequiredTags); ++i) {
    if (!readTlv(cur, tbsEnd, field) || field.tag != RequiredTags[i]) return false;
    cur = field.next;
  }
  // Optional [1] issuerUniqueID, [2] subjectUniqueID
  if (cur < tbsEnd && *cur == 0x81u) {
    if (!readTlv(cur, tbsEnd, field)) return false;
    cur = field.next;
  }
  if (cur < tbsEnd && *cur == 0x82u) {
    if (!readTlv(cur, tbsEnd, field)) return false;
    cur = field.next;
  }
  // Optional [3] EXPLICIT Extensions
  if (cur < tbsEnd && *cur == 0xA3u) {
    if (!readTlv(cur, tbsEnd, field) || field.next != tbsEnd) return false;
    return extensionsHasIpv4San(field.val, field.len, expectedIp);
  }
  return false;
}

// Clears ONLY MBEDTLS_X509_BADCERT_CN_MISMATCH on the leaf certificate (depth == 0)
// when expectedHost is an IPv4 literal and the signed leaf DER certificate contains
// an exact matching RFC 5280 iPAddress SAN. All other verification flags (chain trust,
// expiration, future validity, key usage, algorithm profile) are preserved untouched.
inline uint32_t applyIpv4SanVerification(
    int depth,
    uint32_t flags,
    const uint8_t* certDer,
    size_t certLen,
    bool hasExpectedIpv4,
    const uint8_t expectedIp[4],
    bool& ipSanMatched) {
  ipSanMatched = false;
  if (depth != 0 || !hasExpectedIpv4 || (flags & BadCertCnMismatch) == 0) {
    return flags;
  }
  if (certDerMatchesIpv4San(certDer, certLen, expectedIp)) {
    ipSanMatched = true;
    return flags & ~BadCertCnMismatch;
  }
  return flags;
}

} // namespace TlsVerify
