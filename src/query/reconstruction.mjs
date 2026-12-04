import { computeTripPosition } from "../domain/metering.mjs";
import { computeTankView } from "../domain/inventory.mjs";
import { listTripSettlements } from "../domain/settlement.mjs";
import { getTrip } from "../domain/trips.mjs";

const PHASE_LABELS = {
  TRIP_REGISTERED: "车次接入",
  PERMIT_GRANTED: "卸液许可",
  UNLOADING_STARTED: "开始接卸",
  UNLOADING_PAUSED: "暂停接卸",
  UNLOADING_RESUMED: "恢复接卸",
  UNLOADING_TERMINATED: "终止待复核",
  TERMINATION_REVIEWED: "终止复核完成",
  QUALITY_EVIDENCE_RECORDED: "品质证据",
  SETTLEMENT_CONFIRMED: "交割确认",
  SETTLEMENT_FINALIZED: "交割终结",
  INVESTIGATION_OPENED: "差异调查开立",
  INVESTIGATION_UPDATED: "差异调查更新",
  INVESTIGATION_RESOLVED: "差异调查结案",
};

const PHASE_EVENT_TYPES = new Set(Object.keys(PHASE_LABELS));

/**
 * 还原一个车次的办理全貌：接卸阶段、使用过的校准与补偿版本、
 * 共同可解释的数量范围、库存影响与下一办理人。
 * 绝不只输出两组数值的差。
 */
export function reconstructTrip(store, tripId) {
  const trip = getTrip(store, tripId);
  const position = computeTripPosition(store, tripId);

  const phases = store.events
    .filter((event) => PHASE_EVENT_TYPES.has(event.type) && event.data?.tripId === tripId)
    .map((event) => ({
      seq: event.seq,
      at: event.at,
      phase: event.type,
      label: PHASE_LABELS[event.type],
      detail: event.data,
    }));

  const versionsUsed = [];
  const seen = new Set();
  const pushVersion = (entry) => {
    const key = `${entry.instrumentId}|${entry.generationId ?? ""}|${entry.calibrationVersion}|${entry.compensationVersion}`;
    if (seen.has(key)) return;
    seen.add(key);
    versionsUsed.push(entry);
  };
  for (const entry of position.perSource) {
    pushVersion({
      instrumentId: entry.instrumentId,
      kind: entry.kind,
      generationId: entry.generationId,
      epoch: entry.epoch,
      calibrationVersion: entry.calibrationVersion,
      compensationVersion: entry.compensationVersion,
      origin: "observation",
    });
  }
  for (const entry of trip.permit?.equipmentSnapshot ?? []) {
    pushVersion({ ...entry, origin: "permit" });
  }

  const settlements = listTripSettlements(store, tripId);
  const investigations = [...store.investigations.values()].filter((item) => item.tripId === tripId);

  let inventoryImpact = null;
  if (trip.tankId != null) {
    const view = computeTankView(store, trip.tankId);
    inventoryImpact = {
      tankId: trip.tankId,
      bookPhysical: view.bookPhysical,
      dispatchable: view.dispatchable,
      provisionalIn: view.provisionalIn,
      committedPending: view.committedPending,
      inTransit: view.inTransit,
      pendingVerification: view.pendingVerification,
      openInvestigations: view.openInvestigations.map((item) => item.investigationId),
    };
  }

  return {
    tripId,
    status: trip.status,
    settlementStatus: trip.settlementStatus,
    tankId: trip.tankId,
    phases,
    versionsUsed,
    position: {
      truckEvidenceQty: position.truckEvidenceQty,
      tankEvidenceQty: position.tankEvidenceQty,
      controllerEvidenceQty: position.controllerEvidenceQty,
      confirmedQty: position.confirmedQty,
      inLineQty: position.inLineQty,
      pendingQty: position.pendingQty,
    },
    perSource: position.perSource,
    explainableRange: position.explainableRange,
    settlements: settlements.map((settlement) => ({
      settlementId: settlement.settlementId,
      amount: settlement.amount,
      mode: settlement.mode,
      nature: settlement.nature,
      status: settlement.status,
      at: settlement.at,
    })),
    investigations,
    inventoryImpact,
    nextHandler: nextHandlerForTrip(store, tripId),
  };
}

/**
 * 下一办理人：让库存运营与结算人员分别知道自己该办什么。
 */
export function nextHandlerForTrip(store, tripId) {
  const trip = getTrip(store, tripId);
  const openInvestigation = [...store.investigations.values()].find(
    (item) => item.tripId === tripId && item.status === "OPEN",
  );
  if (openInvestigation) {
    return {
      role: "settlement_clerk",
      action: "差异调查复核",
      reason: `存在未结差异调查 ${openInvestigation.investigationId}（差额 ${openInvestigation.delta}）`,
    };
  }
  if (trip.status === "TERMINATED") {
    return { role: "settlement_clerk", action: "终止人工复核", reason: "车次已终止，等待人工复核" };
  }
  if (trip.status === "PAUSED") {
    return {
      role: "receiving_operator",
      action: "恢复或终止接卸",
      reason: `接卸暂停中（${trip.pauseReason}）`,
    };
  }
  if (trip.status === "UNLOADING") {
    return { role: "receiving_operator", action: "继续接卸或暂停", reason: "接卸进行中" };
  }
  const position = computeTripPosition(store, tripId);
  const activeProvisional = listTripSettlements(store, tripId).some(
    (settlement) => settlement.status === "ACTIVE" && settlement.nature === "PROVISIONAL",
  );
  if (activeProvisional) {
    return { role: "settlement_clerk", action: "临时结算复核", reason: "存在待复核的临时结算" };
  }
  if (position.pendingQty > 0 && trip.settlementStatus !== "FULL") {
    return {
      role: "settlement_clerk",
      action: "确认可交割量",
      reason: `已证明入罐但未交割 ${position.pendingQty}`,
    };
  }
  return null;
}

/**
 * 站级待办：差异调查、暂停/终止车次、以及可调度量不足的调度单。
 */
export function stationWorklist(store) {
  const items = [];
  for (const investigation of store.investigations.values()) {
    if (investigation.status !== "OPEN") continue;
    items.push({
      role: "settlement_clerk",
      action: "差异调查复核",
      refId: investigation.investigationId,
      tripId: investigation.tripId,
      reason: `差额 ${investigation.delta}（${investigation.trigger}）`,
    });
  }
  for (const trip of store.trips.values()) {
    if (trip.status === "PAUSED") {
      items.push({
        role: "receiving_operator",
        action: "恢复或终止接卸",
        refId: trip.tripId,
        reason: `接卸暂停中（${trip.pauseReason}）`,
      });
    } else if (trip.status === "TERMINATED") {
      items.push({
        role: "settlement_clerk",
        action: "终止人工复核",
        refId: trip.tripId,
        reason: "车次已终止，等待人工复核",
      });
    }
  }
  for (const order of store.orders.values()) {
    if (order.status !== "OPEN") continue;
    const tanks = [order.primaryTankId, ...order.candidateTankIds].filter((id) => id != null);
    const sufficient = tanks.some((tankId) => {
      const tank = store.tanks.get(tankId);
      if (!tank) return false;
      const needed = order.amount ?? order.stockMin;
      return computeTankView(store, tankId).dispatchable >= needed;
    });
    if (!sufficient) {
      items.push({
        role: "inventory_planner",
        action: "安排改罐或等待交割",
        refId: order.orderId,
        reason: "候选罐可调度量均不足",
      });
    }
  }
  return items;
}
