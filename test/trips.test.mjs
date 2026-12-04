import test from "node:test";
import assert from "node:assert/strict";
import { setupStation, openTrip, registerAndPermit, ROLES } from "./helpers.mjs";

test("车次接入必须携带供货批次与允许接卸储罐，重传不重复建档", () => {
  const station = setupStation();
  assert.throws(
    () => station.registerTrip({ tripId: "t-x", truckId: "truck-1", allowedTankIds: ["T1"], at: 1 }),
    (error) => error.code === "INVALID_TRIP",
  );
  const input = {
    tripId: "trip-1",
    truckId: "truck-1",
    supplyBatch: "batch-1",
    allowedTankIds: ["T1"],
    at: 1,
  };
  station.registerTrip(input);
  const again = station.registerTrip(input);
  assert.equal(again.deduplicated, true);
  assert.equal(station.store.trips.size, 1);
  assert.throws(
    () => station.registerTrip({ ...input, supplyBatch: "batch-2" }),
    (error) => error.code === "TRIP_CONFLICT",
  );
});

test("卸液许可校验储罐余量、允许罐清单与设备资格", () => {
  const station = setupStation();
  station.registerTrip({
    tripId: "trip-1",
    truckId: "truck-1",
    supplyBatch: "batch-1",
    allowedTankIds: ["T2"],
    declaredQuantity: 5,
    at: 1,
  });
  assert.throws(
    () => station.grantPermit("trip-1", { tankId: "T1", at: 2 }),
    (error) => error.code === "TANK_NOT_ALLOWED",
  );

  station.registerTank({ tankId: "T2", capacity: 8, initialStock: 7, at: 1 });
  station.registerInstrument({
    instrumentId: "gauge-T2",
    kind: "tank_gauge",
    tankId: "T2",
    epoch: "e-g2",
    calibrationVersion: "cal-1",
    compensationVersion: "comp-1",
    at: 1,
  });
  assert.throws(
    () => station.grantPermit("trip-1", { tankId: "T2", at: 2 }),
    (error) => error.code === "INSUFFICIENT_CAPACITY",
  );
});

test("许可后设备资格变化则不允许开始接卸", () => {
  const station = setupStation();
  const tripId = registerAndPermit(station);
  station.setInstrumentOffline("ctrl-1", { at: 3, offline: true });
  assert.throws(
    () => station.startUnloading(tripId, { at: 4 }),
    (error) => error.code === "EQUIPMENT_NOT_QUALIFIED",
  );
});

test("暂停后设备未恢复则不能恢复接卸，恢复后可继续", () => {
  const station = setupStation();
  const tripId = openTrip(station);
  station.pauseUnloading(tripId, { reason: "SAFETY_INTERLOCK", at: 5 });
  station.enterCalibration("meter-truck-1", { at: 6 });
  assert.throws(
    () => station.resumeUnloading(tripId, { at: 7 }),
    (error) => error.code === "EQUIPMENT_NOT_QUALIFIED",
  );
  station.exitCalibration("meter-truck-1", {
    at: 8,
    epoch: "e-m2",
    calibrationVersion: "cal-2",
    compensationVersion: "comp-1",
  });
  station.resumeUnloading(tripId, { at: 9 });
  assert.equal(station.store.trips.get(tripId).status, "UNLOADING");
});

test("品质证据超出范围自动暂停，证据合格前不能恢复", () => {
  const station = setupStation();
  const tripId = openTrip(station);
  station.ingestQualityEvidence(tripId, { at: 5, evidence: { methane: 80 } });
  assert.equal(station.store.trips.get(tripId).status, "PAUSED");
  assert.equal(station.store.trips.get(tripId).pauseReason, "QUALITY_EVIDENCE_CHANGED");
  assert.throws(
    () => station.resumeUnloading(tripId, { at: 6 }),
    (error) => error.code === "QUALITY_NOT_CONFIRMED",
  );
  station.ingestQualityEvidence(tripId, { at: 7, evidence: { methane: 95 } });
  station.resumeUnloading(tripId, { at: 8 });
  assert.equal(station.store.trips.get(tripId).status, "UNLOADING");
});

test("储罐达到上限自动暂停", () => {
  const station = setupStation({ tank: { capacity: 12, initialStock: 10 } });
  const tripId = registerAndPermit(station, { declaredQuantity: null });
  station.startUnloading(tripId, { at: 3 });
  station.recordObservation({
    instrumentId: "gauge-T1",
    tripId,
    windowStart: 4,
    windowEnd: 5,
    observedAt: 5,
    rawQuantity: 2,
  });
  const trip = station.store.trips.get(tripId);
  assert.equal(trip.status, "PAUSED");
  assert.equal(trip.pauseReason, "TANK_UPPER_LIMIT");
});

test("终止后由结算人员人工复核才能关闭", () => {
  const station = setupStation();
  const tripId = openTrip(station);
  station.terminateUnloading(tripId, { at: 5, note: "联锁未复位" });
  assert.throws(
    () => station.reviewTermination(tripId, { at: 6, actorId: ROLES.operator }),
    (error) => error.code === "ACTOR_ROLE_MISMATCH",
  );
  station.reviewTermination(tripId, { at: 7, actorId: ROLES.clerk });
  assert.equal(station.store.trips.get(tripId).status, "CLOSED");
});
