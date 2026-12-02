import assert from "node:assert/strict";
import { test } from "node:test";
import { pageMappingRows, parseMapQuery, type MapFilter, type MappingRow } from "./saCourseMapAdminModel.js";

const row = (over: Partial<MappingRow>): MappingRow => ({
  college: "CDU", batch: "Batch 1", semester: "Semester 3", saCourse: "BACKEND", reportCourse: null, status: "To confirm",
  mainSaCount: 2, finalCount: 0, students: 100, lastSaDate: null, current: true, options: [], editable: true, ...over,
});
const F = (over: Partial<MapFilter> = {}): MapFilter => ({
  kind: "all", status: "all", college: null, batch: null, semester: null, period: "running", q: "", ...over,
});

const rows: MappingRow[] = [
  row({ saCourse: "A" }), // SA only, to confirm
  row({ saCourse: "B", mainSaCount: 0, finalCount: 1, status: "Mapped", reportCourse: "Back End" }), // FSA only
  row({ saCourse: "C", mainSaCount: 3, finalCount: 1, status: "Mapped", reportCourse: "Maths" }), // both
  row({ saCourse: "D", mainSaCount: 0, finalCount: null }), // neither (not counted yet)
  row({ college: "Annamacharya University", batch: "Batch 2", semester: "Semester 1", saCourse: "E" }),
  row({ saCourse: "OLD", current: false, finalCount: 1 }),
];

test("parseMapQuery: defaults and bad values fall back", () => {
  const d = parseMapQuery({});
  assert.deepEqual(d, { filter: F(), page: 1, pageSize: 50 });
  const x = parseMapQuery({ kind: "fsa", status: "mapped", college: " CDU ", period: "all", q: "Back", page: "3", pageSize: "100" });
  assert.deepEqual(x, { filter: F({ kind: "fsa", status: "mapped", college: "CDU", period: "all", q: "back" }), page: 3, pageSize: 100 });
  const bad = parseMapQuery({ kind: "x", status: "y", period: "z", page: "-2", pageSize: "7" });
  assert.deepEqual([bad.filter.kind, bad.filter.status, bad.filter.period, bad.page, bad.pageSize], ["all", "all", "running", 1, 50]);
});

test("SA / FSA separation: a course with both shows in both; neither only in All", () => {
  const sa = pageMappingRows(rows, F({ kind: "sa" }), 1, 50);
  assert.deepEqual(sa.rows.map((r) => r.saCourse), ["A", "C", "E"]);
  const fsa = pageMappingRows(rows, F({ kind: "fsa" }), 1, 50);
  assert.deepEqual(fsa.rows.map((r) => r.saCourse), ["B", "C"]);
  const all = pageMappingRows(rows, F(), 1, 50);
  assert.equal(all.total, 5); // OLD is not current
  assert.deepEqual(all.counts.kind, { all: 5, sa: 3, fsa: 2 });
});

test("tab counts ignore their own filter and keep the others", () => {
  const p = pageMappingRows(rows, F({ kind: "fsa", status: "to-confirm" }), 1, 50);
  assert.equal(p.total, 0);
  assert.deepEqual(p.counts.status, { "to-confirm": 0, mapped: 2, all: 2 });
  assert.deepEqual(p.counts.kind, { all: 3, sa: 2, fsa: 0 }); // To confirm rows: A, D, E
});

test("college / batch / semester filters ignore case; dropdowns cascade", () => {
  const p = pageMappingRows(rows, F({ college: "annamacharya university" }), 1, 50);
  assert.deepEqual(p.rows.map((r) => r.saCourse), ["E"]);
  assert.deepEqual(p.options.colleges, ["Annamacharya University", "CDU"]);
  assert.deepEqual(p.options.batches, ["Batch 2"]);
  assert.deepEqual(p.options.semesters, ["Semester 1"]);
  const none = pageMappingRows(rows, F(), 1, 50);
  assert.deepEqual(none.options.batches, []); // pick a college first
  assert.deepEqual(none.options.semesters, ["Semester 1", "Semester 3"]);
});

test("Semester Status: All brings ended rows back, Ended shows only them; search matches course and report course", () => {
  assert.equal(pageMappingRows(rows, F({ period: "all" }), 1, 50).total, 6);
  assert.deepEqual(pageMappingRows(rows, F({ period: "ended" }), 1, 50).rows.map((r) => r.saCourse), ["OLD"]);
  assert.deepEqual(pageMappingRows(rows, F({ q: "maths" }), 1, 50).rows.map((r) => r.saCourse), ["C"]);
});

test("paging: 50 per page, page past the end clamps to the last", () => {
  const many = Array.from({ length: 120 }, (_, i) => row({ saCourse: `S${String(i).padStart(3, "0")}` }));
  const p1 = pageMappingRows(many, F(), 1, 50);
  assert.deepEqual([p1.rows.length, p1.total, p1.totalPages, p1.rows[0]!.saCourse], [50, 120, 3, "S000"]);
  const p3 = pageMappingRows(many, F(), 9, 50);
  assert.deepEqual([p3.page, p3.rows.length, p3.rows[0]!.saCourse], [3, 20, "S100"]);
  assert.deepEqual([pageMappingRows([], F(), 1, 50).totalPages, pageMappingRows([], F(), 1, 50).rows.length], [1, 0]);
});

test("toConfirm badge counts every pending row, whatever the filter", () => {
  assert.equal(pageMappingRows(rows, F({ kind: "fsa", college: "CDU" }), 1, 50).toConfirm, 3);
});
