import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { replayHandover, summarizeBranch } from "../src/handover/replay.mjs";

const scenario = JSON.parse(
  fs.readFileSync(new URL("../handover-scenario.json", import.meta.url), "utf8"),
);
const { branches } = replayHandover(scenario);
const [branchA, branchB] = branches;

test("交班回放：两条分支都能跑完并查到库存请求", () => {
  assert.equal(branches.length, 2);
  for (const branch of branches) {
    assert.equal(branch.stockRequests.length, 1);
    assert.equal(branch.stockRequests[0].orderId, "C");
  }
});

test("分支一：库存承诺依赖临时结算，迟到更正只形成差异调查", () => {
  const viewT = branchA.tanks.T;
  assert.equal(viewT.dispatchable, 1);
  assert.equal(viewT.inTransit, 2, "未实证的管线残量始终不可用");
  assert.equal(viewT.pendingVerification, 1);

  const dependent = branchA.commitments.find((c) => c.dependsOn.length > 0);
  assert.ok(dependent, "应存在依赖临时结算的库存承诺");
  assert.equal(dependent.orderId, "B");

  assert.equal(branchA.investigations.length, 1);
  assert.equal(branchA.investigations[0].delta, 1);
  assert.equal(branchA.investigations[0].status, "OPEN", "更正不回写已出量，等待调查结案");

  const trip = branchA.trips.find((t) => t.tripId === "A-truck");
  assert.equal(trip.confirmedQty, 6);
  assert.equal(trip.settlementStatus, "PARTIAL");

  assert.ok(branchA.worklist.some((item) => item.role === "settlement_clerk"));
});

test("分支二：改罐占用可见，终结结算后库存还原", () => {
  const viewT = branchB.tanks.T;
  const viewU = branchB.tanks.U;
  assert.equal(viewT.dispatchable, 8);
  assert.equal(viewU.dispatchable, 0);

  const replacement = branchB.commitments.find((c) => c.replacement);
  assert.ok(replacement, "应存在改罐占用");
  assert.equal(replacement.orderId, "A");
  assert.equal(replacement.tankId, "U");
  assert.equal(replacement.status, "EXECUTED");

  assert.equal(branchB.investigations.length, 0, "未闭合的交割随可信证据推进，无需调查");
  const trip = branchB.trips.find((t) => t.tripId === "A-truck");
  assert.equal(trip.settlementStatus, "FULL");
  assert.equal(trip.confirmedQty, 7);
});

test("两条分支的摘要都可还原在途与待核口径", () => {
  for (const branch of branches) {
    const summary = summarizeBranch(branch);
    assert.ok("inTransit" in summary.tanks.T);
    assert.ok("pendingVerification" in summary.tanks.T);
    assert.ok(Array.isArray(summary.worklist));
  }
});
