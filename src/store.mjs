/**
 * 内存存储 + 追加式事件日志。
 * 所有业务状态变化都通过 emit 留下事件，已承诺的库存只能以新事件更正，
 * 不允许无痕改写历史。
 */
export function createStore() {
  return {
    actors: new Map(),
    instruments: new Map(),
    tanks: new Map(),
    trips: new Map(),
    observations: new Map(),
    // messageId -> { messageId, operation, deviceId, envelopeIds: [], declaredContractVersion }
    messageIndex: new Map(),
    // 库存台账：INITIAL / SETTLEMENT_IN / DISPATCH_OUT / ADJUSTMENT_IN / ADJUSTMENT_OUT
    movements: [],
    settlements: new Map(),
    commitments: new Map(),
    orders: new Map(),
    investigations: new Map(),
    events: [],
    seq: 0,
    idSeq: 0,
  };
}

export function emit(store, type, at, data = {}) {
  const event = { seq: ++store.seq, type, at, data };
  store.events.push(event);
  return event;
}

export function newId(store, prefix) {
  store.idSeq += 1;
  return `${prefix}-${store.idSeq}`;
}

export function sum(values, pick = (x) => x) {
  let total = 0;
  for (const value of values) total += pick(value);
  return total;
}

export const EPSILON = 1e-9;
