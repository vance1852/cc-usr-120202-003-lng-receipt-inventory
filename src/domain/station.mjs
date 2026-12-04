import { createStore, emit } from "../store.mjs";
import { assertDomain, DomainError } from "../core/errors.mjs";
import * as instruments from "../domain/instruments.mjs";
import * as metering from "../domain/metering.mjs";
import * as trips from "../domain/trips.mjs";
import * as inventory from "../domain/inventory.mjs";
import * as settlement from "../domain/settlement.mjs";
import { reconstructTrip, nextHandlerForTrip, stationWorklist } from "../query/reconstruction.mjs";

const GATEWAY_OPERATIONS = new Set([
  "receipt_opened",
  "meter_sampled",
  "unloading_paused",
  "instrument_replaced",
  "settlement_reviewed",
]);

/**
 * 车站 facade：车次接入、卸液许可、设备计量、交割结算、库存可用量。
 * 同时提供槽车、储罐和仪表的合成消息入口（ingestMessage）。
 */
export function createStation() {
  const store = createStore();

  function afterObservation(tripId, at) {
    if (tripId == null) return;
    checkTankUpperLimit(tripId, at);
    settlement.handleLateEvidence(store, tripId, at);
  }

  function checkTankUpperLimit(tripId, at) {
    const trip = store.trips.get(tripId);
    if (!trip || trip.status !== "UNLOADING" || trip.tankId == null) return;
    const tank = inventory.getTank(store, trip.tankId);
    const view = inventory.computeTankView(store, trip.tankId);
    const position = metering.computeTripPosition(store, tripId);
    if (view.bookPhysical + position.pendingQty >= tank.capacity) {
      trips.pauseUnloading(store, tripId, {
        reason: "TANK_UPPER_LIMIT",
        at,
        note: "储罐达到上限，自动暂停",
      });
    }
  }

  function recordObservation(input) {
    const result = metering.recordObservation(store, input);
    if (!result.deduplicated) afterObservation(input.tripId, input.observedAt);
    return result;
  }

  /**
   * 合成消息入口。按契约校验封装；同一 messageId 重复到达
   * 只登记封装号，不生成第二份设备事实。
   */
  function ingestMessage(envelope) {
    const { envelopeId, messageId, deviceId, deviceEpoch, operation, observedAt, receivedAt, payload } = envelope;
    assertDomain(envelopeId && messageId && deviceId && operation, "MESSAGE_FIELDS_MISSING", "消息标识字段不完整", {
      envelopeId,
    });
    assertDomain(GATEWAY_OPERATIONS.has(operation), "UNKNOWN_OPERATION", `未知消息操作：${operation}`);
    assertDomain(payload && typeof payload === "object" && !Array.isArray(payload), "INVALID_PAYLOAD", "payload 必须是对象");
    for (const entry of store.messageIndex.values()) {
      assertDomain(
        !entry.envelopeIds.includes(envelopeId),
        "DUPLICATE_ENVELOPE",
        `接收封装重复：${envelopeId}`,
      );
    }

    if (store.messageIndex.has(messageId)) {
      const first = store.messageIndex.get(messageId);
      first.envelopeIds.push(envelopeId);
      emit(store, "MESSAGE_DEDUPLICATED", receivedAt ?? observedAt, { messageId, envelopeId, operation });
      return { deduplicated: true, messageId };
    }

    const instrument = store.instruments.get(deviceId);
    assertDomain(instrument, "UNKNOWN_DEVICE", `消息引用未知设备：${deviceId}`);

    let result = null;
    switch (operation) {
      case "receipt_opened": {
        const opened = trips.registerTrip(store, {
          tripId: payload.tripId,
          truckId: payload.truckId ?? instrument.truckId,
          supplyBatch: payload.supplyBatch,
          qualityRange: payload.qualityRange ?? {},
          allowedTankIds: payload.allowedTankIds,
          declaredQuantity: payload.declaredQuantity ?? null,
          at: observedAt,
        });
        result = { tripId: opened.trip.tripId };
        break;
      }
      case "meter_sampled": {
        result = recordObservation({
          messageId,
          instrumentId: deviceId,
          epoch: deviceEpoch ?? null,
          tripId: payload.tripId,
          windowStart: payload.windowStart,
          windowEnd: payload.windowEnd,
          observedAt,
          receivedAt,
          rawQuantity: payload.quantity,
          unit: payload.unit,
          source: payload.source ?? "LIVE",
        });
        break;
      }
      case "unloading_paused": {
        trips.pauseUnloading(store, payload.tripId, {
          reason: payload.reason ?? "OPERATOR",
          at: observedAt,
          note: payload.note ?? null,
        });
        result = { tripId: payload.tripId };
        break;
      }
      case "instrument_replaced": {
        const generation = instruments.replaceInstrument(store, deviceId, {
          at: observedAt,
          epoch: payload.newEpoch,
          calibrationVersion: payload.calibrationVersion,
          compensationVersion: payload.compensationVersion,
          compensationParams: payload.compensationParams ?? {},
        });
        result = { generationId: generation.generationId };
        break;
      }
      case "settlement_reviewed": {
        if (payload.investigationId) {
          settlement.resolveInvestigation(store, payload.investigationId, {
            accept: payload.decision === "ACCEPT",
            at: observedAt,
            actorId: envelope.reportedBy ?? null,
            note: payload.note ?? null,
          });
          result = { investigationId: payload.investigationId };
        } else {
          emit(store, "SETTLEMENT_REVIEW_NOTED", observedAt, {
            tripId: payload.tripId ?? null,
            note: payload.note ?? null,
            actorId: envelope.reportedBy ?? null,
          });
          result = { noted: true };
        }
        break;
      }
      default:
        throw new DomainError("UNKNOWN_OPERATION", `未知消息操作：${operation}`);
    }

    const entry = store.messageIndex.get(messageId) ?? {
      messageId,
      operation,
      deviceId,
      envelopeIds: [],
      declaredContractVersion: payload.contractVersion ?? null,
    };
    entry.operation = operation;
    entry.deviceId = deviceId;
    entry.envelopeIds.push(envelopeId);
    store.messageIndex.set(messageId, entry);
    emit(store, "MESSAGE_INGESTED", receivedAt ?? observedAt, { messageId, envelopeId, operation, deviceId });
    return { deduplicated: false, ...result };
  }

  return {
    store,
    // 基础登记
    registerActor: (input) => trips.registerActor(store, input),
    registerTank: (input) => inventory.registerTank(store, input),
    registerInstrument: (input) => instruments.registerInstrument(store, input),
    // 仪表代际管理
    replaceInstrument: (instrumentId, input) => instruments.replaceInstrument(store, instrumentId, input),
    enterCalibration: (instrumentId, input) => instruments.enterCalibration(store, instrumentId, input),
    exitCalibration: (instrumentId, input) => instruments.exitCalibration(store, instrumentId, input),
    setInstrumentOffline: (instrumentId, input) => instruments.setInstrumentOffline(store, instrumentId, input),
    // 车次接入与卸液许可
    registerTrip: (input) => trips.registerTrip(store, input),
    grantPermit: (tripId, input) => trips.grantPermit(store, tripId, input),
    // 业务操作：开始、暂停、恢复、终止、复核
    startUnloading: (tripId, input) => trips.startUnloading(store, tripId, input),
    pauseUnloading: (tripId, input) => trips.pauseUnloading(store, tripId, input),
    resumeUnloading: (tripId, input) => trips.resumeUnloading(store, tripId, input),
    terminateUnloading: (tripId, input) => trips.terminateUnloading(store, tripId, input),
    reviewTermination: (tripId, input) => trips.reviewTermination(store, tripId, input),
    ingestQualityEvidence: (tripId, input) => trips.ingestQualityEvidence(store, tripId, input),
    // 设备计量
    recordObservation,
    // 交割结算
    confirmSettlement: (input) => settlement.confirmSettlement(store, input),
    finalizeSettlement: (input) => settlement.finalizeSettlement(store, input),
    resolveInvestigation: (investigationId, input) => settlement.resolveInvestigation(store, investigationId, input),
    // 库存可用量与发气调度
    requestSupply: (input) => inventory.requestSupply(store, input),
    confirmDispatch: (orderId, input) => inventory.confirmDispatch(store, orderId, input),
    executeCommitment: (commitmentId, input) => inventory.executeCommitment(store, commitmentId, input),
    // 合成消息入口
    ingestMessage,
    // 查询
    getTripPosition: (tripId) => metering.computeTripPosition(store, tripId),
    getTankView: (tankId) => inventory.computeTankView(store, tankId),
    reconstructTrip: (tripId) => reconstructTrip(store, tripId),
    nextHandlerForTrip: (tripId) => nextHandlerForTrip(store, tripId),
    stationWorklist: () => stationWorklist(store),
  };
}
