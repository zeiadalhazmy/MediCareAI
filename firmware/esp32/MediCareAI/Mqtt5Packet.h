#pragma once
#include <stddef.h>
#include <stdint.h>
#include <string.h>

// Bounded codec for the demo's sequential MQTT 5 QoS-1 transactions.
// No subscriptions, persistent broker sessions, retain, or custom TLS implementation.
namespace Mqtt5 {
constexpr size_t MaxBody = 1024;
struct Body {
  uint8_t bytes[MaxBody] = {};
  size_t size = 0;
  bool append(const void* data, size_t count) {
    if (count > MaxBody - size) return false;
    memcpy(bytes + size, data, count);
    size += count;
    return true;
  }
  bool byte(uint8_t v) { return append(&v, 1); }
  bool u16(uint16_t v) {
    return byte(static_cast<uint8_t>(v >> 8)) && byte(static_cast<uint8_t>(v));
  }
  bool field(const char* v) {
    const size_t n = strlen(v);
    return n <= 65535 && u16(static_cast<uint16_t>(n)) && append(v, n);
  }
};

inline size_t encodeLength(size_t n, uint8_t out[4]) {
  if (n > 268435455u) return 0;
  size_t used = 0;
  do {
    uint8_t digit = n % 128;
    n /= 128;
    out[used++] = digit | (n ? 0x80 : 0);
  } while (n);
  return used;
}

inline bool connectBody(Body& b, const char* id, const char* key) {
  // Protocol level 5, username, password, clean start, keepalive 20s,
  // no CONNECT properties; username and client identifier are identical.
  return b.field("MQTT") && b.byte(5) && b.byte(0xC2) &&
         b.u16(20) && b.byte(0) && b.field(id) && b.field(id) && b.field(key);
}

inline bool publishBody(Body& b, const char* topic, const char* json) {
  // Packet identifier 1; reuse only after PUBACK or a fresh clean connection.
  return b.field(topic) && b.u16(1) && b.byte(0) && b.append(json, strlen(json));
}

inline bool propertiesValid(const uint8_t* p, size_t n) {
  size_t value = 0, multiplier = 1;
  for (size_t i = 0; i < n && i < 4; ++i) {
    value += (p[i] & 0x7F) * multiplier;
    if (!(p[i] & 0x80)) return value == n - i - 1;
    multiplier *= 128;
  }
  return false;
}

inline bool connack(const Body& b, uint8_t& reason) {
  if (b.size < 3 || b.bytes[0] != 0 || !propertiesValid(b.bytes + 2, b.size - 2))
    return false;
  reason = b.bytes[1];
  return true;
}

inline bool puback(const Body& b, uint8_t& reason) {
  if (b.size < 2 || b.bytes[0] != 0 || b.bytes[1] != 1) return false;
  if (b.size >= 4 && !propertiesValid(b.bytes + 3, b.size - 3)) return false;
  reason = b.size == 2 ? 0 : b.bytes[2];
  return true;
}
}
