import { createStation } from "../src/domain/station.mjs";

export const ROLES = {
  operator: "op-1",
  cargoOwner: "owner-1",
  planner: "planner-1",
  clerk: "clerk-1",
};

export function setupStation(overrides = {}) {
  const station = createStation();
  station.registerActor({ actorId: ROLES.operator, role: "receiving_operator" });
  station.registerActor({ actorId: ROLES.cargoOwner, role: "cargo_owner" });
  station.registerActor({ actorId: ROLES.planner, role: "inventory_planner" });
  station.registerActor({ actorId: ROLES.clerk, role: "settlement_clerk" });
  station.registerTank({ tankId: "T1", capacity: 100, initialStock: 10, at: 0, ...overrides.tank });
  station.registerInstrument({
    instrumentId: "gauge-T1",
    kind: "tank_gauge",
    tankId: "T1",
    epoch: "e-g1",
    calibrationVersion: "cal-1",
    compensationVersion: "comp-1",
    at: 0,
    ...overrides.gauge,
  });
  station.registerInstrument({
    instrumentId: "meter-truck-1",
    kind: "truck_meter",
    truckId: "truck-1",
    epoch: "e-m1",
    calibrationVersion: "cal-1",
    compensationVersion: "comp-1",
    at: 0,
    ...overrides.meter,
  });
  station.registerInstrument({
    instrumentId: "ctrl-1",
    kind: "unloading_controller",
    epoch: "e-c1",
    calibrationVersion: "cal-1",
    compensationVersion: "comp-1",
    at: 0,
    ...overrides.controller,
  });
  return station;
}

export function registerAndPermit(station, input = {}) {
  const tripId = input.tripId ?? "trip-1";
  station.registerTrip({
    tripId,
    truckId: "truck-1",
    supplyBatch: "batch-1",
    qualityRange: { methane: [90, 100] },
    allowedTankIds: ["T1"],
    declaredQuantity: 50,
    at: 1,
    ...input,
  });
  station.grantPermit(tripId, { tankId: input.tankId ?? "T1", at: 2, actorId: ROLES.operator });
  return tripId;
}

export function openTrip(station, input = {}) {
  const tripId = registerAndPermit(station, input);
  station.startUnloading(tripId, { at: 3, actorId: ROLES.operator });
  return tripId;
}

export function dualAcceptance() {
  return { station: ROLES.operator, cargoOwner: ROLES.cargoOwner };
}
