#include "../MediCareAI/Mqtt5Packet.h"
#include <cassert>
#include <iostream>

int main() {
  using namespace Mqtt5;
  uint8_t bytes[4]{};
  assert(encodeLength(127, bytes) == 1 && bytes[0] == 127);
  assert(encodeLength(128, bytes) == 2 && bytes[0] == 128 && bytes[1] == 1);
  assert(!encodeLength(268435456u, bytes));
  Body connect;
  assert(connectBody(connect, "dev", "key"));
  const uint8_t expected[] = {0,4,'M','Q','T','T',5,0xC2,0,20,0,
                             0,3,'d','e','v',0,3,'d','e','v',0,3,'k','e','y'};
  assert(connect.size == sizeof(expected) && !memcmp(connect.bytes, expected, sizeof(expected)));
  Body publish;
  assert(publishBody(publish, "x", "{}"));
  const uint8_t publication[] = {0,1,'x',0,1,0,'{','}'};
  assert(publish.size == sizeof(publication) && !memcmp(publish.bytes, publication, sizeof(publication)));
  Body response;
  uint8_t reason = 255;
  const uint8_t success[] = {0,1};
  response.append(success, sizeof(success));
  assert(puback(response, reason) && reason == 0);
  response.byte(0x83);
  assert(puback(response, reason) && reason == 0x83);
  response.byte(0);
  assert(puback(response, reason) && reason == 0x83);
  response.bytes[0] = 1;
  assert(!puback(response, reason));
  Body conn;
  const uint8_t connReply[] = {0,0,0};
  conn.append(connReply, sizeof(connReply));
  assert(connack(conn, reason) && reason == 0);
  conn.bytes[2] = 1;
  assert(!connack(conn, reason));
  Body oversized;
  char large[MaxBody+1]{};
  assert(!oversized.append(large, sizeof(large)));
  std::cout << "PASS MQTT5 packet encoding and ACK validation\n";
}
