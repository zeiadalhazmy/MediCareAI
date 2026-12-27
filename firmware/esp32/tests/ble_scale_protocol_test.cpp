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

// P27-B01-R01 Regression #2: Never mix weight and body composition across measurement cycles.
void testR01NoCrossCycleBodyCompositionLeakage() {
  BleScale::MeasurementTracker tracker;
  tracker.onConnected(100);
  tracker.setExamContext(1, true, 100);

  // Cycle 1: standard 0x181B with weight 70.0 kg + body fat 21.4%
  const uint8_t sigBcWithWeight[10] = {0x28, 0x04, 0xD6, 0x00, 0x26, 0x1A, 0x64, 0x19, 0xB0, 0x36};
  const auto fBc1 = BleScale::decodeStandardBodyComp2A9C(sigBcWithWeight, sizeof(sigBcWithWeight));
  bool newlyStable = false;
  assert(tracker.observe(fBc1, 500, newlyStable));
  assert(newlyStable && tracker.state().hasVerifiedBodyComp);
  assert(approx(tracker.state().stableWeightKg, 70.0f, 0.01f));
  assert(approx(tracker.state().bodyComp.bodyFatPercent, 21.4f, 0.05f));

  // Cycle 2: new stable weight 72.50 kg from 0x2A9D WITHOUT body composition MUST clear Cycle 1's body fat!
  const uint8_t sigW2[3] = {0x00, 0xA4, 0x38}; // 72.50 kg
  const auto fW2 = BleScale::decodeStandardWeight2A9D(sigW2, sizeof(sigW2));
  assert(tracker.observe(fW2, 5000, newlyStable));
  assert(newlyStable && approx(tracker.state().stableWeightKg, 72.50f, 0.01f));
  assert(!tracker.state().hasVerifiedBodyComp && !tracker.state().bodyComp.hasAny());

  // Paired 0x2A9C (body fat only, no embedded weight) arriving >4000ms later MUST be rejected (stale)!
  const uint8_t sigBcOnly[4] = {0x00, 0x00, 0xE6, 0x00}; // bodyFat=23.0%
  const auto fBcOnly = BleScale::decodeStandardBodyComp2A9C(sigBcOnly, sizeof(sigBcOnly));
  assert(!tracker.observe(fBcOnly, 9500, newlyStable));
  assert(!tracker.state().hasVerifiedBodyComp);

  // Paired 0x2A9C arriving WITHIN 4000ms of same-cycle 0x2A9D weight on same connection attaches cleanly!
  const uint8_t sigW3[3] = {0x00, 0x90, 0x3A}; // 74.96 kg (14992 * 0.005)
  const auto fW3 = BleScale::decodeStandardWeight2A9D(sigW3, sizeof(sigW3));
  assert(tracker.observe(fW3, 12000, newlyStable));
  assert(!tracker.state().hasVerifiedBodyComp);
  assert(tracker.observe(fBcOnly, 13200, newlyStable));
  assert(newlyStable && tracker.state().hasVerifiedBodyComp);
  assert(approx(tracker.state().bodyComp.bodyFatPercent, 23.0f, 0.05f));

  // Unverified IF 0xFFF0 cycle MUST clear bodyComp and reject any stray 0x2A9C attachment
  uint8_t liveBuf[14], stable59[14];
  buildIfFrame(liveBuf, 5910, 1303, 0x12, 0xA0);
  buildIfFrame(stable59, 5945, 1311, 0x12, 0xAA);
  tracker.observe(BleScale::decodeIfVendorWeightFrame(liveBuf, 14), 15000, newlyStable);
  assert(tracker.observe(BleScale::decodeIfVendorWeightFrame(stable59, 14), 15500, newlyStable));
  assert(!tracker.state().hasVerifiedBodyComp && !tracker.state().bodyComp.hasAny());
  assert(!tracker.observe(fBcOnly, 15800, newlyStable));
  assert(!tracker.state().hasVerifiedBodyComp);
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

// P27-B01-R01 Regression #4: Bounded GATT discovery/CCCD timeouts and exponential reconnect backoff.
void testR01GattWatchdogTimeoutsAndBackoff() {
  BleScale::ConnectionWatchdog wd;
  assert(wd.phase() == BleScale::ConnectionPhase::Idle);

  // Stuck in DiscoveringServices -> times out after 6000 ms
  wd.enter(BleScale::ConnectionPhase::DiscoveringServices, 1000);
  assert(!wd.isTimedOut(6500));
  assert(wd.isTimedOut(7000));
  wd.onFailureOrDisconnect(7000, /*countAsFailure=*/true);
  assert(wd.phase() == BleScale::ConnectionPhase::Idle);
  assert(wd.currentBackoffMs() == 8000);  // 4000 << 1

  // Stuck in SubscribingCccd -> times out after 4000 ms
  wd.enter(BleScale::ConnectionPhase::SubscribingCccd, 20000);
  assert(!wd.isTimedOut(23500));
  assert(wd.isTimedOut(24000));
  wd.onFailureOrDisconnect(24000, /*countAsFailure=*/true);
  assert(wd.currentBackoffMs() == 16000);  // capped at 16s

  // Backoff blocks immediate re-scan until 16s passes
  assert(!wd.canStartScan(30000, 0, 5000));
  assert(wd.canStartScan(40000, 0, 5000));

  // Reaching Ready resets failure count & backoff to 4s
  wd.enter(BleScale::ConnectionPhase::Ready, 41000);
  assert(wd.consecutiveFailures() == 0 && wd.currentBackoffMs() == 4000);
}

}  // namespace

int main() {
  testAllFiveConfirmedPhysicalCyclesAndBothDisplayModes();
  testZeroWeightLiveUnstableChecksumAndReassembled0x82();
  testStandardWeight2A9DAndBodyComp2A9C();
  testR01FreshCycleReconnectReplayAndDedup();
  testR01NoCrossCycleBodyCompositionLeakage();
  testR01NvsBindingPreservationAndMultiScaleSelection();
  testR01GattWatchdogTimeoutsAndBackoff();
  printf("ble_scale_protocol_test: ALL PASS (including P27-B01-R01)\n");
  return 0;
}
