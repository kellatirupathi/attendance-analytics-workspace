import { bqQuery, BQ_HEAVY_QUERY_TIMEOUT_MS, BQ_LOCATION, PROD_SEQUENCE_TABLE } from "./bigquery.js";
import { excludeInstituteSql, isExcludedInstitute } from "./excludedInstitutes.js";
import { attendanceSource, getSkillAssessmentRows, latestSemesterSql, pastQuizSource, quizSource, REPORT_ROSTER_SQL, SKILL_ASSESSMENT_TABLE } from "./queries.js";
import { buildFinalCoverage, latestFinalSemesters } from "./finalCoverageModel.js";
import type { StudentSkillAssessment } from "./queries.js";
import type { SavedReport } from "./reportCourses.js";
import { getSkillAssessmentMap, reportCourseIn } from "./skillAssessmentMap.js";
import { pastPlacesSnapshot } from "./pastSemesters.js";
import { pastSemesterSql } from "./pastSemesterSql.js";
import { cacheGet, cacheSet } from "./cache.js";
import { loadUntrackedReports } from "./untrackedReports.js";
import { createSnapshot, type Snapshot } from "./snapshot.js";
import { buildQuizCoveragePlanSql, buildQuizCoverageRowsSql, type QuizCoverageTables, type QuizType } from "./quizCoverageSql.js";
import { courseScorePoint, restrictToReportCourses, scopePlanToStudentColleges, type QuizCoverageModel, type QuizRow, type SkillRound } from "./quizCoverageModel.js";
import { loadReportCourses, loadSavedReports } from "./reportCourses.js";
import { plainCourseName } from "./reportRemovedCourses.js";
import { skillAssessmentSql } from "./skillAssessmentType.js";

/**
 * Shared copy of the Assessments tab data, one per tab (Classroom Quiz, Module Quiz, Skill Assessment, Final Skill Assessment),
 * refreshed in the background (snapshot.ts). The tab's cards, tables, student panel and downloads all read
 * this copy and filter it in memory, so changing a filter never waits for BigQuery.
 */
export type CoverageType = QuizType | "SKILL_ASSESSMENT" | "FINAL_ASSESSMENT";

const WORKSPACE = "kossip-helpers.niat_post_onboarding_engagement_ai_analytics_workspace";
const RESOURCE_TYPES = `\`${WORKSPACE}.niat_session_wise_resource_details\``;

const tables = (): QuizCoverageTables => ({
  attendance: attendanceSource(),
  quiz: quizSource(),
  prodSequence: PROD_SEQUENCE_TABLE,
  resourceTypes: RESOURCE_TYPES,
});

const num = (v: unknown) => Number(v) || 0;
const text = (v: unknown) => (v == null ? null : String(v));

async function loadQuiz(type: QuizType, term?: string): Promise<QuizCoverageModel> {
  // Ended semesters SPI never tracked are left out of each student's latest semester (untrackedReports.ts).
  await loadUntrackedReports();
  let t = tables();
  // The report's students and semester: current, or a batch between semesters on its last ended one (as Attendance Stats).
  let attWhere = `${excludeInstituteSql()} AND ${REPORT_ROSTER_SQL} AND ${latestSemesterSql()}`;
  let params: Record<string, unknown> = {};
  if (term) {
    // An ended semester (the Semester filter): that semester's rows of the students whose saved report of it ended.
    const places = await pastPlacesSnapshot.get();
    const att = pastSemesterSql(places, { semester: term });
    const quiz = pastSemesterSql(places, { semester: term, alias: "q", studentColumn: "user_id" });
    if (!att || !quiz) return { rows: [], plan: [] };
    attWhere = `${excludeInstituteSql()} AND ${REPORT_ROSTER_SQL} AND ${att.where}`;
    params = att.params;
    t = { ...t, quiz: pastQuizSource(quiz.where) };
  }
  const endedSections = `SELECT DISTINCT CONCAT(LOWER(REPLACE(CAST(section_id AS STRING), '-', '')), CHR(9), TRIM(CAST(semester_title AS STRING)))
    FROM ${t.attendance} WHERE is_current_semester = 0 AND ${attWhere}`;
  const [rows, plan] = await Promise.all([
    bqQuery<Record<string, unknown>>(
      buildQuizCoverageRowsSql(t, type, attWhere, excludeInstituteSql("q.institute_name")),
      params,
      BQ_LOCATION,
      BQ_HEAVY_QUERY_TIMEOUT_MS,
    ),
    bqQuery<Record<string, unknown>>(
      // An ended semester: only its own sections' plan (no current-semester plan).
      buildQuizCoveragePlanSql(t, type, excludeInstituteSql("p.institute_name"), endedSections, !!term),
      params,
      BQ_LOCATION,
      BQ_HEAVY_QUERY_TIMEOUT_MS,
    ),
  ]);
  const studentRows = rows.map((r) => ({
    campus: String(r["campus"]),
    section: String(r["section"] ?? ""),
    semester: text(r["semester"])?.trim() || null,
    batch: text(r["batch"])?.trim() || null,
    ended: r["ended"] === true || r["ended"] === "true",
    studentId: String(r["student_id"]),
    studentName: text(r["student_name"])?.trim() || null,
    subject: String(r["subject"]),
    category: text(r["category"]),
    scheduled: num(r["scheduled"]),
    // "completed" holds quizzes attempted (capped at held): the shared quiz rule, see quizScoreSql.ts.
    completed: num(r["attempted"]),
    avgScore: r["avg_score"] == null ? null : Number(r["avg_score"]),
    // Method A: the course score (best x attempted / held, one decimal, as the report card) counts once per
    // student x course; averages over students and colleges are simple averages of these course scores.
    ...courseScorePoint(num(r["scheduled"]), Number(r["points"] ?? 0) || 0),
  }));
  const planRows = plan.map((r) => ({
    campus: String(r["campus"]),
    section: String(r["section"] ?? ""),
    semester: text(r["semester"])?.trim() || null,
    batch: text(r["batch"])?.trim() || null,
    ended: r["ended"] === true || r["ended"] === "true",
    sectionId: String(r["section_id"] ?? ""),
    subject: String(r["subject"]),
    category: text(r["category"]),
    resourceId: String(r["resource_id"]),
    firstDate: String(r["first_date"] ?? ""),
  }));
  // The courses the student report shows (the report decides them; this only reads the result).
  const report = await loadReportCourses(term);
  const model = report ? restrictToReportCourses({ rows: studentRows, plan: planRows }, report) : { rows: studentRows, plan: planRows };
  return { rows: model.rows, plan: scopePlanToStudentColleges(model.rows, model.plan), ...(report?.names ? { reportCourses: report.names } : {}) };
}

/** "Takshasila University Batch 1-S-003" → "S-003", so the section filter reads the same on every tab. */
const shortSection = (batchSection: string | null): string => {
  const s = (batchSection ?? "").trim();
  const m = s.match(/(S-\d+)$/i);
  return m ? m[1]!.toUpperCase() : s.includes("-") ? s.slice(s.lastIndexOf("-") + 1) : s;
};

/**
 * Skill Assessment rows, one per student × course, taken from the saved reports: the rounds held and attempted
 * and the course score (best attempt per round, averaged) are exactly what the student's report shows. Colleges whose assessment data is not linked
 * to report courses have no rows (the tab says so).
 */
/** Course category per college × course (prod sequence), keyed "college<TAB>plain course name". */
async function loadCategories(): Promise<Map<string, string | null>> {
  const categories = await bqQuery<{ campus: string; subject: string; category: string | null }>(
    `SELECT TRIM(institute_name) AS campus, TRIM(course_title) AS subject, ANY_VALUE(UPPER(TRIM(CAST(category AS STRING)))) AS category
     FROM ${PROD_SEQUENCE_TABLE} WHERE is_current_semester = 1 AND course_title IS NOT NULL GROUP BY campus, subject`,
    {},
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  return new Map(categories.map((c) => [`${c.campus}\t${plainCourseName(c.subject)}`, c.category]));
}

type Place = { section: string; name: string | null; semester: string | null; batch: string | null; ended: boolean };

/** Each student's section, name, semester and batch as the Classroom Quiz tab has them, so every tab agrees. */
function placesFrom(classroom: QuizCoverageModel): Map<string, Place> {
  const sectionOf = new Map<string, Place>();
  for (const r of classroom.rows) {
    const key = r.studentId.toLowerCase().replace(/-/g, "");
    if (!sectionOf.has(key)) sectionOf.set(key, { section: r.section, name: r.studentName, semester: r.semester ?? null, batch: r.batch ?? null, ended: !!r.ended });
  }
  return sectionOf;
}

async function loadSkill(term?: string): Promise<QuizCoverageModel> {
  const [reports, categoryOf, classroom, heldRounds, saMap] = await Promise.all([
    loadSavedReports(term),
    loadCategories(),
    coverageModel("CLASSROOM_QUIZ", term),
    loadHeldRounds(),
    getSkillAssessmentMap(),
  ]);
  if (!reports) throw new Error("The saved student reports could not be loaded for the Skill Assessment tab");
  const sectionOf = placesFrom(classroom);
  const rows: QuizRow[] = [];
  for (const report of reports) {
    const campus = (report.campus ?? "").trim();
    if (!campus || isExcludedInstitute(campus)) continue;
    const known = sectionOf.get(report.studentKey);
    for (const course of report.courses) {
      const skill = course.skill;
      if (!skill || skill.total <= 0) continue;
      rows.push({
        campus,
        section: known?.section || shortSection(report.section),
        semester: known?.semester ?? report.semester ?? null,
        batch: known?.batch ?? report.batch ?? null,
        ended: known?.ended ?? report.ended,
        studentId: report.studentKey,
        studentName: known?.name || report.name?.trim() || null,
        subject: course.name.trim(),
        category: categoryOf.get(`${campus}\t${plainCourseName(course.name)}`) ?? null,
        scheduled: skill.total,
        completed: Math.min(skill.attempted, skill.total),
        avgScore: skill.avgPct,
        // The report's Skill Assessment score of a course (best attempt per round, averaged over rounds held): one point per row.
        points: skill.avgPct,
        weight: 1,
      });
    }
  }
  const reportCourses = new Map(reports.map((r) => [r.studentKey, r.courses.map((c) => c.name.trim())]));

  // Rounds held (college × round for the cards, by semester for the college table): the students' own Skill Assessment
  // rows at the semester of their saved report, linked to a course on that report, as the rows above.
  const byStudent = new Map(reports.map((r) => [r.studentKey, r]));
  const roundKeys = new Set<string>();
  const skillRounds: SkillRound[] = [];
  for (const h of heldRounds) {
    const report = byStudent.get(h.k);
    if (!report) continue;
    const campus = (report.campus ?? "").trim();
    if (!campus || isExcludedInstitute(campus) || campus !== h.c) continue;
    const known = sectionOf.get(report.studentKey);
    const semester = (known?.semester ?? report.semester ?? "").trim();
    if (!semester || semester !== h.s) continue;
    const course = reportCourseIn(saMap.value, h.c, h.b, h.s, h.sa_course);
    const onReport = course ? report.courses.find((c) => plainCourseName(c.name) === plainCourseName(course)) : undefined;
    if (!onReport) continue;
    const round: SkillRound = {
      campus,
      batch: (known?.batch ?? report.batch ?? "").trim() || "Unknown",
      semester,
      section: known?.section || shortSection(report.section),
      subject: onReport.name.trim(),
      category: categoryOf.get(`${campus}\t${plainCourseName(onReport.name)}`) ?? null,
      round: h.t,
    };
    const key = [round.campus, round.batch, round.semester, round.section, round.subject, round.round].join("\t");
    if (!roundKeys.has(key)) {
      roundKeys.add(key);
      skillRounds.push(round);
    }
  }
  const collegeKeys = new Set<string>();
  const skillColleges: { campus: string; batch: string; semester: string }[] = [];
  for (const report of reports) {
    const campus = (report.campus ?? "").trim();
    if (!campus || isExcludedInstitute(campus)) continue;
    const known = sectionOf.get(report.studentKey);
    const c = { campus, batch: (known?.batch ?? report.batch ?? "").trim() || "Unknown", semester: (known?.semester ?? report.semester ?? "").trim() };
    const key = `${c.campus}\t${c.batch}\t${c.semester}`;
    if (!collegeKeys.has(key)) {
      collegeKeys.add(key);
      skillColleges.push(c);
    }
  }
  return { rows, plan: [], mode: "skill", reportCourses, skillRounds, skillColleges };
}

/**
 * Final Skill Assessment rows, one per student × course with a Final held (finalCoverageModel.ts): students and
 * courses of the saved reports, Final scores from BigQuery with the report's rule.
 */
async function loadFinal(term?: string): Promise<QuizCoverageModel> {
  const [reports, categoryOf, classroom, finals, saMap] = await Promise.all([
    loadSavedReports(term),
    loadCategories(),
    coverageModel("CLASSROOM_QUIZ", term),
    getSkillAssessmentRows("all", "final"),
    getSkillAssessmentMap(),
  ]);
  if (!reports) throw new Error("The saved student reports could not be loaded for the Final Skill Assessment tab");
  const places = placesFrom(classroom);
  return buildFinalCoverage({
    reports: term ? reports : await latestFinalReports(reports, finals),
    finals,
    saMap: saMap.value,
    categoryOf: (campus, course) => categoryOf.get(`${campus}\t${plainCourseName(course)}`) ?? null,
    placeOf: (key) => places.get(key),
    shortSection,
    excluded: isExcludedInstitute,
  });
}

/**
 * The current view of the Final Skill Assessment tab: each batch on its latest semester with a Final held, so a batch
 * that has moved on to the next semester (CDU Batch-1: Semester 4) still shows its last Final (Semester 3). A student
 * whose current report is of that semester keeps it; otherwise their saved report of that semester is used.
 */
async function latestFinalReports(reports: SavedReport[], finals: Map<string, StudentSkillAssessment[]>): Promise<SavedReport[]> {
  const latest = latestFinalSemesters(finals);
  const pastBySemester = new Map<string, Map<string, SavedReport>>();
  const out: SavedReport[] = [];
  for (const report of reports) {
    const target = latest.get(`${(report.campus ?? "").trim()}\t${(report.batch ?? "").trim()}`);
    if (!target || target === (report.semester ?? "").trim()) {
      out.push(report);
      continue;
    }
    let past = pastBySemester.get(target);
    if (!past) {
      past = new Map(((await loadSavedReports(target)) ?? []).map((r) => [r.studentKey, r]));
      pastBySemester.set(target, past);
    }
    out.push(past.get(report.studentKey) ?? report);
  }
  return out;
}

const loaderFor = (type: CoverageType, term?: string): Promise<QuizCoverageModel> =>
  type === "SKILL_ASSESSMENT" ? loadSkill(term) : type === "FINAL_ASSESSMENT" ? loadFinal(term) : loadQuiz(type, term);

/**
 * Skill Assessment rounds each student had held (skillAssessmentType.ts: Mock and the Final Skill Assessment left out): one row per
 * student × college × batch × semester × course × round. Held = attempted and evaluated, or the window has closed,
 * as the report counts an assessment held.
 */
async function loadHeldRounds(): Promise<{ k: string; c: string; b: string; s: string; sa_course: string; t: string }[]> {
  const attempted = `UPPER(TRIM(IFNULL(attempt_status, ''))) = 'ATTEMPTED'`;
  return bqQuery(
    `SELECT LOWER(REPLACE(CAST(student_user_id AS STRING), '-', '')) AS k, TRIM(institute_name) AS c,
            TRIM(IFNULL(batch_name, '')) AS b, TRIM(derived_semester_title) AS s, TRIM(semester_course_name) AS sa_course,
            TRIM(assessment_type_raw) AS t
     FROM ${SKILL_ASSESSMENT_TABLE}
     WHERE ${skillAssessmentSql()}
       AND NULLIF(TRIM(assessment_type_raw), '') IS NOT NULL
       AND semester_course_name IS NOT NULL AND student_user_id IS NOT NULL
       AND NULLIF(TRIM(derived_semester_title), '') IS NOT NULL
       AND ((${attempted} AND UPPER(TRIM(IFNULL(evaluation_status, ''))) = 'EVALUATED')
         OR (NOT (${attempted}) AND IFNULL(assessment_close_at <= CURRENT_DATETIME('Asia/Kolkata'), TRUE)))
     GROUP BY k, c, b, s, sa_course, t`,
    {},
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
}

const snapshots = new Map<CoverageType, Snapshot<QuizCoverageModel>>();

/** The shared copy for one tab; created on first use (all three are warmed at start-up). */
export function quizCoverageSnapshot(type: CoverageType): Snapshot<QuizCoverageModel> {
  let s = snapshots.get(type);
  if (!s) {
    s = createSnapshot<QuizCoverageModel>(`assessments-${type.toLowerCase()}`, () => loaderFor(type));
    snapshots.set(type, s);
  }
  return s;
}

const pastInFlight = new Map<string, Promise<QuizCoverageModel>>();

/**
 * One tab's data for the Semester filter: the shared copy for the current semester, or an ended semester's
 * data (loaded on first use and kept 30 minutes, shared by all users).
 */
export async function coverageModel(type: CoverageType, term?: string): Promise<QuizCoverageModel> {
  if (!term) return quizCoverageSnapshot(type).get();
  const key = `assessments-past:v1:${type}:${pastPlacesSnapshot.version()}:${term}`;
  const cached = cacheGet<QuizCoverageModel>(key);
  if (cached) return cached;
  let pending = pastInFlight.get(key);
  if (!pending) {
    pending = loaderFor(type, term).then((model) => {
      cacheSet(key, model, 30 * 60 * 1000);
      return model;
    });
    pastInFlight.set(key, pending);
    pending.finally(() => pastInFlight.delete(key)).catch(() => undefined);
  }
  return pending;
}

// Warm every tab's copy with the other snapshots (startSnapshots runs every registered one).
quizCoverageSnapshot("CLASSROOM_QUIZ");
quizCoverageSnapshot("MODULE_QUIZ");
quizCoverageSnapshot("SKILL_ASSESSMENT");
quizCoverageSnapshot("FINAL_ASSESSMENT");
