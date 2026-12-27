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
  assert(d2.protocol == BleScale::ProtocolKind::VerifiedIfFff0);
  assert(d2.hasWeight);
  assert(approx(d2.weightKg, 59.45f, 0.001f));
  assert(d2.isStable);
  assert(d2.rawDisplayUnitByte == 0x12);
  assert(!d2.bodyComp.hasAny());

  // All 5 physically verified stable measurement cycles across BOTH display-unit modes (0x11 and 0x12):
  // Kilograms MUST be decoded identically from bytes 7..8 / 100 regardless of scale display mode!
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
  // Zero-weight live frames (244 observed physically) and zero-weight stable frames MUST be rejected
  uint8_t zeroLive[14];
  buildIfFrame(zeroLive, 0, 0, 0x12, 0xA0);
  assert(!BleScale::decodeIfVendorWeightFrame(zeroLive, sizeof(zeroLive)).valid);

  uint8_t zeroStable[14];
  buildIfFrame(zeroStable, 0, 0, 0x11, 0xAA);
  assert(!BleScale::decodeIfVendorWeightFrame(zeroStable, sizeof(zeroStable)).valid);

  // Live (0xA0) frame derived from Frame 2 with recalculated checksum: 0xC1 - 0x0A = 0xB7
  const uint8_t liveFrame[14] = {
      0x10, 0x00, 0x00, 0xC5, 0x0E, 0x03, 0x80,
      0x17, 0x39, 0x05, 0x1F, 0x12, 0xA0, 0xB7
  };
  const auto dLive = BleScale::decodeIfVendorWeightFrame(liveFrame, sizeof(liveFrame));
  assert(dLive.valid);
  assert(!dLive.isStable);
  assert(approx(dLive.weightKg, 59.45f, 0.001f));

  // Invalid checksum must be rejected
  uint8_t badChecksum[14] = {
      0x10, 0x00, 0x00, 0xC5, 0x0E, 0x03, 0x80,
      0x17, 0x39, 0x05, 0x1F, 0x12, 0xAA, 0xC2
  };
  assert(!BleScale::decodeIfVendorWeightFrame(badChecksum, sizeof(badChecksum)).valid);

  // Unknown stability byte (not 0xA0 or 0xAA) must be rejected
  uint8_t badStatus[14];
  buildIfFrame(badStatus, 5945, 1311, 0x12, 0x55);
  assert(!BleScale::decodeIfVendorWeightFrame(badStatus, sizeof(badStatus)).valid);

  // Fragmented 0x82 (20+11 bytes) AND reassembled 31-byte 0x82 message MUST be rejected
  // (never interpreted as body fat, muscle, impedance, or weight).
  const uint8_t frag20[20] = {
      0x10, 0x00, 0x00, 0xC5, 0x1F, 0x03, 0x82,
      0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07,
      0x08, 0x09, 0x0A, 0x0B, 0x0C, 0x0D
  };
  const uint8_t frag11[11] = {
      0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1A, 0x1B
  };
  uint8_t reassembled31[31]{};
  memcpy(reassembled31, frag20, 20);
  memcpy(reassembled31 + 20, frag11, 11);
  assert(!BleScale::decodeIfVendorWeightFrame(frag20, sizeof(frag20)).valid);
  assert(!BleScale::decodeIfVendorWeightFrame(frag11, sizeof(frag11)).valid);
  assert(!BleScale::decodeIfVendorWeightFrame(reassembled31, sizeof(reassembled31)).valid);

  // 14-byte 0x82 message also rejected (message type != 0x80)
  uint8_t msg82[14] = {
      0x10, 0x00, 0x00, 0xC5, 0x0E, 0x03, 0x82,
      0x17, 0x39, 0x05, 0x1F, 0x12, 0xAA, 0x00
  };
  msg82[13] = BleScale::computeIfChecksum(msg82);
  assert(!BleScale::decodeIfVendorWeightFrame(msg82, sizeof(msg82)).valid);

  // Contradictory kg vs lb bytes must be rejected by internal validation
  uint8_t mismatchUnit[14];
  buildIfFrame(mismatchUnit, 5945, 400, 0x12, 0xAA);
  assert(!BleScale::decodeIfVendorWeightFrame(mismatchUnit, sizeof(mismatchUnit)).valid);
}

void testStandardWeight2A9DAndBodyComp2A9C() {
  // Standard 0x2A9D SI: 72.50 kg -> raw = 14500 = 0x38A4 (LE: A4 38), flags=0x08 (BMI+height)
  const uint8_t sigSi[7] = {0x08, 0xA4, 0x38, 0xED, 0x00, 0xD6, 0x06};
  const auto dSi = BleScale::decodeStandardWeight2A9D(sigSi, sizeof(sigSi));
  assert(dSi.valid);
  assert(dSi.protocol == BleScale::ProtocolKind::StandardWeight181D);
  assert(dSi.isStable);
  assert(approx(dSi.weightKg, 72.50f, 0.005f));
  assert(dSi.hasScaleBmi && approx(dSi.scaleBmi, 23.7f, 0.05f));
  assert(dSi.hasScaleHeightCm && approx(dSi.scaleHeightCm, 175.0f, 0.1f));

  // Standard 0x2A9D Imperial input converted strictly to kg (150.00 lb -> 68.04 kg)
  const uint8_t sigImp[3] = {0x01, 0x98, 0x3A};
  const auto dImp = BleScale::decodeStandardWeight2A9D(sigImp, sizeof(sigImp));
  assert(dImp.valid);
  assert(approx(dImp.weightKg, 68.04f, 0.02f));

  // Invalid 0xFFFF or truncated 0x2A9D rejected
  const uint8_t sigInvalid[3] = {0x00, 0xFF, 0xFF};
  assert(!BleScale::decodeStandardWeight2A9D(sigInvalid, sizeof(sigInvalid)).valid);
  const uint8_t sigTrunc[3] = {0x08, 0xA4, 0x38};
  assert(!BleScale::decodeStandardWeight2A9D(sigTrunc, sizeof(sigTrunc)).valid);

  // Standard 0x2A9C Body Composition: SI, bodyFat=21.4%, BMR=6694kJ (~1600 kcal), muscleMass=32.5kg, weight=70.0kg
  const uint8_t sigBc[10] = {
      0x28, 0x04,
      0xD6, 0x00,
      0x26, 0x1A,
      0x64, 0x19,
      0xB0, 0x36
  };
  const auto dBc = BleScale::decodeStandardBodyComp2A9C(sigBc, sizeof(sigBc));
  assert(dBc.valid);
  assert(dBc.hasWeight && approx(dBc.weightKg, 70.0f, 0.01f));
  assert(dBc.bodyComp.hasBodyFatPercent && approx(dBc.bodyComp.bodyFatPercent, 21.4f, 0.05f));
  assert(dBc.bodyComp.hasBasalMetabolicRateKcal && approx(dBc.bodyComp.basalMetabolicRateKcal, 1600.0f, 1.5f));
  assert(dBc.bodyComp.hasMuscleMassKg && approx(dBc.bodyComp.muscleMassKg, 32.5f, 0.01f));
  assert(!dBc.bodyComp.hasBodyWaterMassKg);

  // Multi-packet 0x2A9C rejected cleanly until verified reassembly
  const uint8_t sigBcMulti[4] = {0x00, 0x10, 0xD6, 0x00};
  assert(!BleScale::decodeStandardBodyComp2A9C(sigBcMulti, sizeof(sigBcMulti)).valid);
}

void testCandidateDiscoveryAndTrackerDedupAndStaleness() {
  // Generic advertisement exposing 0xFFF0 without hardcoding "IF_B2A"
  const uint8_t advFff0[] = {
      0x03, 0x03, 0xF0, 0xFF,
      0x09, 0x09, 'M', 'y', 'D', 'e', 'v', 'i', 'c', 'e'
  };
  const auto infoFff0 = BleScale::parseAdvertisement(advFff0, sizeof(advFff0));
  assert(infoFff0.hasIfServiceFFF0);
  assert(BleScale::isCandidateScaleAdvertisement(infoFff0, -68));
  assert(!BleScale::isCandidateScaleAdvertisement(infoFff0, -98));

  // Unrelated BLE peripheral MUST NOT match
  const uint8_t advOther[] = {
      0x03, 0x03, 0x0F, 0x18,
      0x06, 0x09, 'T', 'V', 'B', 'o', 'x'
  };
  assert(!BleScale::isCandidateScaleAdvertisement(
      BleScale::parseAdvertisement(advOther, sizeof(advOther)), -45));

  // Standard 0x181D advertisement matches regardless of device name
  const uint8_t adv181d[] = {0x03, 0x02, 0x1D, 0x18};
  assert(BleScale::isCandidateScaleAdvertisement(
      BleScale::parseAdvertisement(adv181d, sizeof(adv181d)), -60));

  // Tracker: live frames do not mark stable; repeated identical stable frames deduplicated;
  // new exam generation resets cleanly; stale readings rejected.
  BleScale::MeasurementTracker tracker;
  const uint8_t liveFrame[14] = {
      0x10, 0x00, 0x00, 0xC5, 0x0E, 0x03, 0x80,
      0x17, 0x39, 0x05, 0x1F, 0x12, 0xA0, 0xB7
  };
  const uint8_t stableFrame[14] = {
      0x10, 0x00, 0x00, 0xC5, 0x0E, 0x03, 0x80,
      0x17, 0x39, 0x05, 0x1F, 0x12, 0xAA, 0xC1
  };
  const auto dLive = BleScale::decodeIfVendorWeightFrame(liveFrame, 14);
  const auto dStable = BleScale::decodeIfVendorWeightFrame(stableFrame, 14);

  bool newlyStable = false;
  assert(!tracker.observe(dLive, 1000, 1, newlyStable));
  assert(!newlyStable);
  assert(tracker.isFreshLive(2000, 1, 5000));
  assert(!tracker.isFreshStable(2000, 1, 5000));

  // First stable frame accepted
  assert(tracker.observe(dStable, 2500, 1, newlyStable));
  assert(newlyStable);
  assert(tracker.isFreshStable(4000, 1, 5000));
  assert(!tracker.isFreshStable(9000, 1, 5000));

  // Repeated identical stable notification bursts within same exam suppressed
  for (int rep = 0; rep < 7; ++rep) {
    assert(!tracker.observe(dStable, 2600 + rep * 100, 1, newlyStable));
    assert(!newlyStable);
  }
  assert(tracker.state().stableEmitSequence == 1);

  // New exam generation clears prior stable reading and allows fresh acceptance
  assert(!tracker.isFreshStable(3500, 2, 5000));
  assert(tracker.observe(dStable, 3600, 2, newlyStable));
  assert(newlyStable);
  assert(tracker.state().stableEmitSequence == 1);
}

}  // namespace

int main() {
  testAllFiveConfirmedPhysicalCyclesAndBothDisplayModes();
  testZeroWeightLiveUnstableChecksumAndReassembled0x82();
  testStandardWeight2A9DAndBodyComp2A9C();
  testCandidateDiscoveryAndTrackerDedupAndStaleness();
  printf("ble_scale_protocol_test: ALL PASS\n");
  return 0;
}
