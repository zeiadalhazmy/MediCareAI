#include <assert.h>
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include "../MediCareAI/BleScaleProtocol.h"

namespace {

bool approx(float a, float b, float eps = 0.015f) {
  return fabsf(a - b) <= eps;
}

void buildIfFrame(uint8_t out[14],
                  uint16_t kgCenti,
                  uint16_t lbTenth,
                  uint8_t displayUnitByte,
                  uint8_t stateByte) {
  out[0] = 0x10;
  out[1] = 0x00;
  out[2] = 0x00;
  out[3] = 0xC5;
  out[4] = 0x0E;
  out[5] = 0x03;
  out[6] = 0x80;
  out[7] = static_cast<uint8_t>((kgCenti >> 8) & 0xFFu);
  out[8] = static_cast<uint8_t>(kgCenti & 0xFFu);
  out[9] = static_cast<uint8_t>((lbTenth >> 8) & 0xFFu);
  out[10] = static_cast<uint8_t>(lbTenth & 0xFFu);
  out[11] = displayUnitByte;
  out[12] = stateByte;
  out[13] = BleScale::computeIfChecksum(out);
}

void testAllFiveConfirmedPhysicalCyclesAndBothDisplayModes() {
  // Physically verified raw Frame 1: LCD 40.0 LB, Decoded 18.15 kg, byte11=0x12, stable (0xAA), checksum 0xFC
  const uint8_t frame1[14] = {
      0x10, 0x00, 0x00, 0xC5, 0x0E, 0x03, 0x80,
      0x07, 0x17, 0x01, 0x90, 0x12, 0xAA, 0xFC
  };
  const auto d1 = BleScale::decodeIfVendorWeightFrame(frame1, sizeof(frame1));
  assert(d1.valid);
  assert(!d1.isZeroUnload);
  assert(d1.protocol == BleScale::ProtocolKind::VerifiedIfFff0);
  assert(d1.hasWeight);
  assert(approx(d1.weightKg, 18.15f, 0.001f));
  assert(d1.isStable);
  assert(d1.rawDisplayUnitByte == 0x12);
  assert(!d1.bodyComp.hasAny());

  // Physically verified raw Frame 2: LCD 131.1 LB, Decoded 59.45 kg, byte11=0x12, stable (0xAA), checksum 0xC1
  const uint8_t frame2[14] = {
      0x10, 0x00, 0x00, 0xC5, 0x0E, 0x03, 0x80,
      0x17, 0x39, 0x05, 0x1F, 0x12, 0xAA, 0xC1
  };
  const auto d2 = BleScale::decodeIfVendorWeightFrame(frame2, sizeof(frame2));
  assert(d2.valid);
  assert(approx(d2.weightKg, 59.45f, 0.001f));
  assert(d2.isStable);

  // All 5 physically verified stable measurement cycles across BOTH display modes (0x11 and 0x12)
  struct Cycle { uint16_t kgCenti; uint16_t lbTenth; float expectedKg; };
  const Cycle cycles[5] = {
      {1815, 400, 18.15f},
      {1120, 247, 11.20f},
      {1415, 312, 14.15f},
      {5945, 1311, 59.45f},
      {535, 118, 5.35f},
  };
  const uint8_t modes[2] = {0x11, 0x12};
  for (size_t i = 0; i < 5; ++i) {
    for (size_t m = 0; m < 2; ++m) {
      uint8_t buf[14];
      buildIfFrame(buf, cycles[i].kgCenti, cycles[i].lbTenth, modes[m], 0xAA);
      const auto decoded = BleScale::decodeIfVendorWeightFrame(buf, sizeof(buf));
      assert(decoded.valid);
      assert(decoded.isStable);
      assert(decoded.rawDisplayUnitByte == modes[m]);
      assert(approx(decoded.weightKg, cycles[i].expectedKg, 0.001f));
      assert(!decoded.bodyComp.hasAny());
    }
  }
}

void testZeroWeightLiveUnstableChecksumAndReassembled0x82() {
  // Zero-weight frames (244 observed physically): valid=false (NEVER accepted as weight),
  // isZeroUnload=true (signals scale unload cleanly for fresh-cycle verification).
  uint8_t zeroLive[14];
  buildIfFrame(zeroLive, 0, 0, 0x12, 0xA0);
  const auto dzLive = BleScale::decodeIfVendorWeightFrame(zeroLive, sizeof(zeroLive));
  assert(!dzLive.valid && !dzLive.hasWeight && dzLive.isZeroUnload);

  uint8_t zeroStable[14];
  buildIfFrame(zeroStable, 0, 0, 0x11, 0xAA);
  const auto dzStable = BleScale::decodeIfVendorWeightFrame(zeroStable, sizeof(zeroStable));
  assert(!dzStable.valid && !dzStable.hasWeight && dzStable.isZeroUnload);

  // Invalid checksum, unknown status, fragmented 0x82 (20+11), reassembled 31-byte 0x82, unit mismatch
  uint8_t badChecksum[14] = {
      0x10, 0x00, 0x00, 0xC5, 0x0E, 0x03, 0x80,
      0x17, 0x39, 0x05, 0x1F, 0x12, 0xAA, 0xC2
  };
  assert(!BleScale::decodeIfVendorWeightFrame(badChecksum, sizeof(badChecksum)).valid);

  uint8_t badStatus[14];
  buildIfFrame(badStatus, 5945, 1311, 0x12, 0x55);
  assert(!BleScale::decodeIfVendorWeightFrame(badStatus, sizeof(badStatus)).valid);

  const uint8_t frag20[20] = {
      0x10, 0x00, 0x00, 0xC5, 0x1F, 0x03, 0x82,
      0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07,
      0x08, 0x09, 0x0A, 0x0B, 0x0C, 0x0D
  };
  const uint8_t frag11[11] = {0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1A, 0x1B};
  uint8_t reassembled31[31]{};
  memcpy(reassembled31, frag20, 20);
  memcpy(reassembled31 + 20, frag11, 11);
  assert(!BleScale::decodeIfVendorWeightFrame(frag20, sizeof(frag20)).valid);
  assert(!BleScale::decodeIfVendorWeightFrame(frag11, sizeof(frag11)).valid);
  assert(!BleScale::decodeIfVendorWeightFrame(reassembled31, sizeof(reassembled31)).valid);

  uint8_t mismatchUnit[14];
  buildIfFrame(mismatchUnit, 5945, 400, 0x12, 0xAA);
  assert(!BleScale::decodeIfVendorWeightFrame(mismatchUnit, sizeof(mismatchUnit)).valid);
}

void testStandardWeight2A9DAndBodyComp2A9C() {
  const uint8_t sigSi[7] = {0x08, 0xA4, 0x38, 0xED, 0x00, 0xD6, 0x06};
  const auto dSi = BleScale::decodeStandardWeight2A9D(sigSi, sizeof(sigSi));
  assert(dSi.valid && approx(dSi.weightKg, 72.50f, 0.005f));

  const uint8_t sigImp[3] = {0x01, 0x98, 0x3A};
  const auto dImp = BleScale::decodeStandardWeight2A9D(sigImp, sizeof(sigImp));
  assert(dImp.valid && approx(dImp.weightKg, 68.04f, 0.02f));

  const uint8_t sigBc[10] = {0x28, 0x04, 0xD6, 0x00, 0x26, 0x1A, 0x64, 0x19, 0xB0, 0x36};
  const auto dBc = BleScale::decodeStandardBodyComp2A9C(sigBc, sizeof(sigBc));
  assert(dBc.valid && dBc.hasWeight && approx(dBc.weightKg, 70.0f, 0.01f));
  assert(dBc.bodyComp.hasBodyFatPercent && approx(dBc.bodyComp.bodyFatPercent, 21.4f, 0.05f));
  assert(!dBc.bodyComp.hasBodyWaterMassKg);

  const uint8_t sigBcMulti[4] = {0x00, 0x10, 0xD6, 0x00};
  assert(!BleScale::decodeStandardBodyComp2A9C(sigBcMulti, sizeof(sigBcMulti)).valid);
}

// P27-B01-R01 Regression #1: Stale replay, pre-exam replay, reconnect replay, and duplicate suppression.
void testR01FreshCycleReconnectReplayAndDedup() {
  BleScale::MeasurementTracker tracker;
  uint8_t zeroBuf[14], liveBuf[14], stable59[14], stable18[14];
  buildIfFrame(zeroBuf, 0, 0, 0x12, 0xA0);
  buildIfFrame(liveBuf, 5910, 1303, 0x12, 0xA0);
  buildIfFrame(stable59, 5945, 1311, 0x12, 0xAA);
  buildIfFrame(stable18, 1815, 400, 0x12, 0xAA);

  const auto fZero = BleScale::decodeIfVendorWeightFrame(zeroBuf, 14);
  const auto fLive = BleScale::decodeIfVendorWeightFrame(liveBuf, 14);
  const auto fStable59 = BleScale::decodeIfVendorWeightFrame(stable59, 14);
  const auto fStable18 = BleScale::decodeIfVendorWeightFrame(stable18, 14);

  bool newlyStable = false;

  // 1. Pre-exam stable frame arriving while examActive=false must NOT become accepted
  tracker.onConnected(100);
  tracker.setExamContext(0, false, 100);
  assert(!tracker.observe(fStable59, 200, newlyStable));
  assert(!newlyStable && !tracker.state().hasStableWeight);

  // 2. Exam 1 starts at t=1000ms: immediate cached 0xAA replay of 59.45 kg at t=1300ms MUST be rejected!
  tracker.setExamContext(1, true, 1000);
  assert(!tracker.observe(fStable59, 1300, newlyStable));
  assert(!newlyStable && !tracker.state().hasStableWeight);
  // Even after 3 seconds, an identical cached 59.45 kg replay WITHOUT unload/live ramp MUST be rejected!
  assert(!tracker.observe(fStable59, 4500, newlyStable));
  assert(!newlyStable && !tracker.state().hasStableWeight);

  // 3. Reconnect mid-exam at t=5000ms: cached 0xAA replay right after reconnect MUST be rejected!
  tracker.onDisconnected();
  tracker.onConnected(5000);
  assert(!tracker.observe(fStable18, 5300, newlyStable));
  assert(!newlyStable && !tracker.state().hasStableWeight);

  // 4. Genuine new measurement cycle in Exam 1: live 0xA0 ramp -> stable 0xAA (59.45 kg) accepted immediately!
  assert(!tracker.observe(fLive, 5600, newlyStable));
  assert(!newlyStable && tracker.isFreshLive(5800, 1, 5000) && !tracker.state().hasStableWeight);
  assert(tracker.observe(fStable59, 6000, newlyStable));
  assert(newlyStable && tracker.state().hasStableWeight);
  assert(approx(tracker.state().stableWeightKg, 59.45f, 0.001f));
  assert(tracker.state().stableEmitSequence == 1);
  assert(tracker.state().stableCycleId == 1);

  // 5. 7 repeated 0xAA notifications in the same exam burst MUST be suppressed (emitSequence stays 1)
  for (int i = 0; i < 7; ++i) {
    assert(!tracker.observe(fStable59, 6100 + static_cast<uint32_t>(i * 100), newlyStable));
    assert(!newlyStable);
  }
  assert(tracker.state().stableEmitSequence == 1);

  // 6. Scale disconnects & reconnects in same exam and replays 59.45 kg -> STILL suppressed!
  tracker.onDisconnected();
  tracker.onConnected(7000);
  assert(!tracker.observe(fStable59, 7200, newlyStable));
  assert(tracker.state().stableEmitSequence == 1);

  // 7. New exam generation 2 starts: clears Exam 1 reading; immediate replay of 59.45 kg blocked;
  //    unload (0.00 kg) + live ramp + 18.15 kg accepted cleanly!
  tracker.setExamContext(2, true, 8000);
  assert(!tracker.isFreshStable(8100, 2, 5000));
  assert(!tracker.observe(fStable59, 8200, newlyStable));
  assert(!tracker.observe(fZero, 8300, newlyStable));  // unload clears cached prior fingerprint
  assert(tracker.observe(fStable18, 8600, newlyStable));
  assert(newlyStable && approx(tracker.state().stableWeightKg, 18.15f, 0.001f));
  assert(tracker.state().stableCycleId == 2);
  assert(tracker.isFreshStable(10000, 2, 5000));
  assert(!tracker.isFreshStable(15000, 2, 5000));  // stale after 5s
}

// P27-B01-R01/R02 Regression #2: Never mix weight and body composition across cycles or epochs,
// never emit unprovable standalone body composition, and never re-emit duplicate body composition.
void testR01NoCrossCycleBodyCompositionLeakage() {
  BleScale::MeasurementTracker tracker;
  tracker.onConnected(100);
  tracker.setExamContext(1, true, 100);

  // Cycle 1: standard 0x181B with embedded weight 70.0 kg + body fat 21.4% + valid SIG timestamp (2026-12-28 10:00:01)
  // Flags: bit0=0 (SI), bit1=1 (timestamp), bit3=1 (muscle%), bit5=1 (BMR), bit10=1 (weight) -> 0x042A
  // Wait: simpler verified layout: flags = 0x0402 (SI + timestamp + embedded weight)
  //   bodyFat = 214 (21.4%), timestamp = 2026-12-28 10:00:01 (EA 07 0C 1C 0A 00 01), weight = 14000 (70.00 kg -> B0 36)
  const uint8_t sigBcWithWeight[13] = {
      0x02, 0x04,
      0xD6, 0x00,
      0xEA, 0x07, 0x0C, 0x1C, 0x0A, 0x00, 0x01,
      0xB0, 0x36
  };
  const auto fBc1 = BleScale::decodeStandardBodyComp2A9C(sigBcWithWeight, sizeof(sigBcWithWeight));
  assert(fBc1.valid && fBc1.hasWeight && fBc1.sigTimestamp.valid);
  bool newlyStable = false;
  assert(tracker.observe(fBc1, 2500, newlyStable));
  assert(newlyStable && tracker.state().hasVerifiedBodyComp);
  assert(approx(tracker.state().stableWeightKg, 70.0f, 0.01f));
  assert(approx(tracker.state().bodyComp.bodyFatPercent, 21.4f, 0.05f));

  // Cycle 2: new stable weight 72.50 kg from 0x2A9D WITHOUT body composition MUST clear Cycle 1's body fat!
  const uint8_t sigW2[3] = {0x00, 0xA4, 0x38}; // 72.50 kg, no timestamp
  const auto fW2 = BleScale::decodeStandardWeight2A9D(sigW2, sizeof(sigW2));
  assert(tracker.observe(fW2, 5000, newlyStable));
  assert(newlyStable && approx(tracker.state().stableWeightKg, 72.50f, 0.01f));
  assert(!tracker.state().hasVerifiedBodyComp && !tracker.state().bodyComp.hasAny());

  // Standalone 0x2A9C WITHOUT provable timestamp linkage MUST be rejected (leave bodyComp unavailable!),
  // even when arriving within 4000 ms of 0x2A9D on the same connection!
  const uint8_t sigBcOnlyNoTs[4] = {0x00, 0x00, 0xE6, 0x00}; // bodyFat=23.0%, no weight, no timestamp
  const auto fBcOnlyNoTs = BleScale::decodeStandardBodyComp2A9C(sigBcOnlyNoTs, sizeof(sigBcOnlyNoTs));
  assert(fBcOnlyNoTs.valid && !fBcOnlyNoTs.hasWeight && !fBcOnlyNoTs.sigTimestamp.valid);
  assert(!tracker.observe(fBcOnlyNoTs, 5500, newlyStable));
  assert(!tracker.state().hasVerifiedBodyComp);

  // Cycle 3: 0x2A9D weight WITH SIG timestamp 2026-12-28 10:01:05 + standalone 0x2A9C WITH IDENTICAL timestamp
  // on the SAME connectionEpoch within 4000 ms -> provably linked -> attaches ONCE!
  // 0x2A9D flags=0x02 (SI + timestamp), weight=14992 (74.96 kg -> 90 3A), ts=2026-12-28 10:01:05
  const uint8_t sigW3Ts[10] = {
      0x02, 0x90, 0x3A,
      0xEA, 0x07, 0x0C, 0x1C, 0x0A, 0x01, 0x05
  };
  const uint8_t sigBc3Ts[11] = {
      0x02, 0x00,
      0xE6, 0x00,
      0xEA, 0x07, 0x0C, 0x1C, 0x0A, 0x01, 0x05
  };
  const auto fW3 = BleScale::decodeStandardWeight2A9D(sigW3Ts, sizeof(sigW3Ts));
  const auto fBc3 = BleScale::decodeStandardBodyComp2A9C(sigBc3Ts, sizeof(sigBc3Ts));
  assert(fW3.valid && fW3.sigTimestamp.valid && fBc3.valid && fBc3.sigTimestamp.valid);
  assert(tracker.observe(fW3, 12000, newlyStable));
  assert(!tracker.state().hasVerifiedBodyComp);
  const uint32_t seqBeforeBc = tracker.state().stableEmitSequence;
  assert(tracker.observe(fBc3, 13200, newlyStable));
  assert(newlyStable && tracker.state().hasVerifiedBodyComp);
  assert(tracker.state().stableEmitSequence == seqBeforeBc + 1);
  assert(approx(tracker.state().bodyComp.bodyFatPercent, 23.0f, 0.05f));

  // Unverified IF 0xFFF0 cycle MUST clear bodyComp and reject any stray 0x2A9C attachment
  uint8_t liveBuf[14], stable59[14];
  buildIfFrame(liveBuf, 5910, 1303, 0x12, 0xA0);
  buildIfFrame(stable59, 5945, 1311, 0x12, 0xAA);
  tracker.observe(BleScale::decodeIfVendorWeightFrame(liveBuf, 14), 15000, newlyStable);
  assert(tracker.observe(BleScale::decodeIfVendorWeightFrame(stable59, 14), 15500, newlyStable));
  assert(!tracker.state().hasVerifiedBodyComp && !tracker.state().bodyComp.hasAny());
  assert(!tracker.observe(fBc3, 15800, newlyStable));
  assert(!tracker.state().hasVerifiedBodyComp);
}

// P27-B01-R02 Regression #1: NEVER accept an IF 0xAA stable frame without proof of a new
// measurement cycle, even long after StaleReplayGuardMs has elapsed! Passage of time is NOT freshness.
void testR02IfNeverAcceptsElapsedTimeWithoutFreshCycleProof() {
  BleScale::MeasurementTracker tracker;
  uint8_t zeroBuf[14], liveBuf[14], stable18[14], stable59[14];
  buildIfFrame(zeroBuf, 0, 0, 0x12, 0xA0);
  buildIfFrame(liveBuf, 1805, 398, 0x12, 0xA0);
  buildIfFrame(stable18, 1815, 400, 0x12, 0xAA);
  buildIfFrame(stable59, 5945, 1311, 0x12, 0xAA);

  const auto fZero = BleScale::decodeIfVendorWeightFrame(zeroBuf, 14);
  const auto fLive = BleScale::decodeIfVendorWeightFrame(liveBuf, 14);
  const auto fStable18 = BleScale::decodeIfVendorWeightFrame(stable18, 14);
  const auto fStable59 = BleScale::decodeIfVendorWeightFrame(stable59, 14);

  bool newlyStable = false;

  // Connect at t=100, start Exam 1 at t=100. Wait 15,000 ms (7.5x StaleReplayGuardMs!).
  // A brand-new IF 0xAA (18.15 kg) arrives with NO prior 0xA0 live ramp or 0.00 kg unload -> MUST BE REJECTED!
  tracker.onConnected(100);
  tracker.setExamContext(1, true, 100);
  assert(!tracker.observe(fStable18, 15100, newlyStable));
  assert(!newlyStable && !tracker.state().hasStableWeight);

  // Even 60 seconds later, another IF 0xAA (59.45 kg) with NO live/unload proof -> STILL REJECTED!
  assert(!tracker.observe(fStable59, 60000, newlyStable));
  assert(!newlyStable && !tracker.state().hasStableWeight);

  // Reconnect at t=61000, wait 10s, send IF 0xAA without fresh activity in the new connection -> REJECTED!
  tracker.onDisconnected();
  tracker.onConnected(61000);
  assert(!tracker.observe(fStable18, 71000, newlyStable));
  assert(!newlyStable && !tracker.state().hasStableWeight);

  // Now send a real live 0xA0 frame in Exam 1 on this connection -> then 0xAA (18.15 kg) IS ACCEPTED!
  assert(!tracker.observe(fLive, 72000, newlyStable));
  assert(tracker.observe(fStable18, 72500, newlyStable));
  assert(newlyStable && tracker.state().hasStableWeight);
  assert(approx(tracker.state().stableWeightKg, 18.15f, 0.001f));
  assert(tracker.state().stableEmitSequence == 1);

  // Another DIFFERENT IF 0xAA (59.45 kg) arriving 20s later WITHOUT fresh 0xA0 or 0.00 kg unload -> REJECTED!
  assert(!tracker.observe(fStable59, 92500, newlyStable));
  assert(approx(tracker.state().stableWeightKg, 18.15f, 0.001f));
  assert(tracker.state().stableEmitSequence == 1);

  // User steps off (0.00 kg unload) -> proves fresh cycle -> next 0xAA (59.45 kg) IS ACCEPTED!
  assert(!tracker.observe(fZero, 93000, newlyStable));
  assert(tracker.observe(fStable59, 93500, newlyStable));
  assert(newlyStable && approx(tracker.state().stableWeightKg, 59.45f, 0.001f));
  assert(tracker.state().stableEmitSequence == 2);

  // Standard SIG cached replay check: Exam 2 starts with cached SIG weight from Exam 1 (same timestamp):
  // even after 30s elapsed time, cached replay MUST be rejected!
  const uint8_t sigW1Ts[10] = {
      0x02, 0xA4, 0x38, // 72.50 kg
      0xEA, 0x07, 0x0C, 0x1C, 0x0B, 0x00, 0x00
  };
  const auto fSigW1 = BleScale::decodeStandardWeight2A9D(sigW1Ts, sizeof(sigW1Ts));
  tracker.setExamContext(2, true, 100000);
  assert(tracker.observe(fSigW1, 100500, newlyStable));
  assert(newlyStable && approx(tracker.state().stableWeightKg, 72.50f, 0.01f));

  // Exam 3 starts -> same cached 72.50 kg + same timestamp arrives 30s later -> REJECTED!
  tracker.setExamContext(3, true, 110000);
  assert(!tracker.observe(fSigW1, 140000, newlyStable));
  assert(!tracker.state().hasStableWeight);

  // New timestamp (11:05:00) for same weight 72.50 kg proves a fresh measurement -> ACCEPTED!
  const uint8_t sigW1NewTs[10] = {
      0x02, 0xA4, 0x38,
      0xEA, 0x07, 0x0C, 0x1C, 0x0B, 0x05, 0x00
  };
  const auto fSigW1New = BleScale::decodeStandardWeight2A9D(sigW1NewTs, sizeof(sigW1NewTs));
  assert(tracker.observe(fSigW1New, 141000, newlyStable));
  assert(newlyStable && approx(tracker.state().stableWeightKg, 72.50f, 0.01f));
}

// P27-B01-R02 Regression #2: Cross-epoch body composition rejection, duplicate body-comp suppression,
// timestamp-mismatch rejection, and leaving unproven body composition unavailable.
void testR02BodyCompCrossEpochDuplicateAndUnprovenLinkage() {
  BleScale::MeasurementTracker tracker;
  bool newlyStable = false;

  // 0x2A9D weight 74.96 kg with timestamp 2026-12-28 12:00:10
  const uint8_t sigW[10] = {
      0x02, 0x90, 0x3A,
      0xEA, 0x07, 0x0C, 0x1C, 0x0C, 0x00, 0x0A
  };
  // Standalone 0x2A9C body fat 22.5% (225 = 0x00E1) with SAME timestamp
  const uint8_t sigBcSameTs[11] = {
      0x02, 0x00, 0xE1, 0x00,
      0xEA, 0x07, 0x0C, 0x1C, 0x0C, 0x00, 0x0A
  };
  // 0x2A9C WITH embedded weight 74.96 kg + body fat 22.5% + SAME timestamp
  const uint8_t sigBcEmbedded[13] = {
      0x02, 0x04, 0xE1, 0x00,
      0xEA, 0x07, 0x0C, 0x1C, 0x0C, 0x00, 0x0A,
      0x90, 0x3A
  };
  const auto fW = BleScale::decodeStandardWeight2A9D(sigW, sizeof(sigW));
  const auto fBcSame = BleScale::decodeStandardBodyComp2A9C(sigBcSameTs, sizeof(sigBcSameTs));
  const auto fBcEmbedded = BleScale::decodeStandardBodyComp2A9C(sigBcEmbedded, sizeof(sigBcEmbedded));

  // Case A: Cross-epoch rejection (0x2A9D on epoch 1 -> disconnect/reconnect to epoch 2 -> 0x2A9C arrives within 1s)
  tracker.onConnected(1000);
  tracker.setExamContext(1, true, 1000);
  assert(tracker.observe(fW, 1200, newlyStable));
  assert(!tracker.state().hasVerifiedBodyComp);
  const uint32_t seqAfterW = tracker.state().stableEmitSequence;

  tracker.onDisconnected();
  tracker.onConnected(1500);
  // Standalone 0x2A9C on new connectionEpoch MUST be rejected!
  assert(!tracker.observe(fBcSame, 1800, newlyStable));
  assert(!newlyStable && !tracker.state().hasVerifiedBodyComp);
  assert(tracker.state().stableEmitSequence == seqAfterW);
  // Embedded-weight 0x2A9C for same weight on new connectionEpoch MUST ALSO be rejected!
  assert(!tracker.observe(fBcEmbedded, 1900, newlyStable));
  assert(!newlyStable && !tracker.state().hasVerifiedBodyComp);
  assert(tracker.state().stableEmitSequence == seqAfterW);

  // Case B: Exam 2 rejects cached replay of Exam 1's exact timestamp (12:00:10),
  //         accepts fresh timestamp (12:01:10), and rejects mismatched body-comp timestamp (12:01:09)!
  const uint8_t sigW2[10] = {
      0x02, 0x90, 0x3A,
      0xEA, 0x07, 0x0C, 0x1C, 0x0C, 0x01, 0x0A
  };
  const uint8_t sigBc2SameTs[11] = {
      0x02, 0x00, 0xE1, 0x00,
      0xEA, 0x07, 0x0C, 0x1C, 0x0C, 0x01, 0x0A
  };
  const uint8_t sigBc2DiffTs[11] = {
      0x02, 0x00, 0xE1, 0x00,
      0xEA, 0x07, 0x0C, 0x1C, 0x0C, 0x01, 0x09
  };
  const uint8_t sigBc2Embedded[13] = {
      0x02, 0x04, 0xE1, 0x00,
      0xEA, 0x07, 0x0C, 0x1C, 0x0C, 0x01, 0x0A,
      0x90, 0x3A
  };
  const auto fW2 = BleScale::decodeStandardWeight2A9D(sigW2, sizeof(sigW2));
  const auto fBc2Same = BleScale::decodeStandardBodyComp2A9C(sigBc2SameTs, sizeof(sigBc2SameTs));
  const auto fBc2Diff = BleScale::decodeStandardBodyComp2A9C(sigBc2DiffTs, sizeof(sigBc2DiffTs));
  const auto fBc2Embedded = BleScale::decodeStandardBodyComp2A9C(sigBc2Embedded, sizeof(sigBc2Embedded));

  tracker.setExamContext(2, true, 5000);
  assert(!tracker.observe(fW, 5100, newlyStable));  // Exam 1 exact timestamp replay rejected!
  assert(tracker.observe(fW2, 5200, newlyStable));  // Fresh timestamp accepted!
  assert(!tracker.observe(fBc2Diff, 5500, newlyStable));  // Mismatched timestamp rejected!
  assert(!tracker.state().hasVerifiedBodyComp);

  // Case C: Exact matching timestamp on same connectionEpoch -> attaches ONCE, then duplicates suppressed!
  const uint32_t seqBeforeAttach = tracker.state().stableEmitSequence;
  assert(tracker.observe(fBc2Same, 5700, newlyStable));
  assert(newlyStable && tracker.state().hasVerifiedBodyComp);
  assert(tracker.state().stableEmitSequence == seqBeforeAttach + 1);
  // Duplicate standalone 0x2A9C MUST be suppressed (no re-emission!)
  assert(!tracker.observe(fBc2Same, 5900, newlyStable));
  assert(!newlyStable && tracker.state().stableEmitSequence == seqBeforeAttach + 1);
  // Duplicate embedded-weight 0x2A9C MUST ALSO be suppressed!
  assert(!tracker.observe(fBc2Embedded, 6100, newlyStable));
  assert(!newlyStable && tracker.state().stableEmitSequence == seqBeforeAttach + 1);

  // Case D: Atomic 0x2A9C (with embedded weight) emitted once -> repeated identical 0x2A9C MUST be suppressed!
  const uint8_t sigBcAtomic[13] = {
      0x02, 0x04, 0xD6, 0x00,
      0xEA, 0x07, 0x0C, 0x1C, 0x0C, 0x02, 0x00,
      0xB0, 0x36 // 70.00 kg
  };
  const auto fBcAtomic = BleScale::decodeStandardBodyComp2A9C(sigBcAtomic, sizeof(sigBcAtomic));
  tracker.setExamContext(3, true, 10000);
  assert(tracker.observe(fBcAtomic, 10200, newlyStable));
  assert(newlyStable && tracker.state().hasVerifiedBodyComp);
  const uint32_t seqAtomic = tracker.state().stableEmitSequence;
  assert(!tracker.observe(fBcAtomic, 10400, newlyStable));
  assert(!newlyStable && tracker.state().stableEmitSequence == seqAtomic);
}

// P27-B01-R02 Regression #3: Durable stable-weight delivery buffer survives subsequent 1 Hz telemetry
// samples, never marks sent before MQTT PUBACK==0x00, preserves exact measurementId across retries,
// suppresses duplicates after acceptance, and respects exam-change & freshness bounds.
void testR02StableDeliveryBufferDurabilityAndIdempotency() {
  BleScale::StableDeliveryBuffer buf;
  uint32_t seqCounter = 100;
  BleScale::BodyCompositionReading emptyBc{};
  BleScale::StableDeliveryItem item{};

  // Start Exam generation 7
  buf.onExamChanged(7);
  assert(!buf.hasPending());

  // 1. Confirmed stable weight 59.45 kg (emitSeq=1, cycle=1, captured at t=1000) is staged
  assert(buf.stage(7, 1, 1, 1000, 59.45f, BleScale::ProtocolKind::VerifiedIfFff0,
                   false, BleScale::ProtocolKind::Unknown, emptyBc,
                   1050, 15000, seqCounter));
  assert(buf.hasPending());
  assert(seqCounter == 101);

  // 2. Simulate 5 subsequent 1 Hz regular sensor telemetry ticks (separate queue) + re-staging
  //    attempts while MQTT has NOT yet acknowledged -> stable reading is NEVER lost and keeps
  //    the EXACT same measurementSeqId (101) for idempotent retry!
  for (uint32_t t = 2000; t <= 6000; t += 1000) {
    assert(!buf.stage(7, 1, 1, 1000, 59.45f, BleScale::ProtocolKind::VerifiedIfFff0,
                      false, BleScale::ProtocolKind::Unknown, emptyBc,
                      t, 15000, seqCounter));
    assert(buf.peekReady(t, 15000, item));
    assert(approx(item.weightKg, 59.45f, 0.001f));
    assert(item.measurementSeqId == 101);  // idempotency ID preserved across every retry!
    assert(item.emitSeq == 1 && item.generation == 7);
  }
  assert(seqCounter == 101);

  // 3. MQTT PUBACK == 0x00 arrives -> marks acked; buffer empties; re-staging same emitSeq is blocked!
  buf.onMqttAccepted(7, 1);
  assert(!buf.hasPending());
  assert(buf.ackedEmitSeq() == 1);
  assert(!buf.peekReady(6500, 15000, item));
  assert(!buf.stage(7, 1, 1, 1000, 59.45f, BleScale::ProtocolKind::VerifiedIfFff0,
                    false, BleScale::ProtocolKind::Unknown, emptyBc,
                    6600, 15000, seqCounter));
  assert(seqCounter == 101);

  // 4. Freshness expiry: a new stable weight (emitSeq=2, captured at t=10000) expires after 15000 ms
  assert(buf.stage(7, 2, 2, 10000, 18.15f, BleScale::ProtocolKind::VerifiedIfFff0,
                   false, BleScale::ProtocolKind::Unknown, emptyBc,
                   10100, 15000, seqCounter));
  assert(buf.peekReady(24999, 15000, item) && item.measurementSeqId == 102);
  assert(!buf.peekReady(25000, 15000, item));  // expired at 15000 ms!
  assert(!buf.hasPending());
  assert(buf.ackedEmitSeq() == 1);  // expired item was NOT falsely marked accepted

  // 5. Broker explicit non-zero PUBACK rejection drops emitSeq=3 and prevents infinite re-staging
  assert(buf.stage(7, 3, 3, 26000, 14.15f, BleScale::ProtocolKind::VerifiedIfFff0,
                   false, BleScale::ProtocolKind::Unknown, emptyBc,
                   26100, 15000, seqCounter));
  buf.onMqttRejected(7, 3);
  assert(!buf.hasPending());
  assert(!buf.stage(7, 3, 3, 26000, 14.15f, BleScale::ProtocolKind::VerifiedIfFff0,
                    false, BleScale::ProtocolKind::Unknown, emptyBc,
                    26200, 15000, seqCounter));

  // 6. Exam change immediately drops any unacked prior-session stable weight (never leaks across sessions!)
  assert(buf.stage(7, 4, 4, 30000, 11.20f, BleScale::ProtocolKind::VerifiedIfFff0,
                   false, BleScale::ProtocolKind::Unknown, emptyBc,
                   30100, 15000, seqCounter));
  assert(buf.hasPending());
  buf.onExamChanged(8);
  assert(!buf.hasPending());
  assert(!buf.peekReady(30200, 15000, item));
  // Stale generation 7 snapshot cannot be staged into Exam generation 8
  assert(!buf.stage(7, 4, 4, 30000, 11.20f, BleScale::ProtocolKind::VerifiedIfFff0,
                    false, BleScale::ProtocolKind::Unknown, emptyBc,
                    30300, 15000, seqCounter));
}

// P27-B01-R01 Regression #3: NVS binding preservation & multi-scale one-time selection.
void testR01NvsBindingPreservationAndMultiScaleSelection() {
  const uint8_t macA[6] = {0xAA, 0xBB, 0xCC, 0x01, 0x02, 0x03};
  const uint8_t macB[6] = {0xAA, 0xBB, 0xCC, 0x04, 0x05, 0x06};
  const uint8_t macTv[6] = {0x11, 0x22, 0x33, 0x44, 0x55, 0x66};
  const uint8_t advFff0[] = {0x03, 0x03, 0xF0, 0xFF};
  const uint8_t adv181d[] = {0x03, 0x02, 0x1D, 0x18};
  const uint8_t advTv[] = {0x03, 0x03, 0x0F, 0x18, 0x06, 0x09, 'T', 'V', 'B', 'o', 'x'};
  const auto infoFff0 = BleScale::parseAdvertisement(advFff0, sizeof(advFff0));
  const auto info181d = BleScale::parseAdvertisement(adv181d, sizeof(adv181d));
  const auto infoTv = BleScale::parseAdvertisement(advTv, sizeof(advTv));

  // Case A: Unbound + 1 compatible scale -> auto-connect & auto-bind!
  BleScale::BindingSelector selSingle;
  selSingle.beginScan();
  assert(!selSingle.onAdvertisement(macTv, 0, -40, infoTv));     // non-scale ignored
  assert(!selSingle.onAdvertisement(macA, 0, -65, infoFff0));    // keeps scanning full window
  BleScale::PeerAddress target{};
  assert(selSingle.finishScan(target) == BleScale::ScanDecision::AutoConnectSingle);
  assert(BleScale::macEqual6(target.mac, macA));
  bool persist = false;
  assert(selSingle.confirmVerifiedPeer(macA, 0, persist) && persist);
  assert(selSingle.bound().valid && BleScale::macEqual6(selSingle.bound().mac, macA));

  // Case B: Already bound to macA -> macB advertises nearby -> MUST NOT connect or overwrite macA!
  selSingle.beginScan();
  assert(!selSingle.onAdvertisement(macB, 0, -45, info181d));    // strictly ignored!
  assert(selSingle.finishScan(target) == BleScale::ScanDecision::None);
  assert(!selSingle.canAcceptVerifiedPeer(macB));
  assert(!selSingle.confirmVerifiedPeer(macB, 0, persist) && !persist);
  assert(BleScale::macEqual6(selSingle.bound().mac, macA));      // NVS binding untouched!

  // Bound macA appears -> stops scan immediately to reconnect!
  selSingle.beginScan();
  assert(selSingle.onAdvertisement(macA, 0, -60, infoFff0));
  assert(selSingle.finishScan(target) == BleScale::ScanDecision::ConnectBound);
  assert(BleScale::macEqual6(target.mac, macA));

  // Case C: Unbound + 2 compatible scales -> SelectionRequired (NO auto-connect!); user selects #2 once!
  BleScale::BindingSelector selMulti;
  selMulti.beginScan();
  assert(!selMulti.onAdvertisement(macA, 0, -60, infoFff0));
  assert(!selMulti.onAdvertisement(macB, 0, -58, info181d));
  assert(selMulti.finishScan(target) == BleScale::ScanDecision::SelectionRequired);
  assert(selMulti.selectionRequired() && selMulti.candidateCount() == 2);

  // User explicitly selects candidate #2 (macB) -> binds macB & saves to NVS once verified!
  assert(selMulti.selectCandidateByIndex(2, target));
  assert(BleScale::macEqual6(target.mac, macB) && !selMulti.selectionRequired());
  selMulti.beginScan();
  assert(!selMulti.onAdvertisement(macA, 0, -50, infoFff0));     // wrong scale ignored
  assert(selMulti.onAdvertisement(macB, 0, -55, info181d));      // selected scale matched!
  assert(selMulti.finishScan(target) == BleScale::ScanDecision::ConnectSelected);
  assert(selMulti.confirmVerifiedPeer(macB, 0, persist) && persist);
  assert(selMulti.bound().valid && BleScale::macEqual6(selMulti.bound().mac, macB));

  // Case D: Explicit forgetBound() allows re-discovery
  selMulti.forgetBound();
  assert(!selMulti.bound().valid && !selMulti.selectionRequired());
}

// P27-B01-R01 + P27-B05 Regression #4: Bounded GATT discovery/CCCD timeouts and adaptive reconnect backoff.
void testR01GattWatchdogTimeoutsAndBackoff() {
  BleScale::ConnectionWatchdog wd;
  assert(wd.phase() == BleScale::ConnectionPhase::Idle);

  // Stuck in DiscoveringServices -> times out after 6000 ms
  wd.enter(BleScale::ConnectionPhase::DiscoveringServices, 1000);
  assert(!wd.isTimedOut(6500));
  assert(wd.isTimedOut(7000));
  wd.onFailureOrDisconnect(7000, /*countAsFailure=*/true);
  assert(wd.phase() == BleScale::ConnectionPhase::Idle);
  assert(wd.consecutiveFailures() == 1);
  assert(wd.currentBackoffMs() == 1500);  // adaptive failure #1: 1.5s
  assert(wd.isInBackoff(8000));
  assert(!wd.isInBackoff(8500));

  // Stuck in SubscribingCccd -> times out after 4000 ms -> failure #2: 3s, #3: 6s, #4: 12s cap
  wd.enter(BleScale::ConnectionPhase::SubscribingCccd, 10000);
  assert(!wd.isTimedOut(13500));
  assert(wd.isTimedOut(14000));
  wd.onFailureOrDisconnect(14000, /*countAsFailure=*/true);
  assert(wd.currentBackoffMs() == 3000);
  wd.onFailureOrDisconnect(18000, /*countAsFailure=*/true);
  assert(wd.currentBackoffMs() == 6000);
  wd.onFailureOrDisconnect(25000, /*countAsFailure=*/true);
  assert(wd.currentBackoffMs() == 12000);  // capped at 12s
  wd.onFailureOrDisconnect(38000, /*countAsFailure=*/true);
  assert(wd.currentBackoffMs() == 12000);

  // Backoff blocks immediate re-scan until 12s passes
  assert(!wd.canStartScan(45000, 0, 3500));
  assert(wd.canStartScan(50000, 0, 3500));

  // Reaching Ready resets failure count; clean disconnect uses fast 400 ms recovery (P31)!
  wd.enter(BleScale::ConnectionPhase::Ready, 51000);
  assert(wd.consecutiveFailures() == 0);
  wd.onFailureOrDisconnect(55000, /*countAsFailure=*/false);
  assert(wd.consecutiveFailures() == 0 && wd.currentBackoffMs() == 400);
  assert(!wd.canStartScan(55200, 0, 3150));
  assert(wd.canStartScan(55400, 0, 3150));
}

// P27-B05 + P31 Regression #5: Adaptive background discovery, all 10 lifecycle states, repeated
// disconnect/reconnect cycles, boot-before-scale / scale-before-boot, and passive out-of-exam weight!
void testP27B05AdaptiveBackgroundDiscoveryAndLifecycle() {
  // 1. Adaptive scan intervals eliminate the old 11s blind spot while respecting Wi-Fi & TLS heap coexistence
  assert(BleScale::AdaptiveScanPolicy::ScanDurationSec == 3);
  assert(BleScale::AdaptiveScanPolicy::selectScanIntervalMs(10000, 0, false) == 3150);     // boot boost (<=60s)
  assert(BleScale::AdaptiveScanPolicy::selectScanIntervalMs(70000, 0, false) == 4500);     // normal background
  assert(BleScale::AdaptiveScanPolicy::selectScanIntervalMs(200000, 0, false) == 8000);    // deep idle (>3m)
  assert(BleScale::AdaptiveScanPolicy::selectScanIntervalMs(200000, 0, true) == 3150);     // exam snaps to fast!

  // 2. Full 10-state lifecycle resolution
  assert(BleScale::resolveLifecycleState(BleScale::ConnectionPhase::Idle, false, false, false, false, false) ==
         BleScale::ScaleLifecycleState::Disconnected);
  assert(BleScale::resolveLifecycleState(BleScale::ConnectionPhase::Idle, true, true, false, false, false) ==
         BleScale::ScaleLifecycleState::Disconnected);
  assert(BleScale::resolveLifecycleState(BleScale::ConnectionPhase::Idle, true, false, true, false, false) ==
         BleScale::ScaleLifecycleState::Recovering);
  assert(BleScale::resolveLifecycleState(BleScale::ConnectionPhase::Scanning, true, false, false, false, false) ==
         BleScale::ScaleLifecycleState::Searching);
  assert(BleScale::resolveLifecycleState(BleScale::ConnectionPhase::StoppingScan, true, false, false, false, false) ==
         BleScale::ScaleLifecycleState::Discovered);
  assert(BleScale::resolveLifecycleState(BleScale::ConnectionPhase::OpeningGatt, true, false, false, false, false) ==
         BleScale::ScaleLifecycleState::Connecting);
  assert(BleScale::resolveLifecycleState(BleScale::ConnectionPhase::DiscoveringServices, true, false, false, false, false) ==
         BleScale::ScaleLifecycleState::DiscoveringServices);
  assert(BleScale::resolveLifecycleState(BleScale::ConnectionPhase::SubscribingCccd, true, false, false, false, false) ==
         BleScale::ScaleLifecycleState::Subscribing);
  assert(BleScale::resolveLifecycleState(BleScale::ConnectionPhase::Ready, true, false, false, false, false) ==
         BleScale::ScaleLifecycleState::Connected);
  assert(BleScale::resolveLifecycleState(BleScale::ConnectionPhase::Ready, true, false, false, true, false) ==
         BleScale::ScaleLifecycleState::Measuring);
  assert(BleScale::resolveLifecycleState(BleScale::ConnectionPhase::Ready, true, false, false, true, true) ==
         BleScale::ScaleLifecycleState::StableMeasurement);

  // 3. Repeated disconnect/reconnect cycles (5x) with NVS-bound scale + unrelated nearby BLE devices
  const uint8_t boundMac[6] = {0xAA, 0xBB, 0xCC, 0x11, 0x22, 0x33};
  const uint8_t noiseMac[6] = {0xDE, 0xAD, 0xBE, 0xEF, 0x00, 0x01};
  BleScale::AdvertisementInfo noiseInfo{};
  strcpy(noiseInfo.name, "SmartTV");
  BleScale::AdvertisementInfo boundInfo{};
  boundInfo.hasIfServiceFFF0 = true;
  strcpy(boundInfo.name, "IF_B2A");

  BleScale::BindingSelector sel;
  sel.loadBound(boundMac, 0);
  BleScale::ConnectionWatchdog wd;
  uint32_t now = 1000;
  for (int cycle = 0; cycle < 5; ++cycle) {
    assert(wd.canStartScan(now, 0, 3500));
    wd.enter(BleScale::ConnectionPhase::Scanning, now);
    // Unrelated BLE device ignored; does NOT stop scan
    assert(!sel.onAdvertisement(noiseMac, 0, -45, noiseInfo));
    // Known NVS-bound scale detected -> stops scan IMMEDIATELY to connect!
    assert(sel.onAdvertisement(boundMac, 0, -62, boundInfo));
    BleScale::PeerAddress target{};
    assert(sel.finishScan(target) == BleScale::ScanDecision::ConnectBound);
    assert(BleScale::macEqual6(target.mac, boundMac));
    wd.enter(BleScale::ConnectionPhase::StoppingScan, now + 100);
    wd.enter(BleScale::ConnectionPhase::OpeningGatt, now + 150);
    wd.enter(BleScale::ConnectionPhase::DiscoveringServices, now + 350);
    wd.enter(BleScale::ConnectionPhase::SubscribingCccd, now + 550);
    wd.enter(BleScale::ConnectionPhase::Ready, now + 700);
    // While connected (Ready), scanning MUST remain blocked!
    assert(!wd.canStartScan(now + 20000, 0, 3500));
    // Scale sleeps / disconnects cleanly -> enters Recovering (400 ms) then resumes automatically!
    wd.onFailureOrDisconnect(now + 25000, /*countAsFailure=*/false);
    assert(wd.isInBackoff(now + 25200));
    now += 25500;
  }

  // 4. Out-of-exam passive measurement updates passive live/stable state WITHOUT persisting
  //    or leaking into a subsequent examination!
  BleScale::MeasurementTracker tracker;
  tracker.onConnected(1000);
  tracker.setExamContext(0, false, 1000);
  uint8_t liveFrame[14], stableFrame[14], zeroFrame[14];
  buildIfFrame(liveFrame, 5880, 1296, 0x12, 0xA0);
  buildIfFrame(stableFrame, 5945, 1311, 0x12, 0xAA);
  buildIfFrame(zeroFrame, 0, 0, 0x12, 0xA0);
  const auto fLive = BleScale::decodeIfVendorWeightFrame(liveFrame, sizeof(liveFrame));
  const auto fStable = BleScale::decodeIfVendorWeightFrame(stableFrame, sizeof(stableFrame));
  const auto fZero = BleScale::decodeIfVendorWeightFrame(zeroFrame, sizeof(zeroFrame));

  bool newlyStable = false;
  assert(!tracker.observe(fLive, 2000, newlyStable));
  assert(tracker.state().hasPassiveLive && approx(tracker.state().passiveLiveWeightKg, 58.80f));
  assert(!tracker.state().hasStableWeight);

  assert(!tracker.observe(fStable, 3000, newlyStable));
  assert(!newlyStable);
  assert(tracker.state().hasPassiveStable && approx(tracker.state().passiveStableWeightKg, 59.45f));
  assert(!tracker.state().hasStableWeight);  // NEVER persisted outside an exam!

  // Now an exam starts -> passive flags wipe and cached pre-exam stable 59.45 kg MUST be rejected!
  tracker.setExamContext(1, true, 4000);
  assert(!tracker.state().hasPassiveStable && !tracker.state().hasPassiveLive);
  assert(!tracker.observe(fStable, 4500, newlyStable));  // stale pre-exam replay rejected!
  assert(!tracker.state().hasStableWeight);

  // Fresh cycle (unload + live + stable) inside the exam IS accepted cleanly!
  tracker.observe(fZero, 5000, newlyStable);
  tracker.observe(fLive, 6000, newlyStable);
  assert(tracker.observe(fStable, 7000, newlyStable) && newlyStable);
  assert(tracker.state().hasStableWeight && approx(tracker.state().stableWeightKg, 59.45f));
}

}  // namespace

int main() {
  testAllFiveConfirmedPhysicalCyclesAndBothDisplayModes();
  testZeroWeightLiveUnstableChecksumAndReassembled0x82();
  testStandardWeight2A9DAndBodyComp2A9C();
  testR01FreshCycleReconnectReplayAndDedup();
  testR01NoCrossCycleBodyCompositionLeakage();
  testR02IfNeverAcceptsElapsedTimeWithoutFreshCycleProof();
  testR02BodyCompCrossEpochDuplicateAndUnprovenLinkage();
  testR02StableDeliveryBufferDurabilityAndIdempotency();
  testR01NvsBindingPreservationAndMultiScaleSelection();
  testR01GattWatchdogTimeoutsAndBackoff();
  testP27B05AdaptiveBackgroundDiscoveryAndLifecycle();
  printf("ble_scale_protocol_test: ALL PASS (including P27-B01-R01, P27-B01-R02, and P27-B05)\n");
  return 0;
}
