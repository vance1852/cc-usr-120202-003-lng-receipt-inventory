import { emit, newId, sum, EPSILON } from "../store.mjs";
import { assertDomain } from "../core/errors.mjs";
import { timeLte } from "../core/time.mjs";
import { computeTripPosition } from "./metering.mjs";
import { checkEquipmentQualification } from "./instruments.mjs";

export function registerTank(store, input) {
  const { tankId, capacity, initialStock = 0, at, validUntil = null, note = null } = input;
  assertDomain(!store.tanks.has(tankId), "TANK_EXISTS", `储罐已登记：${tankId}`);
  assertDomain(capacity > 0, "INVALID_CAPACITY", "储罐容量必须为正");
  assertDomain(initialStock <= capacity, "INVALID_CAPACITY", "初始库存不能超过容量");
  const tank = { tankId, capacity, validUntil, note };
  store.tanks.set(tankId, tank);
  emit(store, "TANK_REGISTERED", at, { tankId, capacity });
  if (initialStock > 0) {
    addMovement(store, {
      tankId,
      kind: "INITIAL",
      amount: initialStock,
      at,
      note: note ?? "期初库存",
    });
  }
  return tank;
}

export function addMovement(store, input) {
  const movement = {
    movementId: newId(store, "mov"),
    tankId: input.tankId,
    kind: input.kind,
    amount: input.amount,
    at: input.at,
    tripId: input.tripId ?? null,
    settlementId: input.settlementId ?? null,
    orderId: input.orderId ?? null,
    investigationId: input.investigationId ?? null,
    provisional: input.provisional ?? false,
    note: input.note ?? null,
  };
  store.movements.push(movement);
  emit(store, "STOCK_MOVEMENT", input.at, { ...movement });
  return movement;
}

export function getTank(store, tankId) {
  const tank = store.tanks.get(tankId);
  assertDomain(tank, "TANK_NOT_FOUND", `未知储罐：${tankId}`);
  return tank;
}

const IN_KINDS = ["INITIAL", "SETTLEMENT_IN", "ADJUSTMENT_IN"];
const OUT_KINDS = ["DISPATCH_OUT", "ADJUSTMENT_OUT"];

export function tankMovements(store, tankId) {
  return store.movements.filter((movement) => movement.tankId === tankId);
}

/**
 * 储罐可用量视图。库存运营看 dispatchable / committed / bookPhysical；
 * 结算看 inTransit（在途管线）、pendingVerification（待核）与差异调查。
 */
export function computeTankView(store, tankId) {
  const tank = getTank(store, tankId);
  const movements = tankMovements(store, tankId);
  const sumIn = sum(movements.filter((m) => IN_KINDS.includes(m.kind)), (m) => m.amount);
  const sumOut = sum(movements.filter((m) => OUT_KINDS.includes(m.kind)), (m) => m.amount);

  const commitments = [...store.commitments.values()].filter(
    (commitment) => commitment.tankId === tankId && commitment.status !== "CANCELLED",
  );
  const pendingCommitments = commitments.filter((commitment) => commitment.status === "PENDING");
  const pendingCommitAmount = sum(pendingCommitments, (c) => c.amount);

  const provisionalIn = sum(
    movements.filter((movement) => {
      if (movement.kind !== "SETTLEMENT_IN" || !movement.provisional) return false;
      const settlement = store.settlements.get(movement.settlementId);
      return settlement && settlement.status === "ACTIVE";
    }),
    (m) => m.amount,
  );

  let inTransit = 0;
  let pendingVerification = 0;
  for (const trip of store.trips.values()) {
    if (trip.tankId !== tankId) continue;
    const position = computeTripPosition(store, trip.tripId);
    inTransit += position.inLineQty;
    pendingVerification += position.pendingQty;
  }

  const openInvestigations = [...store.investigations.values()].filter(
    (investigation) => investigation.tankId === tankId && investigation.status === "OPEN",
  );

  return {
    tankId,
    capacity: tank.capacity,
    validUntil: tank.validUntil,
    bookPhysical: sumIn - sumOut,
    dispatchable: sumIn - sumOut - pendingCommitAmount,
    provisionalIn,
    committedPending: pendingCommitAmount,
    inTransit,
    pendingVerification,
    openInvestigations,
    commitments,
  };
}

export function isSettlementConsumed(store, settlementId) {
  return [...store.commitments.values()].some(
    (commitment) => commitment.status !== "CANCELLED" && commitment.dependsOn.includes(settlementId),
  );
}

/**
 * 发气调度单登记。stockMin 为单笔最小可确认量；
 * delivery: FULL_ONLY 不允许部分交付，PARTIAL_ALLOWED 允许。
 */
export function requestSupply(store, input) {
  const {
    orderId,
    amount = null,
    stockMin = 0,
    delivery = "FULL_ONLY",
    allowTankChange = false,
    primaryTankId = null,
    candidateTankIds = [],
    deadline = null,
    at,
  } = input;
  const existing = store.orders.get(orderId);
  if (existing) return { order: existing, deduplicated: true };
  assertDomain(["FULL_ONLY", "PARTIAL_ALLOWED"].includes(delivery), "INVALID_DELIVERY_RULE", `未知交付规则：${delivery}`);
  const order = {
    orderId,
    amount,
    stockMin,
    delivery,
    allowTankChange,
    primaryTankId,
    candidateTankIds: [...candidateTankIds],
    deadline,
    status: "OPEN",
    replacedTo: null,
    createdAt: at,
  };
  store.orders.set(orderId, order);
  emit(store, "SUPPLY_REQUESTED", at, { orderId, amount, stockMin, delivery, primaryTankId });
  return { order, deduplicated: false };
}

export function getOrder(store, orderId) {
  const order = store.orders.get(orderId);
  assertDomain(order, "ORDER_NOT_FOUND", `未知调度单：${orderId}`);
  return order;
}

/**
 * 为承诺量分配资金来源：先用已终结的自有库存，再用临时结算量。
 * 一旦动用临时结算量，承诺即依赖该结算，写入 dependsOn 供追查。
 */
export function allocateFunding(store, tankId, amount) {
  const movements = tankMovements(store, tankId).filter((m) => IN_KINDS.includes(m.kind));
  const drawnByMovement = new Map();
  for (const commitment of store.commitments.values()) {
    if (commitment.status === "CANCELLED") continue;
    for (const draw of commitment.funding) {
      drawnByMovement.set(draw.movementId, (drawnByMovement.get(draw.movementId) ?? 0) + draw.amount);
    }
  }
  const sources = movements
    .map((movement) => {
      const settlement = movement.settlementId ? store.settlements.get(movement.settlementId) : null;
      const provisional = Boolean(
        movement.provisional && settlement && settlement.status === "ACTIVE" && settlement.nature === "PROVISIONAL",
      );
      return {
        movement,
        provisional,
        settlementId: movement.settlementId,
        remaining: movement.amount - (drawnByMovement.get(movement.movementId) ?? 0),
      };
    })
    .filter((source) => source.remaining > EPSILON)
    .sort((a, b) => Number(a.provisional) - Number(b.provisional));

  const funding = [];
  const dependsOn = [];
  let left = amount;
  for (const source of sources) {
    if (left <= EPSILON) break;
    const take = Math.min(source.remaining, left);
    funding.push({
      movementId: source.movement.movementId,
      settlementId: source.settlementId,
      amount: take,
      provisional: source.provisional,
    });
    if (source.provisional && source.settlementId && !dependsOn.includes(source.settlementId)) {
      dependsOn.push(source.settlementId);
    }
    left -= take;
  }
  return { funded: left <= EPSILON, funding, dependsOn, shortfall: Math.max(0, left) };
}

/**
 * 确认发气。execute=false 时形成占用承诺（含改罐占用），execute=true 立即出库。
 * 改罐必须看到该罐实际余量与有效设备资格。
 */
export function confirmDispatch(store, orderId, input) {
  const { tankId, amount, at, actorId = null, execute = true } = input;
  const order = getOrder(store, orderId);
  assertDomain(
    order.status === "OPEN" || order.status === "RESERVED",
    "INVALID_STATE",
    `调度单状态不允许确认发气：${order.status}`,
    { orderId },
  );
  assertDomain(typeof amount === "number" && amount > 0, "INVALID_QUANTITY", "发气量必须为正");
  if (order.deadline != null) {
    assertDomain(timeLte(at, order.deadline), "ORDER_DEADLINE_PASSED", "已超过调度单截止时间", {
      orderId,
      deadline: order.deadline,
      at,
    });
  }
  assertDomain(amount + EPSILON >= order.stockMin, "BELOW_STOCK_MIN", "发气量低于单笔最小可确认量", {
    orderId,
    amount,
    stockMin: order.stockMin,
  });
  if (order.amount != null) {
    if (order.delivery === "FULL_ONLY") {
      assertDomain(Math.abs(amount - order.amount) <= EPSILON, "FULL_ONLY_VIOLATION", "该单不允许部分交付", {
        orderId,
        amount,
        ordered: order.amount,
      });
    } else {
      assertDomain(amount <= order.amount + EPSILON, "EXCEEDS_ORDER", "发气量超过订货量", {
        orderId,
        amount,
        ordered: order.amount,
      });
    }
  }

  const tank = getTank(store, tankId);
  if (tank.validUntil != null) {
    assertDomain(timeLte(at, tank.validUntil), "TANK_CONFIRMATION_EXPIRED", "该罐的远程确认已超出有效窗口", {
      tankId,
      validUntil: tank.validUntil,
      at,
    });
  }

  const changingTank = order.primaryTankId != null && tankId !== order.primaryTankId;
  if (changingTank) {
    assertDomain(order.allowTankChange, "TANK_CHANGE_NOT_ALLOWED", "该调度单不允许改罐", { orderId, tankId });
    assertDomain(
      order.candidateTankIds.length === 0 || order.candidateTankIds.includes(tankId),
      "TANK_NOT_CANDIDATE",
      "目标罐不在该单候选罐之列",
      { orderId, tankId },
    );
  }
  const qualification = checkEquipmentQualification(store, { tankId });
  assertDomain(qualification.qualified, "EQUIPMENT_NOT_QUALIFIED", "目标罐设备资格无效", {
    tankId,
    problems: qualification.problems,
  });

  const existing = [...store.commitments.values()].find(
    (commitment) =>
      commitment.orderId === orderId && commitment.tankId === tankId && commitment.status === "PENDING" &&
      Math.abs(commitment.amount - amount) <= EPSILON,
  );
  if (existing) {
    assertDomain(execute, "INVALID_STATE", "相同承诺已存在且未执行", { commitmentId: existing.commitmentId });
    return executeCommitment(store, existing.commitmentId, { at, actorId });
  }

  const view = computeTankView(store, tankId);
  assertDomain(view.dispatchable + EPSILON >= amount, "INSUFFICIENT_DISPATCHABLE", "可调度库存不足", {
    tankId,
    amount,
    dispatchable: view.dispatchable,
  });
  const allocation = allocateFunding(store, tankId, amount);
  assertDomain(allocation.funded, "INSUFFICIENT_DISPATCHABLE", "可调度库存不足", {
    tankId,
    amount,
    shortfall: allocation.shortfall,
  });

  const commitment = {
    commitmentId: newId(store, "cmt"),
    orderId,
    tankId,
    amount,
    at,
    actorId,
    status: "PENDING",
    replacement: changingTank,
    funding: allocation.funding,
    dependsOn: allocation.dependsOn,
    equipmentSnapshot: qualification.snapshot,
  };
  store.commitments.set(commitment.commitmentId, commitment);
  if (changingTank) {
    order.replacedTo = tankId;
  }
  order.status = "RESERVED";
  emit(store, "DISPATCH_COMMITTED", at, {
    commitmentId: commitment.commitmentId,
    orderId,
    tankId,
    amount,
    replacement: changingTank,
    dependsOn: commitment.dependsOn,
  });
  if (execute) {
    return executeCommitment(store, commitment.commitmentId, { at, actorId });
  }
  return { commitment, order };
}

export function executeCommitment(store, commitmentId, { at, actorId = null }) {
  const commitment = store.commitments.get(commitmentId);
  assertDomain(commitment, "COMMITMENT_NOT_FOUND", `未知承诺：${commitmentId}`);
  assertDomain(commitment.status === "PENDING", "INVALID_STATE", "承诺不在待执行状态", {
    commitmentId,
    status: commitment.status,
  });
  commitment.status = "EXECUTED";
  commitment.executedAt = at;
  const order = store.orders.get(commitment.orderId);
  if (order) order.status = "EXECUTED";
  addMovement(store, {
    tankId: commitment.tankId,
    kind: "DISPATCH_OUT",
    amount: commitment.amount,
    at,
    orderId: commitment.orderId,
    note: "发气出库",
  });
  emit(store, "DISPATCH_EXECUTED", at, {
    commitmentId,
    orderId: commitment.orderId,
    tankId: commitment.tankId,
    amount: commitment.amount,
    actorId,
  });
  return { commitment, order };
}
