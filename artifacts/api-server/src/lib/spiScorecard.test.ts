import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildScorecard,
  groupQuizzes,
  quizKind,
  toStudentQuizCourseRow,
  type RawQuizCourseRow,
} from "./spiScorecardRules.js";

/**
 * Aarya Jawadwar, A Dy Patil University, S-001, Semester 3 (user_id d88d6bc6ead6483cbf0fd563c1af49e3).
 * Rows from z_niat_students_classroom_and_module_quiz_details, shaped the way the BigQuery REST API
 * returns them (every value a string); attempted is already capped at the quizzes held.
 */
const raw = (
  courseTitle: string,
  unitType: string,
  conducted: number,
  attempted: number,
  avg: number | null,
  semesterCourseTitle: string,
): RawQuizCourseRow => ({
  semester_course_title: semesterCourseTitle,
  course_title: courseTitle,
  unit_type: unitType,
  conducted: String(conducted),
  attempted: String(attempted),
  avg_attempted: avg == null ? null : String(avg),
});

const quizRows = [
  raw("More NodeJS Concepts", "MODULE_QUIZ", 0, 0, null, "Back End Development"),
  raw("Quantitative Aptitude", "CLASSROOM_QUIZ", 0, 0, null, "Quantitative Aptitude"),
  raw("Design and Analysis of Algorithms", "MODULE_QUIZ", 3, 1, 49.0, "Design and Analysis of Algorithms"),
  raw("AI for Finance", "MODULE_QUIZ", 4, 1, 88.0, "AI For Finanace"),
  raw("Applied Communicative English", "MODULE_QUIZ", 4, 1, 80.0, "Advanced Communication Skills"),
  raw("Math for CSE", "MODULE_QUIZ", 5, 0, null, "Mathematics for Computer Science"),
  raw("Probability and Statistics(P&S)", "MODULE_QUIZ", 5, 1, 90.0, "Probability and Statistics"),
  raw("More NodeJS Concepts", "CLASSROOM_QUIZ", 6, 5, 86.0, "Back End Development"),
  raw("Intro to Generative AI", "MODULE_QUIZ", 8, 0, null, "Introduction to Generative AI"),
  raw("HTML & CSS", "MODULE_QUIZ", 8, 1, 98.89, "Web Application Development"),
  raw("Intro to Tech", "CLASSROOM_QUIZ", 12, 0, null, "Intro To NIAT"),
  raw("Math for CSE", "CLASSROOM_QUIZ", 20, 0, null, "Mathematics for Computer Science"),
  raw("Logical Reasoning", "CLASSROOM_QUIZ", 24, 24, 87.5, "Logical Reasoning and Analytical Skills"),
  raw("AI for Finance", "CLASSROOM_QUIZ", 26, 17, 83.33, "AI For Finanace"),
  raw("Probability and Statistics(P&S)", "CLASSROOM_QUIZ", 28, 20, 94.0, "Probability and Statistics"),
  raw("Intro to Generative AI", "CLASSROOM_QUIZ", 31, 20, 91.24, "Introduction to Generative AI"),
  raw("Design and Analysis of Algorithms", "CLASSROOM_QUIZ", 40, 32, 81.12, "Design and Analysis of Algorithms"),
  raw("HTML & CSS", "CLASSROOM_QUIZ", 63, 41, 77.12, "Web Application Development"),
].map(toStudentQuizCourseRow);

// S-001's Semester 3 courses (niat_instructor_section_and_course_mapping_details). Attendance is
// not under test here, so every course is at 100%.
// Weights are the real credits for S-001's semester_course_ids (config/course-credits.json).
const subjects = (
  [
    ["Operating Systems", 2],
    ["Probability and Statistics", 3],
    ["Logical Reasoning and Analytical Skills", 2],
    ["Advanced Communication Skills", 2],
    ["AI For Finanace", 2],
    ["Design and Analysis of Algorithms", 5],
    ["Back End Development", 5],
  ] as const
).map(([subjectTitle, weight]) => ({ subjectTitle, present: 10, total: 10, weight }));

const card = buildScorecard({ studentId: "d88d6bc6ead6483cbf0fd563c1af49e3", studentName: "Aarya Jawadwar" }, subjects, quizRows);
const course = (name: string) => {
  const found = card.courses.find((c) => c.name === name);
  assert.ok(found, `missing course ${name}`);
  return found;
};

test("unit type text decides the quiz type", () => {
  assert.equal(quizKind("CLASSROOM_QUIZ"), "classroom");
  assert.equal(quizKind("MODULE_QUIZ"), "module");
  // COURSE_QUIZ (one course-level quiz or exam per course) is in no SPI part: not a Classroom Quiz any more.
  assert.equal(quizKind("COURSE_QUIZ"), null);
  assert.equal(quizKind(null), null);
  assert.equal(quizKind(" classroom_quiz "), "classroom");
  // BigQuery returns BOOL as the string "false", which is truthy: never classify from a boolean column.
  assert.equal(toStudentQuizCourseRow(raw("x", "CLASSROOM_QUIZ", 1, 1, 50, "x")).kind, "classroom");
});

test("eligibility splits classroom and module quizzes", () => {
  assert.deepEqual(card.eligibility.classroom, { state: "not_met", attempted: 98, total: 124 });
  assert.deepEqual(card.eligibility.module, { state: "not_met", attempted: 4, total: 16 });
});

test("AI For Finance shows classroom and module separately", () => {
  const ai = course("AI For Finanace");
  assert.deepEqual(ai.classroom, { avgPct: 54.5, attempted: 17, total: 26 });
  assert.deepEqual(ai.module, { avgPct: 22, attempted: 1, total: 4 });
});

test("a quiz type with none held is not conducted yet", () => {
  assert.equal(course("Back End Development").module, null);
  assert.equal(course("Logical Reasoning and Analytical Skills").module, null);
  assert.equal(course("Advanced Communication Skills").classroom, null);
  const os = course("Operating Systems");
  assert.equal(os.classroom, null);
  assert.equal(os.module, null);
  assert.equal(os.courseScore, null);
});

test("per-course scores and weighted SPI (§3.3)", () => {
  const expected: Record<string, [number, string, number]> = {
    "Probability and Statistics": [26.84, "F", 0],
    "Logical Reasoning and Analytical Skills": [87.5, "A", 9],
    "Advanced Communication Skills": [0, "F", 0],
    "AI For Finanace": [21.8, "F", 0],
    "Design and Analysis of Algorithms": [25.96, "F", 0],
    "Back End Development": [71.7, "B", 8],
  };
  for (const [name, [score, level, points]] of Object.entries(expected)) {
    const c = course(name);
    assert.deepEqual([c.courseScore, c.level, c.points], [score, level, points], name);
  }
  // Σ (points × weight) = 0·3 + 9·2 + 0·2 + 0·2 + 0·5 + 8·5 = 58; Σ weights = 19 (Operating Systems has no score).
  assert.equal(card.totalWeightedPoints, 58);
  assert.equal(card.totalWeight, 19);
  assert.equal(card.scoredCourses, 6);
  assert.equal(card.spi, 3.05);
  assert.equal(course("Back End Development").weightedPoints, 40);
  assert.equal(course("Operating Systems").weightedPoints, null);
});

test("Skill Debt lists F courses with the parts below 50%", () => {
  const daa = card.skillDebt.find((d) => d.name === "Design and Analysis of Algorithms");
  assert.deepEqual(daa, { name: "Design and Analysis of Algorithms", weight: 5, courseScore: 25.96, level: "F", lowParts: [{ kind: "module", avgPct: 16.3 }] });
  assert.equal(card.skillDebt.length, 4);
});

test("courses in the removed list are left off the report (Intro To NIAT everywhere, Universal Human Values at Sushant)", () => {
  const subjects = [
    { subjectTitle: "Intro To NIAT", present: 0, total: 0, weight: 0 },
    { subjectTitle: "introduction  to NIAT", present: 4, total: 4, weight: 0 },
    { subjectTitle: "Universal Human Values", present: 3, total: 4, weight: 0 },
    { subjectTitle: "Back End Development", present: 8, total: 10, weight: 5 },
  ];
  const everywhere = ["intro to niat", "introduction to niat"];
  const atSushant = buildScorecard({ studentId: "x", studentName: "x" }, subjects, [], new Set([...everywhere, "universal human values"]));
  assert.deepEqual(atSushant.courses.map((c) => c.name), ["Back End Development"]);
  assert.equal(atSushant.attendance.held, 10);
  const elsewhere = buildScorecard({ studentId: "x", studentName: "x" }, subjects, [], new Set(everywhere));
  assert.deepEqual(elsewhere.courses.map((c) => c.name), ["Universal Human Values", "Back End Development"]);
});

test("Skill Assessments: best attempt per round, averaged over rounds; 25% of the course score; own eligibility", () => {
  const rows = [raw("Back End", "CLASSROOM_QUIZ", 10, 10, 80, "Back End Development")].map(toStudentQuizCourseRow);
  const sc = buildScorecard(
    { studentId: "x", studentName: "x" },
    [{ subjectTitle: "Back End Development", present: 10, total: 10, weight: 4 }],
    rows,
    new Set(),
    [
      { course: "Back End Development", round: "S3|SEM_3_SKILL_1_MAIN", held: true, attempted: true, scorePct: 90 },
      { course: "Back End Development", round: "S3|SEM_3_SKILL_2_MAIN", held: true, attempted: false, scorePct: null }, // missed → 0
      { course: "Back End Development", round: "S3|SEM_3_SKILL_3_MAIN", held: false, attempted: false, scorePct: null }, // still open → not counted
      { course: "Some Other Course", round: "S3|SEM_3_SKILL_1_MAIN", held: true, attempted: true, scorePct: 100 }, // not on the report → ignored
    ],
  );
  const be = sc.courses[0];
  // (90 + 0) ÷ 2 rounds held = 45
  assert.deepEqual(be.skillAssessment, { avgPct: 45, attempted: 1, total: 2 });
  // (80×10 + 0×25) ÷ 35: SA 45 is below 50 so it earns 0 → 22.86
  assert.equal(be.courseScore, 22.86);
  assert.deepEqual(sc.eligibility.skillAssessment, { state: "not_met", attempted: 1, total: 2 });
});

test("Skill Assessments: the user's example, SA-1 0,0,90 · SA-2 0,0,80 · SA-3 0,20,0,90 → (90+80+90) ÷ 3 = 86.7", () => {
  const course = "Web Application Development";
  const att = (round: string, scorePct: number) => ({ course, round, held: true, attempted: true, scorePct });
  const miss = (round: string) => ({ course, round, held: true, attempted: false, scorePct: null });
  const sc = buildScorecard({ studentId: "x", studentName: "x" }, [{ subjectTitle: course, present: 1, total: 1, weight: 1 }], [], new Set(), [
    miss("SA1"), miss("SA1"), att("SA1", 90),
    miss("SA2"), att("SA2", 0), att("SA2", 80),
    att("SA3", 0), att("SA3", 20), miss("SA3"), att("SA3", 90),
  ]);
  assert.deepEqual(sc.courses[0]!.skillAssessment, { avgPct: 86.7, attempted: 3, total: 3 });
  assert.deepEqual(sc.eligibility.skillAssessment, { state: "met", attempted: 3, total: 3 });
});

test("Skill Assessments: round edge cases", () => {
  const course = "English";
  const card = (rows: { round?: string; held: boolean; attempted: boolean; scorePct: number | null }[]) =>
    buildScorecard({ studentId: "x", studentName: "x" }, [{ subjectTitle: course, present: 1, total: 1, weight: 1 }], [], new Set(),
      rows.map((r) => ({ course, ...r }))).courses[0]!.skillAssessment;
  // Re-test link not attempted: the round keeps its score, the extra link is not a 0.
  assert.deepEqual(card([{ round: "R1", held: true, attempted: true, scorePct: 60 }, { round: "R1", held: true, attempted: false, scorePct: null }]),
    { avgPct: 60, attempted: 1, total: 1 });
  // Round names match ignoring case and spaces at the ends.
  assert.deepEqual(card([{ round: "sem_1_skill_1_main ", held: true, attempted: true, scorePct: 40 }, { round: "SEM_1_SKILL_1_MAIN", held: true, attempted: true, scorePct: 70 }]),
    { avgPct: 70, attempted: 1, total: 1 });
  // Waiting for evaluation, other link closed unattempted: wait, don't score it 0.
  assert.equal(card([{ round: "R1", held: false, attempted: true, scorePct: null }, { round: "R1", held: true, attempted: false, scorePct: null }]), null);
  // Waiting for evaluation but another attempt already scored: use the score.
  assert.deepEqual(card([{ round: "R1", held: false, attempted: true, scorePct: null }, { round: "R1", held: true, attempted: true, scorePct: 55 }]),
    { avgPct: 55, attempted: 1, total: 1 });
  // Only open rounds: nothing held yet → no Skill Assessment part, never 0.
  assert.equal(card([{ round: "R1", held: false, attempted: false, scorePct: null }]), null);
  // Every round missed → 0 over the rounds held.
  assert.deepEqual(card([{ round: "R1", held: true, attempted: false, scorePct: null }, { round: "R2", held: true, attempted: false, scorePct: null }]),
    { avgPct: 0, attempted: 0, total: 2 });
  // Rows without a round are each their own round.
  assert.deepEqual(card([{ held: true, attempted: true, scorePct: 50 }, { held: true, attempted: true, scorePct: 70 }]), { avgPct: 60, attempted: 2, total: 2 });
  // Evaluated with no score reads as 0.
  assert.deepEqual(card([{ round: "R1", held: true, attempted: true, scorePct: null }]), { avgPct: 0, attempted: 1, total: 1 });
  // One decimal: (80 + 83.3) ÷ 2 = 81.65 → 81.7
  assert.deepEqual(card([{ round: "R1", held: true, attempted: true, scorePct: 80 }, { round: "R2", held: true, attempted: true, scorePct: 83.3 }])!.avgPct, 81.7);
});

test("Skill Assessments: Crescent example, two P&S codes are one course; rounds averaged", () => {
  const sa = (course: string, round: string, scorePct: number) => ({ course, round, held: true, attempted: true, scorePct });
  const sc = buildScorecard(
    { studentId: "c155ec13", studentName: "x" },
    ["Probability and Statistics", "Full Stack Back-end Development", "Numerical Ability and Reasoning Skills for Engineers", "Applied Communicative English"]
      .map((subjectTitle) => ({ subjectTitle, present: 1, total: 1, weight: 1 })),
    [],
    new Set(),
    [
      // PROPABILITY (SA-1) and PROBABILITY (SA-2, SA-3) both map to Probability and Statistics.
      sa("Probability and Statistics", "S3|SEM_3_SKILL_1_MAIN", 50), sa("Probability and Statistics", "S3|SEM_3_SKILL_2_MAIN", 44.67), sa("Probability and Statistics", "S3|SEM_3_SKILL_3_MAIN", 33.33),
      sa("Full Stack Back-end Development", "S3|SEM_3_SKILL_1_MAIN", 50), sa("Full Stack Back-end Development", "S3|SEM_3_SKILL_2_MAIN", 44), sa("Full Stack Back-end Development", "S3|SEM_3_SKILL_3_MAIN", 40),
      sa("Numerical Ability and Reasoning Skills for Engineers", "S3|SEM_3_SKILL_1_MAIN", 35), sa("Numerical Ability and Reasoning Skills for Engineers", "S3|SEM_3_SKILL_2_MAIN", 45), sa("Numerical Ability and Reasoning Skills for Engineers", "S3|SEM_3_SKILL_3_MAIN", 70),
      sa("Applied Communicative English", "S3|SEM_3_SKILL_1_MAIN", 63.33), sa("Applied Communicative English", "S3|SEM_3_SKILL_2_MAIN", 66.67), sa("Applied Communicative English", "S3|SEM_3_SKILL_3_MAIN", 86.67),
    ],
  );
  // (50+44.67+33.33)/3 = 42.7 · (50+44+40)/3 = 44.7 · (35+45+70)/3 = 50 · (63.33+66.67+86.67)/3 = 72.2
  assert.deepEqual(sc.courses.map((c) => [c.skillAssessment?.avgPct, c.skillAssessment?.attempted]), [[42.7, 3], [44.7, 3], [50, 3], [72.2, 3]]);
  assert.deepEqual(sc.eligibility.skillAssessment, { state: "met", attempted: 12, total: 12 });
});

test("a course only planned (no attendance, no quiz held, no instructor) is left off the report", () => {
  const rows = [raw("Web", "CLASSROOM_QUIZ", 10, 5, 60, "Web Aplication Development")].map(toStudentQuizCourseRow);
  const sc = buildScorecard(
    { studentId: "x", studentName: "x" },
    [
      // NRI's Developer Tools Tab: on the schedule, nothing held, no instructor → hidden.
      { subjectTitle: "Developer Tools Tab", present: 0, total: 0, weight: 2, hasInstructor: false },
      // Instructor assigned but not started yet → stays (Awaited).
      { subjectTitle: "Applied Physics", present: 0, total: 0, weight: 2, hasInstructor: true },
      // Instructor unknown (not on the schedule) → stays.
      { subjectTitle: "Old Course", present: 0, total: 0, weight: 2 },
      // Quizzes held, no instructor on the schedule → stays.
      { subjectTitle: "Web Aplication Development", present: 0, total: 0, weight: 5, hasInstructor: false },
      // Attendance held, no instructor on the schedule → stays.
      { subjectTitle: "Maths for CSE", present: 8, total: 10, weight: 2, hasInstructor: false },
    ],
    rows,
  );
  assert.deepEqual(sc.courses.map((c) => c.name).sort(), ["Applied Physics", "Maths for CSE", "Old Course", "Web Aplication Development"]);
});

test("a course with no weight (Not set) or weight 0 stays on the report but is left out of the SPI", () => {
  const rows = [
    raw("A", "CLASSROOM_QUIZ", 10, 10, 95, "Course A"),
    raw("B", "CLASSROOM_QUIZ", 10, 10, 55, "Course B"),
    raw("C", "CLASSROOM_QUIZ", 10, 10, 75, "Course C"),
  ].map(toStudentQuizCourseRow);
  const sc = buildScorecard(
    { studentId: "x", studentName: "x" },
    [
      { subjectTitle: "Course A", present: 1, total: 1, weight: 4 },
      { subjectTitle: "Course B", present: 1, total: 1, weight: null },
      { subjectTitle: "Course C", present: 1, total: 1, weight: 0 },
    ],
    rows,
  );
  assert.equal(sc.courses.length, 3);
  assert.equal(sc.scoredCourses, 1);
  assert.equal(sc.spi, 10);
  const none = buildScorecard({ studentId: "x", studentName: "x" }, [{ subjectTitle: "Course B", present: 1, total: 1, weight: null }], rows);
  assert.equal(none.spi, null);
});

test("attendance tier (§7.4) comes from the weakest course", () => {
  const tierOf = (pcts: [number, number][]) =>
    buildScorecard({ studentId: "x", studentName: "x" }, pcts.map(([p, t], i) => ({ subjectTitle: `C${i}`, present: p, total: t, weight: 1 })), []).attendance.tier;
  assert.equal(tierOf([[9, 10], [8, 10]]), "eligible");
  assert.equal(tierOf([[9, 10], [27, 40]]), "recovery_eligible");
  assert.equal(tierOf([[9, 10], [11, 20]]), "at_risk");
  assert.equal(tierOf([[10, 10], [4, 10]]), "ineligible");
});

test("overall attendance is all courses together (same as the Student Directory)", () => {
  const overall = buildScorecard(
    { studentId: "a8bfece2-8539-4cc2-9db8-0e312c9beb17", studentName: "Adityaraj Ghorpade" },
    [
      ["Advanced Communication Skills", 35, 50],
      ["AI For Finanace", 36, 44],
      ["Back End Development", 42, 49],
      ["Design and Analysis of Algorithms", 64, 91],
      ["Logical Reasoning and Analytical Skills", 27, 40],
      ["Operating Systems", 42, 54],
      ["Probability and Statistics", 41, 54],
    ].map(([subjectTitle, present, total]) => ({ subjectTitle: String(subjectTitle), present: Number(present), total: Number(total) })),
    [],
  ).attendance;
  assert.deepEqual(
    { overallPct: overall.overallPct, present: overall.present, held: overall.held, lowestPct: overall.lowestPct, coursesBelow: overall.coursesBelow },
    { overallPct: 75.1, present: 287, held: 382, lowestPct: 67.5, coursesBelow: 5 },
  );
});

test("next steps count classroom and module quizzes separately", () => {
  assert.deepEqual(
    card.nextSteps.filter((s) => s.kind === "pending_classroom" || s.kind === "pending_module"),
    [
      { kind: "pending_classroom", count: 26 },
      { kind: "pending_module", count: 12 },
    ],
  );
});

test("COURSE_QUIZ rows do not change the Classroom Quiz score of a course", () => {
  const keys = new Set(["computer networks"]);
  const classroom = raw("Computer Networks", "CLASSROOM_QUIZ", 60, 1, 70, "Computer Networks");
  const courseQuiz = raw("Computer Networks", "COURSE_QUIZ", 1, 0, null, "Computer Networks");
  const without = groupQuizzes([toStudentQuizCourseRow(classroom)], "classroom", keys).get("computer networks");
  const withCq = groupQuizzes([classroom, courseQuiz].map(toStudentQuizCourseRow), "classroom", keys).get("computer networks");
  assert.deepEqual(withCq, without);
  assert.deepEqual(withCq, { avgPct: 1.2, attempted: 1, total: 60 }); // 70 x 1 / 60; counting the Course Quiz gave 1.1 of 61
  assert.equal(toStudentQuizCourseRow(courseQuiz).kind, null);
});

test("Final Skill Assessment: best evaluated attempt, Ab when held and not written, Awaited while pending", () => {
  const course = "Back End Development";
  const card = (rows: { held: boolean; attempted: boolean; scorePct: number | null }[]) =>
    buildScorecard({ studentId: "x", studentName: "x" }, [{ subjectTitle: course, present: 1, total: 1, weight: 5 }], [], new Set(), [],
      rows.map((r) => ({ course, round: "Semester 3|SEM_3_FINAL", ...r })));
  // Re-sit: the best evaluated attempt counts.
  assert.deepEqual(card([{ held: true, attempted: true, scorePct: 28.33 }, { held: true, attempted: true, scorePct: 61.66 }]).courses[0]!.finalAssessment,
    { state: "written", scorePct: 61.7 });
  // Held, never attempted: Ab.
  assert.deepEqual(card([{ held: true, attempted: false, scorePct: null }]).courses[0]!.finalAssessment, { state: "absent", scorePct: null });
  // A missed link plus a written attempt: the written score, not Ab.
  assert.deepEqual(card([{ held: true, attempted: false, scorePct: null }, { held: true, attempted: true, scorePct: 45 }]).courses[0]!.finalAssessment,
    { state: "written", scorePct: 45 });
  // Attempted, not evaluated yet: Awaited, never 0 or Ab.
  assert.deepEqual(card([{ held: false, attempted: true, scorePct: null }, { held: true, attempted: false, scorePct: null }]).courses[0]!.finalAssessment,
    { state: "awaited", scorePct: null });
  // Same rule as Skill Assessments: a second round (another tag) is averaged; a held round not attempted counts 0.
  const rounds = (rs: { round: string; held: boolean; attempted: boolean; scorePct: number | null }[]) =>
    buildScorecard({ studentId: "x", studentName: "x" }, [{ subjectTitle: course, present: 1, total: 1, weight: 5 }], [], new Set(), [],
      rs.map((r) => ({ course, ...r }))).courses[0]!.finalAssessment;
  assert.deepEqual(rounds([{ round: "F1", held: true, attempted: true, scorePct: 80 }, { round: "F2", held: true, attempted: true, scorePct: 60 }]),
    { state: "written", scorePct: 70 });
  assert.deepEqual(rounds([{ round: "F1", held: true, attempted: true, scorePct: 80 }, { round: "F2", held: true, attempted: false, scorePct: null }]),
    { state: "written", scorePct: 40 });
  assert.deepEqual(rounds([{ round: "F1", held: true, attempted: false, scorePct: null }, { round: "F2", held: true, attempted: false, scorePct: null }]),
    { state: "absent", scorePct: null });
  // Still open, not attempted: no part ("Upcoming").
  assert.equal(card([{ held: false, attempted: false, scorePct: null }]).courses[0]!.finalAssessment, null);
  assert.equal(card([]).courses[0]!.finalAssessment, null);
  // Shown only: the course score and SPI do not change with the Final yet.
  const withFinal = card([{ held: true, attempted: true, scorePct: 95 }]);
  const without = card([]);
  assert.equal(withFinal.courses[0]!.courseScore, without.courses[0]!.courseScore);
  assert.equal(withFinal.spi, without.spi);
  assert.equal(withFinal.eligibility.finalAssessment, "not_available");
});

test("Final Skill Assessment rows of a course not on the report are ignored", () => {
  const sc = buildScorecard({ studentId: "x", studentName: "x" }, [{ subjectTitle: "English", present: 1, total: 1, weight: 1 }], [], new Set(), [],
    [{ course: "Physics", held: true, attempted: true, scorePct: 80 }]);
  assert.equal(sc.courses.length, 1);
  assert.equal(sc.courses[0]!.finalAssessment, null);
});

import { buildFinalSpi, finalSpiCsv } from "./fsaOnlySpi.js";

test("FSA-only SPI: level and points from the Final score, SPI = Σ points × credits ÷ Σ credits", () => {
  const courses = [
    { name: "Advanced Communication Skills", weight: 2 },
    { name: "AI For Finance", weight: 2 },
    { name: "Back End Development", weight: 5 },
    { name: "Logical Reasoning", weight: 2 },
    { name: "Probability and Statistics", weight: 3 },
  ];
  const f = (course: string, scorePct: number) => ({ course, round: "Semester 3|SEM_3_FINAL", held: true, attempted: true, scorePct });
  const r = buildFinalSpi(courses, [f("Advanced Communication Skills", 92), f("AI For Finance", 84), f("Back End Development", 78), f("Logical Reasoning", 86), f("Probability and Statistics", 64)]);
  // 10×2 + 9×2 + 8×5 + 9×2 + 7×3 = 117; ÷ 14 = 8.36
  assert.equal(r.status, "spi");
  assert.equal(r.totalWeightedPoints, 117);
  assert.equal(r.totalWeight, 14);
  assert.equal(r.spi, 8.36);
  assert.deepEqual(r.courses.map((c) => c.level), ["A+", "A", "B", "A", "C"]);
  assert.deepEqual(r.skillDebt, []);
});

test("FSA-only SPI: F or Ab is Skill Debt and holds the SPI; the number is kept for staff", () => {
  const courses = [{ name: "A", weight: 2 }, { name: "B", weight: 5 }, { name: "C", weight: 3 }];
  const r = buildFinalSpi(courses, [
    { course: "A", held: true, attempted: true, scorePct: 90 },
    { course: "B", held: true, attempted: true, scorePct: 45 },
    { course: "C", held: true, attempted: false, scorePct: null },
  ]);
  assert.equal(r.status, "on_hold");
  assert.deepEqual(r.skillDebt, [{ name: "B", level: "F" }, { name: "C", level: "Ab" }]);
  // B and C count with 0 points: 10×2 ÷ 10 = 2
  assert.equal(r.spi, 2);
  assert.equal(r.totalWeight, 10);
});

test("FSA-only SPI: edge cases", () => {
  const courses = [{ name: "A", weight: 2 }, { name: "B", weight: null }, { name: "C", weight: 3 }];
  // No Final at all: no SPI, not Skill Debt.
  const none = buildFinalSpi(courses, []);
  assert.equal(none.status, "no_fsa");
  assert.equal(none.spi, null);
  assert.deepEqual(none.skillDebt, []);
  // A course with no credits is shown but left out of the SPI; a course with no Final is left out.
  const r = buildFinalSpi(courses, [{ course: "A", held: true, attempted: true, scorePct: 81 }, { course: "B", held: true, attempted: true, scorePct: 95 }]);
  assert.equal(r.status, "spi");
  assert.equal(r.spi, 9);
  assert.deepEqual(r.courses.map((c) => [c.level, c.weightedPoints]), [["A", 18], ["A+", null], [null, null]]);
  // Boundaries: 50 is D (6), 49.99 is F.
  assert.equal(buildFinalSpi([{ name: "A", weight: 1 }], [{ course: "A", held: true, attempted: true, scorePct: 50 }]).courses[0]!.level, "D");
  assert.equal(buildFinalSpi([{ name: "A", weight: 1 }], [{ course: "A", held: true, attempted: true, scorePct: 49.9 }]).status, "on_hold");
  // Result still awaited: not counted, no SPI from it alone.
  assert.equal(buildFinalSpi([{ name: "A", weight: 1 }], [{ course: "A", held: false, attempted: true, scorePct: null }]).status, "no_fsa");
});

test("FSA-only SPI CSV: one row per student, values with commas quoted", () => {
  const r = buildFinalSpi([{ name: "A, B", weight: 2 }], [{ course: "A, B", held: true, attempted: true, scorePct: 45 }]);
  const csv = finalSpiCsv({ college: "X", batch: "X Batch -1", semester: "Semester 3" }, [{ student: "s1", result: r }]);
  const lines = csv.replace(/^\uFEFF/, "").split("\r\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[1]!.startsWith("X,X Batch -1,Semester 3,FSA only,s1,on_hold,0,0,2,"));
  assert.ok(lines[1]!.includes('"A, B (F)"'));
  assert.ok(lines[0]!.includes("SPI method"));
});

import { courseScoreFor, finalSpiStats, isSpiMethod, methodOfRules, FSA_ONLY_RULES_VERSION, FULL_RULES_VERSION } from "./fsaOnlySpi.js";

const fsa = (course: string, scorePct: number | null, attempted = true) => ({ course, held: true, attempted, scorePct });

test("Full method: course score = CQ 10 + MQ 15 + SA 25 + FSA 50, parts below 50 earn 0", () => {
  const c = { name: "A", weight: 4, classroom: { avgPct: 80 }, module: { avgPct: 60 }, skillAssessment: { avgPct: 70 } };
  // (80×10 + 60×15 + 70×25 + 90×50) ÷ 100 = (800 + 900 + 1750 + 4500) ÷ 100 = 79.5 → B 8
  assert.equal(courseScoreFor("full", 90, c), 79.5);
  const r = buildFinalSpi([c], [fsa("A", 90)], "full");
  assert.equal(r.courses[0]!.courseScore, 79.5);
  assert.equal(r.courses[0]!.level, "B");
  assert.equal(r.spi, 8);
  assert.equal(r.method, "full");
  assert.equal(r.rulesVersion, FULL_RULES_VERSION);
  // A part below 50 earns 0 but its weight stays: MQ 40 → (800 + 0 + 1750 + 4500) ÷ 100 = 70.5 → B
  assert.equal(courseScoreFor("full", 90, { ...c, module: { avgPct: 40 } }), 70.5);
});

test("Full method: parts not held are left out and the rest re-scaled to 100", () => {
  // Only FSA: same as FSA only.
  assert.equal(courseScoreFor("full", 84, { name: "A", weight: 1 }), 84);
  // CQ + FSA: (80×10 + 90×50) ÷ 60 = 88.33
  assert.equal(courseScoreFor("full", 90, { name: "A", weight: 1, classroom: { avgPct: 80 }, module: null, skillAssessment: null }), 88.33);
  // A part with a non-number score is ignored, not NaN.
  assert.equal(courseScoreFor("full", 90, { name: "A", weight: 1, classroom: { avgPct: Number.NaN } }), 90);
});

test("Full method: FSA below 50 is F (Skill Debt) even when the other parts lift the score above 50", () => {
  const c = { name: "A", weight: 2, classroom: { avgPct: 100 }, module: { avgPct: 100 }, skillAssessment: { avgPct: 100 } };
  // (1000 + 1500 + 2500 + 0) ÷ 100 = 50 would be D, but FSA 40 < 50.
  const r = buildFinalSpi([c], [fsa("A", 40)], "full");
  assert.equal(r.courses[0]!.courseScore, 50);
  assert.equal(r.courses[0]!.level, "F");
  assert.equal(r.status, "on_hold");
  // FSA exactly 50 passes: (1000 + 1500 + 2500 + 2500) ÷ 100 = 75 → B
  assert.equal(buildFinalSpi([c], [fsa("A", 50)], "full").courses[0]!.level, "B");
  // Absent from FSA: Ab, whatever CQ / MQ / SA are.
  const ab = buildFinalSpi([c], [fsa("A", null, false)], "full");
  assert.equal(ab.courses[0]!.level, "Ab");
  assert.equal(ab.courses[0]!.courseScore, null);
  // No FSA at all: no SPI from CQ / MQ / SA alone.
  assert.equal(buildFinalSpi([c], [], "full").status, "no_fsa");
});

test("Full vs FSA only on the same student: CQ / MQ / SA change the level", () => {
  const c = { name: "A", weight: 3, classroom: { avgPct: 30 }, module: { avgPct: 30 }, skillAssessment: { avgPct: 30 } };
  // FSA only: 92 → A+ 10. Full: (0 + 0 + 0 + 92×50) ÷ 100 = 46 but FSA ≥ 50 → level from 46 = F.
  assert.equal(buildFinalSpi([c], [fsa("A", 92)], "fsa_only").courses[0]!.level, "A+");
  const full = buildFinalSpi([c], [fsa("A", 92)], "full");
  assert.equal(full.courses[0]!.courseScore, 46);
  assert.equal(full.courses[0]!.level, "F");
  assert.equal(full.status, "on_hold");
});

test("FSA only keeps its old numbers (course score = FSA score) and default method", () => {
  const r = buildFinalSpi([{ name: "A", weight: 1, classroom: { avgPct: 10 } }], [fsa("A", 77)]);
  assert.equal(r.method, "fsa_only");
  assert.equal(r.rulesVersion, FSA_ONLY_RULES_VERSION);
  assert.equal(r.courses[0]!.courseScore, 77);
  assert.equal(r.courses[0]!.level, "B");
});

test("Method helpers: parse and read the method of a stored version", () => {
  assert.equal(isSpiMethod("fsa_only"), true);
  assert.equal(isSpiMethod("full"), true);
  for (const bad of ["", "FULL", null, undefined, 1, "not_decided"]) assert.equal(isSpiMethod(bad), false);
  assert.equal(methodOfRules(FULL_RULES_VERSION), "full");
  assert.equal(methodOfRules(FSA_ONLY_RULES_VERSION), "fsa_only");
  // Versions saved before methods existed were FSA only.
  assert.equal(methodOfRules("fsa-only-2026-11-30"), "fsa_only");
  assert.equal(methodOfRules(null), "fsa_only");
});

test("Final SPI stats: % SPI ≥ 7 over students with FSA data, pass rate over FSAs written", () => {
  const courses = [{ name: "A", weight: 2 }, { name: "B", weight: 2 }];
  const results = [
    buildFinalSpi(courses, [fsa("A", 95), fsa("B", 90)]), // spi 10
    buildFinalSpi(courses, [fsa("A", 55), fsa("B", 52)]), // spi 6 (< 7)
    buildFinalSpi(courses, [fsa("A", 80), fsa("B", 30)]), // on hold
    buildFinalSpi(courses, [fsa("A", null, false), fsa("B", 70)]), // on hold (Ab)
    buildFinalSpi(courses, []), // no FSA
  ];
  const s = finalSpiStats(results);
  assert.equal(s.students, 5);
  assert.equal(s.withSpi, 2);
  assert.equal(s.onHold, 2);
  assert.equal(s.noFsa, 1);
  assert.equal(s.cohort, 4);
  assert.equal(s.spiAtLeast7, 1);
  assert.equal(s.spiAtLeast7Pct, 25);
  // Written 7 (absent not counted), passed 6 (30 fails) → 85.7%
  assert.equal(s.fsaWritten, 7);
  assert.equal(s.fsaPassed, 6);
  assert.equal(s.fsaAbsent, 1);
  assert.equal(s.passRatePct, 85.7);
  assert.deepEqual(s.courses.map((c) => [c.name, c.written, c.passed, c.absent, c.passRatePct]), [["A", 3, 3, 1, 100], ["B", 4, 3, 0, 75]]);
});

test("Final SPI stats: empty batch and nobody wrote", () => {
  const empty = finalSpiStats([]);
  assert.equal(empty.spiAtLeast7Pct, null);
  assert.equal(empty.passRatePct, null);
  assert.deepEqual(empty.courses, []);
  const absentOnly = finalSpiStats([buildFinalSpi([{ name: "A", weight: 1 }], [fsa("A", null, false)])]);
  assert.equal(absentOnly.cohort, 1);
  assert.equal(absentOnly.spiAtLeast7Pct, 0);
  assert.equal(absentOnly.passRatePct, null);
});

test("Final SPI CSV: Full shows the course score; a value starting with = is quoted", () => {
  const c = { name: "=A", weight: 1, classroom: { avgPct: 80 } };
  const r = buildFinalSpi([c], [fsa("=A", 90)], "full");
  const csv = finalSpiCsv({ college: "X", batch: "B", semester: "S" }, [{ student: "s1", result: r }]);
  assert.ok(csv.includes("Full (CQ+MQ+SA+FSA)"));
  assert.ok(csv.includes("(course 88.33)"));
});
