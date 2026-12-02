import assert from "node:assert/strict";
import { test } from "node:test";
import { courseWeight, creditsFromRows } from "./courseCredits.js";

test("ids match without hyphens, lower-cased; repeated rows (one per LP course) are not summed", () => {
  const c = creditsFromRows([
    { id: "15FDEA1D-A4E0-49C0-B665-7601EE005506", credits: "4" },
    { id: "15fdea1da4e049c0b6657601ee005506", credits: "4" },
    { id: "15fdea1da4e049c0b6657601ee005506", credits: 4 },
  ]);
  assert.equal(c.credits.size, 1);
  assert.equal(c.credits.get("15fdea1da4e049c0b6657601ee005506"), 4);
  assert.equal(courseWeight(c, ["15fdea1d-a4e0-49c0-b665-7601ee005506"]), 4);
});

test("conflicting rows for one id: highest credits", () => {
  const c = creditsFromRows([{ id: "a", credits: "2" }, { id: "a", credits: "3" }, { id: "a", credits: "1" }]);
  assert.equal(c.credits.get("a"), 3);
});

test("blank id, null / empty / negative / non-numeric credits skipped; 0 kept", () => {
  const c = creditsFromRows([
    { id: "", credits: "3" },
    { id: null, credits: "3" },
    { id: "b", credits: null },
    { id: "c", credits: "" },
    { id: "d", credits: "-1" },
    { id: "e", credits: "x" },
    { id: "z", credits: "0" },
  ]);
  assert.deepEqual([...c.credits], [["z", 0]]);
  assert.equal(courseWeight(c, ["z"]), 0);
  assert.equal(courseWeight(c, ["b"]), null);
});

test("a course with several ids takes the highest; none known → null (Not set)", () => {
  const c = creditsFromRows([{ id: "x1", credits: "2" }, { id: "x2", credits: "5" }]);
  assert.equal(courseWeight(c, ["x1", "x2", "unknown"]), 5);
  assert.equal(courseWeight(c, ["unknown"]), null);
  assert.equal(courseWeight(c, []), null);
});

test("version changes when a credit changes, not when rows repeat or reorder", () => {
  const a = creditsFromRows([{ id: "a", credits: "2" }, { id: "b", credits: "3" }]);
  const same = creditsFromRows([{ id: "b", credits: "3" }, { id: "a", credits: "2" }, { id: "a", credits: "2" }]);
  const changed = creditsFromRows([{ id: "a", credits: "3" }, { id: "b", credits: "2" }]);
  assert.equal(a.version, same.version);
  assert.notEqual(a.version, changed.version);
  assert.match(a.version, /^credits-bq:2:5:/);
});
