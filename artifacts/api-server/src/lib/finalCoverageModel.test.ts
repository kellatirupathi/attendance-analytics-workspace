import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFinalCoverage, type FinalCoverageInput } from "./finalCoverageModel.js";
import { campusRows, quizKpis, studentRows } from "./quizCoverageModel.js";
import type { StudentSkillAssessment } from "./queries.js";
import type { SavedReport } from "./reportCourses.js";

const report = (key: string, over: Partial<SavedReport> = {}): SavedReport => ({
  studentKey: key, campus: "CDU", section: "CDU Batch -1-S-001", batch: "CDU Batch -1", semester: "Semester 3", ended: true, name: `Student ${key}`,
  courses: [{ name: "Back End Development", skill: null }, { name: "Probability", skill: null }, { name: "Web Basics", skill: null }],
  ...over,
});
const fsa = (over: Partial<StudentSkillAssessment>): StudentSkillAssessment => ({
  college: "CDU", batch: "CDU Batch -1", semester: "Semester 3", saCourse: "BACKEND_DEVELOPMENT", round: "SEM_3_FINAL", held: true, attempted: true, scorePct: 80, ...over,
});
// SA course map: college | batch | semester | SA code → report course.
const map = new Map<string, string>();
const put = (sa: string, course: string) => map.set(["cdu", "cdu batch -1", "semester 3", sa.toLowerCase()].join("|"), course);

function input(reports: SavedReport[], finals: Record<string, StudentSkillAssessment[]>): FinalCoverageInput {
  return {
    reports,
    finals: new Map(Object.entries(finals)),
    saMap: map,
    categoryOf: (_c, course) => (course.startsWith("Prob") ? "MATH" : "TECH"),
    placeOf: () => undefined,
    shortSection: (s) => (s ?? "").replace(/^.*-(S-\d+)$/i, "$1"),
    excluded: (c) => c === "Intensive Offline DC",
  };
}

test("map key format matches skillAssessmentMap.ts", async () => {
  const { reportCourseIn } = await import("./skillAssessmentMap.js");
  map.clear();
  put("BACKEND_DEVELOPMENT", "Back End Development");
  assert.equal(reportCourseIn(map, "CDU", "CDU Batch -1", "Semester 3", "BACKEND_DEVELOPMENT"), "Back End Development");
});

test("written, absent, best attempt, pending, other semester, unmapped course", () => {
  map.clear();
  put("BACKEND_DEVELOPMENT", "Back End Development");
  put("PROBABILITY_AND_STATISTICS", "Probability");
  const m = buildFinalCoverage(input([report("a"), report("b")], {
    a: [
      fsa({ scorePct: 60 }),
      fsa({ scorePct: 85 }), // re-attempt of the same round: best counts
      fsa({ saCourse: "PROBABILITY_AND_STATISTICS", attempted: false, scorePct: null }), // absent
      fsa({ saCourse: "WEB_BASICS", scorePct: 99 }), // not in the SA map: left out
      fsa({ semester: "Semester 2", scorePct: 10 }), // another semester: left out
    ],
    b: [fsa({ held: false, attempted: true, scorePct: null })], // waiting for evaluation: not held yet
  }));
  assert.equal(m.mode, "skill");
  const rowsA = m.rows.filter((r) => r.studentId === "a").map((r) => [r.subject, r.scheduled, r.completed, r.avgScore, r.points, r.category]);
  assert.deepEqual(rowsA, [["Back End Development", 1, 1, 85, 85, "TECH"], ["Probability", 1, 0, 0, 0, "MATH"]]);
  assert.equal(m.rows.filter((r) => r.studentId === "b").length, 0);
  assert.equal(m.rows[0]!.section, "S-001");
  assert.equal(m.rows[0]!.semester, "Semester 3");
  // Rounds held: one per section × course × round (b's pending round is not held).
  assert.equal(m.skillRounds!.length, 2);
  assert.equal(m.skillColleges!.length, 1);
});

test("excluded college and a college with no Final rows", () => {
  map.clear();
  put("BACKEND_DEVELOPMENT", "Back End Development");
  const m = buildFinalCoverage(input([report("x", { campus: "Intensive Offline DC" }), report("y", { campus: "Takshasila", batch: "T B1" })], { x: [fsa({ college: "Intensive Offline DC" })] }));
  assert.equal(m.rows.length, 0);
  assert.deepEqual(m.skillColleges, [{ campus: "Takshasila", batch: "T B1", semester: "Semester 3" }]);
});

test("cards and tables from the shared model: participation = written ÷ held, score as on the report (absent 0)", () => {
  map.clear();
  put("BACKEND_DEVELOPMENT", "Back End Development");
  put("PROBABILITY_AND_STATISTICS", "Probability");
  const m = buildFinalCoverage(input([report("a"), report("b")], {
    a: [fsa({ scorePct: 80 }), fsa({ saCourse: "PROBABILITY_AND_STATISTICS", scorePct: 40 })],
    b: [fsa({ scorePct: 60 }), fsa({ saCourse: "PROBABILITY_AND_STATISTICS", attempted: false, scorePct: null })],
  }));
  const k = quizKpis(m, {});
  // Two courses held at one college: 2 assessments (college × course), not 1 (one tag).
  assert.equal(k.available, 2);
  assert.equal(k.quizzesScheduled, 4);
  assert.equal(k.quizzesCompleted, 3);
  assert.equal(k.completionRate, 75);
  // Course scores 80, 40, 60, 0 → 45.
  assert.equal(k.avgScore, 45);
  const campus = campusRows(m, {});
  assert.equal(campus.length, 1);
  assert.equal(campus[0]!.students, 2);
  const students = studentRows(m, {});
  assert.deepEqual(students.map((s) => [s.uid, s.scheduled, s.completed]).sort(), [["a", 2, 2], ["b", 2, 1]]);
});

test("latest semester with a Final held, per batch (numeric order, not-held rows ignored)", async () => {
  const { latestFinalSemesters } = await import("./finalCoverageModel.js");
  const finals = new Map([
    ["a", [fsa({ semester: "Semester 2" }), fsa({ semester: "Semester 3" })]],
    ["b", [fsa({ semester: "Semester 10", held: false }), fsa({ semester: "Semester 9" })]],
    ["c", [fsa({ college: "Takshasila", batch: "T B1", semester: "Semester 1" })]],
  ]);
  const m = latestFinalSemesters(finals);
  assert.equal(m.get("CDU\tCDU Batch -1"), "Semester 9");
  assert.equal(m.get("Takshasila\tT B1"), "Semester 1");
});

test("a place of another semester is not used (CDU: Classroom Quiz place is Semester 4, the Final report is Semester 3)", () => {
  map.clear();
  put("BACKEND_DEVELOPMENT", "Back End Development");
  const m = buildFinalCoverage({
    ...input([report("a")], { a: [fsa({ scorePct: 70 })] }),
    placeOf: () => ({ section: "S-099", name: "Current Name", semester: "Semester 4", batch: "CDU Batch -1", ended: false }),
  });
  assert.equal(m.rows.length, 1);
  assert.equal(m.rows[0]!.semester, "Semester 3");
  assert.equal(m.rows[0]!.section, "S-001");
});
