import test from "node:test";
import assert from "node:assert/strict";
import { createStation } from "../src/domain/station.mjs";

/**
 * 另一组车次与计量资料：验证查询能还原接卸阶段、校准与补偿版本、
 * 共同可解释区间、库存影响与下一办理人，而不是只输出两组数值的差。
 */
function buildSecondDataset() {
  const station = createStation();
  station.registerActor({ actorId: "op-9", role: "receiving_operator" });
  station.registerActor({ actorId: "owner-9", role: "cargo_owner" });
  station.registerActor({ actorId: "clerk-9", role: "settlement_clerk" });
  station.registerTank({ tankId: "T9", capacity: 60, initialStock: 0, at: 0 });
  station.registerInstrument({
    instrumentId: "gauge-T9",
    kind: "tank_gauge",
    tankId: "T9",
    epoch: "t9-g1",
    calibrationVersion: "cal-A",
    compensationVersion: "comp-A",
    compensationParams: { uncertainty: 1 },
    at: 0,
  });
  station.registerInstrument({
    instrumentId: "meter-truck-9",
    kind: "truck_meter",
    truckId: "truck-9",
    epoch: "t9-m1",
    calibrationVersion: "cal-A",
    compensationVersion: "comp-A",
    compensationParams: { uncertainty: 1 },
    at: 0,
  });
  station.registerInstrument({
    instrumentId: "ctrl-9",
    kind: "unloading_controller",
    epoch: "t9-c1",
    calibrationVersion: "cal-A",
    compensationVersion: "comp-A",
    at: 0,
  });

  station.registerTrip({
    tripId: "trip-9",
    truckId: "truck-9",
    supplyBatch: "batch-9",
    qualityRange: {},
    allowedTankIds: ["T9"],
    at: 1,
  });
  station.grantPermit("trip-9", { tankId: "T9", at: 2, actorId: "op-9" });
  station.startUnloading("trip-9", { at: 3, actorId: "op-9" });
  station.recordObservation({ instrumentId: "gauge-T9", tripId: "trip-9", windowStart: 3, windowEnd: 4, observedAt: 4, rawQuantity: 4 });
  station.recordObservation({ instrumentId: "meter-truck-9", tripId: "trip-9", windowStart: 3, windowEnd: 4, observedAt: 4, rawQuantity: 8 });
  station.replaceInstrument("gauge-T9", { at: 5, epoch: "t9-g2", calibrationVersion: "cal-B", compensationVersion: "comp-A", compensationParams: { uncertainty: 1 } });
  station.recordObservation({ instrumentId: "gauge-T9", tripId: "trip-9", windowStart: 5, windowEnd: 6, observedAt: 6, rawQuantity: 2 });
  station.pauseUnloading("trip-9", { reason: "SAFETY_INTERLOCK", at: 7 });
  station.confirmSettlement({
    tripId: "trip-9",
    amount: 6,
    mode: "PARTIAL",
    nature: "PROVISIONAL",
    acceptances: { station: "op-9", cargoOwner: "owner-9" },
    at: 8,
  });
  station.requestSupply({ orderId: "order-X", stockMin: 3, delivery: "PARTIAL_ALLOWED", primaryTankId: "T9", at: 9 });
  station.confirmDispatch("order-X", { tankId: "T9", amount: 3, at: 9 });
  station.recordObservation({
    instrumentId: "gauge-T9",
    tripId: "trip-9",
    windowStart: 9,
    windowEnd: 10,
    observedAt: 10,
    rawQuantity: 1,
    source: "CORRECTION",
  });
  return station;
}

test("还原接卸阶段时间线", () => {
  const station = buildSecondDataset();
  const report = station.reconstructTrip("trip-9");
  const labels = report.phases.map((phase) => phase.label);
  for (const expected of ["车次接入", "卸液许可", "开始接卸", "暂停接卸", "交割确认", "差异调查开立"]) {
    assert.ok(labels.includes(expected), `缺少阶段：${expected}`);
  }
  const pause = report.phases.find((phase) => phase.phase === "UNLOADING_PAUSED");
  assert.equal(pause.detail.reason, "SAFETY_INTERLOCK");
});

test("还原使用过的校准与补偿版本，代际不合并", () => {
  const station = buildSecondDataset();
  const report = station.reconstructTrip("trip-9");
  const calibrationVersions = new Set(report.versionsUsed.map((entry) => entry.calibrationVersion));
  assert.ok(calibrationVersions.has("cal-A"));
  assert.ok(calibrationVersions.has("cal-B"));
  const gaugeEntries = report.perSource.filter((entry) => entry.instrumentId === "gauge-T9");
  assert.equal(gaugeEntries.length, 2, "两个代际的观察各自保留");
  assert.deepEqual(
    gaugeEntries.map((entry) => [entry.calibrationVersion, entry.quantity]).sort(),
    [["cal-A", 4], ["cal-B", 3]],
  );
});

test("给出共同可解释区间与库存影响，而非只输出差值", () => {
  const station = buildSecondDataset();
  const report = station.reconstructTrip("trip-9");
  assert.equal(report.explainableRange.consistent, true);
  assert.equal(report.position.confirmedQty, 6);
  assert.equal(report.position.inLineQty, 1, "8 离车 - 7 入罐 = 1 在途");
  assert.equal(report.position.pendingQty, 1);
  assert.equal(report.inventoryImpact.dispatchable, 3);
  assert.equal(report.inventoryImpact.inTransit, 1);
  assert.equal(report.inventoryImpact.pendingVerification, 1);
  assert.equal(report.investigations.length, 1);
  assert.equal(report.investigations[0].delta, 1);
});

test("指出下一办理人", () => {
  const station = buildSecondDataset();
  const report = station.reconstructTrip("trip-9");
  assert.equal(report.nextHandler.role, "settlement_clerk");
  assert.equal(report.nextHandler.action, "差异调查复核");
  const worklist = station.stationWorklist();
  assert.ok(worklist.some((item) => item.role === "settlement_clerk" && item.action === "差异调查复核"));
});
