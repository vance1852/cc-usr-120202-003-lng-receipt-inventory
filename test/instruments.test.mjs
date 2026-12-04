import test from "node:test";
import assert from "node:assert/strict";
import { setupStation, openTrip } from "./helpers.mjs";

test("仪表替换保留各自代际与观察区间，补传回填到原代际", () => {
  const station = setupStation();
  openTrip(station);

  station.recordObservation({
    instrumentId: "gauge-T1",
    tripId: "trip-1",
    windowStart: 4,
    windowEnd: 5,
    observedAt: 5,
    rawQuantity: 3,
  });
  station.replaceInstrument("gauge-T1", {
    at: 10,
    epoch: "e-g2",
    calibrationVersion: "cal-2",
    compensationVersion: "comp-2",
  });
  // 离线缓存补传：观察时间在旧代际区间内，按旧代际入账
  station.recordObservation({
    instrumentId: "gauge-T1",
    epoch: "e-g1",
    tripId: "trip-1",
    windowStart: 6,
    windowEnd: 7,
    observedAt: 7,
    receivedAt: 12,
    rawQuantity: 2,
    source: "BACKFILL",
  });
  station.recordObservation({
    instrumentId: "gauge-T1",
    tripId: "trip-1",
    windowStart: 11,
    windowEnd: 12,
    observedAt: 12,
    rawQuantity: 1,
  });

  const position = station.getTripPosition("trip-1");
  const gaugeEntries = position.perSource.filter((entry) => entry.instrumentId === "gauge-T1");
  assert.equal(gaugeEntries.length, 2, "两个代际各自归集，不合并摊平");
  const oldGen = gaugeEntries.find((entry) => entry.calibrationVersion === "cal-1");
  const newGen = gaugeEntries.find((entry) => entry.calibrationVersion === "cal-2");
  assert.equal(oldGen.quantity, 5);
  assert.deepEqual(oldGen.sources, ["LIVE", "BACKFILL"]);
  assert.equal(oldGen.stale, true, "补传落在非当前代际，应标记");
  assert.equal(newGen.quantity, 1);
  assert.equal(position.tankEvidenceQty, 6);
});

test("校验中的仪表不具备接卸资格，校验结束后开启新代际", () => {
  const station = setupStation();
  station.registerTrip({
    tripId: "trip-1",
    truckId: "truck-1",
    supplyBatch: "batch-1",
    allowedTankIds: ["T1"],
    at: 1,
  });
  station.enterCalibration("gauge-T1", { at: 2 });
  assert.throws(
    () => station.grantPermit("trip-1", { tankId: "T1", at: 3 }),
    (error) => error.code === "EQUIPMENT_NOT_QUALIFIED",
  );
  station.exitCalibration("gauge-T1", {
    at: 4,
    epoch: "e-g2",
    calibrationVersion: "cal-2",
    compensationVersion: "comp-1",
  });
  const permit = station.grantPermit("trip-1", { tankId: "T1", at: 5 });
  const gaugeSnapshot = permit.equipmentSnapshot.find((entry) => entry.instrumentId === "gauge-T1");
  assert.equal(gaugeSnapshot.calibrationVersion, "cal-2", "许可快照锁定新校准版本");
});

test("代际序号不可沿用", () => {
  const station = setupStation();
  assert.throws(
    () =>
      station.replaceInstrument("gauge-T1", {
        at: 10,
        epoch: "e-g1",
        calibrationVersion: "cal-2",
        compensationVersion: "comp-2",
      }),
    (error) => error.code === "EPOCH_REUSED",
  );
});

test("离线期间资格暂停，恢复后同一代际继续", () => {
  const station = setupStation();
  station.setInstrumentOffline("gauge-T1", { at: 5, offline: true });
  station.registerTrip({
    tripId: "trip-1",
    truckId: "truck-1",
    supplyBatch: "batch-1",
    allowedTankIds: ["T1"],
    at: 6,
  });
  assert.throws(
    () => station.grantPermit("trip-1", { tankId: "T1", at: 7 }),
    (error) => error.code === "EQUIPMENT_NOT_QUALIFIED",
  );
  station.setInstrumentOffline("gauge-T1", { at: 8, offline: false });
  const permit = station.grantPermit("trip-1", { tankId: "T1", at: 9 });
  assert.equal(permit.equipmentSnapshot.find((e) => e.instrumentId === "gauge-T1").epoch, "e-g1");
});
