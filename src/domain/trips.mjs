import { emit } from "../store.mjs";
import { assertDomain } from "../core/errors.mjs";
import { checkEquipmentQualification } from "./instruments.mjs";
import { computeTankView, getTank } from "./inventory.mjs";

export const PAUSE_REASONS = [
  "TANK_UPPER_LIMIT",
  "QUALITY_EVIDENCE_CHANGED",
  "SAFETY_INTERLOCK",
  "PUMP_STOPPED",
  "OPERATOR",
];

export function registerActor(store, { actorId, role, label = null }) {
  assertDomain(!store.actors.has(actorId), "ACTOR_EXISTS", `角色已登记：${actorId}`);
  const actor = { actorId, role, label: label ?? actorId };
  store.actors.set(actorId, actor);
  return actor;
}

/**
 * 车次接入：供货批次、品质范围、允许接卸储罐缺一不可。
 * 相同 tripId 与相同资料重传视为同一车次；资料不一致则冲突。
 */
export function registerTrip(store, input) {
  const { tripId, truckId, supplyBatch, qualityRange = {}, allowedTankIds, declaredQuantity = null, at } = input;
  assertDomain(Array.isArray(allowedTankIds) && allowedTankIds.length > 0, "INVALID_TRIP", "车次必须给出允许接卸的储罐");
  assertDomain(supplyBatch, "INVALID_TRIP", "车次必须给出供货批次");
  const existing = store.trips.get(tripId);
  if (existing) {
    const same =
      existing.truckId === truckId &&
      existing.supplyBatch === supplyBatch &&
      JSON.stringify(existing.allowedTankIds) === JSON.stringify(allowedTankIds);
    assertDomain(same, "TRIP_CONFLICT", "相同车次号但资料不一致", { tripId });
    return { trip: existing, deduplicated: true };
  }
  const trip = {
    tripId,
    truckId,
    supplyBatch,
    qualityRange,
    allowedTankIds: [...allowedTankIds],
    declaredQuantity,
    status: "REGISTERED",
    tankId: null,
    permit: null,
    pauseReason: null,
    qualityOk: true,
    confirmedQty: 0,
    settlementStatus: "NONE",
    meta: {},
    registeredAt: at,
  };
  store.trips.set(tripId, trip);
  emit(store, "TRIP_REGISTERED", at, { tripId, truckId, supplyBatch, allowedTankIds: trip.allowedTankIds });
  return { trip, deduplicated: false };
}

export function getTrip(store, tripId) {
  const trip = store.trips.get(tripId);
  assertDomain(trip, "TRIP_NOT_FOUND", `未知车次：${tripId}`);
  return trip;
}

/**
 * 卸液许可：确认储罐余量与设备资格后才发放。
 * 许可快照锁定当时有效的校准与补偿版本。
 */
export function grantPermit(store, tripId, { tankId, at, actorId = null }) {
  const trip = getTrip(store, tripId);
  assertDomain(trip.status === "REGISTERED", "INVALID_STATE", `车次状态不允许发放许可：${trip.status}`, { tripId });
  assertDomain(trip.allowedTankIds.includes(tankId), "TANK_NOT_ALLOWED", "该罐不在车次允许接卸之列", {
    tripId,
    tankId,
  });
  const tank = getTank(store, tankId);
  const view = computeTankView(store, tankId);
  const remaining = tank.capacity - (view.bookPhysical + view.pendingVerification);
  assertDomain(remaining > 0, "INSUFFICIENT_CAPACITY", "储罐余量不足，不能开始接卸", { tankId, remaining });
  if (trip.declaredQuantity != null) {
    assertDomain(remaining >= trip.declaredQuantity, "INSUFFICIENT_CAPACITY", "储罐余量小于车次申报量", {
      tankId,
      remaining,
      declaredQuantity: trip.declaredQuantity,
    });
  }
  const qualification = checkEquipmentQualification(store, { tankId, truckId: trip.truckId });
  assertDomain(qualification.qualified, "EQUIPMENT_NOT_QUALIFIED", "设备资格不满足接卸条件", {
    problems: qualification.problems,
  });
  trip.status = "PERMITTED";
  trip.tankId = tankId;
  trip.permit = {
    tankId,
    grantedAt: at,
    grantedBy: actorId,
    remainingCapacity: remaining,
    equipmentSnapshot: qualification.snapshot,
  };
  emit(store, "PERMIT_GRANTED", at, { tripId, tankId, actorId, equipmentSnapshot: qualification.snapshot });
  return trip.permit;
}

/**
 * 开始接卸。只表示泵送开始，不代表任何货权已经转移。
 */
export function startUnloading(store, tripId, { at, actorId = null }) {
  const trip = getTrip(store, tripId);
  assertDomain(trip.status === "PERMITTED", "INVALID_STATE", `车次状态不允许开始接卸：${trip.status}`, { tripId });
  const qualification = checkEquipmentQualification(store, { tankId: trip.tankId, truckId: trip.truckId });
  assertDomain(qualification.qualified, "EQUIPMENT_NOT_QUALIFIED", "许可后设备资格已变化，不能开始", {
    problems: qualification.problems,
  });
  trip.status = "UNLOADING";
  emit(store, "UNLOADING_STARTED", at, { tripId, tankId: trip.tankId, actorId });
  return trip;
}

/**
 * 暂停接卸：储罐上限、品质证据变化、安全联锁或停泵。
 * 停泵不代表管线残液已归属。
 */
export function pauseUnloading(store, tripId, { reason, at, actorId = null, note = null }) {
  const trip = getTrip(store, tripId);
  assertDomain(PAUSE_REASONS.includes(reason), "INVALID_PAUSE_REASON", `未知暂停原因：${reason}`);
  assertDomain(trip.status === "UNLOADING", "INVALID_STATE", `车次状态不允许暂停：${trip.status}`, { tripId });
  trip.status = "PAUSED";
  trip.pauseReason = reason;
  emit(store, "UNLOADING_PAUSED", at, { tripId, reason, actorId, note });
  return trip;
}

/**
 * 恢复原车次：重新核验设备资格；品质原因暂停的必须先有合格证据。
 */
export function resumeUnloading(store, tripId, { at, actorId = null }) {
  const trip = getTrip(store, tripId);
  assertDomain(trip.status === "PAUSED", "INVALID_STATE", `车次状态不允许恢复：${trip.status}`, { tripId });
  const qualification = checkEquipmentQualification(store, { tankId: trip.tankId, truckId: trip.truckId });
  assertDomain(qualification.qualified, "EQUIPMENT_NOT_QUALIFIED", "设备资格未恢复，不能恢复接卸", {
    problems: qualification.problems,
  });
  if (trip.pauseReason === "QUALITY_EVIDENCE_CHANGED") {
    assertDomain(trip.qualityOk, "QUALITY_NOT_CONFIRMED", "品质证据仍超出车次品质范围，不能恢复", { tripId });
  }
  trip.status = "UNLOADING";
  trip.pauseReason = null;
  emit(store, "UNLOADING_RESUMED", at, { tripId, actorId });
  return trip;
}

export function terminateUnloading(store, tripId, { at, actorId = null, note = null }) {
  const trip = getTrip(store, tripId);
  assertDomain(
    trip.status === "UNLOADING" || trip.status === "PAUSED",
    "INVALID_STATE",
    `车次状态不允许终止：${trip.status}`,
    { tripId },
  );
  trip.status = "TERMINATED";
  emit(store, "UNLOADING_TERMINATED", at, { tripId, actorId, note });
  return trip;
}

/**
 * 终止后的人工复核，由结算人员办理。
 */
export function reviewTermination(store, tripId, { at, actorId, note = null }) {
  const trip = getTrip(store, tripId);
  assertDomain(trip.status === "TERMINATED", "INVALID_STATE", `车次不在待复核状态：${trip.status}`, { tripId });
  const actor = store.actors.get(actorId);
  assertDomain(actor, "ACTOR_NOT_FOUND", `未知办理人：${actorId}`);
  assertDomain(actor.role === "settlement_clerk", "ACTOR_ROLE_MISMATCH", "终止复核必须由结算人员办理", {
    actorId,
    role: actor.role,
  });
  trip.status = "CLOSED";
  emit(store, "TERMINATION_REVIEWED", at, { tripId, actorId, note });
  return trip;
}

function withinQualityRange(qualityRange, evidence) {
  for (const [parameter, band] of Object.entries(qualityRange)) {
    if (!Array.isArray(band)) continue;
    const [min, max] = band;
    const value = evidence[parameter];
    if (value == null) return false;
    if (min != null && value < min) return false;
    if (max != null && value > max) return false;
  }
  return true;
}

/**
 * 品质证据到达：超出车次品质范围则自动暂停（品质证据变化）。
 */
export function ingestQualityEvidence(store, tripId, { at, evidence, actorId = null }) {
  const trip = getTrip(store, tripId);
  const within = withinQualityRange(trip.qualityRange, evidence);
  trip.qualityOk = within;
  emit(store, "QUALITY_EVIDENCE_RECORDED", at, { tripId, within, evidence, actorId });
  if (!within && trip.status === "UNLOADING") {
    pauseUnloading(store, tripId, {
      reason: "QUALITY_EVIDENCE_CHANGED",
      at,
      note: "品质证据超出车次品质范围",
    });
  }
  return { within };
}
