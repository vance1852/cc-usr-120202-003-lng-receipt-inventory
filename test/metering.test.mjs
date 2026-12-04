import test from "node:test";
import assert from "node:assert/strict";
import { setupStation, openTrip } from "./helpers.mjs";

test("同一 messageId 重传只保留首份观察，不重复计量", () => {
  const station = setupStation();
  openTrip(station);
  const input = {
    messageId: "msg-1",
    instrumentId: "gauge-T1",
    tripId: "trip-1",
    windowStart: 4,
    windowEnd: 5,
    observedAt: 5,
    rawQuantity: 4,
  };
  const first = station.recordObservation(input);
  const second = station.recordObservation(input);
  assert.equal(second.deduplicated, true);
  assert.equal(station.getTripPosition("trip-1").tankEvidenceQty, 4);
  assert.equal(first.observationId, second.observationId);
});

test("温压补偿参数影响折算结果，原始值与折算值同时保留", () => {
  const station = setupStation({
    gauge: { compensationParams: { factor: 1.02, offset: 0.1, uncertainty: 0.3 } },
  });
  openTrip(station);
  station.recordObservation({
    instrumentId: "gauge-T1",
    tripId: "trip-1",
    windowStart: 4,
    windowEnd: 5,
    observedAt: 5,
    rawQuantity: 10,
  });
  const [entry] = station.getTripPosition("trip-1").perSource;
  assert.equal(entry.quantity, 10 * 1.02 + 0.1);
  const observation = [...station.store.observations.values()][0];
  assert.equal(observation.rawQuantity, 10);
  assert.equal(observation.compensationVersion, "comp-1");
});

test("共同可解释区间来自三方口径的交集，不一致时如实标记", () => {
  const station = setupStation({
    gauge: { compensationParams: { uncertainty: 0.5 } },
    meter: { compensationParams: { uncertainty: 0.5 } },
  });
  openTrip(station);
  station.recordObservation({
    instrumentId: "meter-truck-1",
    tripId: "trip-1",
    windowStart: 4,
    windowEnd: 5,
    observedAt: 5,
    rawQuantity: 10,
  });
  station.recordObservation({
    instrumentId: "gauge-T1",
    tripId: "trip-1",
    windowStart: 4,
    windowEnd: 5,
    observedAt: 5,
    rawQuantity: 9.6,
  });
  let range = station.getTripPosition("trip-1").explainableRange;
  assert.equal(range.consistent, true);
  assert.equal(range.low, 9.5);
  assert.equal(range.high, 10.1);

  station.recordObservation({
    instrumentId: "ctrl-1",
    tripId: "trip-1",
    windowStart: 4,
    windowEnd: 5,
    observedAt: 5,
    rawQuantity: 12,
  });
  range = station.getTripPosition("trip-1").explainableRange;
  assert.equal(range.consistent, false, "控制器口径超出交集，不得摊平");
});

test("在途量与待核量分别归集", () => {
  const station = setupStation();
  openTrip(station);
  station.recordObservation({
    instrumentId: "meter-truck-1",
    tripId: "trip-1",
    windowStart: 4,
    windowEnd: 5,
    observedAt: 5,
    rawQuantity: 9,
  });
  station.recordObservation({
    instrumentId: "gauge-T1",
    tripId: "trip-1",
    windowStart: 4,
    windowEnd: 5,
    observedAt: 5,
    rawQuantity: 6,
  });
  const position = station.getTripPosition("trip-1");
  assert.equal(position.inLineQty, 3, "已离车未入罐的部分保留在管线");
  assert.equal(position.pendingQty, 6, "已入罐未交割的部分待核");
  assert.equal(position.confirmedQty, 0, "开始接卸不代表货权转移");
});
