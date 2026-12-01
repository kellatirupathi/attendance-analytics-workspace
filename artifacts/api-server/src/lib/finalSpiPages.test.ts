// FSA scores and the published Final SPI on the Student Directory, SPI Record (Interim) and Overview.
import assert from "node:assert/strict";
import { test } from "node:test";
import { directoryRows, fsaPart, shownSpi, sortRows, summarize, type DirectoryCourse, type DirectoryStudent, type FinalSpiBrief } from "./directoryReportModel.js";
import { courseScore, sortSpi, spiGroups, spiStudents, spiSummary } from "./spiInterimModel.js";
import { overviewOf } from "./overviewReportModel.js";

const part = (avgPct: number, total = 4) => ({ avgPct, total });
const fsa = (score: number) => ({ avgPct: score, total: 1 });
const course = (name: string, over: Partial<DirectoryCourse> = {}): DirectoryCourse => ({
  name, classroom: part(80), module: part(70), skill: part(90), attendancePct: 90, present: 9, held: 10, score: null, points: null, levelF: false, ...over,
});
const stu = (over: Partial<DirectoryStudent> & Pick<DirectoryStudent, "studentId">): DirectoryStudent => ({
  name: over.studentId, college: "A", batch: "A B1", semester: "Semester 3", section: "S-001", attendancePct: 90, attPresent: 9, attHeld: 10,
  attendanceState: "met", tier: "eligible", spi: 5, skillDebt: false, courses: [], ...over,
});
const published = (spi: number | null, status: FinalSpiBrief["status"] = "spi", method: FinalSpiBrief["method"] = "fsa_only"): FinalSpiBrief => ({ status, spi, method });

const roster: DirectoryStudent[] = [
  // Two FSAs written (60, 40) → FSA avg 50; Final SPI published 6.5 (FSA only).
  stu({ studentId: "s1", courses: [course("Maths", { fsa: fsa(60) }), course("English", { fsa: fsa(40) })], finalSpi: published(6.5) }),
  // One written (90), one absent → FSA avg 90 (absent left out of the average); on hold: number hidden.
  stu({ studentId: "s2", courses: [course("Maths", { fsa: fsa(90) }), course("English", { fsa: null, fsaAbsent: true })], finalSpi: published(null, "on_hold") }),
  // FSA awaited, not published → expected SPI stays.
  stu({ studentId: "s3", spi: 4.2, courses: [course("Maths")] }),
  // Other college, Full method published.
  stu({ studentId: "s4", college: "B", batch: "B B1", courses: [course("Maths", { fsa: fsa(100) })], finalSpi: published(9, "spi", "full") }),
];

test("fsaPart: written → score; absent → absent; awaited, missing, blank or bad → nothing", () => {
  assert.deepEqual(fsaPart({ state: "written", scorePct: 72.5 }), { part: { avgPct: 72.5, total: 1 }, absent: false });
  assert.deepEqual(fsaPart({ state: "written", scorePct: 0 }), { part: { avgPct: 0, total: 1 }, absent: false });
  assert.deepEqual(fsaPart({ state: "written", scorePct: "64" }), { part: { avgPct: 64, total: 1 }, absent: false });
  assert.deepEqual(fsaPart({ state: "absent", scorePct: null }), { part: null, absent: true });
  for (const v of [null, undefined, "x", { state: "awaited" }, { state: "written", scorePct: null }, { state: "written", scorePct: "" }, { state: "written", scorePct: "abc" }]) {
    assert.deepEqual(fsaPart(v), { part: null, absent: false }, JSON.stringify(v));
  }
});

test("directory rows: FSA average of written courses, absent count, Final SPI carried", () => {
  const rows = directoryRows(roster, {});
  const by = Object.fromEntries(rows.map((r) => [r.studentId, r]));
  assert.equal(by.s1!.fsa, 50);
  assert.equal(by.s2!.fsa, 90);
  assert.equal(by.s2!.fsaAbsent, 1);
  assert.equal(by.s3!.fsa, null);
  assert.equal(by.s3!.finalSpi, null);
  assert.deepEqual(by.s4!.finalSpi, published(9, "spi", "full"));
});

test("shown SPI: published Final SPI wins; on hold and no FSA show nothing; unpublished keeps expected SPI", () => {
  assert.equal(shownSpi({ spi: 5, finalSpi: published(6.5) }), 6.5);
  assert.equal(shownSpi({ spi: 5, finalSpi: published(null, "on_hold") }), null);
  assert.equal(shownSpi({ spi: 5, finalSpi: published(null, "no_fsa") }), null);
  assert.equal(shownSpi({ spi: 4.2, finalSpi: null }), 4.2);
  assert.equal(shownSpi({ spi: 4.2 }), 4.2);
  // Final SPI of 0 is a real number, not "missing".
  assert.equal(shownSpi({ spi: 5, finalSpi: published(0) }), 0);
});

test("directory summary: FSA avg over every written course; Final SPI count and average (on hold left out)", () => {
  const s = summarize(directoryRows(roster, {}));
  assert.equal(s.fsaAvg, 72.5); // (60 + 40 + 90 + 100) ÷ 4 courses
  assert.equal(s.finalSpiStudents, 3);
  assert.equal(s.finalSpiAvg, 7.75); // (6.5 + 9) ÷ 2
  const none = summarize(directoryRows([stu({ studentId: "x", courses: [course("Maths")] })], {}));
  assert.deepEqual([none.fsaAvg, none.finalSpiStudents, none.finalSpiAvg], [null, 0, null]);
  assert.deepEqual([summarize([]).fsaAvg, summarize([]).finalSpiStudents], [null, 0]);
});

test("directory sort: FSA column and SPI on the shown value, blanks last", () => {
  const rows = directoryRows(roster, {});
  assert.deepEqual(sortRows(rows, "fsa", -1).map((r) => r.studentId), ["s4", "s2", "s1", "s3"]);
  // Shown SPI: s4 9, s1 6.5, s3 4.2 (expected), s2 on hold → blank last.
  assert.deepEqual(sortRows(rows, "spi", -1).map((r) => r.studentId), ["s4", "s1", "s3", "s2"]);
  assert.deepEqual(sortRows(rows, "spi", 1).map((r) => r.studentId), ["s3", "s1", "s4", "s2"]);
});

test("SPI Record: All (with FSA) available only when some FSA result exists; absent counts 0 in that score", () => {
  const all = spiStudents(roster, { upTo: "all" });
  assert.equal(spiSummary(all, all).fsaAvailable, true);
  const none = spiStudents([stu({ studentId: "x", courses: [course("Maths")] })], { upTo: "cqmqsa" });
  assert.equal(spiSummary(none, none).fsaAvailable, false);
  // Absent-only also enables it.
  const ab = spiStudents([stu({ studentId: "y", courses: [course("Maths", { fsaAbsent: true })] })], {});
  assert.equal(spiSummary(ab, ab).fsaAvailable, true);
  // s2 English: CQ 80, MQ 70, SA 90, FSA absent = 0 → (800 + 1050 + 2250 + 0) ÷ 100 = 41.
  assert.equal(courseScore({ ...course("E"), fsa: fsa(0) }, "all"), 41);
  const s2 = all.find((r) => r.studentId === "s2")!;
  // Maths: (800 + 1050 + 2250 + 4500) ÷ 100 = 86; English 41 → score 63.5.
  assert.equal(s2.score, 63.5);
  // CQ + MQ + SA ignores FSA entirely.
  const s2cq = spiStudents(roster, { upTo: "cqmqsa" }).find((r) => r.studentId === "s2")!;
  assert.equal(s2cq.score, 82);
});

test("SPI Record rows and groups: FSA avg and published Final SPI per group", () => {
  const rows = spiStudents(roster, {});
  const s1 = rows.find((r) => r.studentId === "s1")!;
  assert.equal(s1.fsa, 50);
  assert.deepEqual(s1.finalSpi, published(6.5));
  const groups = spiGroups(rows, "college");
  const a = groups.find((g) => g.college === "A")!;
  assert.equal(a.fsa, 63.3); // (60 + 40 + 90) ÷ 3
  assert.equal(a.finalStudents, 2); // s1 published, s2 on hold (published), s3 not
  assert.equal(a.finalSpi, 6.5); // on hold left out of the average
  const b = groups.find((g) => g.college === "B")!;
  assert.deepEqual([b.fsa, b.finalStudents, b.finalSpi], [100, 1, 9]);
  const sum = spiSummary(rows, rows);
  assert.deepEqual([sum.fsa, sum.finalStudents, sum.finalSpi], [72.5, 3, 7.75]);
  // Sorting by Final SPI: blanks (on hold / not published) last.
  assert.deepEqual(sortSpi(rows, "finalSpi", -1, true).map((r) => r.studentId).slice(0, 2), ["s4", "s1"]);
  assert.deepEqual(sortSpi(groups, "fsa", -1, false).map((g) => g.college), ["B", "A"]);
});

test("Overview: FSA average next to CQ / MQ / SA, matching the directory; subject filter applies", () => {
  const o = overviewOf(roster, {});
  assert.equal(o.assessment.final, 72.5);
  assert.equal(o.assessment.final, summarize(directoryRows(roster, {})).fsaAvg);
  assert.equal(o.colleges.find((c) => c.name === "A")!.final, 63.3);
  const maths = overviewOf(roster, { subject: "Maths" });
  assert.equal(maths.assessment.final, 83.3); // (60 + 90 + 100) ÷ 3
  assert.equal(overviewOf([], {}).assessment.final, null);
});
