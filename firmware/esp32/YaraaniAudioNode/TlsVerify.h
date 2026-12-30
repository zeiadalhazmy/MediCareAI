#pragma once
// Copy of verified TLS IPv4 SAN helper (identical to MediCareAI/TlsVerify.h)
// so YaraaniAudioNode.ino compiles standalone in Arduino IDE with zero relative-path issues.
#include <stddef.h>
#include <stdint.h>
#include <string.h>

namespace TlsVerify {

constexpr uint32_t BadCertCnMismatch = 0x04u;

inline bool parseIpv4(const char* host, uint8_t out[4]) {
  if (!host || !*host || !out) return false;
  uint32_t parts[4] = {0, 0, 0, 0};
  int part = 0;
  int digits = 0;
  for (const char* p = host; *p; ++p) {
    const char c = *p;
    if (c >= '0' && c <= '9') {
      if (digits > 0 && parts[part] == 0) return false;
      parts[part] = parts[part] * 10u + static_cast<uint32_t>(c - '0');
      if (parts[part] > 255u) return false;
      ++digits;
    } else if (c == '.') {
      if (digits == 0 || part >= 3) return false;
      ++part;
      digits = 0;
    } else {
      return false;
    }
  }
  if (part != 3 || digits == 0) return false;
  for (int i = 0; i < 4; ++i) out[i] = static_cast<uint8_t>(parts[i]);
  return true;
}

struct DerElem {
  uint8_t tag = 0;
  const uint8_t* content = nullptr;
  size_t len = 0;
  size_t totalLen = 0;
};

inline bool readDerElem(const uint8_t* buf, size_t bufLen, size_t offset, DerElem& out) {
  if (!buf || offset >= bufLen) return false;
  const uint8_t tag = buf[offset];
  size_t pos = offset + 1;
  if (pos >= bufLen) return false;
  const uint8_t lenByte = buf[pos++];
  size_t len = 0;
  if ((lenByte & 0x80u) == 0) {
    len = lenByte;
  } else {
    const uint8_t count = lenByte & 0x7Fu;
    if (count == 0 || count > 4 || pos + count > bufLen) return false;
    for (uint8_t i = 0; i < count; ++i) {
      len = (len << 8) | buf[pos++];
    }
  }
  if (pos + len > bufLen) return false;
  out.tag = tag;
  out.content = buf + pos;
  out.len = len;
  out.totalLen = (pos - offset) + len;
  return true;
}

inline bool certHasIpv4San(const uint8_t* certDer, size_t certLen, const uint8_t expectedIp[4]) {
  if (!certDer || certLen == 0 || !expectedIp) return false;

  DerElem cert{};
  if (!readDerElem(certDer, certLen, 0, cert) || cert.tag != 0x30) return false;

  DerElem tbs{};
  if (!readDerElem(cert.content, cert.len, 0, tbs) || tbs.tag != 0x30) return false;

  size_t pos = 0;
  while (pos < tbs.len) {
    DerElem field{};
    if (!readDerElem(tbs.content, tbs.len, pos, field)) return false;
    pos += field.totalLen;

    if (field.tag != 0xA3) continue;

    DerElem extSeq{};
    if (!readDerElem(field.content, field.len, 0, extSeq) || extSeq.tag != 0x30) return false;

    size_t epos = 0;
    while (epos < extSeq.len) {
      DerElem ext{};
      if (!readDerElem(extSeq.content, extSeq.len, epos, ext) || ext.tag != 0x30) return false;
      epos += ext.totalLen;

      DerElem oid{};
      if (!readDerElem(ext.content, ext.len, 0, oid) || oid.tag != 0x06) continue;
      if (oid.len != 3 || oid.content[0] != 0x55 || oid.content[1] != 0x1D || oid.content[2] != 0x11) {
        continue;
      }

      size_t ipos = oid.totalLen;
      DerElem next{};
      if (!readDerElem(ext.content, ext.len, ipos, next)) return false;
      if (next.tag == 0x01) {
        ipos += next.totalLen;
        if (!readDerElem(ext.content, ext.len, ipos, next)) return false;
      }
      if (next.tag != 0x04) return false;

      DerElem gnSeq{};
      if (!readDerElem(next.content, next.len, 0, gnSeq) || gnSeq.tag != 0x30) return false;

      size_t gpos = 0;
      while (gpos < gnSeq.len) {
        DerElem gn{};
        if (!readDerElem(gnSeq.content, gnSeq.len, gpos, gn)) return false;
        gpos += gn.totalLen;
        if (gn.tag == 0x87 && gn.len == 4 && memcmp(gn.content, expectedIp, 4) == 0) {
          return true;
        }
      }
      return false;
    }
    return false;
  }
  return false;
}

inline uint32_t applyIpv4SanVerification(
    int depth,
    uint32_t flags,
    const uint8_t* certDer,
    size_t certLen,
    bool hasExpectedIp,
    const uint8_t expectedIp[4],
    bool& outIpSanMatched) {
  if (depth != 0 || !hasExpectedIp) return flags;
  outIpSanMatched = certHasIpv4San(certDer, certLen, expectedIp);
  if (outIpSanMatched) {
    return flags & ~BadCertCnMismatch;
  }
  return flags | BadCertCnMismatch;
}

}  // namespace TlsVerify
