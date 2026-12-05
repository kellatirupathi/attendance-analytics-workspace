import assert from "node:assert/strict";
import { test } from "node:test";
import { coverageComplete, finalCourseCoverage } from "./finalCourseCoverage.js";

const SUSHANT = ["Communicative English Foundation", "Computer Programming", "Introduction to Generative AI", "Mathematics for Computer Science", "Quantitative Aptitude", "Web Application Development"];
const map: Record<string, string> = {
  COMMUNICATIVE_ENGLISH_FOUNDATION: "Communicative English Foundation",
  PROGRAMMING_FOUNDATIONS: "Computer Programming",
  GENERATIVE_AI: "Introduction to Generative AI",
};
const lookup = (code: string) => map[code] ?? null;

test("Sushant: FSA for 3 of 6 courses", () => {
  const c = finalCourseCoverage(SUSHANT.map((course) => ({ course, students: 107 })), 107, Object.keys(map), lookup);
  assert.equal(c.courses.length, 6);
  assert.deepEqual(c.held, ["Communicative English Foundation", "Computer Programming", "Introduction to Generative AI"]);
  assert.deepEqual(c.notHeld, ["Mathematics for Computer Science", "Quantitative Aptitude", "Web Application Development"]);
  assert.deepEqual(c.notMapped, []);
  assert.equal(coverageComplete(c), false);
});

test("all courses held = complete", () => {
  const c = finalCourseCoverage(["A", "B"].map((course) => ({ course, students: 10 })), 10, ["a1", "b1"], (x) => (x === "a1" ? "A" : "B"));
  assert.deepEqual(c.notHeld, []);
  assert.equal(coverageComplete(c), true);
});

test("a stray course on few reports (section move) is not a semester course", () => {
  const c = finalCourseCoverage(
    [{ course: "Maths For CSE", students: 1 }, { course: "Maths for Computer Science", students: 105 }, { course: "English", students: 105 }],
    105,
    ["ENG"],
    () => "English",
  );
  assert.deepEqual(c.courses, ["English", "Maths for Computer Science"]);
  assert.deepEqual(c.notHeld, ["Maths for Computer Science"]);
});

test("half the students is enough; names match ignoring case and spaces", () => {
  const c = finalCourseCoverage([{ course: " Back End ", students: 5 }, { course: "back end", students: 0 }], 10, ["BE"], () => "BACK END");
  assert.deepEqual(c.courses, ["Back End"]);
  assert.deepEqual(c.held, ["Back End"]);
});

test("FSA code with no mapping is listed as not mapped and does not count as held", () => {
  const c = finalCourseCoverage([{ course: "A", students: 3 }], 3, ["X_CODE", " ", ""], () => null);
  assert.deepEqual(c.notMapped, ["X_CODE"]);
  assert.deepEqual(c.notHeld, ["A"]);
});

test("no saved reports: nothing to compare, publish not blocked", () => {
  const c = finalCourseCoverage([], 0, ["A"], () => "A");
  assert.deepEqual(c.courses, []);
  assert.equal(coverageComplete(c), true);
  assert.equal(coverageComplete(null), true);
});

test("FSA mapped to a course not on the reports is ignored (not a semester course)", () => {
  const c = finalCourseCoverage([{ course: "A", students: 4 }], 4, ["A1", "Z1"], (x) => (x === "A1" ? "A" : "Z"));
  assert.deepEqual(c.held, ["A"]);
  assert.equal(coverageComplete(c), true);
});
