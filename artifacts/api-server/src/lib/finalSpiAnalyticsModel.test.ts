import assert from "node:assert/strict";
import { test } from "node:test";
import { bandOf, buildFinalAnalytics, finalFilterOptions, viewStatus, type FinalViewRow } from "./finalSpiAnalyticsModel.js";

const ALL = { page: 1, pageSize: 50, all: false };
const row = (id: string, over: Partial<FinalViewRow> = {}): FinalViewRow => ({
  studentId: id, name: `Student ${id}`, college: "CDU", batch: "CDU Batch -1", semester: "Semester 3", section: "Sec A",
  status: "spi", spi: 8.5, debt: 0, popupFirstAt: null, openedAt: null, ...over,
});
// 2026-12-03 10:00 IST = 04:30 UTC; 2026-12-04 00:30 IST = 2026-12-03 19:00 UTC.
const D3 = "2026-12-03T04:30:00.000Z";
const D4 = "2026-12-03T19:00:00.000Z";
const rows: FinalViewRow[] = [
  row("a", { spi: 9.79, popupFirstAt: D3, openedAt: D3 }),
  row("b", { status: "on_hold", spi: 7.1, debt: 2, popupFirstAt: D3 }),
  row("c", { spi: 6.2, popupFirstAt: D4 }),
  row("d", { spi: 5.5 }),
  row("e", { status: "no_fsa", spi: null, college: "Takshasila", batch: "Takshasila University Batch 1", section: "Sec 1", openedAt: D4 }),
];

test("stage of a student: opened beats seen (no Later stage)", () => {
  assert.equal(viewStatus({ popupFirstAt: D3, openedAt: D3 }), "opened");
  assert.equal(viewStatus({ popupFirstAt: D3, openedAt: null }), "seen");
  assert.equal(viewStatus({ popupFirstAt: null, openedAt: null }), "not_seen");
  // Opened from the Semester menu without the popup still counts as opened.
  assert.equal(viewStatus({ popupFirstAt: null, openedAt: D3 }), "opened");
});

test("bands: SPI ranges, Skill Debt (even with a number kept for staff), No FSA", () => {
  assert.equal(bandOf({ status: "spi", spi: 9 }), "9–10");
  assert.equal(bandOf({ status: "spi", spi: 8.99 }), "8–9");
  assert.equal(bandOf({ status: "spi", spi: 6 }), "6–7");
  assert.equal(bandOf({ status: "spi", spi: 5.99 }), "Below 6");
  assert.equal(bandOf({ status: "on_hold", spi: 7.1 }), "Skill Debt");
  assert.equal(bandOf({ status: "no_fsa", spi: null }), "No FSA");
});

test("totals, funnel parts and result mix", () => {
  const a = buildFinalAnalytics(rows, {}, ALL);
  assert.deepEqual(
    { students: a.totals.students, saw: a.totals.sawNotice, opened: a.totals.opened, seenOnly: a.totals.seenOnly, notSeen: a.totals.notSeen },
    { students: 5, saw: 4, opened: 2, seenOnly: 2, notSeen: 1 },
  );
  assert.deepEqual({ spi: a.totals.withSpi, debt: a.totals.skillDebt, noFsa: a.totals.noFsa }, { spi: 3, debt: 1, noFsa: 1 });
  // Average SPI over SPI students only (Skill Debt number is not shown to students, so not averaged).
  assert.equal(a.totals.avgSpi, Math.round(((9.79 + 6.2 + 5.5) / 3) * 100) / 100);
  assert.equal(a.totals.sawNotice + a.totals.notSeen, a.totals.students);
  assert.equal(a.totals.opened + a.totals.seenOnly + a.totals.notSeen, a.totals.students);
  assert.ok(!("later" in a.totals) && !a.groups.some((g) => "later" in g));
});

test("groups: by college; one college picked → by section", () => {
  const a = buildFinalAnalytics(rows, {}, ALL);
  assert.equal(a.groupBy, "college");
  assert.deepEqual(a.groups.map((g) => [g.name, g.students, g.opened]), [["Takshasila", 1, 1], ["CDU", 4, 1]]);
  const one = buildFinalAnalytics(rows, { colleges: ["CDU"] }, ALL);
  assert.equal(one.groupBy, "section");
  assert.deepEqual(one.groups.map((g) => [g.name, g.students]), [["Sec A", 4]]);
});

test("spread counts every band; a band filter narrows counts but keeps every bar", () => {
  const a = buildFinalAnalytics(rows, {}, ALL);
  assert.deepEqual(Object.fromEntries(a.spread.map((s) => [s.band, s.students])), { "9–10": 1, "8–9": 0, "7–8": 0, "6–7": 1, "Below 6": 1, "Skill Debt": 1, "No FSA": 1 });
  const b = buildFinalAnalytics(rows, { band: "Skill Debt" }, ALL);
  assert.equal(b.totals.students, 1);
  assert.equal(b.spread.reduce((n, s) => n + s.students, 0), 5);
});

test("status filter narrows the table only; counts keep every stage", () => {
  const a = buildFinalAnalytics(rows, { statuses: ["not_seen"] }, ALL);
  assert.equal(a.totals.students, 5);
  assert.deepEqual(a.students.rows.map((r) => r.studentId), ["d"]);
});

test("date range (India days) keeps events on those days; students with none in range leave the table", () => {
  const a = buildFinalAnalytics(rows, { from: "2026-12-04", to: "2026-12-04" }, ALL);
  // c saw the popup and e opened on 4 Dec IST (19:00 UTC on the 3rd); a and b acted on 3 Dec.
  assert.equal(a.totals.sawNotice, 2);
  assert.equal(a.totals.opened, 1);
  assert.deepEqual(a.students.rows.map((r) => r.studentId).sort(), ["c", "e"]);
});

test("result and place filters, student search, newest first, SPI hidden for Skill Debt", () => {
  assert.equal(buildFinalAnalytics(rows, { results: ["skill_debt"] }, ALL).totals.students, 1);
  assert.equal(buildFinalAnalytics(rows, { batches: ["Takshasila\tTakshasila University Batch 1"] }, ALL).totals.students, 1);
  assert.deepEqual(buildFinalAnalytics(rows, { student: "student c" }, ALL).students.rows.map((r) => r.studentId), ["c"]);
  const list = buildFinalAnalytics(rows, {}, ALL).students.rows;
  assert.equal(list[0]!.studentId, "c"); // newest event first (c seen on 4 Dec IST ties e; c's first seen sorts by id)
  assert.equal(list.find((r) => r.studentId === "b")!.spi, null);
  assert.equal(list.find((r) => r.studentId === "b")!.debt, 2);
  assert.equal(list.find((r) => r.studentId === "a")!.firstSeenAt, D3);
});

test("paging and export", () => {
  const p = buildFinalAnalytics(rows, {}, { page: 2, pageSize: 2, all: false });
  assert.equal(p.students.total, 5);
  assert.equal(p.students.rows.length, 2);
  assert.equal(buildFinalAnalytics(rows, {}, { page: 1, pageSize: 2, all: true }).students.rows.length, 5);
});

test("filter options: one row per place with students", () => {
  assert.deepEqual(finalFilterOptions(rows), [
    { college: "CDU", batch: "CDU Batch -1", semester: "Semester 3", section: "Sec A", students: 4 },
    { college: "Takshasila", batch: "Takshasila University Batch 1", semester: "Semester 3", section: "Sec 1", students: 1 },
  ]);
});

test("no published results: empty but well formed", () => {
  const a = buildFinalAnalytics([], {}, ALL);
  assert.equal(a.totals.students, 0);
  assert.equal(a.totals.avgSpi, null);
  assert.equal(a.spread.length, 7);
  assert.equal(a.students.rows.length, 0);
});

test("latest published semester per batch; batches and semesters in totals", () => {
  const two = [
    row("p", { semester: "Semester 2" }),
    row("p", { semester: "Semester 3" }),
    row("q", { semester: "Semester 3" }),
    row("r", { college: "Takshasila", batch: "T B1", semester: "Semester 1" }),
  ];
  const all = buildFinalAnalytics(two, {}, ALL);
  assert.equal(all.totals.students, 4);
  assert.deepEqual(all.totals.semesters, ["Semester 1", "Semester 2", "Semester 3"]);
  const latest = buildFinalAnalytics(two, { latestPerBatch: true }, ALL);
  assert.equal(latest.totals.students, 3);
  assert.equal(latest.totals.batches, 2);
  assert.deepEqual(latest.totals.semesters, ["Semester 1", "Semester 3"]);
});

test("groups carry their batch · semester (sorted, distinct) for the line under the name", () => {
  const more = [...rows, row("f", { batch: "CDU Batch -2", semester: "Semester 1" }), row("g", { batch: " CDU Batch -1 ", semester: "Semester 3 " })];
  const a = buildFinalAnalytics(more, {}, ALL);
  assert.deepEqual(a.groups.find((g) => g.name === "CDU")?.places, ["CDU Batch -1 · Semester 3", "CDU Batch -2 · Semester 1"]);
  assert.deepEqual(a.groups.find((g) => g.name === "Takshasila")?.places, ["Takshasila University Batch 1 · Semester 3"]);
  const sec = buildFinalAnalytics(rows, { colleges: ["CDU"] }, ALL);
  assert.deepEqual(sec.groups[0]?.places, ["CDU Batch -1 · Semester 3"]);
});
