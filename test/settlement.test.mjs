import test from "node:test";
import assert from "node:assert/strict";
import { setupStation, openTrip, dualAcceptance, ROLES } from "./helpers.mjs";

function tripWithEvidence(station, { tankQty, truckQty }) {
  const tripId = openTrip(station);
  if (truckQty != null) {
    station.recordObservation({
      instrumentId: "meter-truck-1",
      tripId,
      windowStart: 4,
      windowEnd: 5,
      observedAt: 5,
      rawQuantity: truckQty,
    });
  }
  if (tankQty != null) {
    station.recordObservation({
      instrumentId: "gauge-T1",
      tripId,
      windowStart: 4,
      windowEnd: 5,
      observedAt: 5,
      rawQuantity: tankQty,
    });
  }
  station.pauseUnloading(tripId, { reason: "PUMP_STOPPED", at: 6 });
  return tripId;
}

test("局部交割必须双方接受，且不超过已证明入罐量", () => {
  const station = setupStation();
  const tripId = tripWithEvidence(station, { tankQty: 6, truckQty: 9 });
  assert.throws(
    () => station.confirmSettlement({ tripId, amount: 5, mode: "PARTIAL", nature: "PROVISIONAL", at: 7 }),
    (error) => error.code === "DUAL_ACCEPTANCE_REQUIRED",
  );
  assert.throws(
    () =>
      station.confirmSettlement({
        tripId,
        amount: 5,
        mode: "PARTIAL",
        nature: "PROVISIONAL",
        acceptances: { station: ROLES.operator, cargoOwner: ROLES.operator },
        at: 7,
      }),
    (error) => error.code === "DUAL_ACCEPTANCE_REQUIRED",
  );
  assert.throws(
    () =>
      station.confirmSettlement({
        tripId,
        amount: 9,
        mode: "PARTIAL",
        nature: "PROVISIONAL",
        acceptances: dualAcceptance(),
        at: 7,
      }),
    (error) => error.code === "AMOUNT_EXCEEDS_EVIDENCE",
    "管线在途的 3 不能计入交割",
  );
  const settlement = station.confirmSettlement({
    tripId,
    amount: 6,
    mode: "PARTIAL",
    nature: "PROVISIONAL",
    acceptances: dualAcceptance(),
    at: 7,
  });
  assert.equal(settlement.evidenceSnapshot.inLineQty, 3);
  const position = station.getTripPosition(tripId);
  assert.equal(position.confirmedQty, 6);
  assert.equal(position.inLineQty, 3, "管线残液仍保留给原车次");
  assert.equal(station.getTankView("T1").dispatchable, 16);
});

test("迟到读数：交割已被承诺消耗时只形成差异调查，不改写库存", () => {
  const station = setupStation();
  const tripId = tripWithEvidence(station, { tankQty: 6, truckQty: 9 });
  station.confirmSettlement({
    tripId,
    amount: 6,
    mode: "PARTIAL",
    nature: "PROVISIONAL",
    acceptances: dualAcceptance(),
    at: 7,
  });
  station.requestSupply({ orderId: "order-1", stockMin: 3, delivery: "PARTIAL_ALLOWED", primaryTankId: "T1", at: 8 });
  station.confirmDispatch("order-1", { tankId: "T1", amount: 12, at: 9 });
  const before = station.getTankView("T1").dispatchable;

  station.recordObservation({
    instrumentId: "gauge-T1",
    tripId,
    windowStart: 9,
    windowEnd: 10,
    observedAt: 10,
    rawQuantity: 1,
    source: "CORRECTION",
  });
  const view = station.getTankView("T1");
  assert.equal(view.dispatchable, before, "已承诺的可用库存不被无痕改写");
  assert.equal(view.openInvestigations.length, 1);
  assert.equal(view.openInvestigations[0].delta, 1);
  assert.equal(view.openInvestigations[0].trigger, "LATE_READING");

  station.resolveInvestigation(view.openInvestigations[0].investigationId, {
    accept: true,
    at: 11,
    actorId: ROLES.clerk,
  });
  assert.equal(station.getTankView("T1").dispatchable, before + 1, "显式结案后才作为新调整入账");
});

test("迟到读数：交割尚未闭合时随可信证据推进，不开调查", () => {
  const station = setupStation();
  const tripId = tripWithEvidence(station, { tankQty: 6, truckQty: 9 });
  station.confirmSettlement({
    tripId,
    amount: 6,
    mode: "PARTIAL",
    nature: "PROVISIONAL",
    acceptances: dualAcceptance(),
    at: 7,
  });
  station.recordObservation({
    instrumentId: "gauge-T1",
    tripId,
    windowStart: 8,
    windowEnd: 9,
    observedAt: 9,
    rawQuantity: 2,
  });
  assert.equal(station.store.investigations.size, 0);
  assert.equal(station.getTripPosition(tripId).pendingQty, 2, "未闭合交割的待核量随证据推进");
});

test("终结结算：未被消耗时补差入账，已被消耗时差额进入调查", () => {
  const unconsumed = setupStation();
  const tripA = tripWithEvidence(unconsumed, { tankQty: 6, truckQty: 9 });
  unconsumed.confirmSettlement({
    tripId: tripA,
    amount: 6,
    mode: "PARTIAL",
    nature: "PROVISIONAL",
    acceptances: dualAcceptance(),
    at: 7,
  });
  unconsumed.recordObservation({
    instrumentId: "gauge-T1",
    tripId: tripA,
    windowStart: 8,
    windowEnd: 9,
    observedAt: 9,
    rawQuantity: 1,
  });
  const beforeA = unconsumed.getTankView("T1").dispatchable;
  unconsumed.finalizeSettlement({ tripId: tripA, finalAmount: 7, acceptances: dualAcceptance(), at: 10 });
  assert.equal(unconsumed.getTankView("T1").dispatchable, beforeA + 1);
  assert.equal(unconsumed.store.investigations.size, 0);
  assert.equal(unconsumed.store.trips.get(tripA).settlementStatus, "FULL");

  const consumed = setupStation();
  const tripB = tripWithEvidence(consumed, { tankQty: 6, truckQty: 9 });
  consumed.confirmSettlement({
    tripId: tripB,
    amount: 6,
    mode: "PARTIAL",
    nature: "PROVISIONAL",
    acceptances: dualAcceptance(),
    at: 7,
  });
  consumed.requestSupply({ orderId: "order-1", stockMin: 3, delivery: "PARTIAL_ALLOWED", primaryTankId: "T1", at: 8 });
  consumed.confirmDispatch("order-1", { tankId: "T1", amount: 12, at: 9 });
  const beforeB = consumed.getTankView("T1").dispatchable;
  consumed.recordObservation({
    instrumentId: "gauge-T1",
    tripId: tripB,
    windowStart: 9,
    windowEnd: 10,
    observedAt: 10,
    rawQuantity: 1,
  });
  consumed.finalizeSettlement({ tripId: tripB, finalAmount: 7, acceptances: dualAcceptance(), at: 11 });
  assert.equal(consumed.getTankView("T1").dispatchable, beforeB, "已承诺量不回写");
  const investigations = [...consumed.store.investigations.values()];
  assert.equal(investigations.length, 1);
  assert.equal(investigations[0].trigger, "LATE_READING", "迟到读数先开调查，终结不重复改写");
  assert.equal(consumed.store.trips.get(tripB).confirmedQty, 6);
});

test("交割闭合后不允许再确认交割", () => {
  const station = setupStation();
  const tripId = tripWithEvidence(station, { tankQty: 6, truckQty: 6 });
  station.confirmSettlement({
    tripId,
    amount: 6,
    mode: "FULL",
    nature: "FINAL",
    acceptances: dualAcceptance(),
    at: 7,
  });
  assert.throws(
    () =>
      station.confirmSettlement({
        tripId,
        amount: 1,
        mode: "PARTIAL",
        nature: "PROVISIONAL",
        acceptances: dualAcceptance(),
        at: 8,
      }),
    (error) => error.code === "SETTLEMENT_ALREADY_FULL",
  );
});
