import { emit, newId, sum, EPSILON } from "../store.mjs";
import { assertDomain } from "../core/errors.mjs";
import { currentGeneration, findGenerationForObservation, getInstrument } from "./instruments.mjs";

/**
 * 记录一次设备观察。观察永远落在产生它的代际与观察区间上，
 * 原始值与按该代际温压补偿参数折算的值同时保留。
 * 同一 messageId 重传只返回首份事实，不生成第二份。
 */
export function recordObservation(store, input) {
  const {
    messageId = null,
    instrumentId,
    epoch = null,
    tripId,
    windowStart,
    windowEnd,
    observedAt,
    receivedAt = observedAt,
    rawQuantity,
    unit = "synthetic",
    source = "LIVE",
  } = input;

  if (messageId != null && store.messageIndex.has(messageId)) {
    const first = store.messageIndex.get(messageId);
    return { observationId: first.observationId ?? null, deduplicated: true };
  }

  const instrument = getInstrument(store, instrumentId);
  assertDomain(
    typeof rawQuantity === "number" && Number.isFinite(rawQuantity),
    "INVALID_QUANTITY",
    "观察值必须是数值",
    { instrumentId },
  );
  const generation = findGenerationForObservation(instrument, { epoch, observedAt });
  assertDomain(generation, "NO_GENERATION_WINDOW", "找不到覆盖该观察时间的仪表代际", {
    instrumentId,
    epoch,
    observedAt,
  });

  const params = generation.compensationParams;
  const compensatedQuantity = rawQuantity * params.factor + params.offset;
  const observation = {
    observationId: newId(store, "obs"),
    messageId,
    instrumentId,
    kind: instrument.kind,
    tankId: instrument.tankId,
    truckId: instrument.truckId,
    generationId: generation.generationId,
    epoch: generation.epoch,
    calibrationVersion: generation.calibrationVersion,
    compensationVersion: generation.compensationVersion,
    tripId,
    windowStart,
    windowEnd,
    observedAt,
    receivedAt,
    rawQuantity,
    compensatedQuantity,
    uncertainty: params.uncertainty,
    unit,
    source,
    staleEpoch: generation !== currentGeneration(instrument),
  };
  store.observations.set(observation.observationId, observation);
  if (messageId != null) {
    store.messageIndex.set(messageId, {
      messageId,
      operation: "meter_sampled",
      deviceId: instrumentId,
      envelopeIds: [],
      observationId: observation.observationId,
    });
  }
  emit(store, "OBSERVATION_RECORDED", observedAt, {
    observationId: observation.observationId,
    tripId,
    instrumentId,
    generationId: generation.generationId,
    epoch: generation.epoch,
    compensatedQuantity,
    source,
    staleEpoch: observation.staleEpoch,
  });
  return { observationId: observation.observationId, deduplicated: false };
}

export function listTripObservations(store, tripId) {
  return [...store.observations.values()].filter((observation) => observation.tripId === tripId);
}

/**
 * 车次交割态势：三方计量各自归集，不互相摊平。
 * - truckEvidenceQty：已证明离开槽车的量
 * - tankEvidenceQty：已证明进入本罐的量
 * - inLineQty：仍在共用管线、保留给本车次的量
 * - pendingQty：已入罐但尚未确认交割的量
 * - explainableRange：三方补偿后口径的共同可解释区间
 */
export function computeTripPosition(store, tripId) {
  const trip = store.trips.get(tripId);
  assertDomain(trip, "TRIP_NOT_FOUND", `未知车次：${tripId}`);
  const observations = listTripObservations(store, tripId);

  const perSource = [];
  const groups = new Map();
  for (const observation of observations) {
    const key = `${observation.instrumentId}|${observation.generationId}`;
    if (!groups.has(key)) {
      groups.set(key, {
        instrumentId: observation.instrumentId,
        kind: observation.kind,
        generationId: observation.generationId,
        epoch: observation.epoch,
        calibrationVersion: observation.calibrationVersion,
        compensationVersion: observation.compensationVersion,
        windows: [],
        quantity: 0,
        uncertainty: 0,
        sources: new Set(),
        stale: false,
      });
    }
    const group = groups.get(key);
    group.windows.push([observation.windowStart, observation.windowEnd]);
    group.quantity += observation.compensatedQuantity;
    group.uncertainty += observation.uncertainty;
    group.sources.add(observation.source);
    group.stale = group.stale || observation.staleEpoch;
  }
  for (const group of groups.values()) {
    perSource.push({ ...group, sources: [...group.sources] });
  }

  const kindOf = (kind) =>
    perSource.filter((entry) => {
      if (entry.kind !== kind) return false;
      if (kind === "tank_gauge" && trip.tankId != null) {
        const instrument = store.instruments.get(entry.instrumentId);
        return instrument.tankId === trip.tankId;
      }
      return true;
    });

  const truckEvidenceQty = sum(kindOf("truck_meter"), (e) => e.quantity);
  const tankEvidenceQty = sum(kindOf("tank_gauge"), (e) => e.quantity);
  const controllerEvidenceQty = sum(kindOf("unloading_controller"), (e) => e.quantity);

  const totals = [
    { kind: "truck_meter", quantity: truckEvidenceQty, uncertainty: sum(kindOf("truck_meter"), (e) => e.uncertainty) },
    { kind: "tank_gauge", quantity: tankEvidenceQty, uncertainty: sum(kindOf("tank_gauge"), (e) => e.uncertainty) },
    {
      kind: "unloading_controller",
      quantity: controllerEvidenceQty,
      uncertainty: sum(kindOf("unloading_controller"), (e) => e.uncertainty),
    },
  ].filter((entry) => entry.quantity !== 0 || entry.uncertainty !== 0);

  let explainableRange = null;
  if (totals.length > 0) {
    const low = Math.max(...totals.map((entry) => entry.quantity - entry.uncertainty));
    const high = Math.min(...totals.map((entry) => entry.quantity + entry.uncertainty));
    explainableRange = { low, high, consistent: low <= high + EPSILON, basis: totals };
  }

  const confirmedQty = trip.confirmedQty;
  return {
    tripId,
    tankId: trip.tankId,
    truckEvidenceQty,
    tankEvidenceQty,
    controllerEvidenceQty,
    confirmedQty,
    inLineQty: Math.max(0, truckEvidenceQty - tankEvidenceQty),
    pendingQty: Math.max(0, tankEvidenceQty - confirmedQty),
    perSource,
    explainableRange,
  };
}
