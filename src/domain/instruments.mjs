import { emit, newId } from "../store.mjs";
import { assertDomain } from "../core/errors.mjs";
import { toMillis } from "../core/time.mjs";

export const INSTRUMENT_KINDS = ["tank_gauge", "truck_meter", "unloading_controller"];

/**
 * 登记仪表并打开首个代际。代际携带校准版本与温压补偿参数，
 * 是计量结果可比较的最小单位。
 */
export function registerInstrument(store, input) {
  const {
    instrumentId,
    kind,
    tankId = null,
    truckId = null,
    epoch,
    calibrationVersion,
    compensationVersion,
    compensationParams = {},
    at,
  } = input;
  assertDomain(INSTRUMENT_KINDS.includes(kind), "UNKNOWN_INSTRUMENT_KIND", `未知仪表类别：${kind}`);
  assertDomain(!store.instruments.has(instrumentId), "INSTRUMENT_EXISTS", `仪表已登记：${instrumentId}`);
  assertDomain(epoch, "EPOCH_REQUIRED", "登记仪表必须给出初始代际序号");
  const instrument = {
    instrumentId,
    kind,
    tankId,
    truckId,
    generations: [],
  };
  instrument.generations.push(
    openGeneration(store, instrument, {
      epoch,
      calibrationVersion,
      compensationVersion,
      compensationParams,
      at,
      reason: "REGISTERED",
    }),
  );
  store.instruments.set(instrumentId, instrument);
  emit(store, "INSTRUMENT_REGISTERED", at, { instrumentId, kind, epoch });
  return instrument;
}

function openGeneration(store, instrument, { epoch, calibrationVersion, compensationVersion, compensationParams, at, reason }) {
  assertDomain(
    !instrument.generations.some((g) => g.epoch === epoch),
    "EPOCH_REUSED",
    `代际序号不可沿用：${instrument.instrumentId} / ${epoch}`,
  );
  return {
    generationId: newId(store, "gen"),
    instrumentId: instrument.instrumentId,
    epoch,
    calibrationVersion: calibrationVersion ?? null,
    compensationVersion: compensationVersion ?? null,
    compensationParams: {
      factor: compensationParams.factor ?? 1,
      offset: compensationParams.offset ?? 0,
      uncertainty: compensationParams.uncertainty ?? 0,
    },
    status: "ACTIVE",
    openedAt: at,
    closedAt: null,
    reason,
  };
}

export function getInstrument(store, instrumentId) {
  const instrument = store.instruments.get(instrumentId);
  assertDomain(instrument, "INSTRUMENT_NOT_FOUND", `未知仪表：${instrumentId}`);
  return instrument;
}

export function currentGeneration(instrument) {
  return instrument.generations[instrument.generations.length - 1];
}

function closeGeneration(generation, at, status) {
  generation.status = status;
  generation.closedAt = at;
}

/**
 * 仪表被替换：旧代际封存（保留观察区间），新代际接管。
 */
export function replaceInstrument(store, instrumentId, input) {
  const instrument = getInstrument(store, instrumentId);
  const { at, epoch, calibrationVersion, compensationVersion, compensationParams = {} } = input;
  const previous = currentGeneration(instrument);
  if (previous.status === "ACTIVE" || previous.status === "OFFLINE" || previous.status === "IN_CALIBRATION") {
    closeGeneration(previous, at, "RETIRED");
  }
  const generation = openGeneration(store, instrument, {
    epoch,
    calibrationVersion,
    compensationVersion,
    compensationParams,
    at,
    reason: "REPLACED",
  });
  instrument.generations.push(generation);
  emit(store, "INSTRUMENT_REPLACED", at, {
    instrumentId,
    retiredGenerationId: previous.generationId,
    retiredEpoch: previous.epoch,
    generationId: generation.generationId,
    epoch: generation.epoch,
    calibrationVersion: generation.calibrationVersion,
    compensationVersion: generation.compensationVersion,
  });
  return generation;
}

export function enterCalibration(store, instrumentId, { at }) {
  const instrument = getInstrument(store, instrumentId);
  const generation = currentGeneration(instrument);
  assertDomain(generation.status === "ACTIVE", "INVALID_STATE", "只有ACTIVE代际可以进入校验", {
    instrumentId,
    status: generation.status,
  });
  generation.status = "IN_CALIBRATION";
  emit(store, "INSTRUMENT_ENTERED_CALIBRATION", at, { instrumentId, generationId: generation.generationId });
  return generation;
}

/**
 * 校验结束即计量复位：旧代际关闭，以新的校准版本开启新代际。
 */
export function exitCalibration(store, instrumentId, input) {
  const instrument = getInstrument(store, instrumentId);
  const { at, epoch, calibrationVersion, compensationVersion, compensationParams = {} } = input;
  const previous = currentGeneration(instrument);
  assertDomain(previous.status === "IN_CALIBRATION", "INVALID_STATE", "仪表不在校验中", { instrumentId });
  closeGeneration(previous, at, "RETIRED");
  const generation = openGeneration(store, instrument, {
    epoch,
    calibrationVersion,
    compensationVersion: compensationVersion ?? previous.compensationVersion,
    compensationParams,
    at,
    reason: "RECALIBRATED",
  });
  instrument.generations.push(generation);
  emit(store, "INSTRUMENT_RECALIBRATED", at, {
    instrumentId,
    generationId: generation.generationId,
    epoch: generation.epoch,
    calibrationVersion: generation.calibrationVersion,
  });
  return generation;
}

/**
 * 离线/恢复不改变校准与补偿参数，同一代际继续；
 * 离线期间的观察只能由缓存补传回填到该代际的观察区间内。
 */
export function setInstrumentOffline(store, instrumentId, { at, offline }) {
  const instrument = getInstrument(store, instrumentId);
  const generation = currentGeneration(instrument);
  if (offline) {
    assertDomain(generation.status === "ACTIVE", "INVALID_STATE", "只有ACTIVE代际可以标记离线", {
      instrumentId,
      status: generation.status,
    });
    generation.status = "OFFLINE";
  } else {
    assertDomain(generation.status === "OFFLINE", "INVALID_STATE", "仪表不在离线状态", { instrumentId });
    generation.status = "ACTIVE";
  }
  emit(store, offline ? "INSTRUMENT_OFFLINE" : "INSTRUMENT_ONLINE", at, {
    instrumentId,
    generationId: generation.generationId,
  });
  return generation;
}

/**
 * 按消息代际序号或观察时间定位观察所属代际。
 * 补传消息落在哪个代际，就回填到哪个代际，绝不并入当前代际。
 */
export function findGenerationForObservation(instrument, { epoch, observedAt }) {
  let generation = null;
  if (epoch != null) {
    generation = instrument.generations.find((g) => g.epoch === epoch) ?? null;
  }
  if (!generation) {
    const t = toMillis(observedAt);
    generation =
      instrument.generations.find(
        (g) => toMillis(g.openedAt) <= t && (g.closedAt == null || t < toMillis(g.closedAt)),
      ) ?? null;
  }
  return generation;
}

export function isGenerationUsable(generation) {
  return generation.status === "ACTIVE";
}

/**
 * 卸液许可与改罐共用的设备资格审查：
 * 目标储罐液位计、槽车质量计、卸液控制器都必须存在且当前代际可用。
 */
export function checkEquipmentQualification(store, { tankId, truckId }) {
  const problems = [];
  const snapshot = [];
  const require = (predicate, description) => {
    const found = [...store.instruments.values()].filter(predicate);
    const usable = found.filter((instrument) => isGenerationUsable(currentGeneration(instrument)));
    if (usable.length === 0) {
      problems.push(
        found.length === 0 ? `缺少${description}` : `${description}当前代际不可用（校验中/离线/已退役）`,
      );
    }
    for (const instrument of usable) {
      const generation = currentGeneration(instrument);
      snapshot.push({
        instrumentId: instrument.instrumentId,
        kind: instrument.kind,
        generationId: generation.generationId,
        epoch: generation.epoch,
        calibrationVersion: generation.calibrationVersion,
        compensationVersion: generation.compensationVersion,
      });
    }
  };
  require((i) => i.kind === "tank_gauge" && i.tankId === tankId, `储罐${tankId}的液位计`);
  if (truckId != null) {
    require((i) => i.kind === "truck_meter" && i.truckId === truckId, `槽车${truckId}的质量计`);
  }
  require((i) => i.kind === "unloading_controller", "卸液控制器");
  return { qualified: problems.length === 0, problems, snapshot };
}
