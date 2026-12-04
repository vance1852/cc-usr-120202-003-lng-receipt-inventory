import fs from "node:fs";
import process from "node:process";
import { createStation } from "../domain/station.mjs";
import { emit } from "../store.mjs";
import { assertDomain } from "../core/errors.mjs";

/**
 * 交班合成资料适配器：把 handover-scenario.json 的演练事件
 * 翻译成业务操作，before 回放后分别回放各 branch。
 */

const DELIVERY_RULES = {
  partialAllowed: "PARTIAL_ALLOWED",
  fullOnly: "FULL_ONLY",
};

function setupActors(station) {
  station.registerActor({ actorId: "station-agent", role: "receiving_operator", label: "站点值班员" });
  station.registerActor({ actorId: "cargo-owner", role: "cargo_owner", label: "货权方代表" });
  station.registerActor({ actorId: "planner", role: "inventory_planner", label: "库存计划员" });
  station.registerActor({ actorId: "clerk", role: "settlement_clerk", label: "结算员" });
}

function ensureTruckMeter(station, truckId, at) {
  const instrumentId = `meter-${truckId}`;
  if (station.store.instruments.has(instrumentId)) return;
  station.registerInstrument({
    instrumentId,
    kind: "truck_meter",
    truckId,
    epoch: `epoch-${truckId}-1`,
    calibrationVersion: "cal-1",
    compensationVersion: "comp-1",
    at,
  });
}

function ensureTankGauge(station, tankId, at) {
  const instrumentId = `gauge-${tankId}`;
  if (station.store.instruments.has(instrumentId)) return;
  station.registerInstrument({
    instrumentId,
    kind: "tank_gauge",
    tankId,
    epoch: `epoch-${tankId}-1`,
    calibrationVersion: "cal-1",
    compensationVersion: "comp-1",
    at,
  });
}

function tankGaugeOf(station, tankId) {
  return [...station.store.instruments.values()].find(
    (instrument) => instrument.kind === "tank_gauge" && instrument.tankId === tankId,
  );
}

function truckMeterOf(station, truckId) {
  return [...station.store.instruments.values()].find(
    (instrument) => instrument.kind === "truck_meter" && instrument.truckId === truckId,
  );
}

function orderTemplate(contract, orderId) {
  const template = contract.orders.find((order) => order.id === orderId) ?? {};
  return {
    stockMin: template.stockMin ?? 0,
    delivery: DELIVERY_RULES[template.delivery] ?? "FULL_ONLY",
    deadline: template.deadline ?? null,
  };
}

function requestOrder(station, contract, orderId, { primaryTankId = null, at }) {
  const template = orderTemplate(contract, orderId);
  return station.requestSupply({
    orderId,
    stockMin: template.stockMin,
    delivery: template.delivery,
    deadline: template.deadline,
    primaryTankId,
    at,
  });
}

function applyEvent(station, contract, event, results) {
  const at = event.at;
  switch (event.kind) {
    case "vehicle-received": {
      ensureTruckMeter(station, event.truck, at);
      ensureTankGauge(station, event.tank, at);
      station.registerTrip({
        tripId: event.truck,
        truckId: event.truck,
        supplyBatch: `batch-${event.truck}`,
        qualityRange: {},
        allowedTankIds: [event.tank],
        at,
      });
      station.grantPermit(event.truck, { tankId: event.tank, at, actorId: "station-agent" });
      station.startUnloading(event.truck, { at, actorId: "station-agent" });
      break;
    }
    case "accepted-delivery": {
      requestOrder(station, contract, event.order, { primaryTankId: event.tank, at });
      break;
    }
    case "pump-stopped": {
      station.pauseUnloading(event.truck, { reason: "PUMP_STOPPED", at, actorId: "station-agent" });
      break;
    }
    case "matched-meter": {
      const [lineLow, lineHigh] = event.unverifiedInLine;
      station.recordObservation({
        instrumentId: tankGaugeOf(station, event.tank).instrumentId,
        tripId: event.truck,
        windowStart: at - 1,
        windowEnd: at,
        observedAt: at,
        rawQuantity: event.verifiedInTank,
      });
      station.recordObservation({
        instrumentId: truckMeterOf(station, event.truck).instrumentId,
        tripId: event.truck,
        windowStart: at - 1,
        windowEnd: at,
        observedAt: at,
        rawQuantity: event.verifiedInTank + lineHigh,
      });
      const trip = station.store.trips.get(event.truck);
      trip.meta.unverifiedInLine = [lineLow, lineHigh];
      emit(station.store, "METER_MATCHED", at, {
        tripId: event.truck,
        verifiedInTank: event.verifiedInTank,
        unverifiedInLine: [lineLow, lineHigh],
      });
      break;
    }
    case "supply-request": {
      requestOrder(station, contract, event.order, { primaryTankId: contract.tank, at });
      break;
    }
    case "remote-tank-confirmed": {
      if (!station.store.tanks.has(event.tank)) {
        station.registerTank({
          tankId: event.tank,
          capacity: event.stock,
          initialStock: event.stock,
          validUntil: event.nextWindow ?? null,
          note: "远程确认的站外罐",
          at,
        });
        ensureTankGauge(station, event.tank, at);
      }
      for (const orderId of event.fits ?? []) {
        const order = station.store.orders.get(orderId);
        if (order) {
          order.allowTankChange = true;
          if (!order.candidateTankIds.includes(event.tank)) order.candidateTankIds.push(event.tank);
        }
      }
      break;
    }
    case "provisional-settlement-accepted": {
      station.confirmSettlement({
        tripId: event.source,
        amount: event.amount,
        mode: "PARTIAL",
        nature: "PROVISIONAL",
        acceptances: { station: "station-agent", cargoOwner: "cargo-owner" },
        at,
      });
      break;
    }
    case "replacement-accepted": {
      const order = station.store.orders.get(event.order);
      assertDomain(order, "ORDER_NOT_FOUND", `未知调度单：${event.order}`);
      station.confirmDispatch(event.order, {
        tankId: event.tank,
        amount: order.amount ?? order.stockMin,
        at,
        actorId: "planner",
        execute: false,
      });
      break;
    }
    case "dispatch-confirmed": {
      station.confirmDispatch(event.order, {
        tankId: event.tank,
        amount: event.amount,
        at,
        actorId: "planner",
        execute: true,
      });
      break;
    }
    case "meter-correction": {
      const trip = [...station.store.trips.values()].find((candidate) => {
        if (candidate.tankId !== event.tank) return false;
        return station.getTripPosition(candidate.tripId).inLineQty > 0;
      });
      assertDomain(trip, "TRIP_NOT_FOUND", `储罐${event.tank}上没有在途残量的车次`);
      station.recordObservation({
        instrumentId: tankGaugeOf(station, event.tank).instrumentId,
        tripId: trip.tripId,
        windowStart: at,
        windowEnd: at,
        observedAt: at,
        rawQuantity: event.releasedResidual,
        source: "CORRECTION",
      });
      break;
    }
    case "settlement-finalized": {
      station.finalizeSettlement({
        tripId: event.source,
        finalAmount: event.amount,
        acceptances: { station: "station-agent", cargoOwner: "cargo-owner" },
        at,
      });
      break;
    }
    case "stock-request": {
      results.stockRequests.push({
        orderId: event.order,
        at,
        tanks: Object.fromEntries(
          [...station.store.tanks.keys()].map((tankId) => [tankId, station.getTankView(tankId)]),
        ),
        worklist: station.stationWorklist(),
      });
      break;
    }
    default:
      throw new Error(`未知演练事件：${event.kind}`);
  }
}

function collectResults(station, branchIndex, stockRequests) {
  return {
    branch: branchIndex,
    stockRequests,
    tanks: Object.fromEntries([...station.store.tanks.keys()].map((tankId) => [tankId, station.getTankView(tankId)])),
    commitments: [...station.store.commitments.values()].map((commitment) => ({
      commitmentId: commitment.commitmentId,
      orderId: commitment.orderId,
      tankId: commitment.tankId,
      amount: commitment.amount,
      status: commitment.status,
      replacement: commitment.replacement,
      dependsOn: commitment.dependsOn,
    })),
    investigations: [...station.store.investigations.values()],
    trips: [...station.store.trips.values()].map((trip) => ({
      tripId: trip.tripId,
      status: trip.status,
      settlementStatus: trip.settlementStatus,
      confirmedQty: trip.confirmedQty,
    })),
    worklist: station.stationWorklist(),
    station,
  };
}

export function replayHandover(scenario) {
  const branches = scenario.branches.map((branchEvents, index) => {
    const station = createStation();
    setupActors(station);
    station.registerInstrument({
      instrumentId: "ctrl-1",
      kind: "unloading_controller",
      epoch: "epoch-ctrl-1",
      calibrationVersion: "cal-1",
      compensationVersion: "comp-1",
      at: 0,
    });
    station.registerTank({
      tankId: scenario.contract.tank,
      capacity: scenario.contract.capacity,
      initialStock: scenario.contract.initialStock,
      at: 0,
    });
    ensureTankGauge(station, scenario.contract.tank, 0);

    const results = { stockRequests: [] };
    for (const event of [...scenario.before, ...branchEvents]) {
      applyEvent(station, scenario.contract, event, results);
    }
    return collectResults(station, index, results.stockRequests);
  });
  return { branches };
}

export function summarizeBranch(branch) {
  const tanks = Object.fromEntries(
    Object.entries(branch.tanks).map(([tankId, view]) => [
      tankId,
      {
        dispatchable: view.dispatchable,
        bookPhysical: view.bookPhysical,
        inTransit: view.inTransit,
        pendingVerification: view.pendingVerification,
        committedPending: view.committedPending,
      },
    ]),
  );
  return {
    branch: branch.branch,
    tanks,
    commitments: branch.commitments,
    investigations: branch.investigations.map((item) => ({
      investigationId: item.investigationId,
      tripId: item.tripId,
      trigger: item.trigger,
      delta: item.delta,
      status: item.status,
    })),
    trips: branch.trips,
    worklist: branch.worklist,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const path = process.argv[2] ?? new URL("../../handover-scenario.json", import.meta.url).pathname;
  const scenario = JSON.parse(fs.readFileSync(path, "utf8"));
  const { branches } = replayHandover(scenario);
  for (const branch of branches) {
    console.log(JSON.stringify(summarizeBranch(branch), null, 2));
  }
}
