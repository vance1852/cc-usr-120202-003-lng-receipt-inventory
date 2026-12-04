import test from "node:test";
import assert from "node:assert/strict";
import { setupStation, openTrip, dualAcceptance, ROLES } from "./helpers.mjs";

function settleProvisional(station, tripId, amount, at = 7) {
  return station.confirmSettlement({
    tripId,
    amount,
    mode: "PARTIAL",
    nature: "PROVISIONAL",
    acceptances: dualAcceptance(),
    at,
  });
}

test("调度单登记幂等，发气校验最小量、整单规则与截止时间", () => {
  const station = setupStation();
  station.requestSupply({ orderId: "o-1", amount: 8, stockMin: 5, delivery: "FULL_ONLY", primaryTankId: "T1", deadline: 20, at: 1 });
  const again = station.requestSupply({ orderId: "o-1", amount: 8, stockMin: 5, delivery: "FULL_ONLY", at: 2 });
  assert.equal(again.deduplicated, true);

  assert.throws(
    () => station.confirmDispatch("o-1", { tankId: "T1", amount: 4, at: 10 }),
    (error) => error.code === "BELOW_STOCK_MIN",
  );
  assert.throws(
    () => station.confirmDispatch("o-1", { tankId: "T1", amount: 6, at: 10 }),
    (error) => error.code === "FULL_ONLY_VIOLATION",
  );
  assert.throws(
    () => station.confirmDispatch("o-1", { tankId: "T1", amount: 8, at: 21 }),
    (error) => error.code === "ORDER_DEADLINE_PASSED",
  );
  station.confirmDispatch("o-1", { tankId: "T1", amount: 8, at: 19 });
  assert.equal(station.getTankView("T1").dispatchable, 2);
});

test("在途管线量保留给原车次，不能被另一张单使用", () => {
  const station = setupStation();
  const tripId = openTrip(station);
  station.recordObservation({
    instrumentId: "meter-truck-1",
    tripId,
    windowStart: 4,
    windowEnd: 5,
    observedAt: 5,
    rawQuantity: 5,
  });
  station.pauseUnloading(tripId, { reason: "PUMP_STOPPED", at: 6 });
  const view = station.getTankView("T1");
  assert.equal(view.inTransit, 5);
  assert.equal(view.dispatchable, 10, "在途量不计入可调度");

  station.requestSupply({ orderId: "o-2", amount: 12, stockMin: 1, delivery: "FULL_ONLY", primaryTankId: "T1", at: 7 });
  assert.throws(
    () => station.confirmDispatch("o-2", { tankId: "T1", amount: 12, at: 8 }),
    (error) => error.code === "INSUFFICIENT_DISPATCHABLE",
  );
});

test("承诺依赖临时结算时可追查，未动用临时结算则无依赖", () => {
  const station = setupStation();
  const tripId = openTrip(station);
  station.recordObservation({
    instrumentId: "gauge-T1",
    tripId,
    windowStart: 4,
    windowEnd: 5,
    observedAt: 5,
    rawQuantity: 6,
  });
  station.pauseUnloading(tripId, { reason: "PUMP_STOPPED", at: 6 });
  const settlement = settleProvisional(station, tripId, 6);

  station.requestSupply({ orderId: "o-own", stockMin: 1, delivery: "PARTIAL_ALLOWED", primaryTankId: "T1", at: 8 });
  station.confirmDispatch("o-own", { tankId: "T1", amount: 10, at: 9 });
  const own = [...station.store.commitments.values()].find((c) => c.orderId === "o-own");
  assert.deepEqual(own.dependsOn, [], "自有库存覆盖时不依赖临时结算");

  station.requestSupply({ orderId: "o-mix", stockMin: 1, delivery: "PARTIAL_ALLOWED", primaryTankId: "T1", at: 10 });
  station.confirmDispatch("o-mix", { tankId: "T1", amount: 4, at: 11 });
  const mixed = [...station.store.commitments.values()].find((c) => c.orderId === "o-mix");
  assert.deepEqual(mixed.dependsOn, [settlement.settlementId], "动用临时结算量的承诺必须记录依赖");
});

test("改罐必须看到该罐实际余量与有效设备资格", () => {
  const station = setupStation();
  station.registerTank({ tankId: "T2", capacity: 50, initialStock: 8, at: 1 });
  station.registerInstrument({
    instrumentId: "gauge-T2",
    kind: "tank_gauge",
    tankId: "T2",
    epoch: "e-g2",
    calibrationVersion: "cal-1",
    compensationVersion: "comp-1",
    at: 1,
  });
  station.requestSupply({
    orderId: "o-3",
    amount: 6,
    stockMin: 3,
    delivery: "PARTIAL_ALLOWED",
    primaryTankId: "T1",
    at: 2,
  });
  assert.throws(
    () => station.confirmDispatch("o-3", { tankId: "T2", amount: 6, at: 3 }),
    (error) => error.code === "TANK_CHANGE_NOT_ALLOWED",
  );

  const order = station.store.orders.get("o-3");
  order.allowTankChange = true;
  order.candidateTankIds.push("T3");
  assert.throws(
    () => station.confirmDispatch("o-3", { tankId: "T2", amount: 6, at: 3 }),
    (error) => error.code === "TANK_NOT_CANDIDATE",
  );
  order.candidateTankIds.push("T2");

  station.setInstrumentOffline("gauge-T2", { at: 4, offline: true });
  assert.throws(
    () => station.confirmDispatch("o-3", { tankId: "T2", amount: 6, at: 5 }),
    (error) => error.code === "EQUIPMENT_NOT_QUALIFIED",
  );
  station.setInstrumentOffline("gauge-T2", { at: 6, offline: false });

  const { commitment } = station.confirmDispatch("o-3", { tankId: "T2", amount: 6, at: 7, execute: false });
  assert.equal(commitment.replacement, true);
  assert.equal(station.getTankView("T2").dispatchable, 2, "改罐占用立即扣减可调度量");
  assert.equal(station.getTankView("T2").committedPending, 6);

  station.executeCommitment(commitment.commitmentId, { at: 8, actorId: ROLES.planner });
  assert.equal(station.getTankView("T2").bookPhysical, 2);
  assert.equal(station.store.orders.get("o-3").replacedTo, "T2");
});

test("改罐目标罐余量不足同样被拒绝", () => {
  const station = setupStation();
  station.registerTank({ tankId: "T2", capacity: 50, initialStock: 2, at: 1 });
  station.registerInstrument({
    instrumentId: "gauge-T2",
    kind: "tank_gauge",
    tankId: "T2",
    epoch: "e-g2",
    calibrationVersion: "cal-1",
    compensationVersion: "comp-1",
    at: 1,
  });
  station.requestSupply({
    orderId: "o-4",
    amount: 6,
    stockMin: 3,
    delivery: "PARTIAL_ALLOWED",
    primaryTankId: "T1",
    candidateTankIds: ["T2"],
    at: 2,
  });
  station.store.orders.get("o-4").allowTankChange = true;
  assert.throws(
    () => station.confirmDispatch("o-4", { tankId: "T2", amount: 6, at: 3 }),
    (error) => error.code === "INSUFFICIENT_DISPATCHABLE",
  );
});
