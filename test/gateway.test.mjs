import test from "node:test";
import assert from "node:assert/strict";
import { setupStation, openTrip, dualAcceptance } from "./helpers.mjs";

function envelope(overrides) {
  return {
    envelopeId: "env-1",
    messageId: "msg-1",
    deviceId: "meter-truck-1",
    deviceEpoch: "e-m1",
    reportedBy: "op-1",
    operation: "meter_sampled",
    sequence: 1,
    observedAt: 10,
    receivedAt: 10,
    payload: {},
    ...overrides,
  };
}

test("合成消息入口：车次开立、计量、暂停、仪表替换", () => {
  const station = setupStation();
  const opened = station.ingestMessage(
    envelope({
      envelopeId: "env-1",
      messageId: "msg-open",
      operation: "receipt_opened",
      payload: { tripId: "trip-9", truckId: "truck-1", supplyBatch: "batch-9", allowedTankIds: ["T1"] },
    }),
  );
  assert.equal(opened.deduplicated, false);
  assert.equal(station.store.trips.get("trip-9").status, "REGISTERED");

  station.grantPermit("trip-9", { tankId: "T1", at: 11, actorId: "op-1" });
  station.startUnloading("trip-9", { at: 12, actorId: "op-1" });

  station.ingestMessage(
    envelope({
      envelopeId: "env-2",
      messageId: "msg-meter",
      deviceId: "gauge-T1",
      deviceEpoch: "e-g1",
      payload: { tripId: "trip-9", windowStart: 12, windowEnd: 13, quantity: 5 },
      observedAt: 13,
    }),
  );
  assert.equal(station.getTripPosition("trip-9").tankEvidenceQty, 5);

  station.ingestMessage(
    envelope({
      envelopeId: "env-3",
      messageId: "msg-pause",
      deviceId: "ctrl-1",
      deviceEpoch: "e-c1",
      operation: "unloading_paused",
      payload: { tripId: "trip-9", reason: "SAFETY_INTERLOCK" },
      observedAt: 14,
    }),
  );
  assert.equal(station.store.trips.get("trip-9").status, "PAUSED");

  station.ingestMessage(
    envelope({
      envelopeId: "env-4",
      messageId: "msg-replace",
      deviceId: "gauge-T1",
      deviceEpoch: "e-g1",
      operation: "instrument_replaced",
      payload: { newEpoch: "e-g2", calibrationVersion: "cal-2", compensationVersion: "comp-2" },
      observedAt: 15,
    }),
  );
  const gauge = station.store.instruments.get("gauge-T1");
  assert.equal(gauge.generations.length, 2);
  assert.equal(gauge.generations[0].status, "RETIRED");
  assert.equal(gauge.generations[1].calibrationVersion, "cal-2");
});

test("同一 messageId 经不同链路重复到达只登记封装，不生成第二份事实", () => {
  const station = setupStation();
  openTrip(station);
  const first = station.ingestMessage(
    envelope({
      envelopeId: "env-1",
      messageId: "msg-dup",
      deviceId: "gauge-T1",
      deviceEpoch: "e-g1",
      payload: { tripId: "trip-1", windowStart: 4, windowEnd: 5, quantity: 4 },
      observedAt: 5,
    }),
  );
  const second = station.ingestMessage(
    envelope({
      envelopeId: "env-2",
      messageId: "msg-dup",
      deviceId: "gauge-T1",
      deviceEpoch: "e-g1",
      payload: { tripId: "trip-1", windowStart: 4, windowEnd: 5, quantity: 4 },
      observedAt: 5,
      receivedAt: 6,
    }),
  );
  assert.equal(first.deduplicated, false);
  assert.equal(second.deduplicated, true);
  assert.equal(station.getTripPosition("trip-1").tankEvidenceQty, 4, "重传不得重复增加计量");
  const entry = station.store.messageIndex.get("msg-dup");
  assert.deepEqual(entry.envelopeIds, ["env-1", "env-2"]);
});

test("入口校验：未知设备、重复封装、未知操作", () => {
  const station = setupStation();
  assert.throws(
    () => station.ingestMessage(envelope({ deviceId: "ghost" })),
    (error) => error.code === "UNKNOWN_DEVICE",
  );
  assert.throws(
    () => station.ingestMessage(envelope({ operation: "self_destruct" })),
    (error) => error.code === "UNKNOWN_OPERATION",
  );
  station.ingestMessage(
    envelope({
      operation: "receipt_opened",
      payload: { tripId: "trip-1", truckId: "truck-1", supplyBatch: "b", allowedTankIds: ["T1"] },
    }),
  );
  assert.throws(
    () =>
      station.ingestMessage(
        envelope({
          messageId: "msg-other",
          operation: "receipt_opened",
          payload: { tripId: "trip-2", truckId: "truck-1", supplyBatch: "b", allowedTankIds: ["T1"] },
        }),
      ),
    (error) => error.code === "DUPLICATE_ENVELOPE",
  );
});

test("结算复核消息可以结案差异调查", () => {
  const station = setupStation();
  openTrip(station);
  station.recordObservation({
    instrumentId: "gauge-T1",
    tripId: "trip-1",
    windowStart: 4,
    windowEnd: 5,
    observedAt: 5,
    rawQuantity: 6,
  });
  station.pauseUnloading("trip-1", { reason: "PUMP_STOPPED", at: 6 });
  station.confirmSettlement({
    tripId: "trip-1",
    amount: 6,
    mode: "PARTIAL",
    nature: "PROVISIONAL",
    acceptances: dualAcceptance(),
    at: 7,
  });
  station.requestSupply({ orderId: "order-1", stockMin: 3, delivery: "PARTIAL_ALLOWED", primaryTankId: "T1", at: 8 });
  station.confirmDispatch("order-1", { tankId: "T1", amount: 12, at: 9 });
  station.recordObservation({
    instrumentId: "gauge-T1",
    tripId: "trip-1",
    windowStart: 9,
    windowEnd: 10,
    observedAt: 10,
    rawQuantity: 1,
    source: "CORRECTION",
  });
  const [investigation] = station.store.investigations.values();
  assert.equal(investigation.status, "OPEN");
  station.ingestMessage(
    envelope({
      envelopeId: "env-99",
      messageId: "msg-review",
      deviceId: "ctrl-1",
      deviceEpoch: "e-c1",
      operation: "settlement_reviewed",
      reportedBy: "clerk-1",
      payload: { investigationId: investigation.investigationId, decision: "ACCEPT" },
      observedAt: 11,
    }),
  );
  assert.equal(investigation.status, "RESOLVED");
  assert.equal(station.getTankView("T1").dispatchable, 10 + 6 - 12 + 1);
});
