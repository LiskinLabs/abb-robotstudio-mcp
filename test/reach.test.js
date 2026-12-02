import { test } from "node:test";
import assert from "node:assert/strict";
import { parseToolData, parseWobjData, symbolPath } from "../dist/reach.js";

test("tooldata tframe", () => {
  const f = parseToolData("[TRUE,[[0,0,470],[1,0,0,0]],[88.6,[85.3,-33,-307],[1,0,0,0],0,0,12.944]]", "tool1");
  assert.deepEqual(f, { trans: [0, 0, 470], rot: [1, 0, 0, 0] });
});

test("stationary tool refused", () => {
  assert.throws(() => parseToolData("[FALSE,[[0,0,470],[1,0,0,0]],[1,[0,0,1],[1,0,0,0],0,0,0]]", "t"), /robhold FALSE/);
});

test("wobjdata frames, ufmec string ignored", () => {
  const w = parseWobjData('[FALSE,TRUE,"",[[1000,-2.5,1e2],[0.7071068,0,0,0.7071068]],[[0,0,10],[1,0,0,0]]]', "wPal");
  assert.deepEqual(w.uframe, { trans: [1000, -2.5, 100], rot: [0.7071068, 0, 0, 0.7071068] });
  assert.deepEqual(w.oframe, { trans: [0, 0, 10], rot: [1, 0, 0, 0] });
});

test("robot-held wobj refused", () => {
  assert.throws(() => parseWobjData('[TRUE,TRUE,"",[[0,0,0],[1,0,0,0]],[[0,0,0],[1,0,0,0]]]', "w"), /robhold TRUE/);
});

test("symbol path with and without module", () => {
  assert.equal(symbolPath("T_ROB1", "tool1"), "/rw/rapid/symbol/RAPID/T_ROB1/tool1/data");
  assert.equal(symbolPath("T_ROB1", "tool1", "CalibData"), "/rw/rapid/symbol/RAPID/T_ROB1/CalibData/tool1/data");
});
