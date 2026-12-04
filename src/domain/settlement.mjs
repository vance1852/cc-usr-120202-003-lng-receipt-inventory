import { emit, newId, EPSILON } from "../store.mjs";
import { assertDomain } from "../core/errors.mjs";
import { computeTripPosition } from "./metering.mjs";
import { getTrip } from "./trips.mjs";
import { addMovement, computeTankView, isSettlementConsumed } from "./inventory.mjs";

const SETTLEABLE_STATES = ["UNLOADING", "PAUSED", "TERMINATED", "CLOSED"];

export function listTripSettlements(store, tripId) {
  return [...store.settlements.values()].filter((settlement) => settlement.tripId === tripId);
}

/**
 * 确认交割（可为局部交割）。
 * 只能确认已证明从槽车交付并进入本罐的部分；
 * 局部交割必须由站点与货权方双方接受。
 */
export function confirmSettlement(store, input) {
  const { tripId, amount, mode = "PARTIAL", nature = "PROVISIONAL", acceptances = {}, at } = input;
  const trip = getTrip(store, tripId);
  assertDomain(SETTLEABLE_STATES.includes(trip.status), "INVALID_STATE", `车次状态不允许确认交割：${trip.status}`, {
    tripId,
  });
  assertDomain(trip.settlementStatus !== "FULL", "SETTLEMENT_ALREADY_FULL", "该车次交割已闭合", { tripId });
  assertDomain(typeof amount === "number" && amount > 0, "INVALID_QUANTITY", "交割量必须为正");
  assertDomain(
    acceptances.station && acceptances.cargoOwner && acceptances.station !== acceptances.cargoOwner,
    "DUAL_ACCEPTANCE_REQUIRED",
    "交割必须由站点与货权方双方接受",
  );
  const position = computeTripPosition(store, tripId);
  assertDomain(amount <= position.pendingQty + EPSILON, "AMOUNT_EXCEEDS_EVIDENCE", "交割量超过已证明入罐的量", {
    tripId,
    amount,
    pendingQty: position.pendingQty,
  });

  const settlement = {
    settlementId: newId(store, "stl"),
    tripId,
    tankId: trip.tankId,
    amount,
    mode,
    nature,
    status: "ACTIVE",
    acceptances: { station: acceptances.station, cargoOwner: acceptances.cargoOwner },
    at,
    evidenceSnapshot: {
      tankEvidenceQty: position.tankEvidenceQty,
      truckEvidenceQty: position.truckEvidenceQty,
      inLineQty: position.inLineQty,
      versions: position.perSource.map((entry) => ({
        instrumentId: entry.instrumentId,
        generationId: entry.generationId,
        calibrationVersion: entry.calibrationVersion,
        compensationVersion: entry.compensationVersion,
      })),
    },
  };
  store.settlements.set(settlement.settlementId, settlement);
  trip.confirmedQty += amount;
  trip.settlementStatus = mode === "FULL" ? "FULL" : "PARTIAL";
  addMovement(store, {
    tankId: trip.tankId,
    kind: "SETTLEMENT_IN",
    amount,
    at,
    tripId,
    settlementId: settlement.settlementId,
    provisional: nature === "PROVISIONAL",
    note: nature === "PROVISIONAL" ? "临时结算入罐" : "终结结算入罐",
  });
  emit(store, "SETTLEMENT_CONFIRMED", at, {
    settlementId: settlement.settlementId,
    tripId,
    amount,
    mode,
    nature,
    acceptances: settlement.acceptances,
  });
  return settlement;
}

/**
 * 终结结算。
 * 未被下游承诺消耗的临时结算随可信证据推进；
 * 一旦交割结果已用于发气或结算，差额只能形成差异调查，不能无痕改写。
 */
export function finalizeSettlement(store, input) {
  const { tripId, finalAmount, at, acceptances = {} } = input;
  const trip = getTrip(store, tripId);
  assertDomain(typeof finalAmount === "number" && finalAmount >= 0, "INVALID_QUANTITY", "终结量必须为非负数值");
  const active = listTripSettlements(store, tripId).filter((settlement) => settlement.status === "ACTIVE");
  const provisionals = active.filter((settlement) => settlement.nature === "PROVISIONAL");
  assertDomain(
    !active.some((settlement) => settlement.nature === "FINAL"),
    "SETTLEMENT_ALREADY_FINAL",
    "该车次已有终结结算",
    { tripId },
  );
  if (provisionals.length === 0) {
    return confirmSettlement(store, { tripId, amount: finalAmount, mode: "FULL", nature: "FINAL", acceptances, at });
  }
  assertDomain(
    acceptances.station && acceptances.cargoOwner && acceptances.station !== acceptances.cargoOwner,
    "DUAL_ACCEPTANCE_REQUIRED",
    "终结结算必须由站点与货权方双方接受",
  );

  const delta = finalAmount - trip.confirmedQty;
  const consumed = provisionals.some((settlement) => isSettlementConsumed(store, settlement.settlementId));
  const settlement = {
    settlementId: newId(store, "stl"),
    tripId,
    tankId: trip.tankId,
    amount: finalAmount,
    mode: "FULL",
    nature: "FINAL",
    status: "ACTIVE",
    supersedes: provisionals.map((item) => item.settlementId),
    acceptances: { station: acceptances.station, cargoOwner: acceptances.cargoOwner },
    at,
  };
  store.settlements.set(settlement.settlementId, settlement);
  for (const provisional of provisionals) {
    provisional.status = "SUPERSEDED";
  }
  trip.settlementStatus = "FULL";

  let investigation = null;
  if (Math.abs(delta) <= EPSILON) {
    trip.confirmedQty = finalAmount;
  } else if (consumed) {
    investigation = [...store.investigations.values()].find(
      (item) => item.tripId === tripId && item.status === "OPEN",
    );
    if (investigation) {
      investigation.evidencedQty = finalAmount;
      investigation.delta = finalAmount - investigation.committedQty;
      emit(store, "INVESTIGATION_UPDATED", at, {
        investigationId: investigation.investigationId,
        tripId,
        delta: investigation.delta,
      });
    } else {
      investigation = openInvestigation(store, {
        tripId,
        tankId: trip.tankId,
        trigger: "FINALIZE_DELTA",
        committedQty: trip.confirmedQty,
        evidencedQty: finalAmount,
        delta,
        at,
        note: "终结量与已承诺量不一致，差额进入差异调查",
      });
    }
  } else {
    if (delta > 0) {
      const position = computeTripPosition(store, tripId);
      assertDomain(delta <= position.pendingQty + EPSILON, "AMOUNT_EXCEEDS_EVIDENCE", "终结增量超过已证明入罐的量", {
        tripId,
        delta,
        pendingQty: position.pendingQty,
      });
      addMovement(store, {
        tankId: trip.tankId,
        kind: "SETTLEMENT_IN",
        amount: delta,
        at,
        tripId,
        settlementId: settlement.settlementId,
        provisional: false,
        note: "终结结算补差入罐",
      });
    } else {
      const view = computeTankView(store, trip.tankId);
      assertDomain(view.dispatchable + delta >= -EPSILON, "INSUFFICIENT_DISPATCHABLE", "终结扣减超过可调度库存", {
        tripId,
        delta,
      });
      addMovement(store, {
        tankId: trip.tankId,
        kind: "ADJUSTMENT_OUT",
        amount: -delta,
        at,
        tripId,
        settlementId: settlement.settlementId,
        note: "终结结算扣减",
      });
    }
    trip.confirmedQty = finalAmount;
  }
  emit(store, "SETTLEMENT_FINALIZED", at, {
    settlementId: settlement.settlementId,
    tripId,
    finalAmount,
    delta,
    consumed,
    investigationId: investigation?.investigationId ?? null,
  });
  return { settlement, investigation };
}

export function openInvestigation(store, input) {
  const investigation = {
    investigationId: newId(store, "inv"),
    tripId: input.tripId,
    tankId: input.tankId,
    trigger: input.trigger,
    committedQty: input.committedQty,
    evidencedQty: input.evidencedQty,
    delta: input.delta,
    status: "OPEN",
    at: input.at,
    note: input.note ?? null,
    resolution: null,
  };
  store.investigations.set(investigation.investigationId, investigation);
  emit(store, "INVESTIGATION_OPENED", input.at, { ...investigation });
  return investigation;
}

/**
 * 迟到读数处理。已用于发气/结算的交割只形成差异调查；
 * 尚未闭合的交割不做任何动作，其态势随证据自然推进。
 */
export function handleLateEvidence(store, tripId, at) {
  const trip = getTrip(store, tripId);
  const active = listTripSettlements(store, tripId).filter((settlement) => settlement.status === "ACTIVE");
  if (active.length === 0) return null;
  const consumed = active.some((settlement) => isSettlementConsumed(store, settlement.settlementId));
  const hasFinal = active.some((settlement) => settlement.nature === "FINAL");
  if (!consumed && !hasFinal) return null;

  const position = computeTripPosition(store, tripId);
  const delta = position.tankEvidenceQty - trip.confirmedQty;
  if (delta <= EPSILON) return null;

  const existing = [...store.investigations.values()].find(
    (investigation) => investigation.tripId === tripId && investigation.status === "OPEN",
  );
  if (existing) {
    existing.evidencedQty = position.tankEvidenceQty;
    existing.delta = delta;
    emit(store, "INVESTIGATION_UPDATED", at, {
      investigationId: existing.investigationId,
      tripId,
      delta,
    });
    return existing;
  }
  return openInvestigation(store, {
    tripId,
    tankId: trip.tankId,
    trigger: "LATE_READING",
    committedQty: trip.confirmedQty,
    evidencedQty: position.tankEvidenceQty,
    delta,
    at,
    note: "交割已承诺后收到迟到读数，差额进入差异调查",
  });
}

/**
 * 差异调查只能显式结案：接受则作为新的调整入账，拒绝则关闭。
 * 任何情况下都不回写已承诺的库存。
 */
export function resolveInvestigation(store, investigationId, { accept, at, actorId, note = null }) {
  const investigation = store.investigations.get(investigationId);
  assertDomain(investigation, "INVESTIGATION_NOT_FOUND", `未知差异调查：${investigationId}`);
  assertDomain(investigation.status === "OPEN", "INVALID_STATE", "差异调查已结案", { investigationId });
  let movement = null;
  if (accept && investigation.delta > EPSILON) {
    movement = addMovement(store, {
      tankId: investigation.tankId,
      kind: "ADJUSTMENT_IN",
      amount: investigation.delta,
      at,
      tripId: investigation.tripId,
      investigationId,
      note: note ?? "差异调查确认入账",
    });
  } else if (accept && investigation.delta < -EPSILON) {
    const view = computeTankView(store, investigation.tankId);
    assertDomain(view.dispatchable + investigation.delta >= -EPSILON, "INSUFFICIENT_DISPATCHABLE", "差异扣减超过可调度库存", {
      investigationId,
    });
    movement = addMovement(store, {
      tankId: investigation.tankId,
      kind: "ADJUSTMENT_OUT",
      amount: -investigation.delta,
      at,
      tripId: investigation.tripId,
      investigationId,
      note: note ?? "差异调查确认扣减",
    });
  }
  investigation.status = "RESOLVED";
  investigation.resolution = { accept, at, actorId, movementId: movement?.movementId ?? null, note };
  emit(store, "INVESTIGATION_RESOLVED", at, {
    investigationId,
    accept,
    actorId,
    movementId: movement?.movementId ?? null,
  });
  return investigation;
}
