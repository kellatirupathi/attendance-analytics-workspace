import {
  bqQuery,
  pct,
  PROD_SEQUENCE_TABLE,
  INSTRUCTOR_DETAILS_TABLE,
  BQ_LOCATION,
  BQ_HEAVY_QUERY_TIMEOUT_MS,
  validateStudentId,
  normalizeStudentId,
} from "./bigquery.js";
import {
  db,
  recoveryProgressTable,
  recoverySessionsTable,
  recoveryTopicsTable,
  sessionTopicsTable,
  usersTable,
  type RecoverySession,
} from "@workspace/db";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { cacheGet, cacheSet } from "./cache.js";
import { aggregateSpiRecord, type SpiDetailRow } from "./spiRecordAggregate.js";
import {
  quizKind,
  toStudentQuizCourseRow,
  type RawQuizCourseRow,
  type StudentQuizCourseRow,
} from "./spiScorecardRules.js";
import type { SessionScope } from "./rbac.js";
import { getAttendanceExclusions } from "./attendanceExclusions.js";
import {
  excludeInstituteSql,
  isExcludedInstitute,
} from "./excludedInstitutes.js";
import { dropRemovedCourses, onePlacePerStudent } from "./attendanceStatsAggregate.js";
import { getRemovedCourses, removedCoursesIn } from "./reportRemovedCourses.js";
import { reportEligibleKeysSql } from "./reportEligibility.js";

import {
  ATTENDANCE_TABLE as RAW_ATTENDANCE_TABLE,
  ATTENDED_SQL,
  SCHEDULED_SQL,
  SESSION_TITLE_SQL,
  SESSION_IDENTITY_SQL,
  niatSessionSource,
} from "./attendance-contract.js";
import { eligibleAttendanceSource, STUDENT_MASTER_TABLE } from "./eligibleStudents.js";
import { getSkillAssessmentMap, reportCourseIn } from "./skillAssessmentMap.js";
import { createSnapshot } from "./snapshot.js";
import { pastPlacesSnapshot } from "./pastSemesters.js";
import { pastSemesterSql } from "./pastSemesterSql.js";
import { loadUntrackedReports, untrackedEndedKeys, untrackedKeysSqlList } from "./untrackedReports.js";
import { savedReportTrackedSql } from "./reportEnded.js";
import {
  scopedSlots,
  summarizeAssessmentModel,
  unitWindowKey,
  type AssessmentModel,
  type AssessmentUnit,
  type SummarySqlRow,
} from "./assessmentSummaryModel.js";
import {
  buildAssessmentOptionsSql,
  buildAssessmentSlotsSnapshotSql,
  buildAssessmentSummarySql,
  buildAssessmentUnitsSnapshotSql,
  type SummaryGroupBy,
} from "./assessmentSummarySql.js";
import { classroomQuizScoreSql, isClassroomQuizSql, isModuleQuizSql, moduleQuizScoreSql, quizAttemptedSql, quizHeldSql, quizScore, scopedQuizRowsSql } from "./quizScoreSql.js";
import { finalAssessmentSql, skillAssessmentSql } from "./skillAssessmentType.js";

/**
 * Every attendance query reads eligible students only (see eligibleStudents.ts),
 * with is_niat_course_session marking the rows that count toward attendance
 * (NIAT course sessions, see niatSessionSource). Rebuilt when the exclusion
 * config changes. The live contract check in attendance-contract.ts still
 * probes the raw table.
 */
const ELIGIBLE_ATTENDANCE = eligibleAttendanceSource(RAW_ATTENDANCE_TABLE);
let attendanceSourceCache: { version: string; sql: string } | null = null;

export function attendanceSource(): string {
  const exclusions = getAttendanceExclusions();
  if (attendanceSourceCache?.version !== exclusions.version) {
    attendanceSourceCache = { version: exclusions.version, sql: niatSessionSource(ELIGIBLE_ATTENDANCE, PROD_SEQUENCE_TABLE, exclusions) };
  }
  return attendanceSourceCache.sql;
}

/**
 * Matches a student id column against @studentId regardless of UUID hyphens.
 * The warehouse is inconsistent: the attendance table stores hyphenated
 * UUIDs while the quiz table stores bare hex, and SPI links can carry either.
 */
function studentIdMatch(column: string): string {
  return `LOWER(REPLACE(CAST(${column} AS STRING), '-', '')) = @studentId`;
}

/**
 * Students a report query reads: one (the live report) or every student (the report sync,
 * spiReportSync.ts). Both run the same SQL, so the synced report equals the live one.
 */
export type ReportStudents = { studentId: string } | "all";

/** A student id column as the report's student key: lower-case, no hyphens. */
const studentKeySql = (column: string) => `LOWER(REPLACE(CAST(${column} AS STRING), '-', ''))`;

/**
 * Carry-over courses on the student report (agreed 2026-11-09): a current-semester course
 * (batch_id + semester_course_id) is a carry-over when EVERY one of its sessions also appears in an
 * earlier semester (earlier semester_start_date) of the same batch. Such a course was already taught,
 * so the report leaves it out: off the course list, SPI, attendance %, eligibility and Needs
 * attention. A course where only some sessions repeat, or one with the same name but new sessions,
 * is kept. Gives one row per carry-over course session: batch_key, course_key, session_key.
 */
/**
 * Which semester a report covers. "current": the student's current semester (the report sync's main pass).
 * "ended": a student with no current-semester rows, reported on their last semester so its report keeps
 * following the data (the DA / ops teams keep correcting it after the semester ends).
 */
export type SemesterScope = "current" | "ended";

/**
 * CTE `ended_sem` (student_key, sem): each student with no current-semester attendance row, and the title of
 * their latest semester that has ended (the one with the newest attendance date). Raw table, so it is
 * independent of the eligibility join; callers join it to attendanceSource().
 */
function endedSemestersCte(who: ReportStudents, params: Record<string, unknown>): string {
  return `ended_sem AS (${endedSemestersSelect(who, params)})`;
}

/** The ended_sem rows (student_key, sem) as a SELECT; see endedSemestersCte. */
function endedSemestersSelect(who: ReportStudents, params: Record<string, unknown>): string {
  return `
      SELECT student_key, sem FROM (
        SELECT student_key, sem, ROW_NUMBER() OVER (PARTITION BY student_key ORDER BY last_date DESC) AS rn
        FROM (
          SELECT ${studentKeySql("student_user_id")} AS student_key,
                 TRIM(CAST(semester_title AS STRING)) AS sem,
                 MAX(DATE(date)) AS last_date
          FROM ${RAW_ATTENDANCE_TABLE}
          WHERE is_current_semester = 0
            AND student_user_id IS NOT NULL
            AND NULLIF(TRIM(CAST(semester_title AS STRING)), '') IS NOT NULL
            AND ${reportStudentMatch("student_user_id", who, params)}
          GROUP BY student_key, sem
        )
      )
      WHERE rn = 1
        AND student_key NOT IN (
          SELECT DISTINCT ${studentKeySql("student_user_id")} FROM ${RAW_ATTENDANCE_TABLE}
          WHERE is_current_semester = 1 AND student_user_id IS NOT NULL
        )${untrackedEndedKeys().length ? `
        -- Ended semesters SPI never tracked (saved only after they ended; untrackedReports.ts): left out.
        AND CONCAT(student_key, CHR(9), sem) NOT IN (${untrackedKeysSqlList()})` : ""}
    `;
}

/** Rows of the attendance source that belong to the report's semester, over alias `a`. */
function semesterRowsSql(scope: SemesterScope, alias: string): string {
  if (scope === "current") return `${alias}.is_current_semester = 1`;
  return `${alias}.is_current_semester = 0 AND EXISTS (
          SELECT 1 FROM ended_sem e
          WHERE e.student_key = ${studentKeySql(`${alias}.student_user_id`)}
            AND e.sem = TRIM(CAST(${alias}.semester_title AS STRING)))`;
}

function carryOverSessionsSql(scope: SemesterScope): string {
  // Ended: the batch's latest semester that has started and ended, taking the place of "current".
  const latestEnded =
    scope === "ended"
      ? `,
    latest_ended AS (
      SELECT batch_key, MAX(semester_start_date) AS semester_start_date
      FROM seq
      WHERE is_current_semester = 0 AND semester_start_date <= CURRENT_DATE('Asia/Kolkata')
      GROUP BY batch_key
    )`
      : "";
  const sessionRows =
    scope === "current"
      ? "FROM seq c\n      WHERE c.is_current_semester = 1"
      : "FROM seq c\n      JOIN latest_ended l ON l.batch_key = c.batch_key AND l.semester_start_date = c.semester_start_date\n      WHERE c.is_current_semester = 0";
  return `(
    WITH seq AS (
      SELECT DISTINCT
        ${studentKeySql("batch_id")} AS batch_key,
        ${studentKeySql("semester_id")} AS semester_key,
        semester_start_date,
        is_current_semester,
        ${studentKeySql("semester_course_id")} AS course_key,
        ${studentKeySql("session_id")} AS session_key
      FROM ${PROD_SEQUENCE_TABLE}
      WHERE batch_id IS NOT NULL AND semester_course_id IS NOT NULL AND session_id IS NOT NULL
    )${latestEnded},
    current_sessions AS (
      SELECT
        c.batch_key,
        c.course_key,
        c.session_key,
        EXISTS (
          SELECT 1 FROM seq e
          WHERE e.batch_key = c.batch_key
            AND e.session_key = c.session_key
            AND e.semester_key != c.semester_key
            AND e.semester_start_date < c.semester_start_date
        ) AS repeated
      ${sessionRows}
    ),
    carry_over_courses AS (
      SELECT batch_key, course_key FROM current_sessions GROUP BY batch_key, course_key HAVING LOGICAL_AND(repeated)
    )
    SELECT s.batch_key, s.course_key, s.session_key
    FROM current_sessions s
    JOIN carry_over_courses USING (batch_key, course_key)
  )`;
}

const CARRY_OVER_SESSIONS_SQL = carryOverSessionsSql("current");

function reportStudentMatch(column: string, who: ReportStudents, params: Record<string, unknown>): string {
  if (who === "all") return "TRUE";
  params["studentId"] = normalizeStudentId(who.studentId);
  return studentIdMatch(column);
}

function groupByStudent<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = out.get(k);
    if (list) list.push(row);
    else out.set(k, [row]);
  }
  return out;
}
const QUIZ_TABLE =
  "`kossip-helpers.niat_post_onboarding_engagement_ai_analytics_workspace.z_niat_students_classroom_and_module_quiz_details`";
/** The quiz rows that count: each student's dashboard semester only, one row per course (quizScoreSql.ts). */
export function quizSource(): string {
  return scopedQuizRowsSql(QUIZ_TABLE, attendanceSource(), latestSemesterSql());
}

/**
 * The quiz rows of one ended semester (the Semester filter): `pastWhere` is pastSemesterSql over alias "q" with the
 * user_id column, i.e. that semester's rows (is_current_semester = 0, same title) of the students whose saved report
 * of it ended, at that college; then one row per course, as quizSource().
 */
export function pastQuizSource(pastWhere: string): string {
  return `(
    SELECT q.* FROM ${QUIZ_TABLE} q
    WHERE ${pastWhere}
    QUALIFY ROW_NUMBER() OVER (
      PARTITION BY LOWER(REPLACE(CAST(q.user_id AS STRING), '-', '')), TRIM(q.institute_name), TRIM(q.section_name), CAST(q.course_id AS STRING), UPPER(CAST(q.derived_unit_type AS STRING))
      ORDER BY TRIM(CAST(q.semester_course_title AS STRING))) = 1
  )`;
}
interface AttendanceRollupRow {
  student_count: string;
  present_student_count: string;
  session_count: string;
  present_record_count: string;
  total_record_count: string;
}

function mapAttendanceRollup(r: AttendanceRollupRow) {
  const studentCount = Number(r.student_count);
  const presentCount = Number(r.present_student_count);
  const sessionCount = Number(r.session_count);
  const presentRecordCount = Number(r.present_record_count);
  const totalRecordCount = Number(r.total_record_count);
  // SPI attendance: sessions attended / sessions scheduled.
  const spiPct = pct(presentRecordCount, totalRecordCount);
  return {
    studentCount,
    presentCount,
    totalCount: sessionCount,
    pct: spiPct,
    presentRecordCount,
    totalRecordCount,
    recordPct: spiPct,
  };
}

function scopeClause(
  scope: SessionScope,
  params: Record<string, unknown>,
  options: { semester?: string; currentSemester?: boolean } = {},
): string {
  const clauses: string[] = [excludeInstituteSql()];
  if (options.semester) {
    clauses.push("semester_title = @semester");
    params["semester"] = options.semester;
  } else if (options.currentSemester !== false) {
    clauses.push("is_current_semester = 1");
  }
  if (scope.campuses && scope.campuses.length > 0) {
    clauses.push("institute_name IN UNNEST(@campuses)");
    params["campuses"] = scope.campuses;
  }
  if (scope.subjects && scope.subjects.length > 0) {
    clauses.push("subject_title IN UNNEST(@subjects)");
    params["subjects"] = scope.subjects;
  }
  return clauses.length > 0 ? clauses.join(" AND ") : "TRUE";
}

export async function getRecoverySemesters(
  campus: string,
  scope: SessionScope,
): Promise<string[]> {
  return getAttendanceSemesters(scope, campus);
}

/** Distinct academic semesters in attendance data. Campus is optional. */
export async function getAttendanceSemesters(
  scope: SessionScope,
  campus?: string,
  opts: { currentOnly?: boolean } = {},
): Promise<string[]> {
  const params: Record<string, unknown> = {};
  const where = scopeClause(scope, params, opts.currentOnly ? {} : { currentSemester: false });
  let campusFilter = "";
  if (campus) {
    params["campus"] = campus;
    campusFilter = " AND institute_name = @campus";
  }
  const rows = await bqQuery<{ semester: string }>(
    `SELECT DISTINCT TRIM(semester_title) AS semester
     FROM ${attendanceSource()}
     WHERE ${where}${campusFilter}
       AND semester_title IS NOT NULL
       AND TRIM(semester_title) != ''
     ORDER BY semester`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );

  return rows
    .map((row) => row.semester)
    .sort((left, right) =>
      right.localeCompare(left, undefined, { numeric: true, sensitivity: "base" }),
    );
}

export function parseSemester(
  q: Record<string, string | undefined>,
): string | undefined {
  const value = q["semester"]?.trim();
  return value || undefined;
}

export const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface DateRangeFilter {
  from?: string;
  to?: string;
}

/** Parse `dateFrom` / `dateTo` query params. Invalid values are dropped. */
export function parseDateRange(
  q: Record<string, string | undefined>,
): DateRangeFilter | undefined {
  let from = q["dateFrom"]?.trim() || undefined;
  let to = q["dateTo"]?.trim() || undefined;
  if (from && !ISO_DATE_RE.test(from)) from = undefined;
  if (to && !ISO_DATE_RE.test(to)) to = undefined;
  if (from && to && from > to) {
    const swap = from;
    from = to;
    to = swap;
  }
  if (!from && !to) return undefined;
  return { from, to };
}

export function dateRangeCacheKey(
  range: DateRangeFilter | undefined,
): string {
  if (!range) return "";
  return `${range.from ?? ""}:${range.to ?? ""}`;
}

function dateRangeClause(
  range: DateRangeFilter | undefined,
  params: Record<string, unknown>,
): string {
  if (!range) return "";
  const parts: string[] = [];
  if (range.from) {
    params["dateFrom"] = range.from;
    parts.push("DATE(date) >= DATE(@dateFrom)");
  }
  if (range.to) {
    params["dateTo"] = range.to;
    parts.push("DATE(date) <= DATE(@dateTo)");
  }
  return parts.length > 0 ? ` AND ${parts.join(" AND ")}` : "";
}

/** TRUE when no date filter; otherwise the date predicate (no leading AND). */
function dateWindowPredicate(
  range: DateRangeFilter | undefined,
  params: Record<string, unknown>,
): string {
  const clause = dateRangeClause(range, params);
  return clause ? clause.replace(/^\s*AND\s+/, "") : "TRUE";
}

export interface StudentOverview {
  studentId: string;
  studentName: string;
  instituteName: string | null;
  sectionName: string | null;
  totalSessions: number;
  presentCount: number;
  absentCount: number;
  attendancePct: number;
  inRecovery: boolean;
  coursesInRecovery: number;
}

export interface CourseAttendanceRow {
  instituteName: string;
  subjectTitle: string;
  courseCategory: string | null;
  students: number;
  present: number;
  slots: number;
  presentSubmitted: number;
  submittedSlots: number;
  /** PRESENT ÷ all slots × 100 */
  pct: number;
  /** PRESENT ÷ slots with attendance submitted × 100; null when none are submitted. */
  pctSubmittedOnly: number | null;
}

/**
 * Never sent empty: BigQuery needs a typed value, and this text can't match a
 * real (trimmed, upper-cased) category or subject.
 */
const NO_MATCH = "\u0000NONE";

/**
 * The one course-wise attendance query. Every view (student report, BOA,
 * Training Team / Capability Manager, HOD) calls this; role scope and the
 * student filter only change its parameters.
 *
 * - Counts NIAT course sessions only (is_niat_course_session from the shared
 *   source, see niatSessionSource): SESSION_SLOT rows with a subject whose
 *   category and subject are not in config/attendance-exclusions.json. Every
 *   other page counts the same rows, so their numbers match this one.
 * - Current semester, dated up to today (IST).
 * - excludeCarryOver (the student report only): leaves out the sessions of carry-over courses,
 *   matched by batch + session_id, never by course name (see CARRY_OVER_SESSIONS_SQL).
 */
export function courseAttendanceSql(
  where: string,
  opts: { byStudent?: boolean; excludeCarryOver?: boolean; endedSemesters?: string } = {},
): string {
  const byStudent = opts.byStudent ? "student_key, " : "";
  // endedSemesters: the ended_sem CTE (endedSemestersCte); the query then reads each student's last ended semester.
  const scope: SemesterScope = opts.endedSemesters ? "ended" : "current";
  const ctes = [
    opts.endedSemesters,
    opts.excludeCarryOver ? `carry_over AS ${carryOverSessionsSql(scope)}` : undefined,
  ].filter(Boolean);
  const carryOver = opts.excludeCarryOver
    ? `AND NOT EXISTS (
          SELECT 1 FROM carry_over co
          WHERE co.batch_key = ${studentKeySql("a.batch_id")} AND co.session_key = ${studentKeySql("a.session_id")}
        )`
    : "";
  return `WITH ${ctes.map((cte) => `${cte},`).join("\n    ")}
    slots AS (
      SELECT
        ${studentKeySql("a.student_user_id")} AS student_key,
        TRIM(a.institute_name) AS institute_name,
        TRIM(a.subject_title) AS subject_title,
        a.niat_course_category AS course_category,
        a.student_user_id,
        UPPER(a.attendance_status) = 'PRESENT' AS is_present,
        IFNULL(SAFE_CAST(a.is_attendance_submitted AS INT64), 0) = 1 AS is_submitted
      FROM ${attendanceSource()} a
      WHERE ${semesterRowsSql(scope, "a")}
        AND a.is_niat_course_session
        AND DATE(a.date) <= CURRENT_DATE('Asia/Kolkata')
        AND ${where}
        ${carryOver}
    )
    SELECT
      ${byStudent}institute_name,
      subject_title,
      course_category,
      COUNT(DISTINCT student_user_id) AS students,
      COUNTIF(is_present) AS present,
      COUNT(*) AS slots,
      COUNTIF(is_present AND is_submitted) AS present_submitted,
      COUNTIF(is_submitted) AS submitted_slots
    FROM slots
    GROUP BY ${byStudent}institute_name, subject_title, course_category
    ORDER BY ${byStudent}institute_name, subject_title`;
}

function exclusionParams(): Record<string, unknown> {
  const { excludedCategories, excludedSubjects } = getAttendanceExclusions();
  return {
    excludedCategories: excludedCategories.length ? excludedCategories : [NO_MATCH],
    excludedSubjects: excludedSubjects.length ? excludedSubjects : [NO_MATCH],
  };
}

/** Cache-key part that changes when the exclusion config changes. */
export function courseAttendanceConfigVersion(): string {
  return getAttendanceExclusions().version;
}

export async function getCourseAttendance(opts: {
  /** One student (the report). Hyphens and case don't matter. */
  studentId?: string;
  /** Role scope for staff views; ignored when studentId is set (the route checks access). */
  scope?: SessionScope;
  campuses?: string[];
  subjects?: string[];
}): Promise<CourseAttendanceRow[]> {
  const cacheKey = `course-attendance:v2:${courseAttendanceConfigVersion()}:${JSON.stringify({
    studentId: opts.studentId ? normalizeStudentId(opts.studentId) : "",
    scope: opts.studentId ? null : opts.scope ?? null,
    campuses: opts.campuses ?? [],
    subjects: opts.subjects ?? [],
  })}`;
  const cached = cacheGet<CourseAttendanceRow[]>(cacheKey);
  if (cached) return cached;
  const result = await loadCourseAttendance(opts);
  cacheSet(cacheKey, result, 5 * 60 * 1000);
  return result;
}

async function loadCourseAttendance(opts: {
  studentId?: string;
  scope?: SessionScope;
  campuses?: string[];
  subjects?: string[];
}): Promise<CourseAttendanceRow[]> {
  const params: Record<string, unknown> = {};
  const clauses: string[] = [excludeInstituteSql("a.institute_name")];
  if (opts.studentId) {
    if (!validateStudentId.test(opts.studentId)) return [];
    params["studentId"] = normalizeStudentId(opts.studentId);
    clauses.push(studentIdMatch("a.student_user_id"));
  } else if (opts.scope) {
    if (opts.scope.campuses?.length) {
      params["scopeCampuses"] = opts.scope.campuses;
      clauses.push("a.institute_name IN UNNEST(@scopeCampuses)");
    }
    if (opts.scope.subjects?.length) {
      params["scopeSubjects"] = opts.scope.subjects;
      clauses.push("a.subject_title IN UNNEST(@scopeSubjects)");
    }
  }
  if (opts.campuses?.length) {
    params["filterCampuses"] = opts.campuses;
    clauses.push("TRIM(a.institute_name) IN UNNEST(@filterCampuses)");
  }
  if (opts.subjects?.length) {
    params["filterSubjects"] = opts.subjects;
    clauses.push("TRIM(a.subject_title) IN UNNEST(@filterSubjects)");
  }
  // One student is the report's course list, which leaves carry-over courses out; staff views keep them.
  const sql = courseAttendanceSql(clauses.join(" AND "), { excludeCarryOver: Boolean(opts.studentId) });
  const rows = await bqQuery<RawCourseAttendanceRow>(sql, params, BQ_LOCATION, BQ_HEAVY_QUERY_TIMEOUT_MS);
  return rows.filter((row) => !isExcludedInstitute(row.institute_name)).map(toCourseAttendanceRow);
}

interface RawCourseAttendanceRow {
  institute_name: string;
  subject_title: string;
  course_category: string | null;
  students: string;
  present: string;
  slots: string;
  present_submitted: string;
  submitted_slots: string;
}

function toCourseAttendanceRow(row: RawCourseAttendanceRow): CourseAttendanceRow {
  const present = Number(row.present) || 0;
  const slots = Number(row.slots) || 0;
  const presentSubmitted = Number(row.present_submitted) || 0;
  const submittedSlots = Number(row.submitted_slots) || 0;
  return {
    instituteName: row.institute_name,
    subjectTitle: row.subject_title,
    courseCategory: row.course_category ?? null,
    students: Number(row.students) || 0,
    present,
    slots,
    presentSubmitted,
    submittedSlots,
    pct: pct(present, slots),
    pctSubmittedOnly: submittedSlots > 0 ? pct(presentSubmitted, submittedSlots) : null,
  };
}

/** Course attendance of every student (the report sync), merged per subject like the live report. */
async function getCourseAttendanceByStudent(scope: SemesterScope = "current"): Promise<Map<string, SubjectAttendance[]>> {
  const params: Record<string, unknown> = {};
  const rows = await bqQuery<RawCourseAttendanceRow & { student_key: string }>(
    courseAttendanceSql(excludeInstituteSql("a.institute_name"), {
      byStudent: true,
      excludeCarryOver: true,
      ...(scope === "ended" ? { endedSemesters: endedSemestersCte("all", params) } : {}),
    }),
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  const byStudent = groupByStudent(
    rows.filter((row) => !isExcludedInstitute(row.institute_name)),
    (row) => row.student_key,
  );
  return new Map([...byStudent].map(([key, list]) => [key, mergeBySubject(list.map(toCourseAttendanceRow))]));
}

/** Folds rows that share a subject (another campus or category) into one per subject. */
function mergeBySubject(rows: CourseAttendanceRow[]): SubjectAttendance[] {
  const bySubject = new Map<string, { present: number; total: number; presentSubmitted: number; submitted: number; categories: Set<string> }>();
  for (const row of rows) {
    const item = bySubject.get(row.subjectTitle) ?? { present: 0, total: 0, presentSubmitted: 0, submitted: 0, categories: new Set<string>() };
    item.present += row.present;
    item.total += row.slots;
    item.presentSubmitted += row.presentSubmitted;
    item.submitted += row.submittedSlots;
    if (row.courseCategory) item.categories.add(row.courseCategory);
    bySubject.set(row.subjectTitle, item);
  }
  return [...bySubject.entries()]
    .map(([subjectTitle, item]) => {
      const percentage = pct(item.present, item.total);
      return {
        subjectTitle,
        courseCategory: [...item.categories].sort().join(", ") || null,
        present: item.present,
        total: item.total,
        pct: percentage,
        // Compare the exact ratio, not the rounded %, so 79.96% is not "met" (same rule as the recovery SQL).
        meetsRequirement: item.total > 0 && (item.present / item.total) * 100 >= 80,
        submitted: item.submitted,
        presentSubmitted: item.presentSubmitted,
        pctSubmittedOnly: item.submitted > 0 ? pct(item.presentSubmitted, item.submitted) : null,
      };
    })
    .sort((a, b) => a.subjectTitle.localeCompare(b.subjectTitle));
}

export async function getStudentOverview(
  studentId: string,
): Promise<StudentOverview | null> {
  if (!validateStudentId.test(studentId)) return null;
  // Identity comes from any current-semester row; the totals come from the
  // course-wise query, so the headline always equals the sum of the course table.
  const [rows, courses] = await Promise.all([
    bqQuery<{
      student_user_id: string;
      student_name: string;
      institute_name: string;
      batch_section_name: string;
    }>(
      `SELECT
        student_user_id,
        MAX(student_name) AS student_name,
        MAX(institute_name) AS institute_name,
        MAX(batch_section_name) AS batch_section_name
      FROM ${attendanceSource()}
      WHERE ${studentIdMatch('student_user_id')}
        AND is_current_semester = 1
      GROUP BY student_user_id`,
      { studentId: normalizeStudentId(studentId) },
    ),
    getStudentSubjects(studentId),
  ]);
  if (rows.length === 0) return null;
  const r = rows[0]!;
  const total = courses.reduce((sum, course) => sum + course.total, 0);
  const present = courses.reduce((sum, course) => sum + course.present, 0);
  const attendancePct = pct(present, total);
  return {
    studentId: r.student_user_id,
    studentName: r.student_name,
    instituteName: r.institute_name ?? null,
    sectionName: r.batch_section_name ?? null,
    totalSessions: total,
    presentCount: present,
    absentCount: total - present,
    attendancePct,
    inRecovery: attendancePct < 80,
    // Courses below 80%, not session rows.
    coursesInRecovery: courses.filter((course) => !course.meetsRequirement).length,
  };
}

/** Who the report is for: one row per current-semester student. */
export interface ReportIdentity {
  studentKey: string;
  studentId: string;
  studentName: string;
  instituteName: string | null;
  sectionName: string | null;
  batch: string | null;
  semester: string | null;
  /** The semester's first and last day (YYYY-MM-DD) from the attendance rows; null when the rows carry none. */
  semesterStart: string | null;
  semesterEnd: string | null;
}

/**
 * A student's college, section or batch as of their latest session: the value on the newest session date
 * up to today (IST), else the newest overall. MAX() picked the alphabetically largest value, so a student
 * who moved from S-009 to S-008 kept showing S-009. Ties on the same date take the larger value, so the
 * result is stable. Rows with a blank value never win (as with MAX, where '' sorted lowest).
 */
export function latestBySessionDate(column: string): string {
  const value = `NULLIF(TRIM(CAST(${column} AS STRING)), '')`;
  return `ARRAY_AGG(${value} IGNORE NULLS
        ORDER BY (DATE(a.date) <= CURRENT_DATE('Asia/Kolkata')) DESC, DATE(a.date) DESC, ${value} DESC
        LIMIT 1)[SAFE_OFFSET(0)]`;
}

/**
 * A value from the row of the student's latest session, ordered exactly as the section is picked
 * (latestBySessionDate on batch_section_name: up to today first, then the newest date, then the larger section
 * name), so the semester and its start and end dates describe the same section as the report's section.
 * MAX(semester_title) picked "Semester 3" over "Semester 1" as text: a student moved from a Batch-1 section
 * (Semester 3) to a Batch-2 section (Semester 1) showed the new section with the old semester; MIN / MAX of
 * the dates mixed both sections' semesters.
 */
export function latestSessionRowSql(valueSql: string): string {
  return `ARRAY_AGG(${valueSql} IGNORE NULLS
        ORDER BY (DATE(a.date) <= CURRENT_DATE('Asia/Kolkata')) DESC, DATE(a.date) DESC, NULLIF(TRIM(CAST(a.batch_section_name AS STRING)), '') DESC
        LIMIT 1)[SAFE_OFFSET(0)]`;
}

export async function getReportIdentities(who: ReportStudents, scope: SemesterScope = "current"): Promise<ReportIdentity[]> {
  if (who !== "all" && !validateStudentId.test(who.studentId)) return [];
  const params: Record<string, unknown> = {};
  const endedCte = scope === "ended" ? endedSemestersCte(who, params) : "";
  const rows = await bqQuery<{
    student_key: string;
    student_user_id: string;
    student_name: string;
    institute_name: string | null;
    batch_section_name: string | null;
    batch: string | null;
    semester: string | null;
    semester_start: string | null;
    semester_end: string | null;
  }>(
    `${endedCte ? `WITH ${endedCte}\n    ` : ""}SELECT
      ${studentKeySql("a.student_user_id")} AS student_key,
      ANY_VALUE(CAST(a.student_user_id AS STRING)) AS student_user_id,
      MAX(a.student_name) AS student_name,
      ${latestBySessionDate("a.institute_name")} AS institute_name,
      ${latestBySessionDate("a.batch_section_name")} AS batch_section_name,
      ${latestBySessionDate("TRIM(a.batch_name)")} AS batch,
      ${latestSessionRowSql("TRIM(CAST(a.semester_title AS STRING))")} AS semester,
      ${latestSessionRowSql("CAST(DATE(a.semester_start_date) AS STRING)")} AS semester_start,
      ${latestSessionRowSql("CAST(DATE(a.semester_end_date) AS STRING)")} AS semester_end
    FROM ${attendanceSource()} a
    WHERE ${reportStudentMatch("a.student_user_id", who, params)}
      AND ${semesterRowsSql(scope, "a")}
    GROUP BY student_key`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  return rows.map((r) => ({
    studentKey: r.student_key,
    studentId: r.student_user_id,
    studentName: r.student_name,
    instituteName: r.institute_name ?? null,
    sectionName: r.batch_section_name ?? null,
    batch: r.batch ?? null,
    semester: r.semester ?? null,
    semesterStart: r.semester_start ?? null,
    semesterEnd: r.semester_end ?? null,
  }));
}

export interface SubjectAttendance {
  subjectTitle: string;
  courseCategory: string | null;
  present: number;
  total: number;
  pct: number;
  meetsRequirement: boolean;
  submitted: number;
  presentSubmitted: number;
  pctSubmittedOnly: number | null;
  /** Scheduled sessions dated up to today for this subject; null when it isn't on the student's schedule. */
  sessionsHeld?: number | null;
  /** semester_course_id(s) from the prod sequence; empty when the course isn't on the schedule. */
  courseIds?: string[];
  /** An instructor is assigned to any of its sessions in the student's sections; null when not on the schedule. */
  hasInstructor?: boolean | null;
}

interface ScheduledSubject {
  subjectTitle: string;
  courseCategory: string | null;
  sessionsHeld: number;
  courseIds: string[];
  hasInstructor: boolean;
}

/**
 * Every NIAT subject on the prod sequence for the student's current-semester
 * sections at their current campus (their campus in the student master view),
 * with how many of its sessions are dated up to today (IST). A student who
 * moved campus keeps sections from their old campus out of the list; one with
 * no attendance at their master-view campus keeps all their sections.
 * University courses aren't on the prod sequence, and the excluded categories
 * and subjects are dropped the same way as courseAttendanceSql.
 */
async function getScheduledSubjects(who: ReportStudents, scope: SemesterScope = "current"): Promise<Map<string, ScheduledSubject[]>> {
  const params: Record<string, unknown> = { ...exclusionParams() };
  const ended = scope === "ended";
  const endedCte = ended ? `${endedSemestersCte(who, params)},\n    ` : "";
  const rows = await bqQuery<{
    student_key: string;
    subject_title: string;
    course_category: string | null;
    sessions_held: string;
    course_ids: string | null;
    has_instructor: string | boolean | null;
  }>(
    `WITH ${endedCte}student_rows AS (
      -- The raw table: the shared source relabels a mover's old rows with their current campus.
      SELECT DISTINCT
        ${studentKeySql("a.student_user_id")} AS student_key,
        TRIM(a.institute_name) AS campus,
        REPLACE(CAST(a.section_id AS STRING), '-', '') AS section_key${ended ? ",\n        TRIM(CAST(a.semester_title AS STRING)) AS sem" : ""}
      FROM ${RAW_ATTENDANCE_TABLE} a
      WHERE ${reportStudentMatch("a.student_user_id", who, params)}
        AND ${semesterRowsSql(scope, "a")}
        AND a.section_id IS NOT NULL
    ),
    master_campus AS (
      SELECT DISTINCT ${studentKeySql("user_id")} AS student_key, TRIM(institute_name) AS campus
      FROM ${STUDENT_MASTER_TABLE}
      WHERE ${reportStudentMatch("user_id", who, params)}
        AND institute_name IS NOT NULL
    ),
    matched AS (
      SELECT DISTINCT r.student_key FROM student_rows r JOIN master_campus m USING (student_key, campus)
    ),
    -- Sections at the student's master-view campus; all their sections when none is there.
    student_sections AS (
      SELECT DISTINCT r.student_key, r.section_key${ended ? ", r.sem" : ""}
      FROM student_rows r
      LEFT JOIN master_campus m USING (student_key, campus)
      WHERE m.student_key IS NOT NULL
         OR NOT EXISTS (SELECT 1 FROM matched x WHERE x.student_key = r.student_key)
    ),
    -- Carry-over courses (CARRY_OVER_SESSIONS_SQL), one row per batch + semester_course_id.
    carry_over_courses AS (
      SELECT DISTINCT batch_key, course_key FROM ${ended ? carryOverSessionsSql(scope) : CARRY_OVER_SESSIONS_SQL}
    )
    SELECT
      ss.student_key,
      TRIM(s.course_title) AS subject_title,
      NULLIF(TRIM(CAST(s.course_category AS STRING)), '') AS course_category,
      COUNT(DISTINCT IF(DATE(s.session_start_datetime) <= CURRENT_DATE('Asia/Kolkata'), s.session_id, NULL)) AS sessions_held,
      STRING_AGG(DISTINCT LOWER(REPLACE(CAST(s.semester_course_id AS STRING), '-', '')), ',') AS course_ids,
      LOGICAL_OR(IFNULL(TRIM(s.instructor_name), '') != '') AS has_instructor
    FROM ${PROD_SEQUENCE_TABLE} s
    JOIN student_sections ss
      ON ss.section_key = REPLACE(CAST(s.section_id AS STRING), '-', '')
    WHERE ${ended ? "s.is_current_semester = 0 AND TRIM(CAST(s.semester_title AS STRING)) = ss.sem" : "s.is_current_semester = 1"}
      AND s.course_title IS NOT NULL
      AND TRIM(s.course_title) != ''
      AND ${excludeInstituteSql("s.institute_name")}
      AND UPPER(IFNULL(TRIM(CAST(s.course_category AS STRING)), '')) NOT IN UNNEST(@excludedCategories)
      AND UPPER(TRIM(s.course_title)) NOT IN UNNEST(@excludedSubjects)
      AND NOT EXISTS (
        SELECT 1 FROM carry_over_courses co
        WHERE co.batch_key = ${studentKeySql("s.batch_id")} AND co.course_key = ${studentKeySql("s.semester_course_id")}
      )
    GROUP BY ss.student_key, subject_title, course_category`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  const byStudent = groupByStudent(rows, (row) => row.student_key);
  return new Map(
    [...byStudent].map(([key, list]) => [
      key,
      list.map((row) => ({
        subjectTitle: row.subject_title,
        courseCategory: row.course_category ?? null,
        sessionsHeld: Number(row.sessions_held) || 0,
        courseIds: (row.course_ids ?? "").split(",").filter(Boolean),
        // BigQuery's REST API returns BOOL as the string "true" / "false".
        hasInstructor: String(row.has_instructor).toLowerCase() === "true",
      })),
    ]),
  );
}

/**
 * The report's course list: every scheduled subject, plus any subject the
 * student has attendance for that the schedule doesn't list. A scheduled
 * subject with no attendance rows yet is kept at 0 / 0 and counts as meeting
 * the requirement, so it never adds to the totals or to courses in recovery.
 */
export async function getStudentSubjects(
  studentId: string,
): Promise<SubjectAttendance[]> {
  if (!validateStudentId.test(studentId)) return [];
  const [attended, scheduled] = await Promise.all([
    getCourseAttendance({ studentId }).then(mergeBySubject),
    getScheduledSubjects({ studentId }).then((byStudent) => [...byStudent.values()].flat()),
  ]);
  return combineSubjects(attended, scheduled);
}

/** Every student's course list (the report sync), built like getStudentSubjects. */
export async function getSubjectsByStudent(scope: SemesterScope = "current"): Promise<Map<string, SubjectAttendance[]>> {
  const [attended, scheduled] = await Promise.all([getCourseAttendanceByStudent(scope), getScheduledSubjects("all", scope)]);
  const out = new Map<string, SubjectAttendance[]>();
  for (const key of new Set([...attended.keys(), ...scheduled.keys()])) {
    out.set(key, combineSubjects(attended.get(key) ?? [], scheduled.get(key) ?? []));
  }
  return out;
}

function combineSubjects(attended: SubjectAttendance[], scheduled: ScheduledSubject[]): SubjectAttendance[] {
  const scheduledByTitle = new Map<string, ScheduledSubject>();
  for (const subject of scheduled) {
    const key = subject.subjectTitle.toLowerCase();
    const existing = scheduledByTitle.get(key);
    // A course split across categories comes back once per category.
    if (existing) {
      existing.sessionsHeld = Math.max(existing.sessionsHeld, subject.sessionsHeld);
      existing.courseIds = [...new Set([...existing.courseIds, ...subject.courseIds])];
      existing.hasInstructor = existing.hasInstructor || subject.hasInstructor;
    } else scheduledByTitle.set(key, { ...subject });
  }
  const subjects: SubjectAttendance[] = attended.map((subject) => {
    const onSchedule = scheduledByTitle.get(subject.subjectTitle.toLowerCase());
    return {
      ...subject,
      sessionsHeld: onSchedule?.sessionsHeld ?? null,
      courseIds: onSchedule?.courseIds ?? [],
      hasInstructor: onSchedule?.hasInstructor ?? null,
    };
  });
  const shown = new Set(attended.map((subject) => subject.subjectTitle.toLowerCase()));
  for (const [key, subject] of scheduledByTitle) {
    if (shown.has(key)) continue;
    subjects.push({
      subjectTitle: subject.subjectTitle,
      courseCategory: subject.courseCategory,
      present: 0,
      total: 0,
      pct: 0,
      meetsRequirement: true,
      submitted: 0,
      presentSubmitted: 0,
      pctSubmittedOnly: null,
      sessionsHeld: subject.sessionsHeld,
      courseIds: subject.courseIds,
      hasInstructor: subject.hasInstructor,
    });
  }
  return subjects.sort((a, b) => a.subjectTitle.localeCompare(b.subjectTitle));
}

export interface SessionRecord {
  date: string;
  sessionTitle: string;
  subjectTitle: string;
  attendanceStatus: string;
  markingMethod: string | null;
}

export async function getStudentRecentSessions(
  studentId: string,
): Promise<SessionRecord[]> {
  if (!validateStudentId.test(studentId)) return [];
  const rows = await bqQuery<{
    date: string;
    session_title: string;
    subject_title: string;
    attendance_status: string;
    marking_method: string;
  }>(
    `SELECT
      CAST(date AS STRING) AS date,
      ${SESSION_TITLE_SQL} AS session_title,
      subject_title,
      attendance_status,
      marking_method
    FROM ${attendanceSource()}
    WHERE ${studentIdMatch('student_user_id')}
      AND is_current_semester = 1
      AND ${SCHEDULED_SQL}
    ORDER BY date DESC
    LIMIT 500`,
    { studentId: normalizeStudentId(studentId) },
  );
  return rows.map((r) => ({
    date: r.date,
    sessionTitle: r.session_title,
    subjectTitle: r.subject_title,
    attendanceStatus: r.attendance_status,
    markingMethod: r.marking_method ?? null,
  }));
}

export interface StudentSearchResult {
  studentId: string;
  studentName: string;
  instituteName: string | null;
  sectionName: string | null;
  attendancePct: number | null;
  presentCount?: number;
  totalCount?: number;
  classroomAvg?: number | null;
  moduleAvg?: number | null;
}

export async function searchStudents(
  q: string,
  limit: number = 50,
  scope: SessionScope = {},
): Promise<StudentSearchResult[]> {
  const params: Record<string, unknown> = {
    q: `%${q}%`,
    exactId: normalizeStudentId(q),
  };
  const where = scopeClause(scope, params);
  const safeLimit = Math.min(limit, 50);
  const rows = await bqQuery<{
    student_user_id: string;
    student_name: string;
    institute_name: string;
    batch_section_name: string;
    present: string;
    total: string;
  }>(
    `SELECT
      student_user_id,
      MAX(student_name) AS student_name,
      MAX(institute_name) AS institute_name,
      MAX(batch_section_name) AS batch_section_name,
      COUNTIF(${ATTENDED_SQL}) AS present,
      COUNTIF(${SCHEDULED_SQL}) AS total
    FROM ${attendanceSource()}
    WHERE ${where}
      AND (LOWER(student_name) LIKE LOWER(@q)
           OR ${studentIdMatch("student_user_id")})
    GROUP BY student_user_id
    LIMIT ${safeLimit}`,
    params,
  );
  return rows.map((r) => {
    const p = Number(r.present);
    const t = Number(r.total);
    return {
      studentId: r.student_user_id,
      studentName: r.student_name,
      instituteName: r.institute_name ?? null,
      sectionName: r.batch_section_name ?? null,
      attendancePct: t > 0 ? pct(p, t) : null,
      presentCount: p,
      totalCount: t,
    };
  });
}

function attendanceHavingClause(band: string | undefined): string {
  const pct = `SAFE_DIVIDE(COUNTIF(${ATTENDED_SQL}), COUNTIF(${SCHEDULED_SQL})) * 100`;
  switch (band) {
    case "below50":
      return `${pct} < 50`;
    case "below80":
      return `${pct} < 80`;
    case "above80":
      return `${pct} >= 80`;
    default:
      return "TRUE";
  }
}

export interface DashboardFilterOptions {
  campuses: string[];
  sections: string[];
  updatedAt: string;
}

/** Live campus/section lists from BigQuery, scoped to the signed-in user. */
export async function getDashboardFilterOptions(
  scope: SessionScope,
  opts: { campus?: string } = {},
): Promise<DashboardFilterOptions> {
  // Campus and section names come from the shared current-semester attendance
  // snapshot (same eligible students, same scope rules) instead of two more
  // full scans of the attendance view.
  const detail = await getAttendanceStatsDetail(scope);
  const campus = opts.campus?.trim();
  const campuses = new Set<string>();
  const sections = new Set<string>();
  for (const row of [...detail.students, ...detail.classes]) {
    campuses.add(row.university);
    // "Unknown" stands for a blank section in the snapshot; the old query left blanks out too.
    if ((!campus || row.university === campus) && row.section !== "Unknown") sections.add(row.section);
  }
  const byName = (a: string, b: string) => a.localeCompare(b);
  return {
    campuses: campus ? [] : [...campuses].filter((name) => !isExcludedInstitute(name)).sort(byName),
    sections: [...sections].sort(byName),
    updatedAt: new Date().toISOString(),
  };
}

export interface InstituteSemesterRow {
  semesterTitle: string;
  isCurrent: boolean;
  subjectCount: number;
  sectionCount: number;
  studentCount: number;
  subjects: string[];
  sections: string[];
}

export interface InstituteDirectoryItem {
  instituteName: string;
  currentSemesters: string[];
  semesterCount: number;
  subjectCount: number;
  sectionCount: number;
  studentCount: number;
  semesters: InstituteSemesterRow[];
}

function splitPackedList(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return raw
    .split("|||")
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * Staff directory of institutes: which semesters are running, and per
 * semester the subject list, sections, and distinct student count.
 * Includes every semester in attendance data (not only current).
 */
export async function getInstituteDirectory(
  scope: SessionScope,
  opts: { campus?: string } = {},
): Promise<InstituteDirectoryItem[]> {
  const params: Record<string, unknown> = {};
  const where = scopeClause(scope, params, { currentSemester: false });
  let campusFilter = "";
  if (opts.campus) {
    params["filterCampus"] = opts.campus;
    campusFilter = " AND institute_name = @filterCampus";
  }
  const rows = await bqQuery<{
    institute_name: string;
    semester: string;
    is_current: string;
    subject_count: string;
    section_count: string;
    student_count: string;
    subjects: string | null;
    sections: string | null;
  }>(
    `SELECT
      institute_name,
      TRIM(CAST(semester_title AS STRING)) AS semester,
      CAST(MAX(is_current_semester) AS INT64) AS is_current,
      COUNT(DISTINCT subject_title) AS subject_count,
      COUNT(DISTINCT batch_section_name) AS section_count,
      COUNT(DISTINCT student_user_id) AS student_count,
      ARRAY_TO_STRING(
        ARRAY_AGG(DISTINCT subject_title IGNORE NULLS ORDER BY subject_title),
        '|||'
      ) AS subjects,
      ARRAY_TO_STRING(
        ARRAY_AGG(DISTINCT batch_section_name IGNORE NULLS ORDER BY batch_section_name),
        '|||'
      ) AS sections
     FROM ${attendanceSource()}
     WHERE ${where}${campusFilter}
       AND institute_name IS NOT NULL
       AND TRIM(institute_name) != ''
       AND semester_title IS NOT NULL
       AND TRIM(CAST(semester_title AS STRING)) != ''
     GROUP BY institute_name, semester
     ORDER BY institute_name, semester`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );

  const byInstitute = new Map<string, InstituteSemesterRow[]>();
  for (const row of rows) {
    const semester: InstituteSemesterRow = {
      semesterTitle: row.semester,
      isCurrent: Number(row.is_current) === 1,
      subjectCount: Number(row.subject_count),
      sectionCount: Number(row.section_count),
      studentCount: Number(row.student_count),
      subjects: splitPackedList(row.subjects),
      sections: splitPackedList(row.sections),
    };
    const list = byInstitute.get(row.institute_name) ?? [];
    list.push(semester);
    byInstitute.set(row.institute_name, list);
  }

  return [...byInstitute.entries()].filter(([instituteName]) => !isExcludedInstitute(instituteName)).map(([instituteName, semesters]) => {
    const subjects = new Set<string>();
    const sections = new Set<string>();
    let studentCount = 0;
    for (const semester of semesters) {
      semester.subjects.forEach((title) => subjects.add(title));
      semester.sections.forEach((name) => sections.add(name));
      studentCount += semester.studentCount;
    }
    return {
      instituteName,
      currentSemesters: semesters
        .filter((semester) => semester.isCurrent)
        .map((semester) => semester.semesterTitle),
      semesterCount: semesters.length,
      subjectCount: subjects.size,
      sectionCount: sections.size,
      studentCount,
      semesters,
    };
  });
}

export async function getStudentsList(
  scope: SessionScope,
  opts: {
    search?: string;
    limit?: number;
    campus?: string;
    section?: string;
    subject?: string;
    attendanceBand?: string;
    dateRange?: DateRangeFilter;
    semester?: string;
  } = {},
): Promise<StudentSearchResult[]> {
  const params: Record<string, unknown> = {};
  const where =
    scopeClause(scope, params, { semester: opts.semester }) +
    dateRangeClause(opts.dateRange, params);
  const safeLimit = Math.min(opts.limit ?? 1000, 5000);
  let searchFilter = "";
  if (opts.search) {
    params["q"] = `%${opts.search}%`;
    searchFilter =
      "AND (LOWER(student_name) LIKE LOWER(@q) OR LOWER(CAST(student_user_id AS STRING)) LIKE LOWER(@q))";
  }
  let dimensionFilter = "";
  if (opts.campus) {
    params["campus"] = opts.campus.trim();
    dimensionFilter += " AND TRIM(institute_name) = @campus";
  }
  if (opts.section) {
    params["section"] = opts.section.trim();
    dimensionFilter +=
      " AND COALESCE(NULLIF(TRIM(batch_section_name), ''), 'Unassigned') = @section";
  }
  if (opts.subject) {
    params["subject"] = opts.subject;
    dimensionFilter += " AND subject_title = @subject";
  }
  const having = attendanceHavingClause(opts.attendanceBand);
  const rows = await bqQuery<{
    student_user_id: string;
    student_name: string;
    institute_name: string;
    batch_section_name: string;
    present: string;
    total: string;
    classroom_avg: string | null;
    module_avg: string | null;
  }>(
    `WITH att AS (
      SELECT
        student_user_id,
        MAX(student_name) AS student_name,
        MAX(institute_name) AS institute_name,
        MAX(batch_section_name) AS batch_section_name,
        COUNTIF(${ATTENDED_SQL}) AS present,
        COUNTIF(${SCHEDULED_SQL}) AS total
      FROM ${attendanceSource()}
      WHERE ${where}
      ${searchFilter}
      ${dimensionFilter}
      GROUP BY student_user_id
      HAVING ${having}
    ),
    quiz AS (
      SELECT
        att.student_user_id,
        ${classroomQuizScoreSql("q")} AS classroom_avg,
        ${moduleQuizScoreSql("q")} AS module_avg
      FROM att
      INNER JOIN ${quizSource()} q
        ON LOWER(REPLACE(CAST(q.user_id AS STRING), '-', ''))
         = LOWER(REPLACE(CAST(att.student_user_id AS STRING), '-', ''))
      GROUP BY att.student_user_id
    )
    SELECT
      att.student_user_id,
      att.student_name,
      att.institute_name,
      att.batch_section_name,
      att.present,
      att.total,
      quiz.classroom_avg,
      quiz.module_avg
    FROM att
    LEFT JOIN quiz USING (student_user_id)
    ORDER BY SAFE_DIVIDE(att.present, att.total) ASC
    LIMIT ${safeLimit}`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  const round1 = (v: string | null): number | null => {
    if (v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
  };
  return rows.filter((r) => !isExcludedInstitute(r.institute_name)).map((r) => {
    const p = Number(r.present);
    const t = Number(r.total);
    return {
      studentId: r.student_user_id,
      studentName: r.student_name,
      instituteName: r.institute_name ?? null,
      sectionName: r.batch_section_name ?? null,
      attendancePct: t > 0 ? pct(p, t) : null,
      presentCount: p,
      totalCount: t,
      classroomAvg: round1(r.classroom_avg),
      moduleAvg: round1(r.module_avg),
    };
  });
}

/** Official SPI points 0–10 from classroom/module only (skill/final stubbed as 0). */
const SPI_POINTS_SQL = `(
  (IFNULL(classroom_avg, 0) * 10 + IFNULL(module_avg, 0) * 15) / 100.0
) / 10.0`;

export interface SpiCampusAverage {
  instituteName: string;
  avgSpiPoints: number;
  studentCount: number;
  sectionCount: number;
}

export interface SpiSectionAverage {
  sectionName: string;
  avgSpiPoints: number;
  studentCount: number;
}

/**
 * Campus-level mean SPI without shipping every student row to the client.
 * Quiz is joined only to roster students (not a full quiz table pre-aggregate).
 */
export async function getSpiAveragesByCampus(
  scope: SessionScope,
  opts: { semester?: string } = {},
): Promise<SpiCampusAverage[]> {
  const params: Record<string, unknown> = {};
  const where = scopeClause(scope, params, { semester: opts.semester });
  const rows = await bqQuery<{
    institute_name: string;
    avg_spi_points: string;
    student_count: string;
    section_count: string;
  }>(
    `WITH roster AS (
      SELECT
        student_user_id,
        TRIM(institute_name) AS institute_name,
        COALESCE(NULLIF(TRIM(batch_section_name), ''), 'Unassigned') AS section_name
      FROM ${attendanceSource()}
      WHERE ${where}
        AND institute_name IS NOT NULL
        AND TRIM(institute_name) != ''
    ),
    students AS (
      SELECT DISTINCT student_user_id, institute_name
      FROM roster
    ),
    quiz AS (
      SELECT
        students.student_user_id,
        ${classroomQuizScoreSql("q")} AS classroom_avg,
        ${moduleQuizScoreSql("q")} AS module_avg
      FROM students
      INNER JOIN ${quizSource()} q
        ON LOWER(REPLACE(CAST(q.user_id AS STRING), '-', ''))
         = LOWER(REPLACE(CAST(students.student_user_id AS STRING), '-', ''))
      GROUP BY students.student_user_id
    ),
    scored AS (
      SELECT
        students.institute_name,
        students.student_user_id,
        ${SPI_POINTS_SQL} AS spi_points
      FROM students
      LEFT JOIN quiz USING (student_user_id)
    ),
    sections AS (
      SELECT
        institute_name,
        COUNT(DISTINCT section_name) AS section_count
      FROM roster
      GROUP BY institute_name
    )
    SELECT
      scored.institute_name,
      AVG(scored.spi_points) AS avg_spi_points,
      COUNT(*) AS student_count,
      ANY_VALUE(sections.section_count) AS section_count
    FROM scored
    LEFT JOIN sections USING (institute_name)
    GROUP BY scored.institute_name
    ORDER BY scored.institute_name`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  return rows.filter((r) => !isExcludedInstitute(r.institute_name)).map((r) => ({
    instituteName: r.institute_name,
    avgSpiPoints: Number.isFinite(Number(r.avg_spi_points))
      ? Math.round(Number(r.avg_spi_points) * 10) / 10
      : 0,
    studentCount: Number(r.student_count),
    sectionCount: Number(r.section_count),
  }));
}

/**
 * Section-level mean SPI for one campus (Reports section drill).
 */
export async function getSpiAveragesBySection(
  scope: SessionScope,
  opts: { campus: string; semester?: string },
): Promise<SpiSectionAverage[]> {
  const params: Record<string, unknown> = { campus: opts.campus.trim() };
  const where =
    scopeClause(scope, params, { semester: opts.semester }) +
    " AND TRIM(institute_name) = @campus";
  const rows = await bqQuery<{
    section_name: string;
    avg_spi_points: string;
    student_count: string;
  }>(
    `WITH roster AS (
      SELECT DISTINCT
        student_user_id,
        COALESCE(NULLIF(TRIM(batch_section_name), ''), 'Unassigned') AS section_name
      FROM ${attendanceSource()}
      WHERE ${where}
    ),
    quiz AS (
      SELECT
        roster.student_user_id,
        ${classroomQuizScoreSql("q")} AS classroom_avg,
        ${moduleQuizScoreSql("q")} AS module_avg
      FROM roster
      INNER JOIN ${quizSource()} q
        ON LOWER(REPLACE(CAST(q.user_id AS STRING), '-', ''))
         = LOWER(REPLACE(CAST(roster.student_user_id AS STRING), '-', ''))
      GROUP BY roster.student_user_id
    ),
    scored AS (
      SELECT
        roster.section_name,
        roster.student_user_id,
        ${SPI_POINTS_SQL} AS spi_points
      FROM roster
      LEFT JOIN quiz USING (student_user_id)
    )
    SELECT
      section_name,
      AVG(spi_points) AS avg_spi_points,
      COUNT(*) AS student_count
    FROM scored
    GROUP BY section_name
    ORDER BY section_name`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  return rows.map((r) => ({
    sectionName: r.section_name,
    avgSpiPoints: Math.round(Number(r.avg_spi_points) * 10) / 10,
    studentCount: Number(r.student_count),
  }));
}

export type SpiRecordGrain = "all" | "campus" | "semester" | "section" | "student";

export interface SpiRecordRow {
  university: string | null;
  semester: string | null;
  section: string | null;
  studentId: string | null;
  studentName: string | null;
  students: number;
  avgSpi: number | null;
  sections: number;
  skillLevel: string | null;
  levelAPlus: number;
  levelA: number;
  levelB: number;
  levelC: number;
  levelD: number;
  skillDebt: number;
  classroomPoints: number | null;
  modulePoints: number | null;
  attendancePct: number | null;
}

export interface SpiRecordSummary {
  students: number;
  campuses: number;
  avgSpi: number | null;
  levelAPlus: number;
  levelA: number;
  levelB: number;
  levelC: number;
  levelD: number;
  skillDebt: number;
  attendancePct: number | null;
}

const SPI_LEVEL_SQL = `CASE
  WHEN classroom_avg IS NULL AND module_avg IS NULL THEN 'Ab'
  WHEN LEAST(IFNULL(classroom_avg, 100), IFNULL(module_avg, 100)) < 50 THEN 'F'
  WHEN LEAST(IFNULL(classroom_avg, 100), IFNULL(module_avg, 100)) >= 90 THEN 'A+'
  WHEN LEAST(IFNULL(classroom_avg, 100), IFNULL(module_avg, 100)) >= 80 THEN 'A'
  WHEN LEAST(IFNULL(classroom_avg, 100), IFNULL(module_avg, 100)) >= 70 THEN 'B'
  WHEN LEAST(IFNULL(classroom_avg, 100), IFNULL(module_avg, 100)) >= 60 THEN 'C'
  ELSE 'D'
END`;

const SPI_COMPONENT_POINTS_SQL = (column: string) => `CASE
  WHEN ${column} IS NULL OR ${column} < 50 THEN 0
  WHEN ${column} >= 90 THEN 10
  WHEN ${column} >= 80 THEN 9
  WHEN ${column} >= 70 THEN 8
  WHEN ${column} >= 60 THEN 7
  ELSE 6
END`;

function spiRecordGrainSql(grain: SpiRecordGrain): { select: string; group: string } {
  switch (grain) {
    case "all":
      return {
        select: `'All campuses' AS label, CAST(NULL AS STRING) AS university, CAST(NULL AS STRING) AS semester, CAST(NULL AS STRING) AS section_name, CAST(NULL AS STRING) AS student_id, CAST(NULL AS STRING) AS student_name`,
        group: "",
      };
    case "semester":
      return {
        select: `semester_title AS label, university, semester_title AS semester, CAST(NULL AS STRING) AS section_name, CAST(NULL AS STRING) AS student_id, CAST(NULL AS STRING) AS student_name`,
        group: "university, semester_title",
      };
    case "section":
      return {
        select: `section_name AS label, university, CAST(NULL AS STRING) AS semester, section_name, CAST(NULL AS STRING) AS student_id, CAST(NULL AS STRING) AS student_name`,
        group: "university, section_name",
      };
    case "student":
      return {
        select: `MAX(student_name) AS label, university, semester_title AS semester, section_name, student_user_id AS student_id, MAX(student_name) AS student_name`,
        group: "university, semester_title, section_name, student_user_id",
      };
    default:
      return {
        select: `university AS label, university, CAST(NULL AS STRING) AS semester, CAST(NULL AS STRING) AS section_name, CAST(NULL AS STRING) AS student_id, CAST(NULL AS STRING) AS student_name`,
        group: "university",
      };
  }
}

/**
 * SPI Record dashboard. Points match Reports: (classroom×10 + module×15) / 100 / 10.
 * A missing quiz counts as 0 and stays in the average. Skill level is the
 * weaker of classroom and module under SPI plan §3.2. Below 50 is F and a
 * missing attempt is Ab; both are Skill Debt.
 */
export async function searchSpiStudents(
  scope: SessionScope,
  opts: {
    search: string;
    campuses?: string[];
    sections?: { campus: string; section: string }[];
    limit?: number;
  },
): Promise<{ studentId: string; studentName: string; campus: string; section: string }[]> {
  const params: Record<string, unknown> = {};
  const where = scopeClause(scope, params);
  params["q"] = `%${opts.search.trim()}%`;
  params["lim"] = Math.min(opts.limit ?? 20, 50);
  let extra = "";
  if (opts.campuses?.length) {
    params["filterCampuses"] = opts.campuses;
    extra += " AND TRIM(institute_name) IN UNNEST(@filterCampuses)";
  }
  if (opts.sections?.length) {
    params["sectionCampuses"] = opts.sections.map((pair) => pair.campus);
    params["sectionNames"] = opts.sections.map((pair) => pair.section);
    extra += ` AND EXISTS (
      SELECT 1 FROM UNNEST(@sectionCampuses) AS section_campus WITH OFFSET pos
      JOIN UNNEST(@sectionNames) AS section_name WITH OFFSET pos2 ON pos = pos2
      WHERE section_campus = TRIM(institute_name)
        AND section_name = COALESCE(NULLIF(TRIM(batch_section_name), ''), 'Unassigned')
    )`;
  }
  const rows = await bqQuery<{
    student_user_id: string;
    student_name: string;
    institute_name: string;
    section_name: string;
  }>(
    `SELECT
       student_user_id,
       ANY_VALUE(student_name) AS student_name,
       TRIM(institute_name) AS institute_name,
       COALESCE(NULLIF(TRIM(ANY_VALUE(batch_section_name)), ''), 'Unassigned') AS section_name
     FROM ${attendanceSource()}
     WHERE ${where}
       ${extra}
       AND institute_name IS NOT NULL
       AND semester_title IS NOT NULL
       AND TRIM(semester_title) != ''
       AND (
         LOWER(student_name) LIKE LOWER(@q)
         OR LOWER(CAST(student_user_id AS STRING)) LIKE LOWER(@q)
       )
     GROUP BY student_user_id, TRIM(institute_name)
     ORDER BY student_name
     LIMIT @lim`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  return rows.map((row) => ({
    studentId: row.student_user_id,
    studentName: row.student_name,
    campus: row.institute_name,
    section: row.section_name,
  }));
}

type SpiAttendanceWindow = {
  attendanceRange?: "semester_to_date" | "last_30" | "custom" | "all_dates";
  attendanceFrom?: string;
  attendanceTo?: string;
};

/** Current-semester SPI rows for one attendance window. Filters are optional. */
type SpiDetailOptions = SpiAttendanceWindow & {
  semester?: string;
  campus?: string;
  section?: string;
  campuses?: string[];
  semesters?: string[];
  sections?: { campus: string; section: string }[];
  studentIds?: string[];
  /** Limit attendance (and so the roster) to these subjects' sessions. */
  subjects?: string[];
};

/** Semester-to-date SPI rows for every campus, shared by all users and refreshed in the background. */
const spiRecordSnapshot = createSnapshot("spi-record-detail", () =>
  querySpiRecordDetail({}, { attendanceRange: "semester_to_date" }),
);

/** Changes whenever the shared SPI snapshot refreshes; part of route cache keys. */
export function spiRecordVersion(): number {
  return spiRecordSnapshot.version();
}

/**
 * SPI detail rows (student × campus × semester × section). The default view
 * (semester to date, no filters) reads the shared snapshot narrowed to the
 * user's campuses: each row's attendance comes from that campus only and quiz
 * averages are per student, so this matches a campus-scoped query. A
 * subject-limited scope sums attendance over its subjects only, so it, and
 * any filtered or dated request, still queries BigQuery.
 */
export async function getSpiRecordDetail(
  scope: SessionScope,
  opts: SpiDetailOptions = {},
): Promise<SpiDetailRow[]> {
  const defaultView =
    (opts.attendanceRange ?? "semester_to_date") === "semester_to_date"
    && !opts.semester && !opts.campus && !opts.section
    && !opts.campuses?.length && !opts.semesters?.length && !opts.sections?.length
    && !opts.studentIds?.length && !opts.subjects?.length
    && !scope.subjects?.length;
  if (!defaultView) return querySpiRecordDetail(scope, opts);
  const rows = await spiRecordSnapshot.get();
  if (!scope.campuses?.length) return rows;
  // One slice per campus scope and snapshot, so its derived rows (e.g. the Students page) are built once too.
  const key = [...new Set(scope.campuses.map((name) => name.trim()))].sort().join("\t");
  if (spiScopeSlices.source !== rows) spiScopeSlices = { source: rows, slices: new Map() };
  let slice = spiScopeSlices.slices.get(key);
  if (!slice) {
    const campuses = new Set(key.split("\t"));
    slice = rows.filter((row) => campuses.has(row.university));
    spiScopeSlices.slices.set(key, slice);
  }
  return slice;
}

/** Campus-scoped slices of the current SPI snapshot; all dropped when the snapshot refreshes. */
let spiScopeSlices: { source: SpiDetailRow[] | null; slices: Map<string, SpiDetailRow[]> } = { source: null, slices: new Map() };

async function querySpiRecordDetail(
  scope: SessionScope,
  opts: SpiDetailOptions = {},
): Promise<SpiDetailRow[]> {
  const params: Record<string, unknown> = {};
  const semesters = (opts.semesters?.filter(Boolean) ?? []).length
    ? opts.semesters!.filter(Boolean)
    : opts.semester
      ? [opts.semester]
      : [];
  const attendanceRange = opts.attendanceRange ?? "semester_to_date";
  const customReady = attendanceRange === "custom" && Boolean(opts.attendanceFrom && opts.attendanceTo);
  const where = scopeClause(scope, params, {
    currentSemester: !customReady && attendanceRange !== "last_30" && attendanceRange !== "all_dates",
  });
  let dateSql = "";
  if (attendanceRange === "semester_to_date") {
    dateSql = " AND DATE(date) <= CURRENT_DATE('Asia/Kolkata')";
  } else if (attendanceRange === "last_30") {
    dateSql = " AND DATE(date) >= DATE_SUB(CURRENT_DATE('Asia/Kolkata'), INTERVAL 30 DAY) AND DATE(date) <= CURRENT_DATE('Asia/Kolkata')";
  } else if (customReady) {
    params["attendanceFrom"] = opts.attendanceFrom;
    params["attendanceTo"] = opts.attendanceTo;
    dateSql = " AND DATE(date) >= DATE(@attendanceFrom) AND DATE(date) <= DATE(@attendanceTo)";
  }
  let dimensionExtra = "";
  let rosterSemester = "TRUE";
  const campuses = opts.campuses?.filter(Boolean) ?? (opts.campus ? [opts.campus] : []);
  if (campuses.length) {
    params["filterCampuses"] = campuses;
    dimensionExtra += " AND TRIM(institute_name) IN UNNEST(@filterCampuses)";
  }
  const sections = opts.sections?.filter((pair) => pair.campus && pair.section) ?? (opts.section ? [{ campus: opts.campus ?? "", section: opts.section }] : []);
  if (opts.section && !opts.sections && !opts.campus) {
    params["filterSection"] = opts.section;
    dimensionExtra += " AND COALESCE(NULLIF(TRIM(batch_section_name), ''), 'Unassigned') = @filterSection";
  } else if (sections.length && sections.every((pair) => pair.campus)) {
    params["sectionPairs"] = sections.map((pair) => `${pair.campus}\t${pair.section}`);
    dimensionExtra += " AND CONCAT(TRIM(institute_name), CHR(9), COALESCE(NULLIF(TRIM(batch_section_name), ''), 'Unassigned')) IN UNNEST(@sectionPairs)";
  }
  if (opts.studentIds?.length) {
    params["studentIds"] = opts.studentIds;
    dimensionExtra += " AND student_user_id IN UNNEST(@studentIds)";
  }
  const subjects = [...new Set((opts.subjects ?? []).map((name) => name.trim()).filter(Boolean))].sort();
  if (subjects.length) {
    params["filterSubjects"] = subjects;
    dimensionExtra += " AND TRIM(subject_title) IN UNNEST(@filterSubjects)";
  }
  if (semesters.length === 1) {
    params["semester"] = semesters[0];
    rosterSemester = "semester_title = @semester";
  } else if (semesters.length > 1) {
    params["semesters"] = semesters;
    rosterSemester = "semester_title IN UNNEST(@semesters)";
  }
  const detailKey = `spi-record-detail:v3:${JSON.stringify({
    scope,
    campuses,
    sections,
    studentIds: opts.studentIds ?? [],
    subjects,
    semesters,
    attendanceRange,
    attendanceFrom: opts.attendanceFrom ?? "",
    attendanceTo: opts.attendanceTo ?? "",
  })}`;
  let detail = cacheGet<SpiDetailRow[]>(detailKey);
  if (!detail) {
    const fetched = await bqQuery<{
      student_user_id: string;
      student_name: string | null;
      university: string;
      semester_title: string;
      section_name: string;
      classroom_avg: string | null;
      module_avg: string | null;
      present_n: string;
      scheduled_n: string;
    }>(
      `WITH facts AS (
        SELECT
          student_user_id,
          TRIM(institute_name) AS university,
          COALESCE(NULLIF(TRIM(semester_title), ''), 'Unknown') AS semester_title,
          COALESCE(NULLIF(TRIM(batch_section_name), ''), 'Unassigned') AS section_name,
          MAX(student_name) AS student_name,
          COUNTIF(${SCHEDULED_SQL}) AS scheduled_n,
          COUNTIF(${ATTENDED_SQL}) AS present_n
        FROM ${attendanceSource()}
        WHERE ${where}${dateSql}
          ${dimensionExtra}
          AND institute_name IS NOT NULL
          AND TRIM(institute_name) != ''
          AND semester_title IS NOT NULL
          AND TRIM(semester_title) != ''
        GROUP BY student_user_id, university, semester_title, section_name
      ),
      roster AS (
        SELECT
          student_user_id,
          university,
          semester_title,
          section_name,
          MAX(student_name) AS student_name
        FROM facts
        WHERE ${rosterSemester}
        GROUP BY student_user_id, university, semester_title, section_name
      ),
      campus_attendance AS (
        SELECT
          facts.student_user_id,
          facts.university,
          SUM(facts.present_n) AS present_n,
          SUM(facts.scheduled_n) AS scheduled_n
        FROM facts
        INNER JOIN (
          SELECT DISTINCT student_user_id, university FROM roster
        ) enrolled
          ON enrolled.student_user_id = facts.student_user_id
         AND enrolled.university = facts.university
        GROUP BY facts.student_user_id, facts.university
      ),
      student_keys AS (
        SELECT DISTINCT
          student_user_id,
          LOWER(REPLACE(CAST(student_user_id AS STRING), '-', '')) AS student_key
        FROM roster
      ),
      quiz AS (
        SELECT
          student_keys.student_user_id,
          ${classroomQuizScoreSql("q")} AS classroom_avg,
          ${moduleQuizScoreSql("q")} AS module_avg
        FROM student_keys
        INNER JOIN ${quizSource()} q
          ON LOWER(REPLACE(CAST(q.user_id AS STRING), '-', '')) = student_keys.student_key
        GROUP BY student_keys.student_user_id
      )
      SELECT
        roster.student_user_id,
        roster.student_name,
        roster.university,
        roster.semester_title,
        roster.section_name,
        quiz.classroom_avg,
        quiz.module_avg,
        IFNULL(campus_attendance.present_n, 0) AS present_n,
        IFNULL(campus_attendance.scheduled_n, 0) AS scheduled_n
      FROM roster
      LEFT JOIN quiz USING (student_user_id)
      LEFT JOIN campus_attendance USING (student_user_id, university)`,
      params,
      BQ_LOCATION,
      BQ_HEAVY_QUERY_TIMEOUT_MS,
    );
    detail = fetched
      .filter((row) => row.university && !isExcludedInstitute(row.university))
      .map((row) => ({
        studentId: row.student_user_id,
        studentName: row.student_name ?? "",
        university: row.university,
        semester: row.semester_title,
        section: row.section_name,
        classroomAvg: row.classroom_avg == null ? null : Number(row.classroom_avg),
        moduleAvg: row.module_avg == null ? null : Number(row.module_avg),
        presentN: Number(row.present_n) || 0,
        scheduledN: Number(row.scheduled_n) || 0,
      }));
    cacheSet(detailKey, detail, 15 * 60 * 1000);
  }

  return detail;
}

export async function getSpiRecord(
  scope: SessionScope,
  opts: {
    grain: SpiRecordGrain;
    semester?: string;
    allSemesters?: boolean;
    campus?: string;
    section?: string;
    campuses?: string[];
    semesters?: string[];
    sections?: { campus: string; section: string }[];
    studentIds?: string[];
    attendanceRange?: "semester_to_date" | "last_30" | "custom" | "all_dates";
    attendanceFrom?: string;
    attendanceTo?: string;
    spiOp?: string;
    spiA?: number;
    spiB?: number;
    attendanceOp?: string;
    attendanceA?: number;
    attendanceB?: number;
  },
): Promise<{ summary: SpiRecordSummary; rows: SpiRecordRow[] }> {
  const campuses = opts.campuses?.filter(Boolean) ?? (opts.campus ? [opts.campus] : []);
  const detail = await getSpiRecordDetail(scope, opts);
  return aggregateSpiRecord(detail, opts.grain, {
    spiOp: opts.spiOp,
    spiA: opts.spiA,
    spiB: opts.spiB,
    attendanceOp: opts.attendanceOp,
    attendanceA: opts.attendanceA,
    attendanceB: opts.attendanceB,
    singleCampus: campuses.length === 1,
  });
}

export interface CampusSummaryItem {
  instituteName: string;
  /** Distinct students in the selected semester (not the date window). */
  studentCount: number;
  sectionCount: number;
  subjectCount: number;
  /** Distinct students with at least one present row in the date window. */
  presentCount: number;
  /** Distinct classes held, not attendance row count. */
  totalCount: number;
  /** SPI attendance: sessions attended / sessions scheduled. */
  pct: number;
  presentRecordCount: number;
  totalRecordCount: number;
  /** Same as pct ΓÇö kept so existing clients keep working. */
  recordPct: number;
}

export interface SectionSummaryItem {
  instituteName: string;
  sectionName: string;
  studentCount: number;
  presentCount: number;
  totalCount: number;
  pct: number;
}

export async function getCampusSummary(
  scope: SessionScope,
  opts: { dateRange?: DateRangeFilter; semester?: string } = {},
): Promise<CampusSummaryItem[]> {
  const params: Record<string, unknown> = {};
  const rosterWhere = scopeClause(scope, params, { semester: opts.semester });
  const inWindow = dateWindowPredicate(opts.dateRange, params);
  // Single scan: roster metrics over the semester scope; windowed metrics
  // gated by inWindow (TRUE when "All dates") — avoids a second full-table CTE.
  const rows = await bqQuery<
    AttendanceRollupRow & {
      institute_name: string;
      section_count: string;
      subject_count: string;
    }
  >(
    `SELECT
      TRIM(institute_name) AS institute_name,
      COUNT(DISTINCT student_user_id) AS student_count,
      COUNT(DISTINCT batch_section_name) AS section_count,
      COUNT(DISTINCT subject_title) AS subject_count,
      COUNT(DISTINCT IF((${inWindow}) AND ${ATTENDED_SQL}, student_user_id, NULL)) AS present_student_count,
      COUNT(DISTINCT IF((${inWindow}) AND ${SCHEDULED_SQL}, ${SESSION_IDENTITY_SQL}, NULL)) AS session_count,
      COUNTIF((${inWindow}) AND ${ATTENDED_SQL}) AS present_record_count,
      COUNTIF((${inWindow}) AND ${SCHEDULED_SQL}) AS total_record_count
    FROM ${attendanceSource()}
    WHERE ${rosterWhere}
    GROUP BY TRIM(institute_name)
    ORDER BY institute_name`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  return rows.filter((r) => !isExcludedInstitute(r.institute_name)).map((r) => ({
    instituteName: r.institute_name,
    sectionCount: Number(r.section_count),
    subjectCount: Number(r.subject_count),
    ...mapAttendanceRollup(r),
  }));
}

export async function getSectionSummary(
  scope: SessionScope,
  opts: { dateRange?: DateRangeFilter } = {},
): Promise<SectionSummaryItem[]> {
  const params: Record<string, unknown> = {};
  const where = scopeClause(scope, params);
  const inWindow = dateWindowPredicate(opts.dateRange, params);
  const rows = await bqQuery<{
    institute_name: string;
    batch_section_name: string;
    student_count: string;
    present_count: string;
    total_count: string;
  }>(
    `SELECT
      institute_name,
      COALESCE(batch_section_name, 'Unknown') AS batch_section_name,
      COUNT(DISTINCT student_user_id) AS student_count,
      COUNTIF((${inWindow}) AND ${ATTENDED_SQL}) AS present_count,
      COUNTIF((${inWindow}) AND ${SCHEDULED_SQL}) AS total_count
    FROM ${attendanceSource()}
    WHERE ${where}
    GROUP BY institute_name, COALESCE(batch_section_name, 'Unknown')
    ORDER BY institute_name, batch_section_name`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  return rows.filter((r) => !isExcludedInstitute(r.institute_name)).map((r) => {
    const p = Number(r.present_count);
    const t = Number(r.total_count);
    return {
      instituteName: r.institute_name,
      sectionName: r.batch_section_name,
      studentCount: Number(r.student_count),
      presentCount: p,
      totalCount: t,
      pct: pct(p, t),
    };
  });
}

export interface SubjectSummaryItem {
  subjectTitle: string;
  /** Distinct students in the selected semester (not the date window). */
  studentCount: number;
  /** Distinct students with at least one present row in the date window. */
  presentCount: number;
  /** Distinct classes held, not attendance row count. */
  totalCount: number;
  /** SPI attendance: sessions attended / sessions scheduled. */
  pct: number;
  presentRecordCount: number;
  totalRecordCount: number;
  /** Same as pct ΓÇö kept so existing clients keep working. */
  recordPct: number;
}

export async function getSubjectSummary(
  scope: SessionScope,
  opts: { campus?: string; dateRange?: DateRangeFilter; semester?: string } = {},
): Promise<SubjectSummaryItem[]> {
  const params: Record<string, unknown> = {};
  let campusFilter = "";
  if (opts.campus) {
    params["filterCampus"] = opts.campus;
    campusFilter = " AND institute_name = @filterCampus";
  }
  const rosterWhere =
    scopeClause(scope, params, { semester: opts.semester }) + campusFilter;
  const inWindow = dateWindowPredicate(opts.dateRange, params);
  const rows = await bqQuery<
    AttendanceRollupRow & { subject_title: string | null }
  >(
    `SELECT
      subject_title,
      COUNT(DISTINCT student_user_id) AS student_count,
      COUNT(DISTINCT IF((${inWindow}) AND ${ATTENDED_SQL}, student_user_id, NULL)) AS present_student_count,
      COUNT(DISTINCT IF((${inWindow}) AND ${SCHEDULED_SQL}, ${SESSION_IDENTITY_SQL}, NULL)) AS session_count,
      COUNTIF((${inWindow}) AND ${ATTENDED_SQL}) AS present_record_count,
      COUNTIF((${inWindow}) AND ${SCHEDULED_SQL}) AS total_record_count
    FROM ${attendanceSource()}
    WHERE ${rosterWhere}
    GROUP BY subject_title
    ORDER BY SAFE_DIVIDE(
      COUNTIF((${inWindow}) AND ${ATTENDED_SQL}),
      NULLIF(COUNTIF((${inWindow}) AND ${SCHEDULED_SQL}), 0)
    ) ASC`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  return rows.map((r) => ({
    subjectTitle: r.subject_title?.trim() || "Unassigned subject",
    ...mapAttendanceRollup(r),
  }));
}

export interface SessionSummaryItem {
  sessionTitle: string;
  date: string | null;
  studentCount: number;
  presentCount: number;
  totalCount: number;
  pct: number;
}

/**
 * Session (unit) level rollup inside one subject. One row per
 * (session type + slot time, date) so a session repeated on different days
 * stays distinct. Scope-filtered like every other dashboard query.
 */
export async function getSubjectSessions(
  scope: SessionScope,
  opts: {
    subject: string;
    campus?: string;
    section?: string;
    semester?: string;
    dateRange?: DateRangeFilter;
  },
): Promise<SessionSummaryItem[]> {
  const params: Record<string, unknown> = { subject: opts.subject };
  const where =
    scopeClause(scope, params, { semester: opts.semester }) +
    dateRangeClause(opts.dateRange, params);
  let extra = " AND subject_title = @subject";
  if (opts.campus) {
    params["campus"] = opts.campus;
    extra += " AND institute_name = @campus";
  }
  if (opts.section) {
    params["section"] = opts.section;
    extra += " AND batch_section_name = @section";
  }
  const rows = await bqQuery<{
    session_title: string;
    date: string | null;
    student_count: string;
    present_count: string;
    total_count: string;
  }>(
    `SELECT
      ${SESSION_TITLE_SQL} AS session_title,
      CAST(date AS STRING) AS date,
      COUNT(DISTINCT student_user_id) AS student_count,
      COUNTIF(${ATTENDED_SQL}) AS present_count,
      COUNTIF(${SCHEDULED_SQL}) AS total_count
    FROM ${attendanceSource()}
    WHERE ${where}${extra}
    GROUP BY session_title, date
    ORDER BY date DESC, session_title`,
    params,
  );
  return rows.map((r) => {
    const p = Number(r.present_count);
    const t = Number(r.total_count);
    return {
      sessionTitle: r.session_title,
      date: r.date ?? null,
      studentCount: Number(r.student_count),
      presentCount: p,
      totalCount: t,
      pct: pct(p, t),
    };
  });
}

export interface CampusSessionRow {
  subjectTitle: string;
  sessionTitle: string;
  date: string | null;
  studentCount: number;
  presentCount: number;
  absentCount: number;
  totalCount: number;
  pct: number;
}

/**
 * Every session at one campus, flattened across subjects ΓÇö the campus
 * drill-down table. Ordered by subject then worst attendance first, so the
 * sessions needing attention surface at the top of each subject group.
 */
export async function getCampusSessions(
  scope: SessionScope,
  opts: {
    campus: string;
    section?: string;
    dateRange?: DateRangeFilter;
    semester?: string;
  },
): Promise<CampusSessionRow[]> {
  const params: Record<string, unknown> = { campus: opts.campus };
  const where =
    scopeClause(scope, params, { semester: opts.semester }) +
    dateRangeClause(opts.dateRange, params);
  let extra = " AND institute_name = @campus";
  extra += " AND NULLIF(TRIM(subject_title), '') IS NOT NULL";
  if (opts.section) {
    params["section"] = opts.section;
    extra += " AND batch_section_name = @section";
  }
  const rows = await bqQuery<{
    subject_title: string;
    session_title: string;
    date: string | null;
    student_count: string;
    present_count: string;
    total_count: string;
  }>(
    `SELECT
      subject_title,
      ${SESSION_TITLE_SQL} AS session_title,
      CAST(date AS STRING) AS date,
      COUNT(DISTINCT student_user_id) AS student_count,
      COUNTIF(${ATTENDED_SQL}) AS present_count,
      COUNTIF(${SCHEDULED_SQL}) AS total_count
    FROM ${attendanceSource()}
    WHERE ${where}${extra}
    GROUP BY subject_title, session_title, date
    ORDER BY
      subject_title,
      SAFE_DIVIDE(
        COUNTIF(${ATTENDED_SQL}),
        COUNTIF(${SCHEDULED_SQL})
      ) ASC`,
    params,
  );
  return rows.map((r) => {
    const p = Number(r.present_count);
    const t = Number(r.total_count);
    return {
      subjectTitle: r.subject_title,
      sessionTitle: r.session_title,
      date: r.date ?? null,
      studentCount: Number(r.student_count),
      presentCount: p,
      absentCount: t - p,
      totalCount: t,
      pct: pct(p, t),
    };
  });
}

export interface SessionStudentItem {
  studentId: string;
  studentName: string;
  instituteName: string | null;
  sectionName: string | null;
  attendanceStatus: string;
  markingMethod: string | null;
}

/**
 * Per-student attendance for one session of one subject ΓÇö who attended and
 * who did not, which is the leaf of the campus drill-down.
 */
export async function getSessionStudents(
  scope: SessionScope,
  opts: {
    subject: string;
    sessionTitle: string;
    date?: string;
    campus?: string;
    section?: string;
    limit?: number;
    semester?: string;
  },
): Promise<SessionStudentItem[]> {
  const params: Record<string, unknown> = {
    subject: opts.subject,
    sessionTitle: opts.sessionTitle,
  };
  const where = scopeClause(scope, params, { semester: opts.semester });
  let extra =
    " AND subject_title = @subject" +
    ` AND ${SESSION_TITLE_SQL} = @sessionTitle`;
  if (opts.date) {
    params["date"] = opts.date;
    extra += " AND CAST(date AS STRING) = @date";
  }
  if (opts.campus) {
    params["campus"] = opts.campus;
    extra += " AND institute_name = @campus";
  }
  if (opts.section) {
    params["section"] = opts.section;
    extra += " AND batch_section_name = @section";
  }
  const safeLimit = Math.min(opts.limit ?? 2000, 5000);
  const rows = await bqQuery<{
    student_user_id: string;
    student_name: string;
    institute_name: string;
    batch_section_name: string;
    attendance_status: string;
    marking_method: string | null;
  }>(
    `SELECT
      student_user_id,
      MAX(student_name) AS student_name,
      MAX(institute_name) AS institute_name,
      MAX(batch_section_name) AS batch_section_name,
      MAX(attendance_status) AS attendance_status,
      MAX(marking_method) AS marking_method
    FROM ${attendanceSource()}
    WHERE ${where}${extra}
    GROUP BY student_user_id
    ORDER BY MAX(student_name)
    LIMIT ${safeLimit}`,
    params,
  );
  return rows.filter((r) => !isExcludedInstitute(r.institute_name)).map((r) => ({
    studentId: r.student_user_id,
    studentName: r.student_name,
    instituteName: r.institute_name ?? null,
    sectionName: r.batch_section_name ?? null,
    attendanceStatus: r.attendance_status ?? "",
    markingMethod: r.marking_method ?? null,
  }));
}

export interface RecoveryStudent {
  studentId: string;
  studentName: string;
  sectionName: string | null;
  attendancePct: number;
  presentCount: number;
  totalCount: number;
}

export interface SubjectProdSequenceItem {
  sessionId: string;
  order: number;
  week: number | null;
  topicTitle: string;
  sessionType: string | null;
  completed: boolean;
  completedAt: string | null;
  completedSections: number;
  totalSections: number;
}

export async function getSubjectProdSequence(
  campus: string,
  subject: string,
  semester?: string,
  section?: string,
  sessionType?: string,
): Promise<SubjectProdSequenceItem[]> {
  const params: Record<string, unknown> = { campus, subject };
  const semesterClause = semester
    ? "semester_title = @semester"
    : "is_current_semester = 1";
  const sectionClause = section ? "AND section_name = @section" : "";
  const sessionTypeClause = sessionType
    ? "AND UPPER(COALESCE(session_type, '')) = UPPER(@sessionType)"
    : "";
  if (semester) params["semester"] = semester;
  if (section) params["section"] = section;
  if (sessionType) params["sessionType"] = sessionType;

  const rows = await bqQuery<{
    session_id: string;
    sequence_order: string;
    week_count: string | null;
    session_title: string;
    session_type: string | null;
    completed: boolean | string;
    completed_at: string | null;
    completed_sections: string;
    total_sections: string;
  }>(
    `SELECT
       session_id,
       MIN(COALESCE(calculated_session_id_order, session_id_order, schedule_rn)) AS sequence_order,
       MIN(week_count) AS week_count,
       ANY_VALUE(session_title) AS session_title,
       ANY_VALUE(session_type) AS session_type,
       COUNTIF(UPPER(COALESCE(session_status, '')) = 'COMPLETED') > 0 AS completed,
       CAST(MIN(IF(
         UPPER(COALESCE(session_status, '')) = 'COMPLETED',
         DATE(session_start_datetime),
         NULL
       )) AS STRING) AS completed_at,
       COUNT(DISTINCT IF(
         UPPER(COALESCE(session_status, '')) = 'COMPLETED',
         section_id,
         NULL
       )) AS completed_sections,
       COUNT(DISTINCT section_id) AS total_sections
     FROM ${PROD_SEQUENCE_TABLE}
     WHERE institute_name = @campus
       AND course_title = @subject
       AND ${semesterClause}
       ${sectionClause}
       ${sessionTypeClause}
       AND session_id IS NOT NULL
       AND session_title IS NOT NULL
     GROUP BY session_id
     ORDER BY sequence_order, session_title`,
    params,
  );

  return rows.map((row) => ({
    sessionId: row.session_id,
    order: Number(row.sequence_order),
    week: row.week_count === null ? null : Number(row.week_count),
    topicTitle: row.session_title,
    sessionType: row.session_type ?? null,
    completed: row.completed === true || row.completed === "true",
    completedAt: row.completed_at ?? null,
    completedSections: Number(row.completed_sections),
    totalSections: Number(row.total_sections),
  }));
}

export interface RecoverySubjectCard {
  subjectTitle: string;
  attendancePct: number;
  studentsBelow80Count: number;
  students: RecoveryStudent[];
}

export interface RecoveryCampusData {
  campus: string;
  subjects: RecoverySubjectCard[];
  totalSubjectsInRecovery: number;
  totalStudentsInRecovery: number;
}

/**
 * Subject-level recovery data for a campus.
 *
 * The threshold is applied at the subject level: a student may appear under one
 * or more subjects even if their overall attendance is above 80%.
 */
export async function getCampusSubjectRecovery(
  campus: string,
  scope: SessionScope,
  semester?: string,
): Promise<RecoveryCampusData> {
  const params: Record<string, unknown> = { campus };
  const where = scopeClause(scope, params, { semester });

  const rows = await bqQuery<{
    subject_title: string;
    student_user_id: string;
    student_name: string;
    batch_section_name: string | null;
    present_count: string;
    total_count: string;
    subject_pct: string;
  }>(
    `WITH student_subject_attendance AS (
      SELECT
        subject_title,
        student_user_id,
        MAX(student_name) AS student_name,
        MAX(batch_section_name) AS batch_section_name,
        COUNTIF(${ATTENDED_SQL}) AS present_count,
        COUNTIF(${SCHEDULED_SQL}) AS total_count,
        SAFE_DIVIDE(COUNTIF(${ATTENDED_SQL}), COUNTIF(${SCHEDULED_SQL})) * 100 AS subject_pct
      FROM ${attendanceSource()}
      WHERE ${where}
        AND institute_name = @campus
      GROUP BY subject_title, student_user_id
    )
    SELECT
      subject_title,
      student_user_id,
      student_name,
      batch_section_name,
      present_count,
      total_count,
      subject_pct
    FROM student_subject_attendance
    WHERE CAST(subject_pct AS FLOAT64) < 80
    ORDER BY subject_title, subject_pct ASC, student_name`,
    params,
  );

  const subjectMap = new Map<string, RecoveryStudent[]>();
  const subjectAttendanceMap = new Map<string, number>();
  const studentIds = new Set<string>();

  for (const r of rows) {
    const present = Number(r.present_count);
    const total = Number(r.total_count);
    const pctValue = Number(r.subject_pct);

    const student: RecoveryStudent = {
      studentId: r.student_user_id,
      studentName: r.student_name,
      sectionName: r.batch_section_name ?? null,
      attendancePct: pctValue,
      presentCount: present,
      totalCount: total,
    };

    if (!subjectMap.has(r.subject_title)) {
      subjectMap.set(r.subject_title, []);
    }
    subjectMap.get(r.subject_title)!.push(student);
    studentIds.add(r.student_user_id);

    if (!subjectAttendanceMap.has(r.subject_title)) {
      subjectAttendanceMap.set(r.subject_title, pctValue);
    }
  }

  // Recompute overall subject attendance from the attendance table for the campus
  const subjectSummaryRows = await bqQuery<{
    subject_title: string;
    subject_pct: string;
  }>(
    `SELECT
      subject_title,
      SAFE_DIVIDE(COUNTIF(${ATTENDED_SQL}), COUNTIF(${SCHEDULED_SQL})) * 100 AS subject_pct
    FROM ${attendanceSource()}
    WHERE ${where}
      AND institute_name = @campus
    GROUP BY subject_title
    ORDER BY subject_title`,
    params,
  );

  const subjectCards: RecoverySubjectCard[] = subjectSummaryRows
    .map((r) => {
      const students = subjectMap.get(r.subject_title) ?? [];
      const studentsBelow80 = students.length;
      return {
        subjectTitle: r.subject_title,
        attendancePct: Number(r.subject_pct),
        studentsBelow80Count: studentsBelow80,
        students,
      };
    })
    .filter((subject) => subject.studentsBelow80Count > 0)
    .sort((a, b) => a.subjectTitle.localeCompare(b.subjectTitle));

  return {
    campus,
    subjects: subjectCards,
    totalSubjectsInRecovery: subjectCards.length,
    totalStudentsInRecovery: studentIds.size,
  };
}

export async function getRecoveryStudents(
  campus: string,
  subject: string,
  semester: string,
  scope: SessionScope,
): Promise<RecoveryStudent[]> {
  const params: Record<string, unknown> = { campus, subject };
  const where = scopeClause(scope, params, { semester });
  const rows = await bqQuery<{
    student_user_id: string;
    student_name: string;
    batch_section_name: string | null;
    present_count: string;
    total_count: string;
    subject_pct: string;
  }>(
    `SELECT
       student_user_id,
       MAX(student_name) AS student_name,
       MAX(batch_section_name) AS batch_section_name,
       COUNTIF(${ATTENDED_SQL}) AS present_count,
       COUNTIF(${SCHEDULED_SQL}) AS total_count,
       SAFE_DIVIDE(COUNTIF(${ATTENDED_SQL}), COUNTIF(${SCHEDULED_SQL})) * 100 AS subject_pct
     FROM ${attendanceSource()}
     WHERE ${where}
       AND institute_name = @campus
       AND subject_title = @subject
     GROUP BY student_user_id
     HAVING CAST(subject_pct AS FLOAT64) < 80
     ORDER BY subject_pct ASC, student_name`,
    params,
  );

  return rows.map((row) => ({
    studentId: row.student_user_id,
    studentName: row.student_name,
    sectionName: row.batch_section_name ?? null,
    attendancePct: Number(row.subject_pct),
    presentCount: Number(row.present_count),
    totalCount: Number(row.total_count),
  }));
}

/** C.Q / M.Q fail the 100% bar if unfinished or a known average is under 100. Null avg is not treated as 0. */
function quizFails100Sql(completed: string, total: string, avg: string): string {
  return `(${total} > 0 AND (${completed} < ${total} OR (${avg} IS NOT NULL AND ${avg} < 100)))`;
}

/**
 * Classroom and module quiz rows store the attendance subject in different
 * columns. Match either `semester_course_title` or `course_title`.
 */
function quizMatchesSubjectSql(subjectExpr: string, quizAlias = ""): string {
  const col = quizAlias ? `${quizAlias}.` : "";
  return `(
    LOWER(TRIM(CAST(COALESCE(${col}semester_course_title, '') AS STRING))) = LOWER(TRIM(${subjectExpr}))
    OR LOWER(TRIM(CAST(COALESCE(${col}course_title, '') AS STRING))) = LOWER(TRIM(${subjectExpr}))
  )`;
}

/** Prefer semester_course_title, then course_title ΓÇö CQ and MQ store the subject in different columns. */
function quizSubjectTitleSql(quizAlias = ""): string {
  const col = quizAlias ? `${quizAlias}.` : "";
  return `COALESCE(
    NULLIF(TRIM(CAST(${col}semester_course_title AS STRING)), ''),
    NULLIF(TRIM(CAST(${col}course_title AS STRING)), ''),
    'Unknown'
  )`;
}

/** Per-student quiz columns: quizzes held (cq_total / mq_total), attempted (cq_completed / mq_completed) and score (cq_avg / mq_avg). */
function quizPivotSelect(quizAlias = ""): string {
  const a = quizAlias;
  const mod = isModuleQuizSql(a);
  const cls = isClassroomQuizSql(a);
  return `SUM(IF(${cls}, ${quizHeldSql(a)}, 0)) AS cq_total,
        SUM(IF(${cls}, ${quizAttemptedSql(a)}, 0)) AS cq_completed,
        ${classroomQuizScoreSql(a)} AS cq_avg,
        SUM(IF(${mod}, ${quizHeldSql(a)}, 0)) AS mq_total,
        SUM(IF(${mod}, ${quizAttemptedSql(a)}, 0)) AS mq_completed,
        ${moduleQuizScoreSql(a)} AS mq_avg`;
}

/**
 * Quiz table has no `is_current_semester` or date column. Scope by campus
 * and subject only ΓÇö subject matches either quiz title column.
 */
function quizScopeClause(
  scope: SessionScope,
  params: Record<string, unknown>,
  quizAlias = "",
): string {
  const col = quizAlias ? `${quizAlias}.` : "";
  const clauses: string[] = [excludeInstituteSql(`${col}institute_name`)];
  if (scope.campuses && scope.campuses.length > 0) {
    clauses.push(`${col}institute_name IN UNNEST(@campuses)`);
    params["campuses"] = scope.campuses;
  }
  if (scope.subjects && scope.subjects.length > 0) {
    clauses.push(
      `(${col}semester_course_title IN UNNEST(@subjects) OR ${col}course_title IN UNNEST(@subjects))`,
    );
    params["subjects"] = scope.subjects;
  }
  return clauses.length > 0 ? clauses.join(" AND ") : "TRUE";
}

export interface AssessmentCountRow {
  classroomCompleted: number;
  classroomTotal: number;
  moduleCompleted: number;
  moduleTotal: number;
  totalCompleted: number;
  totalAssigned: number;
  classroomStudentCompleted: number;
  classroomStudentTotal: number;
  moduleStudentCompleted: number;
  moduleStudentTotal: number;
  classroomPct: number;
  modulePct: number;
  completionPct: number;
}

export interface AssessmentCampusItem extends AssessmentCountRow {
  instituteName: string;
  studentCount: number;
  subjectCount: number;
}

export interface AssessmentSubjectItem extends AssessmentCountRow {
  subjectTitle: string;
  studentCount: number;
}

export interface AssessmentStudentItem extends AssessmentCountRow {
  studentId: string;
  studentName: string;
  instituteName: string;
  sectionName: string | null;
}

function mapAssessmentCounts(row: {
  cq_completed: string;
  cq_total: string;
  mq_completed: string;
  mq_total: string;
  cq_student_completed?: string;
  cq_student_total?: string;
  mq_student_completed?: string;
  mq_student_total?: string;
}): AssessmentCountRow {
  const classroomCompleted = Number(row.cq_completed ?? 0);
  const classroomTotal = Number(row.cq_total ?? 0);
  const moduleCompleted = Number(row.mq_completed ?? 0);
  const moduleTotal = Number(row.mq_total ?? 0);
  const classroomStudentCompleted = Number(
    row.cq_student_completed ?? row.cq_completed ?? 0,
  );
  const classroomStudentTotal = Number(
    row.cq_student_total ?? row.cq_total ?? 0,
  );
  const moduleStudentCompleted = Number(
    row.mq_student_completed ?? row.mq_completed ?? 0,
  );
  const moduleStudentTotal = Number(row.mq_student_total ?? row.mq_total ?? 0);
  return {
    classroomCompleted,
    classroomTotal,
    moduleCompleted,
    moduleTotal,
    totalCompleted: classroomCompleted + moduleCompleted,
    totalAssigned: classroomTotal + moduleTotal,
    classroomStudentCompleted,
    classroomStudentTotal,
    moduleStudentCompleted,
    moduleStudentTotal,
    classroomPct: pct(classroomStudentCompleted, classroomStudentTotal),
    modulePct: pct(moduleStudentCompleted, moduleStudentTotal),
    completionPct: pct(
      classroomStudentCompleted + moduleStudentCompleted,
      classroomStudentTotal + moduleStudentTotal,
    ),
  };
}

const SUBJECT_UNIQUE_SELECT = `LEAST(CAST(ROUND(AVG(cq_completed)) AS INT64), CAST(MAX(cq_total) AS INT64)) AS cq_completed,
        CAST(MAX(cq_total) AS INT64) AS cq_total,
        LEAST(CAST(ROUND(AVG(mq_completed)) AS INT64), CAST(MAX(mq_total) AS INT64)) AS mq_completed,
        CAST(MAX(mq_total) AS INT64) AS mq_total,
        SUM(cq_completed) AS cq_student_completed,
        SUM(cq_total) AS cq_student_total,
        SUM(mq_completed) AS mq_student_completed,
        SUM(mq_total) AS mq_student_total`;

interface AssessmentQueryOpts {
  campus?: string;
  semester?: string;
}

function assessmentScopeSql(
  scope: SessionScope,
  opts: AssessmentQueryOpts,
  params: Record<string, unknown>,
): { attWhere: string; quizWhere: string } {
  const attWhere = scopeClause(scope, params, {
    semester: opts.semester,
  });
  const quizWhere = quizScopeClause(scope, params, "q");
  return { attWhere, quizWhere };
}

function assessmentEnrolledSql(attWhere: string, extra = ""): string {
  return `enrolled AS (
      SELECT DISTINCT
        institute_name,
        LOWER(REPLACE(CAST(student_user_id AS STRING), '-', '')) AS student_key,
        subject_title
      FROM ${attendanceSource()}
      WHERE ${attWhere}
        AND institute_name IS NOT NULL
        AND TRIM(institute_name) != ''
        AND student_user_id IS NOT NULL
        ${extra}
    )`;
}

function assessmentQuizStudentSubjectSql(quizWhere: string): string {
  return `quiz_student_subject AS (
      SELECT
        q.institute_name,
        ${quizSubjectTitleSql("q")} AS subject_title,
        q.user_id,
        ${quizPivotSelect("q")}
      FROM ${quizSource()} q
      INNER JOIN enrolled e
        ON e.institute_name = q.institute_name
       AND e.student_key = LOWER(REPLACE(CAST(q.user_id AS STRING), '-', ''))
       AND ${quizMatchesSubjectSql("e.subject_title", "q")}
      WHERE ${quizWhere}
        AND q.institute_name IS NOT NULL
        AND TRIM(q.institute_name) != ''
      GROUP BY q.institute_name, subject_title, q.user_id
    )`;
}

/**
 * Campus rollup: unique CQ/MQ counts (sum of per-subject typical quizzes)
 * plus student completion % from all student-quiz assignments.
 * Semester comes from attendance enrolment ΓÇö the quiz table has no date.
 */
export async function getAssessmentCampusSummary(
  scope: SessionScope,
  opts: AssessmentQueryOpts = {},
): Promise<AssessmentCampusItem[]> {
  const params: Record<string, unknown> = {};
  const { attWhere, quizWhere } = assessmentScopeSql(scope, opts, params);
  let extra = "";
  if (opts.campus) {
    params["filterCampus"] = opts.campus;
    extra += " AND institute_name = @filterCampus";
  }
  const rows = await bqQuery<{
    institute_name: string;
    student_count: string;
    subject_count: string;
    cq_completed: string;
    cq_total: string;
    mq_completed: string;
    mq_total: string;
    cq_student_completed: string;
    cq_student_total: string;
    mq_student_completed: string;
    mq_student_total: string;
  }>(
    `WITH ${assessmentEnrolledSql(attWhere, extra)},
    ${assessmentQuizStudentSubjectSql(quizWhere)},
    subject_rollups AS (
      SELECT
        institute_name,
        subject_title,
        ${SUBJECT_UNIQUE_SELECT}
      FROM quiz_student_subject
      GROUP BY institute_name, subject_title
    ),
    campus_quiz AS (
      SELECT
        institute_name,
        SUM(cq_completed) AS cq_completed,
        SUM(cq_total) AS cq_total,
        SUM(mq_completed) AS mq_completed,
        SUM(mq_total) AS mq_total,
        SUM(cq_student_completed) AS cq_student_completed,
        SUM(cq_student_total) AS cq_student_total,
        SUM(mq_student_completed) AS mq_student_completed,
        SUM(mq_student_total) AS mq_student_total
      FROM subject_rollups
      GROUP BY institute_name
    ),
    campuses AS (
      SELECT
        institute_name,
        COUNT(DISTINCT student_key) AS student_count,
        COUNT(DISTINCT subject_title) AS subject_count
      FROM enrolled
      GROUP BY institute_name
    )
    SELECT
      campuses.institute_name,
      campuses.student_count,
      campuses.subject_count,
      IFNULL(campus_quiz.cq_completed, 0) AS cq_completed,
      IFNULL(campus_quiz.cq_total, 0) AS cq_total,
      IFNULL(campus_quiz.mq_completed, 0) AS mq_completed,
      IFNULL(campus_quiz.mq_total, 0) AS mq_total,
      IFNULL(campus_quiz.cq_student_completed, 0) AS cq_student_completed,
      IFNULL(campus_quiz.cq_student_total, 0) AS cq_student_total,
      IFNULL(campus_quiz.mq_student_completed, 0) AS mq_student_completed,
      IFNULL(campus_quiz.mq_student_total, 0) AS mq_student_total
    FROM campuses
    LEFT JOIN campus_quiz ON campus_quiz.institute_name = campuses.institute_name
    ORDER BY campuses.institute_name`,
    params,
  );
  return rows.filter((r) => !isExcludedInstitute(r.institute_name)).map((r) => ({
    instituteName: r.institute_name,
    studentCount: Number(r.student_count),
    subjectCount: Number(r.subject_count),
    ...mapAssessmentCounts(r),
  }));
}

/** Subject rollup of unique quiz counts and student completion at one campus. */
export async function getAssessmentSubjects(
  scope: SessionScope,
  opts: { campus: string; semester?: string },
): Promise<AssessmentSubjectItem[]> {
  const params: Record<string, unknown> = { filterCampus: opts.campus };
  const { attWhere, quizWhere } = assessmentScopeSql(scope, opts, params);
  const extra = " AND institute_name = @filterCampus";
  const rows = await bqQuery<{
    subject_title: string;
    student_count: string;
    cq_completed: string;
    cq_total: string;
    mq_completed: string;
    mq_total: string;
    cq_student_completed: string;
    cq_student_total: string;
    mq_student_completed: string;
    mq_student_total: string;
  }>(
    `WITH ${assessmentEnrolledSql(attWhere, extra)},
    ${assessmentQuizStudentSubjectSql(quizWhere)},
    subjects AS (
      SELECT
        subject_title,
        COUNT(DISTINCT student_key) AS student_count
      FROM enrolled
      GROUP BY subject_title
    ),
    subject_quiz AS (
      SELECT
        subject_title,
        ${SUBJECT_UNIQUE_SELECT}
      FROM quiz_student_subject
      GROUP BY subject_title
    )
    SELECT
      subjects.subject_title,
      subjects.student_count,
      IFNULL(subject_quiz.cq_completed, 0) AS cq_completed,
      IFNULL(subject_quiz.cq_total, 0) AS cq_total,
      IFNULL(subject_quiz.mq_completed, 0) AS mq_completed,
      IFNULL(subject_quiz.mq_total, 0) AS mq_total,
      IFNULL(subject_quiz.cq_student_completed, 0) AS cq_student_completed,
      IFNULL(subject_quiz.cq_student_total, 0) AS cq_student_total,
      IFNULL(subject_quiz.mq_student_completed, 0) AS mq_student_completed,
      IFNULL(subject_quiz.mq_student_total, 0) AS mq_student_total
    FROM subjects
    LEFT JOIN subject_quiz ON subject_quiz.subject_title = subjects.subject_title
    ORDER BY subjects.subject_title`,
    params,
  );
  return rows.map((r) => ({
    subjectTitle: r.subject_title,
    studentCount: Number(r.student_count),
    ...mapAssessmentCounts(r),
  }));
}

/** Per-student classroom + module quiz counts, scoped to attendance semester. */
export async function getAssessmentStudents(
  scope: SessionScope,
  opts: {
    campus?: string;
    subject?: string;
    semester?: string;
    search?: string;
    limit?: number;
  } = {},
): Promise<AssessmentStudentItem[]> {
  const params: Record<string, unknown> = {};
  const { attWhere, quizWhere } = assessmentScopeSql(scope, opts, params);
  let extra = "";
  if (opts.campus) {
    params["filterCampus"] = opts.campus;
    extra += " AND institute_name = @filterCampus";
  }
  if (opts.subject) {
    params["subject"] = opts.subject;
    extra += " AND subject_title = @subject";
  }
  let searchFilter = "";
  if (opts.search) {
    params["q"] = `%${opts.search}%`;
    searchFilter =
      "AND (LOWER(COALESCE(names.student_name, '')) LIKE LOWER(@q) OR LOWER(CAST(enrolled.student_key AS STRING)) LIKE LOWER(@q))";
  }
  const safeLimit = Math.min(opts.limit ?? 2000, 5000);
  const rows = await bqQuery<{
    student_user_id: string;
    student_name: string;
    institute_name: string;
    section_name: string | null;
    cq_completed: string;
    cq_total: string;
    mq_completed: string;
    mq_total: string;
  }>(
    `WITH ${assessmentEnrolledSql(attWhere, extra)},
    names AS (
      SELECT
        LOWER(REPLACE(CAST(student_user_id AS STRING), '-', '')) AS student_key,
        MAX(student_name) AS student_name,
        MAX(batch_section_name) AS section_name
      FROM ${attendanceSource()}
      WHERE ${attWhere}
        AND student_name IS NOT NULL
        AND TRIM(student_name) != ''
        ${extra}
      GROUP BY 1
    ),
    quiz AS (
      SELECT
        q.user_id,
        ANY_VALUE(q.institute_name) AS institute_name,
        ${quizPivotSelect("q")}
      FROM ${quizSource()} q
      INNER JOIN enrolled e
        ON e.institute_name = q.institute_name
       AND e.student_key = LOWER(REPLACE(CAST(q.user_id AS STRING), '-', ''))
       AND ${quizMatchesSubjectSql("e.subject_title", "q")}
      WHERE ${quizWhere}
      GROUP BY q.user_id
    )
    SELECT
      enrolled.student_key AS student_user_id,
      COALESCE(names.student_name, '') AS student_name,
      enrolled.institute_name,
      names.section_name,
      IFNULL(quiz.cq_completed, 0) AS cq_completed,
      IFNULL(quiz.cq_total, 0) AS cq_total,
      IFNULL(quiz.mq_completed, 0) AS mq_completed,
      IFNULL(quiz.mq_total, 0) AS mq_total
    FROM (
      SELECT DISTINCT student_key, institute_name FROM enrolled
    ) enrolled
    LEFT JOIN names ON names.student_key = enrolled.student_key
    LEFT JOIN quiz
      ON LOWER(REPLACE(CAST(quiz.user_id AS STRING), '-', '')) = enrolled.student_key
    WHERE TRUE
      ${searchFilter}
    ORDER BY
      SAFE_DIVIDE(
        IFNULL(quiz.cq_completed, 0) + IFNULL(quiz.mq_completed, 0),
        IFNULL(quiz.cq_total, 0) + IFNULL(quiz.mq_total, 0)
      ) ASC,
      student_name
    LIMIT ${safeLimit}`,
    params,
  );
  return rows.map((r) => ({
    studentId: r.student_user_id,
    studentName: r.student_name || "Unknown student",
    instituteName: r.institute_name ?? "",
    sectionName: r.section_name ?? null,
    ...mapAssessmentCounts(r),
  }));
}

export interface AssessmentSlotItem {
  instituteName: string;
  semester: string;
  section: string;
  subject: string;
  studentCount: number;
  quizN: number;
  cqCompletedSum: number;
  cqTotalMax: number;
  mqCompletedSum: number;
  mqTotalMax: number;
  cqStudentCompleted: number;
  cqStudentTotal: number;
  mqStudentCompleted: number;
  mqStudentTotal: number;
  /** Sum and count of each student's average best-attempt score per subject (attempted quizzes only). */
  cqScoreSum: number;
  cqScoreN: number;
  mqScoreSum: number;
  mqScoreN: number;
}

export interface AssessmentRosterItem {
  instituteName: string;
  semester: string;
  section: string;
  studentId: string;
  studentName: string;
}

export interface AssessmentStudentRow extends AssessmentCountRow {
  studentId: string;
  studentName: string;
  instituteName: string;
  semester: string;
  sectionName: string;
  cqScoreSum: number;
  cqScoreN: number;
  mqScoreSum: number;
  mqScoreN: number;
}

/**
 * Current-semester assessment slots (campus × semester × section × subject)
 * plus the student roster. The page filters and groups these in the browser.
 * Unique quiz counts stay recoverable: each slot keeps the sum, the student
 * count, and the max assigned so the client can recompute AVG the same way
 * the campus rollup does.
 */
export async function getAssessmentDetail(
  scope: SessionScope,
): Promise<{ slots: AssessmentSlotItem[]; roster: AssessmentRosterItem[] }> {
  const slotParams: Record<string, unknown> = {};
  const rosterParams: Record<string, unknown> = {};
  const attWhere = scopeClause(scope, slotParams);
  const quizWhere = quizScopeClause(scope, slotParams, "q");
  const rosterWhere = scopeClause(scope, rosterParams);
  const [slotRows, rosterRows] = await Promise.all([
    bqQuery<{
      institute_name: string;
      semester_title: string;
      section_name: string;
      subject_title: string;
      student_count: string;
      quiz_n: string;
      cq_completed_sum: string;
      cq_total_max: string;
      mq_completed_sum: string;
      mq_total_max: string;
      cq_student_completed: string;
      cq_student_total: string;
      mq_student_completed: string;
      mq_student_total: string;
      cq_score_sum: string;
      cq_score_n: string;
      mq_score_sum: string;
      mq_score_n: string;
    }>(
      `WITH enrolled AS (
        SELECT
          institute_name,
          TRIM(semester_title) AS semester_title,
          COALESCE(NULLIF(TRIM(batch_section_name), ''), '—') AS section_name,
          LOWER(REPLACE(CAST(student_user_id AS STRING), '-', '')) AS student_key,
          subject_title
        FROM ${attendanceSource()}
        WHERE ${attWhere}
          AND institute_name IS NOT NULL
          AND TRIM(institute_name) != ''
          AND student_user_id IS NOT NULL
          AND semester_title IS NOT NULL
          AND TRIM(semester_title) != ''
          AND subject_title IS NOT NULL
          AND TRIM(subject_title) != ''
          AND UPPER(TRIM(subject_title)) != 'NULL'
        GROUP BY 1, 2, 3, 4, 5
      ),
      quiz_student AS (
        SELECT
          e.institute_name,
          e.semester_title,
          e.section_name,
          e.subject_title,
          e.student_key,
          ${quizPivotSelect("q")}
        FROM ${quizSource()} q
        INNER JOIN enrolled e
          ON e.institute_name = q.institute_name
         AND e.student_key = LOWER(REPLACE(CAST(q.user_id AS STRING), '-', ''))
         AND ${quizMatchesSubjectSql("e.subject_title", "q")}
        WHERE ${quizWhere}
          AND q.institute_name IS NOT NULL
          AND TRIM(q.institute_name) != ''
        GROUP BY e.institute_name, e.semester_title, e.section_name, e.subject_title, e.student_key
      )
      SELECT
        e.institute_name,
        e.semester_title,
        e.section_name,
        e.subject_title,
        COUNT(DISTINCT e.student_key) AS student_count,
        COUNT(q.student_key) AS quiz_n,
        IFNULL(SUM(q.cq_completed), 0) AS cq_completed_sum,
        IFNULL(MAX(q.cq_total), 0) AS cq_total_max,
        IFNULL(SUM(q.mq_completed), 0) AS mq_completed_sum,
        IFNULL(MAX(q.mq_total), 0) AS mq_total_max,
        IFNULL(SUM(q.cq_completed), 0) AS cq_student_completed,
        IFNULL(SUM(q.cq_total), 0) AS cq_student_total,
        IFNULL(SUM(q.mq_completed), 0) AS mq_student_completed,
        IFNULL(SUM(q.mq_total), 0) AS mq_student_total,
        IFNULL(SUM(q.cq_avg), 0) AS cq_score_sum,
        COUNT(q.cq_avg) AS cq_score_n,
        IFNULL(SUM(q.mq_avg), 0) AS mq_score_sum,
        COUNT(q.mq_avg) AS mq_score_n
      FROM enrolled e
      LEFT JOIN quiz_student q
        ON q.institute_name = e.institute_name
       AND q.semester_title = e.semester_title
       AND q.section_name = e.section_name
       AND q.subject_title = e.subject_title
       AND q.student_key = e.student_key
      GROUP BY e.institute_name, e.semester_title, e.section_name, e.subject_title`,
      slotParams,
      BQ_LOCATION,
      BQ_HEAVY_QUERY_TIMEOUT_MS,
    ),
    bqQuery<{
      institute_name: string;
      semester_title: string;
      section_name: string;
      student_user_id: string;
      student_name: string;
    }>(
      `SELECT
        institute_name,
        TRIM(semester_title) AS semester_title,
        COALESCE(NULLIF(TRIM(batch_section_name), ''), '—') AS section_name,
        LOWER(REPLACE(CAST(student_user_id AS STRING), '-', '')) AS student_user_id,
        COALESCE(MAX(student_name), '') AS student_name
      FROM ${attendanceSource()}
      WHERE ${rosterWhere}
        AND institute_name IS NOT NULL
        AND TRIM(institute_name) != ''
        AND student_user_id IS NOT NULL
        AND semester_title IS NOT NULL
        AND TRIM(semester_title) != ''
      GROUP BY 1, 2, 3, 4`,
      rosterParams,
      BQ_LOCATION,
      BQ_HEAVY_QUERY_TIMEOUT_MS,
    ),
  ]);
  return {
    slots: slotRows
      .filter((row) => !isExcludedInstitute(row.institute_name))
      .map((row) => ({
        instituteName: row.institute_name,
        semester: row.semester_title,
        section: row.section_name,
        subject: row.subject_title,
        studentCount: Number(row.student_count ?? 0),
        quizN: Number(row.quiz_n ?? 0),
        cqCompletedSum: Number(row.cq_completed_sum ?? 0),
        cqTotalMax: Number(row.cq_total_max ?? 0),
        mqCompletedSum: Number(row.mq_completed_sum ?? 0),
        mqTotalMax: Number(row.mq_total_max ?? 0),
        cqStudentCompleted: Number(row.cq_student_completed ?? 0),
        cqStudentTotal: Number(row.cq_student_total ?? 0),
        mqStudentCompleted: Number(row.mq_student_completed ?? 0),
        mqStudentTotal: Number(row.mq_student_total ?? 0),
        cqScoreSum: Number(row.cq_score_sum ?? 0),
        cqScoreN: Number(row.cq_score_n ?? 0),
        mqScoreSum: Number(row.mq_score_sum ?? 0),
        mqScoreN: Number(row.mq_score_n ?? 0),
      })),
    roster: rosterRows
      .filter((row) => !isExcludedInstitute(row.institute_name))
      .map((row) => ({
        instituteName: row.institute_name,
        semester: row.semester_title,
        section: row.section_name,
        studentId: row.student_user_id,
        studentName: row.student_name || "Unknown student",
      })),
  };
}

/** Per-student quiz totals for the current semester. Loaded only after a campus or student is chosen. */
export async function getAssessmentStudentRows(
  scope: SessionScope,
  opts: { campuses?: string[]; studentIds?: string[]; subjects?: string[] },
): Promise<AssessmentStudentRow[]> {
  const params: Record<string, unknown> = {};
  const { attWhere, quizWhere } = assessmentScopeSql(scope, {}, params);
  let extra = "";
  if (opts.campuses?.length) {
    params["filterCampuses"] = opts.campuses;
    extra += " AND institute_name IN UNNEST(@filterCampuses)";
  }
  if (opts.studentIds?.length) {
    params["filterStudents"] = opts.studentIds;
    extra +=
      " AND LOWER(REPLACE(CAST(student_user_id AS STRING), '-', '')) IN UNNEST(@filterStudents)";
  }
  if (opts.subjects?.length) {
    params["filterSubjects"] = opts.subjects;
    extra += " AND subject_title IN UNNEST(@filterSubjects)";
  }
  const rows = await bqQuery<{
    student_user_id: string;
    student_name: string;
    institute_name: string;
    semester_title: string;
    section_name: string;
    cq_completed: string;
    cq_total: string;
    mq_completed: string;
    mq_total: string;
    cq_score_sum: string;
    cq_score_n: string;
    mq_score_sum: string;
    mq_score_n: string;
  }>(
    `WITH enrolled AS (
      SELECT
        institute_name,
        TRIM(semester_title) AS semester_title,
        COALESCE(NULLIF(TRIM(batch_section_name), ''), '—') AS section_name,
        LOWER(REPLACE(CAST(student_user_id AS STRING), '-', '')) AS student_key,
        subject_title
      FROM ${attendanceSource()}
      WHERE ${attWhere}
        AND institute_name IS NOT NULL
        AND TRIM(institute_name) != ''
        AND student_user_id IS NOT NULL
        AND semester_title IS NOT NULL
        AND TRIM(semester_title) != ''
        AND subject_title IS NOT NULL
        AND TRIM(subject_title) != ''
        AND UPPER(TRIM(subject_title)) != 'NULL'
        ${extra}
      GROUP BY 1, 2, 3, 4, 5
    ),
    names AS (
      SELECT
        institute_name,
        semester_title,
        section_name,
        student_key,
        MAX(student_name) AS student_name
      FROM (
        SELECT
          institute_name,
          TRIM(semester_title) AS semester_title,
          COALESCE(NULLIF(TRIM(batch_section_name), ''), '—') AS section_name,
          LOWER(REPLACE(CAST(student_user_id AS STRING), '-', '')) AS student_key,
          student_name
        FROM ${attendanceSource()}
        WHERE ${attWhere}
          AND student_user_id IS NOT NULL
          AND semester_title IS NOT NULL
          AND TRIM(semester_title) != ''
          ${extra}
      )
      GROUP BY institute_name, semester_title, section_name, student_key
    ),
    quiz_subject AS (
      SELECT
        e.institute_name,
        e.student_key,
        e.subject_title,
        ${quizPivotSelect("q")}
      FROM ${quizSource()} q
      INNER JOIN (
        SELECT DISTINCT institute_name, student_key, subject_title FROM enrolled
      ) e
        ON e.institute_name = q.institute_name
       AND e.student_key = LOWER(REPLACE(CAST(q.user_id AS STRING), '-', ''))
       AND ${quizMatchesSubjectSql("e.subject_title", "q")}
      WHERE ${quizWhere}
      GROUP BY e.institute_name, e.student_key, e.subject_title
    ),
    -- Per-subject first, so a student's score averages the same unit as the slot rollup.
    quiz AS (
      SELECT
        institute_name,
        student_key,
        SUM(cq_completed) AS cq_completed,
        SUM(cq_total) AS cq_total,
        SUM(mq_completed) AS mq_completed,
        SUM(mq_total) AS mq_total,
        IFNULL(SUM(cq_avg), 0) AS cq_score_sum,
        COUNT(cq_avg) AS cq_score_n,
        IFNULL(SUM(mq_avg), 0) AS mq_score_sum,
        COUNT(mq_avg) AS mq_score_n
      FROM quiz_subject
      GROUP BY institute_name, student_key
    )
    SELECT
      names.student_key AS student_user_id,
      COALESCE(names.student_name, '') AS student_name,
      names.institute_name,
      names.semester_title,
      names.section_name,
      IFNULL(quiz.cq_completed, 0) AS cq_completed,
      IFNULL(quiz.cq_total, 0) AS cq_total,
      IFNULL(quiz.mq_completed, 0) AS mq_completed,
      IFNULL(quiz.mq_total, 0) AS mq_total,
      IFNULL(quiz.cq_score_sum, 0) AS cq_score_sum,
      IFNULL(quiz.cq_score_n, 0) AS cq_score_n,
      IFNULL(quiz.mq_score_sum, 0) AS mq_score_sum,
      IFNULL(quiz.mq_score_n, 0) AS mq_score_n
    FROM names
    LEFT JOIN quiz
      ON quiz.institute_name = names.institute_name
     AND quiz.student_key = names.student_key`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  return rows
    .filter((row) => !isExcludedInstitute(row.institute_name))
    .map((row) => ({
      studentId: row.student_user_id,
      studentName: row.student_name || "Unknown student",
      instituteName: row.institute_name,
      semester: row.semester_title,
      sectionName: row.section_name,
      ...mapAssessmentCounts(row),
      cqScoreSum: Number(row.cq_score_sum ?? 0),
      cqScoreN: Number(row.cq_score_n ?? 0),
      mqScoreSum: Number(row.mq_score_sum ?? 0),
      mqScoreN: Number(row.mq_score_n ?? 0),
    }));
}

export interface QuizRecoveryStudent {
  studentId: string;
  studentName: string;
  sectionName: string | null;
  attendancePct: number;
  presentCount: number;
  totalCount: number;
  classroomAvg: number | null;
  classroomCompleted: number;
  classroomTotal: number;
  moduleAvg: number | null;
  moduleCompleted: number;
  moduleTotal: number;
}

export interface QuizRecoverySubjectCard {
  subjectTitle: string;
  studentsNotAt100Count: number;
  students: QuizRecoveryStudent[];
}

export interface QuizRecoveryCampusData {
  campus: string;
  subjects: QuizRecoverySubjectCard[];
  totalSubjectsInRecovery: number;
  totalStudentsInRecovery: number;
}

function mapQuizRecoveryStudent(row: {
  student_user_id: string;
  student_name: string;
  batch_section_name: string | null;
  present_count: string;
  total_count: string;
  subject_pct: string;
  cq_avg: string | null;
  cq_completed: string;
  cq_total: string;
  mq_avg: string | null;
  mq_completed: string;
  mq_total: string;
}): QuizRecoveryStudent {
  const round1 = (v: string | null): number | null => {
    if (v === null || v === undefined) return null;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
  };
  return {
    studentId: row.student_user_id,
    studentName: row.student_name,
    sectionName: row.batch_section_name ?? null,
    attendancePct: Number(row.subject_pct),
    presentCount: Number(row.present_count),
    totalCount: Number(row.total_count),
    classroomAvg: round1(row.cq_avg),
    classroomCompleted: Number(row.cq_completed ?? 0),
    classroomTotal: Number(row.cq_total ?? 0),
    moduleAvg: round1(row.mq_avg),
    moduleCompleted: Number(row.mq_completed ?? 0),
    moduleTotal: Number(row.mq_total ?? 0),
  };
}

/**
 * Students whose C.Q or M.Q is not fully completed at 100%. Attendance is
 * joined only for name/section and display % ΓÇö it does not gate the list.
 * Skill assessment is not in BigQuery yet.
 */
export async function getCampusQuizRecovery(
  campus: string,
  scope: SessionScope,
  semester?: string,
): Promise<QuizRecoveryCampusData> {
  const params: Record<string, unknown> = { campus };
  const attWhere = scopeClause(scope, params, { semester });
  const quizWhere = quizScopeClause(scope, params, "q");
  const rows = await bqQuery<{
    subject_title: string;
    student_user_id: string;
    student_name: string;
    batch_section_name: string | null;
    present_count: string;
    total_count: string;
    subject_pct: string;
    cq_avg: string | null;
    cq_completed: string;
    cq_total: string;
    mq_avg: string | null;
    mq_completed: string;
    mq_total: string;
  }>(
    `WITH quiz AS (
      SELECT
        ${quizSubjectTitleSql("q")} AS subject_title,
        q.user_id,
        ${quizPivotSelect("q")}
      FROM ${quizSource()} q
      WHERE (q.institute_name = @campus OR q.institute_name IS NULL)
        AND ${quizWhere}
      GROUP BY 1, q.user_id
      HAVING ${quizFails100Sql("cq_completed", "cq_total", "cq_avg")}
          OR ${quizFails100Sql("mq_completed", "mq_total", "mq_avg")}
    ),
    att AS (
      SELECT
        subject_title,
        student_user_id,
        MAX(student_name) AS student_name,
        MAX(batch_section_name) AS batch_section_name,
        COUNTIF(${ATTENDED_SQL}) AS present_count,
        COUNTIF(${SCHEDULED_SQL}) AS total_count,
        SAFE_DIVIDE(COUNTIF(${ATTENDED_SQL}), COUNTIF(${SCHEDULED_SQL})) * 100 AS subject_pct
      FROM ${attendanceSource()}
      WHERE ${attWhere}
        AND institute_name = @campus
      GROUP BY subject_title, student_user_id
    ),
    names AS (
      SELECT
        student_user_id,
        MAX(student_name) AS student_name,
        MAX(batch_section_name) AS batch_section_name
      FROM ${attendanceSource()}
      WHERE ${attWhere}
        AND institute_name = @campus
      GROUP BY student_user_id
    )
    SELECT
      quiz.subject_title,
      CAST(quiz.user_id AS STRING) AS student_user_id,
      COALESCE(att.student_name, names.student_name, 'Unknown student') AS student_name,
      COALESCE(att.batch_section_name, names.batch_section_name) AS batch_section_name,
      IFNULL(att.present_count, 0) AS present_count,
      IFNULL(att.total_count, 0) AS total_count,
      IFNULL(att.subject_pct, 0) AS subject_pct,
      quiz.cq_avg,
      quiz.cq_completed,
      quiz.cq_total,
      quiz.mq_avg,
      quiz.mq_completed,
      quiz.mq_total
    FROM quiz
    LEFT JOIN att
      ON LOWER(REPLACE(CAST(quiz.user_id AS STRING), '-', ''))
       = LOWER(REPLACE(CAST(att.student_user_id AS STRING), '-', ''))
     AND LOWER(TRIM(att.subject_title)) = LOWER(TRIM(quiz.subject_title))
    LEFT JOIN names
      ON LOWER(REPLACE(CAST(quiz.user_id AS STRING), '-', ''))
       = LOWER(REPLACE(CAST(names.student_user_id AS STRING), '-', ''))
    ORDER BY quiz.subject_title, student_name`,
    params,
  );

  const subjectMap = new Map<string, QuizRecoveryStudent[]>();
  const studentIds = new Set<string>();
  for (const row of rows) {
    const student = mapQuizRecoveryStudent(row);
    const list = subjectMap.get(row.subject_title) ?? [];
    list.push(student);
    subjectMap.set(row.subject_title, list);
    studentIds.add(student.studentId);
  }

  const subjects: QuizRecoverySubjectCard[] = [...subjectMap.entries()]
    .map(([subjectTitle, students]) => ({
      subjectTitle,
      studentsNotAt100Count: students.length,
      students,
    }))
    .sort((a, b) => a.subjectTitle.localeCompare(b.subjectTitle));

  return {
    campus,
    subjects,
    totalSubjectsInRecovery: subjects.length,
    totalStudentsInRecovery: studentIds.size,
  };
}

export async function getQuizRecoveryStudents(
  campus: string,
  subject: string,
  semester: string,
  scope: SessionScope,
): Promise<QuizRecoveryStudent[]> {
  const params: Record<string, unknown> = { campus, subject };
  const attWhere = scopeClause(scope, params, { semester });
  const quizWhere = quizScopeClause(scope, params);
  const rows = await bqQuery<{
    student_user_id: string;
    student_name: string;
    batch_section_name: string | null;
    present_count: string;
    total_count: string;
    subject_pct: string;
    cq_avg: string | null;
    cq_completed: string;
    cq_total: string;
    mq_avg: string | null;
    mq_completed: string;
    mq_total: string;
  }>(
    `WITH quiz AS (
      SELECT
        user_id,
        ${quizPivotSelect()}
      FROM ${quizSource()}
      WHERE (institute_name = @campus OR institute_name IS NULL)
        AND ${quizMatchesSubjectSql("@subject")}
        AND ${quizWhere}
      GROUP BY user_id
      HAVING ${quizFails100Sql("cq_completed", "cq_total", "cq_avg")}
          OR ${quizFails100Sql("mq_completed", "mq_total", "mq_avg")}
    ),
    att AS (
      SELECT
        student_user_id,
        MAX(student_name) AS student_name,
        MAX(batch_section_name) AS batch_section_name,
        COUNTIF(${ATTENDED_SQL}) AS present_count,
        COUNTIF(${SCHEDULED_SQL}) AS total_count,
        SAFE_DIVIDE(COUNTIF(${ATTENDED_SQL}), COUNTIF(${SCHEDULED_SQL})) * 100 AS subject_pct
      FROM ${attendanceSource()}
      WHERE ${attWhere}
        AND institute_name = @campus
        AND subject_title = @subject
      GROUP BY student_user_id
    ),
    names AS (
      SELECT
        student_user_id,
        MAX(student_name) AS student_name,
        MAX(batch_section_name) AS batch_section_name
      FROM ${attendanceSource()}
      WHERE ${attWhere}
        AND institute_name = @campus
      GROUP BY student_user_id
    )
    SELECT
      CAST(quiz.user_id AS STRING) AS student_user_id,
      COALESCE(att.student_name, names.student_name, 'Unknown student') AS student_name,
      COALESCE(att.batch_section_name, names.batch_section_name) AS batch_section_name,
      IFNULL(att.present_count, 0) AS present_count,
      IFNULL(att.total_count, 0) AS total_count,
      IFNULL(att.subject_pct, 0) AS subject_pct,
      quiz.cq_avg,
      quiz.cq_completed,
      quiz.cq_total,
      quiz.mq_avg,
      quiz.mq_completed,
      quiz.mq_total
    FROM quiz
    LEFT JOIN att
      ON LOWER(REPLACE(CAST(quiz.user_id AS STRING), '-', ''))
       = LOWER(REPLACE(CAST(att.student_user_id AS STRING), '-', ''))
    LEFT JOIN names
      ON LOWER(REPLACE(CAST(quiz.user_id AS STRING), '-', ''))
       = LOWER(REPLACE(CAST(names.student_user_id AS STRING), '-', ''))
    ORDER BY student_name`,
    params,
  );

  return rows.map(mapQuizRecoveryStudent);
}

export interface RecoveryProgressSummary {
  campus: string;
  subject: string;
  totalTopics: number;
  topicsBelowThreshold: number;
  topicsRecovered: number;
  topicsRemaining: number;
  recoveryCompletionPct: number;
  sessionsHeld: number;
  sessionsCancelled: number;
  lastSession: { date: string; topics: string[] } | null;
  nextScheduled: { date: string; topics: string[] } | null;
}

export type SessionTrackerStatus =
  | "not_taught"
  | "completed"
  | "ok"
  | "needs_recovery"
  | "recovery_scheduled"
  | "recovered";

export interface SessionTrackerRow {
  sequenceNo: number;
  weekNo: number | null;
  topicTitle: string;
  unitId: string | null;
  attendancePct: number | null;
  presentCount: number | null;
  totalCount: number | null;
  status: SessionTrackerStatus;
  prodStatus: "pending" | "completed";
  completedAt: string | null;
  recoverySession: {
    id: string;
    date: string;
    instructorName: string;
    instructorType: "campus" | "backup" | "unknown";
    wasCovered: boolean | null;
    // The recovery instructor account this session is assigned to, if any --
    // lets the frontend tell whether the logged-in instructor may report on
    // this specific session (matched against their own user id).
    instructorId: string | null;
    // Instructor's own notes from filing the recovery report, and any QA
    // report links they attached -- surfaced in the session tracker table.
    remarks: string;
    qaReportUrls: string[];
  } | null;
}

export interface RecoveryTopicAttendance {
  presentCount: number;
  totalCount: number;
}

export interface ProdSequenceTopic {
  subjectTitle: string;
  topicTitle: string;
  firstDate: string;
  delivered: boolean;
}

/**
 * Every distinct completed lecture in the current semester for a campus,
 * grouped by subject and ordered by the date it was first scheduled ΓÇö the
 * actual prod delivery order.
 */
export async function getProdSequence(
  campus: string,
): Promise<ProdSequenceTopic[]> {
  const rows = await bqQuery<{
    subject_title: string;
    topic_title: string;
    first_date: string;
    delivered: string;
  }>(
    `SELECT
       sched.course_title AS subject_title,
       sched.session_title AS topic_title,
       MIN(sched.session_start_datetime) AS first_date,
       MAX(IF(sched.session_status = 'COMPLETED', 1, 0)) AS delivered
     FROM ${PROD_SEQUENCE_TABLE} sched
    WHERE sched.institute_name = @campus
      AND sched.session_type = 'LECTURE'
       AND sched.session_status = 'COMPLETED'
       AND sched.is_current_semester = 1
    GROUP BY subject_title, topic_title
    ORDER BY subject_title, first_date`,
    { campus },
  );
  return rows.map((r) => ({
    subjectTitle: r.subject_title,
    topicTitle: r.topic_title,
    firstDate: r.first_date,
    delivered: String(r.delivered) === "1",
  }));
}

/**
 * Session titles BigQuery has actually marked COMPLETED for one campus and
 * subject right now. Lets the session tracker gate "not_taught" on real
 * delivery status instead of only on attendance rows existing.
 */
export async function getDeliveredTopicTitles(
  campus: string,
  subjectTitle: string,
  semester?: string,
): Promise<Set<string>> {
  const params: Record<string, unknown> = { campus, subjectTitle };
  const semesterClause = semester
    ? "sched.semester_title = @semester"
    : "sched.is_current_semester = 1";
  if (semester) params["semester"] = semester;

  const rows = await bqQuery<{ session_name: string }>(
    `SELECT DISTINCT sched.session_title AS session_name
     FROM ${PROD_SEQUENCE_TABLE} sched
     WHERE sched.institute_name = @campus
       AND sched.course_title = @subjectTitle
       AND sched.session_type = 'LECTURE'
       AND sched.session_status = 'COMPLETED'
       AND ${semesterClause}`,
    params,
  );
  return new Set(rows.map((r) => r.session_name));
}

/**
 * Attendance aggregated by session_id rather than session title.
 *
 * The attendance table names individual deliveries ("For Loop", "Coding
 * Practice Walkthrough | Part 1") while the prod sequence table names
 * modules ("Programming with Python") -- a title join silently drops rows
 * wherever the two strings don't happen to coincide, which is most campuses.
 * Both tables carry session_id, so that's the reliable join key. Pair this
 * with getSubjectProdSequence, whose rows already carry sessionId.
 */
export async function getAttendanceBySessionId(
  campus: string,
  subject: string,
  semester?: string,
  section?: string,
): Promise<Map<string, RecoveryTopicAttendance>> {
  const params: Record<string, unknown> = { campus, subject };
  const semesterClause = semester
    ? "semester_title = @semester"
    : "is_current_semester = 1";
  const sectionClause = section ? "AND batch_section_name = @section" : "";
  if (semester) params["semester"] = semester;
  if (section) params["section"] = section;

  const rows = await bqQuery<{
    session_id: string;
    present_count: string;
    total_count: string;
  }>(
    `SELECT
       session_id,
       COUNTIF(${ATTENDED_SQL}) AS present_count,
       COUNTIF(${SCHEDULED_SQL}) AS total_count
     FROM ${attendanceSource()}
     WHERE institute_name = @campus
       AND ${excludeInstituteSql()}
       AND subject_title = @subject
       AND ${semesterClause}
       ${sectionClause}
       AND session_id IS NOT NULL
     GROUP BY session_id`,
    params,
  );

  const map = new Map<string, RecoveryTopicAttendance>();
  for (const row of rows) {
    map.set(row.session_id, {
      presentCount: Number(row.present_count),
      totalCount: Number(row.total_count),
    });
  }
  return map;
}

export async function getResolvedRecoverySessionTitles(
  campus: string,
  subject: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ title: recoveryTopicsTable.bigquerySessionTitle })
    .from(recoveryTopicsTable)
    .where(
      and(
        eq(recoveryTopicsTable.campus, campus),
        eq(recoveryTopicsTable.subject, subject),
        eq(recoveryTopicsTable.isActive, true),
      ),
    );

  return new Set(
    rows.flatMap((row) => (row.title ? [row.title] : [])),
  );
}

export async function getSessionTracker(
  campus: string,
  subject: string,
  attendanceByTitle: ReadonlyMap<string, RecoveryTopicAttendance>,
  section?: string,
  /**
   * Session titles BigQuery has marked COMPLETED (see getDeliveredTopicTitles).
   * When omitted, "delivered" falls back to attendance rows existing, which
   * is how this behaved before the prod sequence table was available.
   */
  deliveredTitles?: ReadonlySet<string>,
): Promise<SessionTrackerRow[]> {
    const topics = await db
    .select({
      id: recoveryTopicsTable.id,
      sequenceNo: recoveryTopicsTable.sequenceNo,
      weekNo: recoveryTopicsTable.weekNo,
      topicTitle: recoveryTopicsTable.topicTitle,
      unitId: recoveryTopicsTable.unitId,
      bigquerySessionTitle: recoveryTopicsTable.bigquerySessionTitle,
    })
    .from(recoveryTopicsTable)
    .where(
      and(
        eq(recoveryTopicsTable.campus, campus),
        eq(recoveryTopicsTable.subject, subject),
        eq(recoveryTopicsTable.isActive, true),
      ),
    )
    .orderBy(asc(recoveryTopicsTable.sequenceNo));

  const progressRows = await db
    .select({
      topicId: recoveryProgressTable.topicId,
      status: recoveryProgressTable.status,
      section: recoveryProgressTable.section,
    })
    .from(recoveryProgressTable)
    .where(
      and(
        eq(recoveryProgressTable.campus, campus),
        eq(recoveryProgressTable.subject, subject),
        section
          ? or(
              isNull(recoveryProgressTable.section),
              eq(recoveryProgressTable.section, section),
            )
          : undefined,
      ),
    );

  const progressRank = { pending: 1, scheduled: 2, completed: 3 } as const;
  const progressByTopic = new Map<
    string,
    { status: keyof typeof progressRank; score: number }
  >();
  for (const row of progressRows) {
    const score =
      progressRank[row.status] + (section && row.section === section ? 10 : 0);
    const current = progressByTopic.get(row.topicId);
    if (!current || score > current.score) {
      progressByTopic.set(row.topicId, { status: row.status, score });
    }
  }

  const recoveryRows = await db
    .select({
      topicId: sessionTopicsTable.topicId,
      id: recoverySessionsTable.id,
      date: recoverySessionsTable.scheduledDate,
      instructorName: recoverySessionsTable.instructorName,
      instructorType: recoverySessionsTable.instructorType,
      instructorId: recoverySessionsTable.instructorId,
      wasCovered: sessionTopicsTable.wasCovered,
      sessionStatus: recoverySessionsTable.status,
      section: recoverySessionsTable.section,
      remarks: recoverySessionsTable.remarks,
      qaReportUrls: recoverySessionsTable.qaReportUrls,
    })
    .from(sessionTopicsTable)
    .innerJoin(
      recoverySessionsTable,
      eq(recoverySessionsTable.id, sessionTopicsTable.sessionId),
    )
    .where(
      and(
        eq(recoverySessionsTable.campus, campus),
        eq(recoverySessionsTable.subject, subject),
        section
          ? or(
              isNull(recoverySessionsTable.section),
              eq(recoverySessionsTable.section, section),
            )
          : undefined,
      ),
    )
    .orderBy(
      desc(recoverySessionsTable.scheduledDate),
      desc(recoverySessionsTable.createdAt),
    );

  const recoveryByTopic = new Map<string, typeof recoveryRows>();
  for (const row of recoveryRows) {
    const rows = recoveryByTopic.get(row.topicId) ?? [];
    rows.push(row);
    recoveryByTopic.set(row.topicId, rows);
  }

  return topics.map((topic) => {
    const attendance = topic.bigquerySessionTitle
      ? attendanceByTitle.get(topic.bigquerySessionTitle)
      : undefined;
    const hasAttendance = Boolean(attendance && attendance.totalCount > 0);
    const delivered = deliveredTitles
      ? Boolean(
          topic.bigquerySessionTitle &&
            deliveredTitles.has(topic.bigquerySessionTitle),
        )
      : hasAttendance;
    const attendancePct =
      attendance && attendance.totalCount > 0
        ? Math.round(
            (attendance.presentCount / attendance.totalCount) * 1000,
          ) / 10
        : null;
    const progressStatus = progressByTopic.get(topic.id)?.status;

    let status: SessionTrackerStatus;
    if (!delivered) {
      status = "not_taught";
    
    } else if (progressStatus === "completed") {
      status = "recovered";
    } else if (progressStatus === "scheduled") {
      status = "recovery_scheduled";
    } else {
      status = "needs_recovery";
    }

    const candidateRows = (recoveryByTopic.get(topic.id) ?? [])
      .filter((row) =>
        ["planned", "conducted", "partial"].includes(row.sessionStatus),
      )
      .sort((left, right) => {
        if (!section) return 0;
        return Number(right.section === section) - Number(left.section === section);
      });
    const recovery =
      (progressStatus === "scheduled"
        ? candidateRows.find((row) => row.sessionStatus === "planned")
        : progressStatus === "completed"
          ? candidateRows.find(
              (row) =>
                row.wasCovered === true &&
                ["conducted", "partial"].includes(row.sessionStatus),
            )
          : undefined) ?? candidateRows[0];

    return {
      sequenceNo: topic.sequenceNo,
      weekNo: topic.weekNo,
      topicTitle: topic.topicTitle,
      unitId: topic.unitId,
      attendancePct,
      presentCount: hasAttendance ? attendance!.presentCount : null,
      totalCount: hasAttendance ? attendance!.totalCount : null,
      status,
      prodStatus: delivered ? "completed" : "pending",
      completedAt: null,
      recoverySession: recovery
        ? {
            id: recovery.id,
            date: recovery.date,
            instructorName: recovery.instructorName,
            instructorType: recovery.instructorType,
            wasCovered: recovery.wasCovered,
            instructorId: recovery.instructorId,
            remarks: recovery.remarks,
            qaReportUrls: recovery.qaReportUrls,
          }
        : null,
    };
  });
}

/**
 * Builds the tracker from the live production schedule rather than requiring
 * a Postgres recovery curriculum. Recovery metadata is overlaid when the
 * subject has a seeded recovery curriculum, but the production rows are the
 * source of truth for every college and subject.
 *
 * Attendance is looked up by session_id (see getAttendanceBySessionId), and
 * the caller is expected to have sourced `attendanceBySessionId` from there
 * -- not by title, which is where the 0%-attendance bug came from.
 *
 * The recovery-curriculum overlay still matches by topic title against
 * Postgres `recovery_topics`, which is safe: sync-recovery-curriculum.ts
 * copies BigQuery's session_title verbatim into that table, so the titles
 * are guaranteed to agree. Only the BigQuery-to-BigQuery attendance join
 * needed the session_id fix.
 */
export async function getProdSequenceSessionTracker(
  campus: string,
  subject: string,
  attendanceBySessionId: ReadonlyMap<string, RecoveryTopicAttendance>,
  section?: string,
  semester?: string,
  recoverySubject?: string,
): Promise<SessionTrackerRow[]> {
  const allSessions = await getSubjectProdSequence(
    campus,
    subject,
    semester,
    section,
    "LECTURE",
  );
  // Only sessions BigQuery has actually marked COMPLETED belong in the
  // tracker -- future/not-yet-delivered lectures aren't shown at all rather
  // than listed as "not_taught".
  const sequence = allSessions.filter((item) => item.completed);

  let recoveryByTitle = new Map<string, SessionTrackerRow>();
  if (recoverySubject) {
    // deliveredTitles drives the Postgres-side "not_taught" check directly
    // off the live schedule, so passing an empty attendance map into
    // getSessionTracker here is fine -- we only read status/unitId/
    // recoverySession off its rows, never its attendance numbers.
    const deliveredTitles = await getDeliveredTopicTitles(
      campus,
      subject,
      semester,
    );
    const recoveryRows = await getSessionTracker(
      campus,
      recoverySubject,
      new Map<string, RecoveryTopicAttendance>(),
      section,
      deliveredTitles,
    );
    recoveryByTitle = new Map(
      recoveryRows.map((row) => [row.topicTitle, row]),
    );
  }

  return sequence.map((item) => {
    const attendance = attendanceBySessionId.get(item.sessionId);
    const attendancePct =
      attendance && attendance.totalCount > 0
        ? Math.round((attendance.presentCount / attendance.totalCount) * 1000) /
          10
        : null;
    const recovery = recoveryByTitle.get(item.topicTitle);

    // item.completed is always true here (sequence is pre-filtered above),
    // so this only ever resolves to needs_recovery / recovery_scheduled /
    // recovered -- never not_taught.
    let status: SessionTrackerStatus;
    if (recovery?.status === "recovered") {
      status = "recovered";
    } else if (recovery?.status === "recovery_scheduled") {
      status = "recovery_scheduled";
    } else {
      status = "needs_recovery";
    }

    return {
      sequenceNo: item.order,
      weekNo: item.week,
      topicTitle: item.topicTitle,
      unitId: recovery?.unitId ?? null,
      attendancePct,
      presentCount: attendance?.presentCount ?? null,
      totalCount: attendance?.totalCount ?? null,
      status,
      prodStatus: "completed",
      completedAt: item.completedAt,
      recoverySession: recovery?.recoverySession ?? null,
    };
  });
}

/**
 * Recovery progress for one campus and curriculum subject.
 *
 * The caller supplies `totalTopics`/`topicsRecovered` -- computed from the
 * live BigQuery-backed session tracker (getProdSequenceSessionTracker), the
 * same source the session-tracker table itself uses -- rather than this
 * function deriving them from the Postgres recovery_topics/recovery_progress
 * cache. That keeps the summary card's counts consistent with the table
 * below it: "topics recovered" here means completed lecture sessions whose
 * status came back "recovered" in the tracker, and per the org's no-threshold
 * recovery policy every completed lecture counts (there is no "below
 * threshold" subset anymore).
 */
export async function getRecoveryProgress(
  campus: string,
  subject: string,
  totalTopics: number,
  topicsRecovered: number,
): Promise<RecoveryProgressSummary> {
  const [sessions] = await db
    .select({
      held:
        sql<number>`count(*) filter (where ${recoverySessionsTable.status} in ('conducted', 'partial'))::int`,
      cancelled:
        sql<number>`count(*) filter (where ${recoverySessionsTable.status} in ('cancelled', 'no_show'))::int`,
    })
    .from(recoverySessionsTable)
    .where(
      and(
        eq(recoverySessionsTable.campus, campus),
        eq(recoverySessionsTable.subject, subject),
      ),
    );

  const [last] = await db
    .select({
      id: recoverySessionsTable.id,
      date: recoverySessionsTable.scheduledDate,
    })
    .from(recoverySessionsTable)
    .where(
      and(
        eq(recoverySessionsTable.campus, campus),
        eq(recoverySessionsTable.subject, subject),
        inArray(recoverySessionsTable.status, ["conducted", "partial"]),
      ),
    )
    .orderBy(desc(recoverySessionsTable.scheduledDate))
    .limit(1);

  const today = new Date().toISOString().slice(0, 10);
  const [next] = await db
    .select({
      id: recoverySessionsTable.id,
      date: recoverySessionsTable.scheduledDate,
    })
    .from(recoverySessionsTable)
    .where(
      and(
        eq(recoverySessionsTable.campus, campus),
        eq(recoverySessionsTable.subject, subject),
        eq(recoverySessionsTable.status, "planned"),
        gte(recoverySessionsTable.scheduledDate, today),
      ),
    )
    .orderBy(asc(recoverySessionsTable.scheduledDate))
    .limit(1);

  async function topicsFor(sessionId: string | undefined): Promise<string[]> {
    if (!sessionId) return [];
    const rows = await db
      .select({ title: recoveryTopicsTable.topicTitle })
      .from(sessionTopicsTable)
      .innerJoin(
        recoveryTopicsTable,
        eq(recoveryTopicsTable.id, sessionTopicsTable.topicId),
      )
      .where(eq(sessionTopicsTable.sessionId, sessionId))
      .orderBy(asc(sessionTopicsTable.orderInSession));
    return rows.map((row) => row.title);
  }

  return {
    campus,
    subject,
    totalTopics,
    topicsBelowThreshold: totalTopics,
    topicsRecovered,
    topicsRemaining: Math.max(totalTopics - topicsRecovered, 0),
    recoveryCompletionPct:
      totalTopics > 0
        ? Math.round((topicsRecovered / totalTopics) * 1000) / 10
        : 0,
    sessionsHeld: sessions?.held ?? 0,
    sessionsCancelled: sessions?.cancelled ?? 0,
    lastSession: last
      ? { date: last.date, topics: await topicsFor(last.id) }
      : null,
    nextScheduled: next
      ? { date: next.date, topics: await topicsFor(next.id) }
      : null,
  };
}

export interface ScheduleRecoverySessionInput {
  campus: string;
  /** Already resolved to the curriculum/recovery subject, not the raw BigQuery subject_title. */
  subject: string;
  section?: string;
  scheduledDate: string;
  startTime?: string;
  endTime?: string;
  instructorName: string;
  /**
   * Identity from BigQuery's `niat_instructor_details` roster -- populated
   * when the instructor was picked from the scheduler's picker (which
   * sources from that roster), omitted for a freehand name.
   */
  instructorUserId?: string;
  /** The NxtWave employee id (e.g. "NW0004304") from the same roster row. */
  employeeId?: string;
  /** True when picked via the "backup instructor" (all-campuses) roster rather than this campus's own. */
  isBackupInstructor?: boolean;
  studentsExpected?: number;
  /** Topic titles as shown in the session tracker; matched against recovery_topics. */
  topicTitles: string[];
}

export interface ScheduledRecoverySession {
  id: string;
  campus: string;
  subject: string;
  section: string | null;
  scheduledDate: string;
  startTime: string;
  endTime: string;
  instructorName: string;
  instructorType: "campus" | "backup" | "unknown";
  status: string;
  topicsScheduled: string[];
}

export type ScheduleRecoverySessionOutcome =
  | { ok: true; session: ScheduledRecoverySession }
  | { ok: false; error: string };

export interface CampusInstructorOption {
  instructorUserId: string;
  employeeId: string;
  name: string;
  category: string;
  role: string;
  /** Which campus this instructor is normally on staff at. */
  institute: string;
}

interface InstructorDetailsRow {
  instructor_user_id: string;
  instructor_category: string | null;
  instructor_name: string;
  instructor_role: string | null;
  nw_instructor_id: string | null;
  institute_name: string | null;
}

function toInstructorOption(
  row: InstructorDetailsRow,
  fallbackInstitute: string,
): CampusInstructorOption {
  return {
    instructorUserId: row.instructor_user_id,
    employeeId: row.nw_instructor_id ?? "",
    name: row.instructor_name,
    category: row.instructor_category ?? "",
    role: row.instructor_role ?? "",
    institute: row.institute_name ?? fallbackInstitute,
  };
}

/**
 * Active instructors on staff at one campus -- what the scheduler's
 * instructor picker lists by default. Sourced from BigQuery's
 * `niat_instructor_details`, the real NxtWave staff roster (identified by
 * `nw_instructor_id` / `instructor_user_id`), not this app's own login
 * accounts -- most instructors never get a login here, so that table only
 * ever had the handful who do.
 */
export async function getCampusInstructorRoster(
  campus: string,
): Promise<CampusInstructorOption[]> {
  const rows = await bqQuery<InstructorDetailsRow>(
    `SELECT instructor_user_id, instructor_category, instructor_name, instructor_role, nw_instructor_id, institute_name
     FROM ${INSTRUCTOR_DETAILS_TABLE}
     WHERE institute_name = @campus AND ${excludeInstituteSql()} AND instructor_status = 'ACTIVE'
     ORDER BY instructor_name`,
    { campus },
  );
  return rows.map((row) => toInstructorOption(row, campus));
}

/**
 * The "backup instructor" escape hatch: every active instructor in the
 * roster regardless of campus, so a scheduler can bring in someone from
 * another campus to cover a session their own campus can't staff.
 */
export async function getAllActiveInstructors(): Promise<CampusInstructorOption[]> {
  const rows = await bqQuery<InstructorDetailsRow>(
    `SELECT instructor_user_id, instructor_category, instructor_name, instructor_role, nw_instructor_id, institute_name
     FROM ${INSTRUCTOR_DETAILS_TABLE}
     WHERE instructor_status = 'ACTIVE'
     ORDER BY instructor_name`,
  );
  return rows
    .filter((row) => !isExcludedInstitute(row.institute_name))
    .map((row) => toInstructorOption(row, row.institute_name ?? ""));
}

/** Just the campus/subject a recovery session belongs to -- used for scope checks before deleting one. */
export async function getRecoverySessionScope(
  sessionId: string,
): Promise<{ campus: string; subject: string } | null> {
  const [row] = await db
    .select({
      campus: recoverySessionsTable.campus,
      subject: recoverySessionsTable.subject,
    })
    .from(recoverySessionsTable)
    .where(eq(recoverySessionsTable.id, sessionId))
    .limit(1);
  return row ?? null;
}

/**
 * Cancels a mistakenly-booked recovery session -- only while it's still
 * "planned" (nothing reported on it yet). Any topic this session had pushed
 * to "scheduled" reverts to "pending" so it re-enters the recovery queue to
 * be rebooked; a topic already "completed" by some other session is left
 * alone.
 */
export async function cancelRecoverySession(
  sessionId: string,
): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
  const [existing] = await db
    .select()
    .from(recoverySessionsTable)
    .where(eq(recoverySessionsTable.id, sessionId))
    .limit(1);
  if (!existing) {
    return { ok: false, error: "Recovery session not found", status: 404 };
  }
  if (existing.status !== "planned") {
    return {
      ok: false,
      error: "Only a planned session can be deleted",
      status: 409,
    };
  }

  await db.transaction(async (tx) => {
    await tx
      .update(recoverySessionsTable)
      .set({ status: "cancelled", updatedAt: new Date() })
      .where(eq(recoverySessionsTable.id, sessionId));

    const topics = await tx
      .select({ topicId: sessionTopicsTable.topicId })
      .from(sessionTopicsTable)
      .where(eq(sessionTopicsTable.sessionId, sessionId));

    for (const { topicId } of topics) {
      const sectionClause =
        existing.section == null
          ? isNull(recoveryProgressTable.section)
          : eq(recoveryProgressTable.section, existing.section);
      await tx
        .update(recoveryProgressTable)
        .set({ status: "pending", updatedAt: new Date() })
        .where(
          and(
            eq(recoveryProgressTable.campus, existing.campus),
            eq(recoveryProgressTable.subject, existing.subject),
            eq(recoveryProgressTable.topicId, topicId),
            sectionClause,
            eq(recoveryProgressTable.status, "scheduled"),
          ),
        );
    }
  });

  return { ok: true };
}

/**
 * Books a future recovery session for a set of curriculum topics. Topics are
 * matched by title against `recovery_topics` for the campus+subject -- the
 * same title-based join `getSessionTracker`'s recovery overlay relies on --
 * so the caller (the session tracker UI) can pass back the exact titles it
 * already displayed. Any title that doesn't resolve fails the whole request
 * rather than silently dropping it, since a partially-scheduled session with
 * missing topics would be confusing to spot later.
 *
 * Sets each covered topic's `recovery_progress` to "scheduled" (pooled,
 * section-less) so the tracker immediately reflects the booking, without
 * touching topics that are already "completed".
 */
export async function scheduleRecoverySession(
  input: ScheduleRecoverySessionInput,
): Promise<ScheduleRecoverySessionOutcome> {
  const uniqueTitles = [...new Set(input.topicTitles)];
  if (uniqueTitles.length === 0) {
    return { ok: false, error: "Select at least one topic" };
  }

  const topics = await db
    .select({
      id: recoveryTopicsTable.id,
      topicTitle: recoveryTopicsTable.topicTitle,
    })
    .from(recoveryTopicsTable)
    .where(
      and(
        eq(recoveryTopicsTable.campus, input.campus),
        eq(recoveryTopicsTable.subject, input.subject),
        eq(recoveryTopicsTable.isActive, true),
      ),
    );
  const byTitle = new Map(topics.map((t) => [t.topicTitle, t.id]));
  const missing = uniqueTitles.filter((title) => !byTitle.has(title));
  if (missing.length > 0) {
    return {
      ok: false,
      error: `Could not match these topics to the curriculum: ${missing.join(", ")}`,
    };
  }

  const section = input.section || null;

  // Best-effort link to a platform login account, purely so that instructor
  // can later self-report on this session from the "mark complete" button --
  // there's no shared id between this app's own users and the BigQuery
  // instructor roster, so an exact (case/whitespace-insensitive) name match
  // is the only signal available. No match just means only an admin can
  // mark/cancel the session later, same as before self-service existed.
  const [matchedUser] = await db
    .select({ id: usersTable.id })
    .from(usersTable)
    .where(
      and(
        eq(usersTable.role, "instructor"),
        sql`LOWER(TRIM(${usersTable.name})) = LOWER(TRIM(${input.instructorName}))`,
      ),
    )
    .limit(1);

  const created = await db.transaction(async (tx) => {
    const [inserted] = await tx
      .insert(recoverySessionsTable)
      .values({
        campus: input.campus,
        subject: input.subject,
        section,
        instructorName: input.instructorName,
        instructorId: matchedUser?.id ?? null,
        employeeId: input.employeeId ?? null,
        bigqueryInstructorUserId: input.instructorUserId ?? null,
        instructorType: input.isBackupInstructor
          ? "backup"
          : input.instructorUserId
            ? "campus"
            : "unknown",
        scheduledDate: input.scheduledDate,
        startTime: input.startTime ?? "",
        endTime: input.endTime ?? "",
        status: "planned",
        studentsExpected: input.studentsExpected,
      })
      .returning();
    if (!inserted) throw new Error("Failed to create recovery session");

    await tx.insert(sessionTopicsTable).values(
      uniqueTitles.map((title, index) => ({
        sessionId: inserted.id,
        topicId: byTitle.get(title)!,
        orderInSession: index,
      })),
    );

    for (const title of uniqueTitles) {
      const topicId = byTitle.get(title)!;
      const sectionClause =
        section == null
          ? isNull(recoveryProgressTable.section)
          : eq(recoveryProgressTable.section, section);
      const existing = await tx
        .select({
          id: recoveryProgressTable.id,
          status: recoveryProgressTable.status,
        })
        .from(recoveryProgressTable)
        .where(
          and(
            eq(recoveryProgressTable.campus, input.campus),
            eq(recoveryProgressTable.subject, input.subject),
            eq(recoveryProgressTable.topicId, topicId),
            sectionClause,
          ),
        )
        .limit(1);
      if (existing[0]) {
        if (existing[0].status === "pending") {
          await tx
            .update(recoveryProgressTable)
            .set({ status: "scheduled", updatedAt: new Date() })
            .where(eq(recoveryProgressTable.id, existing[0].id));
        }
      } else {
        await tx.insert(recoveryProgressTable).values({
          campus: input.campus,
          subject: input.subject,
          section,
          topicId,
          status: "scheduled",
        });
      }
    }

    return inserted;
  });

  return {
    ok: true,
    session: {
      id: created.id,
      campus: created.campus,
      subject: created.subject,
      section: created.section,
      scheduledDate: created.scheduledDate,
      startTime: created.startTime,
      endTime: created.endTime,
      instructorName: created.instructorName,
      instructorType: created.instructorType,
      status: created.status,
      topicsScheduled: uniqueTitles,
    },
  };
}

/**
 * Fixed, hardcoded per-session incentive rate for recovery-session
 * instructors (₹500). Not admin-configurable by design -- see the Incentive
 * Tracker feature.
 */
export const RECOVERY_INCENTIVE_PER_SESSION = 500;

export interface IncentiveSessionRow {
  id: string;
  campus: string;
  subject: string;
  /** Curriculum topic(s) assigned to this session, in delivery order. */
  topics: string[];
  scheduledDate: string;
  status: "conducted" | "partial" | "cancelled" | "no_show";
  instructorName: string;
  employeeId: string | null;
  bigqueryInstructorUserId: string | null;
  instructorType: "campus" | "backup" | "unknown";
  amount: number;
  incentiveApproved: boolean;
  incentiveApprovedByName: string | null;
  incentiveApprovedAt: string | null;
  incentivePaid: boolean;
  incentivePaidByName: string | null;
  incentivePaidAt: string | null;
  /**
   * The single yes/no/na status this campus's staff actually track:
   * "yes" -- the incentive has been paid out; "no" -- this session earned an
   * incentive (Completed/Partially Completed, delivered by a campus
   * instructor) and it hasn't been paid yet, whether or not the BOA has
   * approved it so far; "na" -- either this session was cancelled or the
   * instructor didn't take it (no_show), or it was covered by a confirmed
   * backup instructor, who is never paid this incentive.
   */
  incentiveProcessed: "yes" | "no" | "na";
}

export interface IncentiveInstructorSummary {
  /** employeeId when known, else a normalized-name fallback key. */
  key: string;
  employeeId: string | null;
  bigqueryInstructorUserId: string | null;
  instructorName: string;
  instructorType: "campus" | "backup" | "unknown";
  /** True when this instructor has no canonical employee id yet -- the
   * historical/free-text-name case the "Fix instructor" action resolves. */
  needsIdentityReview: boolean;
  sessionsCompleted: number;
  sessionsApproved: number;
  sessionsPaid: number;
  amountPendingApproval: number;
  amountOwed: number;
  amountPaid: number;
  sessions: IncentiveSessionRow[];
}

export interface IncentiveCampusGroup {
  campus: string;
  instructors: IncentiveInstructorSummary[];
  totals: {
    sessionsCompleted: number;
    amountPendingApproval: number;
    amountOwed: number;
    amountPaid: number;
  };
}

/**
 * Every resolved, non-cancelled recovery session (Completed, Partially
 * Completed, or Not Completed/no-show -- everything except a still-`planned`
 * future session or a `cancelled` one), grouped first by campus and then by
 * instructor (keyed on the BigQuery employee id when the session has one,
 * since that's the canonical identity money should be owed against;
 * sessions still carrying only a free-text name are grouped by that
 * normalized name instead and flagged `needsIdentityReview`).
 *
 * Cancelled sessions never earn an incentive and were never actually
 * delivered, so they're left out of this tracker entirely rather than shown
 * as a no-op row. No-show sessions are still included (tagged
 * `incentiveProcessed: "na"`) since the instructor was scheduled and the
 * session simply wasn't taken; neither ever counts toward any instructor's
 * totals below -- only Completed/Partially Completed sessions do.
 *
 * `campuses` scopes the result the same way every other recovery query does:
 * `undefined` (superadmin/admin/hod) means every campus, an array (BOA)
 * restricts to just those.
 */
export async function getIncentiveTracker(
  campuses?: string[],
): Promise<IncentiveCampusGroup[]> {
  const filters = [
    inArray(recoverySessionsTable.status, [
      "conducted",
      "partial",
      "no_show",
    ]),
  ];
  if (campuses && campuses.length > 0) {
    filters.push(inArray(recoverySessionsTable.campus, campuses));
  }

  const rows = await db
    .select({
      id: recoverySessionsTable.id,
      campus: recoverySessionsTable.campus,
      subject: recoverySessionsTable.subject,
      scheduledDate: recoverySessionsTable.scheduledDate,
      status: recoverySessionsTable.status,
      instructorName: recoverySessionsTable.instructorName,
      employeeId: recoverySessionsTable.employeeId,
      bigqueryInstructorUserId: recoverySessionsTable.bigqueryInstructorUserId,
      instructorType: recoverySessionsTable.instructorType,
      incentiveApproved: recoverySessionsTable.incentiveApproved,
      incentiveApprovedBy: recoverySessionsTable.incentiveApprovedBy,
      incentiveApprovedAt: recoverySessionsTable.incentiveApprovedAt,
      incentivePaid: recoverySessionsTable.incentivePaid,
      incentivePaidBy: recoverySessionsTable.incentivePaidBy,
      incentivePaidAt: recoverySessionsTable.incentivePaidAt,
    })
    .from(recoverySessionsTable)
    .where(and(...filters))
    .orderBy(desc(recoverySessionsTable.scheduledDate));

  const approverIds = [
    ...new Set(
      rows
        .flatMap((r) => [r.incentiveApprovedBy, r.incentivePaidBy])
        .filter((v): v is string => Boolean(v)),
    ),
  ];
  const userNames = new Map<string, string>();
  if (approverIds.length > 0) {
    const users = await db
      .select({ id: usersTable.id, name: usersTable.name })
      .from(usersTable)
      .where(inArray(usersTable.id, approverIds));
    for (const u of users) userNames.set(u.id, u.name);
  }

  // Batch-fetch every session's assigned topic(s) in one query rather than
  // one query per session.
  const sessionIds = rows.map((r) => r.id);
  const topicsBySession = new Map<string, string[]>();
  if (sessionIds.length > 0) {
    const topicRows = await db
      .select({
        sessionId: sessionTopicsTable.sessionId,
        title: recoveryTopicsTable.topicTitle,
      })
      .from(sessionTopicsTable)
      .innerJoin(
        recoveryTopicsTable,
        eq(recoveryTopicsTable.id, sessionTopicsTable.topicId),
      )
      .where(inArray(sessionTopicsTable.sessionId, sessionIds))
      .orderBy(asc(sessionTopicsTable.orderInSession));
    for (const t of topicRows) {
      const list = topicsBySession.get(t.sessionId) ?? [];
      list.push(t.title);
      topicsBySession.set(t.sessionId, list);
    }
  }

  const campusGroups = new Map<
    string,
    Map<string, IncentiveInstructorSummary>
  >();

  for (const row of rows) {
    if (isExcludedInstitute(row.campus)) continue;
    const campusGroup =
      campusGroups.get(row.campus) ??
      new Map<string, IncentiveInstructorSummary>();
    campusGroups.set(row.campus, campusGroup);

    const key = row.employeeId
      ? `emp:${row.employeeId}`
      : `name:${row.instructorName.trim().toLowerCase()}`;
    const summary = campusGroup.get(key) ?? {
      key,
      employeeId: row.employeeId,
      bigqueryInstructorUserId: row.bigqueryInstructorUserId,
      instructorName: row.instructorName,
      instructorType: row.instructorType,
      needsIdentityReview: !row.employeeId,
      sessionsCompleted: 0,
      sessionsApproved: 0,
      sessionsPaid: 0,
      amountPendingApproval: 0,
      amountOwed: 0,
      amountPaid: 0,
      sessions: [],
    };

    // Backup instructors (confirmed non-campus, e.g. covering for an exited
    // campus instructor) are never paid the recovery incentive -- their
    // sessions still show up here for visibility, but always as "na".
    // Instructors still pending identity review ("unknown") stay eligible
    // until they're actually confirmed as backup.
    const eligible =
      (row.status === "conducted" || row.status === "partial") &&
      row.instructorType !== "backup";
    const amount = eligible ? RECOVERY_INCENTIVE_PER_SESSION : 0;
    const incentiveProcessed: "yes" | "no" | "na" = !eligible
      ? "na"
      : row.incentivePaid
        ? "yes"
        : "no";

    if (eligible) {
      summary.sessionsCompleted += 1;
      if (row.incentiveApproved) {
        summary.sessionsApproved += 1;
        if (row.incentivePaid) {
          summary.sessionsPaid += 1;
          summary.amountPaid += amount;
        } else {
          summary.amountOwed += amount;
        }
      } else {
        summary.amountPendingApproval += amount;
      }
    }

    summary.sessions.push({
      id: row.id,
      campus: row.campus,
      subject: row.subject,
      topics: topicsBySession.get(row.id) ?? [],
      scheduledDate: row.scheduledDate,
      status: row.status as "conducted" | "partial" | "cancelled" | "no_show",
      instructorName: row.instructorName,
      employeeId: row.employeeId,
      bigqueryInstructorUserId: row.bigqueryInstructorUserId,
      instructorType: row.instructorType,
      amount,
      incentiveApproved: row.incentiveApproved,
      incentiveApprovedByName: row.incentiveApprovedBy
        ? (userNames.get(row.incentiveApprovedBy) ?? null)
        : null,
      incentiveApprovedAt: row.incentiveApprovedAt?.toISOString() ?? null,
      incentivePaid: row.incentivePaid,
      incentivePaidByName: row.incentivePaidBy
        ? (userNames.get(row.incentivePaidBy) ?? null)
        : null,
      incentivePaidAt: row.incentivePaidAt?.toISOString() ?? null,
      incentiveProcessed,
    });

    campusGroup.set(key, summary);
  }

  return [...campusGroups.entries()]
    .map(([campus, instructorMap]) => {
      const instructors = [...instructorMap.values()].sort((a, b) =>
        a.instructorName.localeCompare(b.instructorName),
      );
      const totals = instructors.reduce(
        (acc, i) => ({
          sessionsCompleted: acc.sessionsCompleted + i.sessionsCompleted,
          amountPendingApproval:
            acc.amountPendingApproval + i.amountPendingApproval,
          amountOwed: acc.amountOwed + i.amountOwed,
          amountPaid: acc.amountPaid + i.amountPaid,
        }),
        {
          sessionsCompleted: 0,
          amountPendingApproval: 0,
          amountOwed: 0,
          amountPaid: 0,
        },
      );
      return { campus, instructors, totals };
    })
    .sort((a, b) => a.campus.localeCompare(b.campus));
}

/**
 * Admin-only correction: rewrites one session's stored instructor identity
 * (e.g. to fix a historical free-text name that never got matched to the
 * BigQuery roster, or to correct an outright mistake). Used both by the
 * Incentive Tracker's "Fix instructor" action and, indirectly, informs the
 * one-time backfill script's approach for bulk historical corrections.
 */
export async function setRecoverySessionInstructorIdentity(
  sessionId: string,
  identity: {
    instructorName: string;
    employeeId: string | null;
    bigqueryInstructorUserId: string | null;
    instructorType: "campus" | "backup" | "unknown";
  },
): Promise<RecoverySession | null> {
  const now = new Date();
  const [updated] = await db
    .update(recoverySessionsTable)
    .set({
      instructorName: identity.instructorName,
      employeeId: identity.employeeId,
      bigqueryInstructorUserId: identity.bigqueryInstructorUserId,
      instructorType: identity.instructorType,
      instructorTypeReviewedAt: now,
      updatedAt: now,
    })
    .where(eq(recoverySessionsTable.id, sessionId))
    .returning();
  return updated ?? null;
}

/**
 * The BOA (or admin/superadmin) confirmation step: "yes, this session was
 * actually delivered, pay the instructor for it." Only a Completed/Partially
 * Completed session is eligible. Revoking approval also clears `paid` --
 * paid can never be true while approved is false.
 */
export async function setRecoverySessionIncentiveApproval(
  sessionId: string,
  approved: boolean,
  approvedBy: string,
): Promise<
  | { ok: true; session: RecoverySession }
  | { ok: false; error: string; status: number }
> {
  const [existing] = await db
    .select()
    .from(recoverySessionsTable)
    .where(eq(recoverySessionsTable.id, sessionId))
    .limit(1);
  if (!existing) {
    return { ok: false, error: "Recovery session not found", status: 404 };
  }
  if (existing.status !== "conducted" && existing.status !== "partial") {
    return {
      ok: false,
      error:
        "Only a Completed or Partially Completed session can have its incentive approved",
      status: 409,
    };
  }

  const now = new Date();
  const [updated] = await db
    .update(recoverySessionsTable)
    .set({
      incentiveApproved: approved,
      incentiveApprovedBy: approved ? approvedBy : null,
      incentiveApprovedAt: approved ? now : null,
      ...(approved
        ? {}
        : { incentivePaid: false, incentivePaidBy: null, incentivePaidAt: null }),
      updatedAt: now,
    })
    .where(eq(recoverySessionsTable.id, sessionId))
    .returning();
  return { ok: true, session: updated! };
}

/**
 * Admin/superadmin-only: records that an already-approved session's
 * incentive has actually been paid out. Cannot be set on a session whose
 * incentive was never approved.
 */
export async function setRecoverySessionIncentivePaid(
  sessionId: string,
  paid: boolean,
  paidBy: string,
): Promise<
  | { ok: true; session: RecoverySession }
  | { ok: false; error: string; status: number }
> {
  const [existing] = await db
    .select()
    .from(recoverySessionsTable)
    .where(eq(recoverySessionsTable.id, sessionId))
    .limit(1);
  if (!existing) {
    return { ok: false, error: "Recovery session not found", status: 404 };
  }
  if (paid && !existing.incentiveApproved) {
    return {
      ok: false,
      error: "Approve this session's incentive before marking it paid",
      status: 409,
    };
  }

  const now = new Date();
  const [updated] = await db
    .update(recoverySessionsTable)
    .set({
      incentivePaid: paid,
      incentivePaidBy: paid ? paidBy : null,
      incentivePaidAt: paid ? now : null,
      updatedAt: now,
    })
    .where(eq(recoverySessionsTable.id, sessionId))
    .returning();
  return { ok: true, session: updated! };
}

/*
export type SessionTrackerStatus =
  | "not_taught"
  | "ok"
  | "needs_recovery"
  | "recovery_scheduled"
  | "recovered";

export interface SessionTrackerAttendance {
  presentCount: number;
  totalCount: number;
}

export interface SessionTrackerRow {
  sequenceNo: number;
  weekNo: number | null;
  topicTitle: string;
  unitId: string | null;
  attendancePct: number | null;
  presentCount: number;
  totalCount: number;
  status: SessionTrackerStatus;
  recoverySession: {
    date: string;
    instructorName: string;
    instructorType: "campus" | "backup" | "unknown";
    wasCovered: boolean | null;
  } | null;
}

/**
 * Combines the ordered Postgres recovery curriculum with already-aggregated
 * BigQuery attendance. Recovery delivery fields come only from recovery
 * sessions; regular-class instructors are deliberately not substituted.
 * /
export async function getRecoverySessionTracker(
  campus: string,
  subject: string,
  attendanceByTitle: ReadonlyMap<string, SessionTrackerAttendance>,
  section?: string,
): Promise<SessionTrackerRow[]> {
  const [topics, progressRows, sessionRows] = await Promise.all([
    db
      .select({
        id: recoveryTopicsTable.id,
        sequenceNo: recoveryTopicsTable.sequenceNo,
        weekNo: recoveryTopicsTable.weekNo,
        topicTitle: recoveryTopicsTable.topicTitle,
        unitId: recoveryTopicsTable.unitId,
        bigquerySessionTitle: recoveryTopicsTable.bigquerySessionTitle,
      })
      .from(recoveryTopicsTable)
      .where(
        and(
          eq(recoveryTopicsTable.campus, campus),
          eq(recoveryTopicsTable.subject, subject),
          eq(recoveryTopicsTable.isActive, true),
        ),
      )
      .orderBy(asc(recoveryTopicsTable.sequenceNo)),
    db
      .select({
        topicId: recoveryProgressTable.topicId,
        section: recoveryProgressTable.section,
        status: recoveryProgressTable.status,
      })
      .from(recoveryProgressTable)
      .where(
        and(
          eq(recoveryProgressTable.campus, campus),
          eq(recoveryProgressTable.subject, subject),
        ),
      ),
    db
      .select({
        topicId: sessionTopicsTable.topicId,
        wasCovered: sessionTopicsTable.wasCovered,
        section: recoverySessionsTable.section,
        date: recoverySessionsTable.scheduledDate,
        instructorName: recoverySessionsTable.instructorName,
        instructorType: recoverySessionsTable.instructorType,
      })
      .from(sessionTopicsTable)
      .innerJoin(
        recoverySessionsTable,
        eq(recoverySessionsTable.id, sessionTopicsTable.sessionId),
      )
      .where(
        and(
          eq(recoverySessionsTable.campus, campus),
          eq(recoverySessionsTable.subject, subject),
        ),
      )
      .orderBy(desc(recoverySessionsTable.scheduledDate)),
  ]);

  const progressPriority = { pending: 1, scheduled: 2, completed: 3 } as const;
  const progressByTopic = new Map<
    string,
    (typeof progressRows)[number]["status"]
  >();
  for (const row of progressRows) {
    if (section && row.section !== null && row.section !== section) continue;
    const current = progressByTopic.get(row.topicId);
    if (!current || progressPriority[row.status] > progressPriority[current]) {
      progressByTopic.set(row.topicId, row.status);
    }
  }

  const recoverySessionByTopic = new Map<
    string,
    SessionTrackerRow["recoverySession"]
  >();
  for (const row of sessionRows) {
    if (section && row.section !== null && row.section !== section) continue;
    if (recoverySessionByTopic.has(row.topicId)) continue;
    recoverySessionByTopic.set(row.topicId, {
      date: row.date,
      instructorName: row.instructorName,
      instructorType: row.instructorType,
      wasCovered: row.wasCovered,
    });
  }

  return topics.map((topic) => {
    const attendance = topic.bigquerySessionTitle
      ? attendanceByTitle.get(topic.bigquerySessionTitle)
      : undefined;
    const presentCount = attendance?.presentCount ?? 0;
    const totalCount = attendance?.totalCount ?? 0;
    const attendancePct =
      totalCount > 0
        ? Math.round((presentCount / totalCount) * 1000) / 10
        : null;
    const progress = progressByTopic.get(topic.id);

    let status: SessionTrackerStatus;
    if (!delivered) status = "not_taught";
    
    else if (progress === "completed") status = "recovered";
    else if (progress === "scheduled") status = "recovery_scheduled";
    else status = "needs_recovery";

    return {
      sequenceNo: topic.sequenceNo,
      weekNo: topic.weekNo,
      topicTitle: topic.topicTitle,
      unitId: topic.unitId,
      attendancePct,
      presentCount,
      totalCount,
      status,
      recoverySession: recoverySessionByTopic.get(topic.id) ?? null,
    };
  });
}
*/

export async function getCampusList(): Promise<string[]> {
  const rows = await bqQuery<{ institute_name: string }>(
    `SELECT DISTINCT institute_name FROM ${attendanceSource()} WHERE is_current_semester = 1 AND ${excludeInstituteSql()} ORDER BY institute_name`,
  );
  return rows
    .map((r) => r.institute_name)
    .filter((name) => Boolean(name) && !isExcludedInstitute(name));
}

export interface Institution {
  instituteId: string | null;
  instituteName: string;
}

// Distinct institutions from live BigQuery attendance data, keyed by name
// (the scope filter matches on institute_name). institute_id is returned
// alongside for display / uniqueness. One row per institute_name; if a name
// maps to multiple ids we keep the first id seen.
export async function getInstitutions(): Promise<Institution[]> {
  const rows = await bqQuery<{
    institute_id: string | null;
    institute_name: string;
  }>(
    `SELECT
       ANY_VALUE(institute_id) AS institute_id,
       institute_name
     FROM ${attendanceSource()}
     WHERE is_current_semester = 1 AND institute_name IS NOT NULL
       AND ${excludeInstituteSql()}
     GROUP BY institute_name
     ORDER BY institute_name`,
  );
  return rows
    .filter((r) => Boolean(r.institute_name) && !isExcludedInstitute(r.institute_name))
    .map((r) => ({
      instituteId: r.institute_id ?? null,
      instituteName: r.institute_name,
    }));
}

// Distinct subject titles from live BigQuery attendance data.
export async function getSubjectList(): Promise<string[]> {
  const rows = await bqQuery<{ subject_title: string }>(
    `SELECT DISTINCT subject_title
     FROM ${attendanceSource()}
     WHERE is_current_semester = 1 AND subject_title IS NOT NULL
       AND ${excludeInstituteSql()}
     ORDER BY subject_title`,
  );
  return rows.map((r) => r.subject_title).filter(Boolean);
}

/** One student's quiz summary rows for the SPI scorecard (one row per course × quiz type). */
export async function getStudentQuizCourseRows(studentId: string): Promise<StudentQuizCourseRow[]> {
  if (!validateStudentId.test(studentId)) return [];
  return [...(await getQuizCourseRows({ studentId })).values()].flat();
}

/** Quiz summary rows of one student or every student (the report sync), by student key. */
export async function getQuizCourseRows(who: ReportStudents): Promise<Map<string, StudentQuizCourseRow[]>> {
  const params: Record<string, unknown> = {};
  // The unit type comes back as text: BigQuery returns every value (BOOL too) as a string,
  // so a BOOL "false" would read as truthy and file classroom quizzes under module.
  const rows = await bqQuery<RawQuizCourseRow & { student_key: string }>(
    `SELECT
      ${studentKeySql("user_id")} AS student_key,
      NULLIF(TRIM(CAST(semester_course_title AS STRING)), '') AS semester_course_title,
      NULLIF(TRIM(CAST(course_title AS STRING)), '') AS course_title,
      UPPER(TRIM(IFNULL(derived_unit_type, ''))) AS unit_type,
      IFNULL(SAFE_CAST(total_scheduled_quizes AS INT64), 0) AS conducted,
      ${quizAttemptedSql()} AS attempted,
      SAFE_CAST(avg_best_attempt_percentage_score AS FLOAT64) AS avg_attempted
    FROM ${quizSource()}
    WHERE ${reportStudentMatch("user_id", who, params)}`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  const byStudent = groupByStudent(rows, (row) => row.student_key);
  return new Map([...byStudent].map(([key, list]) => [key, list.map(toStudentQuizCourseRow)]));
}

/** The student's current batch and semester (current-semester attendance rows); nulls when none. */
export async function getStudentPlacement(studentId: string): Promise<{ batch: string | null; semester: string | null }> {
  if (!validateStudentId.test(studentId)) return { batch: null, semester: null };
  const [row] = await bqQuery<{ batch: string | null; semester: string | null }>(
    `SELECT ANY_VALUE(TRIM(batch_name)) AS batch, ANY_VALUE(TRIM(semester_title)) AS semester
    FROM ${RAW_ATTENDANCE_TABLE}
    WHERE ${studentIdMatch("student_user_id")} AND is_current_semester = 1`,
    { studentId: normalizeStudentId(studentId) },
  );
  return { batch: row?.batch ?? null, semester: row?.semester ?? null };
}

export const SKILL_ASSESSMENT_TABLE =
  "`kossip-helpers.niat_post_onboarding_engagement_ai_analytics_workspace.y_niat_students_topin_assessment_attempt_and_score_details_spi_dashboard`";

/** One Skill Assessment of a student as the assessment data names it (course not yet linked to the report). */
export interface StudentSkillAssessment {
  college: string;
  batch: string;
  /** derived_semester_title of the assessment; with college, batch and course it finds the report course. */
  semester: string;
  saCourse: string;
  /** Round tag (assessment_type_raw, e.g. SEM_1_SKILL_1_MAIN); the assessment id when the tag is blank. */
  round: string;
  held: boolean;
  attempted: boolean;
  scorePct: number | null;
}

/**
 * A student's Skill Assessments (skillAssessmentType.ts: type "Skill Assessment", not MOCK). One row per assessment, with
 * its round tag: the report takes the best attempt of each round (groupSkillAssessments in spiScorecardRules.ts).
 * Held = attempted and evaluated, or its window has closed; a missed one counts as 0. An attempt still
 * waiting for evaluation is left out until it has a score.
 */
export async function getStudentSkillAssessments(studentId: string): Promise<StudentSkillAssessment[]> {
  if (!validateStudentId.test(studentId)) return [];
  return [...(await getSkillAssessmentRows({ studentId })).values()].flat();
}

/**
 * Skill Assessments of one student or every student (the report sync), by student key.
 * kind "final": the Final Skill Assessment rows instead (same table, same columns, finalAssessmentSql).
 */
export async function getSkillAssessmentRows(
  who: ReportStudents,
  kind: "skill" | "final" = "skill",
): Promise<Map<string, StudentSkillAssessment[]>> {
  const params: Record<string, unknown> = {};
  const rows = await bqQuery<{
    student_key: string;
    college: string | null;
    batch: string | null;
    semester: string | null;
    sa_course: string | null;
    sa_round: string | null;
    attempted: string | null;
    held: string | null;
    score_pct: string | null;
  }>(
    `SELECT
      ${studentKeySql("student_user_id")} AS student_key,
      TRIM(institute_name) AS college,
      TRIM(batch_name) AS batch,
      TRIM(derived_semester_title) AS semester,
      TRIM(semester_course_name) AS sa_course,
      COALESCE(NULLIF(TRIM(assessment_type_raw), ''), CAST(assessment_id AS STRING)) AS sa_round,
      CAST(UPPER(TRIM(IFNULL(attempt_status, ''))) = 'ATTEMPTED' AS STRING) AS attempted,
      CAST(
        (UPPER(TRIM(IFNULL(attempt_status, ''))) = 'ATTEMPTED' AND UPPER(TRIM(IFNULL(evaluation_status, ''))) = 'EVALUATED')
        OR (UPPER(TRIM(IFNULL(attempt_status, ''))) != 'ATTEMPTED' AND IFNULL(assessment_close_at <= CURRENT_DATETIME('Asia/Kolkata'), TRUE))
      AS STRING) AS held,
      IF(UPPER(TRIM(IFNULL(evaluation_status, ''))) = 'EVALUATED', score_percentage, NULL) AS score_pct
    FROM ${SKILL_ASSESSMENT_TABLE}
    WHERE ${reportStudentMatch("student_user_id", who, params)}
      AND ${kind === "final" ? finalAssessmentSql() : skillAssessmentSql()}
      AND semester_course_name IS NOT NULL`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  // BigQuery's REST API returns BOOL as the string "true" / "false".
  const byStudent = groupByStudent(rows, (row) => row.student_key);
  return new Map(
    [...byStudent].map(([key, list]) => [
      key,
      list.map((r) => ({
        college: r.college ?? "",
        batch: r.batch ?? "",
        semester: r.semester ?? "",
        saCourse: r.sa_course ?? "",
        round: r.sa_round ?? "",
        held: r.held === "true",
        attempted: r.attempted === "true",
        scorePct: r.score_pct == null ? null : Number(r.score_pct),
      })),
    ]),
  );
}

export interface QuizItem {
  subjectTitle: string;
  title: string;
  score: number;
  maxScore: number;
  percentage: number;
  status: string;
  date: string | null;
}

export interface QuizSummary {
  attempted: number;
  total: number;
  avgPct: number;
}

export interface StudentQuizzes {
  classroomQuizzes: QuizItem[];
  moduleQuizzes: QuizItem[];
  classroomSummary: QuizSummary;
  moduleSummary: QuizSummary;
}

// Quiz summary table (z_niat_students_classroom_and_module_quiz_details): one row per student × course × quiz type.
// Scores use the shared quiz rule (quizScoreSql.ts): best-attempt average × quizzes attempted (capped at held) ÷ held.
export async function getStudentQuizzes(
  studentId: string,
): Promise<StudentQuizzes> {
  if (!validateStudentId.test(studentId)) {
    return {
      classroomQuizzes: [],
      moduleQuizzes: [],
      classroomSummary: { attempted: 0, total: 0, avgPct: 0 },
      moduleSummary: { attempted: 0, total: 0, avgPct: 0 },
    };
  }

  const rows = await bqQuery<{
    semester_course_title: string | null;
    course_title: string | null;
    derived_unit_type: string | null;
    held: string | null;
    attempted: string | null;
    avg_best_attempt_percentage_score: string | null;
  }>(
    `SELECT
      semester_course_title,
      course_title,
      derived_unit_type,
      ${quizHeldSql()} AS held,
      ${quizAttemptedSql()} AS attempted,
      avg_best_attempt_percentage_score
    FROM ${quizSource()}
    WHERE ${studentIdMatch("user_id")}
    ORDER BY semester_course_title, course_title`,
    { studentId: normalizeStudentId(studentId) },
  );

  const classroom: { item: QuizItem; best: number | null }[] = [];
  const module: { item: QuizItem; best: number | null }[] = [];

  for (const r of rows) {
    const held = Number(r.held ?? 0);
    const attempted = Number(r.attempted ?? 0);
    const best =
      r.avg_best_attempt_percentage_score == null ? null : Number(r.avg_best_attempt_percentage_score);
    const item: QuizItem = {
      subjectTitle: r.semester_course_title ?? "",
      title: r.course_title ?? "",
      score: attempted,
      maxScore: held,
      // The course score by the same rule (attempt-weighted, missed quizzes = 0).
      percentage: quizScore([{ held, attempted, best }]).scorePct ?? 0,
      status: attempted > 0 ? "Attempted" : "Pending",
      date: null,
    };
    // Classroom and Module Quizzes only; other unit types (COURSE_QUIZ) are in no SPI part.
    const kind = quizKind(r.derived_unit_type);
    if (kind) (kind === "module" ? module : classroom).push({ item, best });
  }

  const calcSummary = (list: { item: QuizItem; best: number | null }[]): QuizSummary => {
    const s = quizScore(list.map(({ item, best }) => ({ held: item.maxScore, attempted: item.score, best })));
    return { attempted: s.attempted, total: s.held, avgPct: s.scorePct ?? 0 };
  };

  return {
    classroomQuizzes: classroom.map((x) => x.item),
    moduleQuizzes: module.map((x) => x.item),
    classroomSummary: calcSummary(classroom),
    moduleSummary: calcSummary(module),
  };
}

export type AttendanceGrain =
  | "university"
  | "university_subject"
  | "university_section"
  | "university_student";

export interface AttendanceGroupRow {
  university: string;
  subject: string | null;
  section: string | null;
  studentId: string | null;
  studentName: string | null;
  overallPct: number;
  grainPct: number;
  present: number;
  scheduled: number;
  sessions: number;
  students: number;
  absences: number;
  eligible: number;
  recoveryEligible: number;
  atRisk: number;
  ineligible: number;
}

/**
 * One closed scope. A date range does not also keep the current semester,
 * so a single day cannot include sessions from other days.
 */
export async function getAttendanceGroupStats(
  scope: SessionScope,
  opts: {
    grain: AttendanceGrain;
    campus?: string;
    semester?: string;
    dateFrom?: string;
    dateTo?: string;
  },
): Promise<AttendanceGroupRow[]> {
  const params: Record<string, unknown> = {};
  const clauses = [excludeInstituteSql()];
  if (opts.dateFrom && opts.dateTo) {
    params["dateFrom"] = opts.dateFrom;
    params["dateTo"] = opts.dateTo;
    clauses.push(
      "DATE(date) >= DATE(@dateFrom) AND DATE(date) <= DATE(@dateTo)",
    );
  }
  if (opts.semester) {
    params["semester"] = opts.semester;
    clauses.push("semester_title = @semester");
  } else {
    clauses.push("is_current_semester = 1");
  }
  if (scope.campuses && scope.campuses.length > 0) {
    params["campuses"] = scope.campuses;
    clauses.push("institute_name IN UNNEST(@campuses)");
  }
  if (scope.subjects && scope.subjects.length > 0) {
    params["subjects"] = scope.subjects;
    clauses.push("subject_title IN UNNEST(@subjects)");
  }
  if (opts.campus) {
    params["filterCampus"] = opts.campus;
    clauses.push("institute_name = @filterCampus");
  }
  const where = clauses.join(" AND ");
  const grain =
    opts.grain === "university_subject"
      ? {
          keys: "university, subject",
          rollKeys: "university, subject, student_id",
          select: "university, subject, CAST(NULL AS STRING) AS section, CAST(NULL AS STRING) AS student_id, CAST(NULL AS STRING) AS student_name",
          sessionKeys: "university, subject",
        }
      : opts.grain === "university_section"
        ? {
            keys: "university, section",
            rollKeys: "university, section, student_id",
            select: "university, CAST(NULL AS STRING) AS subject, section, CAST(NULL AS STRING) AS student_id, CAST(NULL AS STRING) AS student_name",
            sessionKeys: "university, section",
          }
        : opts.grain === "university_student"
          ? {
              keys: "university, student_id",
              rollKeys: "university, student_id",
              select: "university, CAST(NULL AS STRING) AS subject, ANY_VALUE(section) AS section, student_id, ANY_VALUE(student_name) AS student_name",
              sessionKeys: "university, student_id",
            }
          : {
              keys: "university",
              rollKeys: "university, student_id",
              select: "university, CAST(NULL AS STRING) AS subject, CAST(NULL AS STRING) AS section, CAST(NULL AS STRING) AS student_id, CAST(NULL AS STRING) AS student_name",
              sessionKeys: "university",
            };

  const rows = await bqQuery<{
    university: string;
    subject: string | null;
    section: string | null;
    student_id: string | null;
    student_name: string | null;
    overall_pct: string;
    grain_pct: string;
    present_n: string;
    scheduled_n: string;
    sessions_n: string;
    students_n: string;
    eligible_n: string;
    recovery_n: string;
    at_risk_n: string;
    ineligible_n: string;
  }>(
    `WITH base AS (
      SELECT
        TRIM(institute_name) AS university,
        NULLIF(TRIM(subject_title), '') AS subject,
        COALESCE(NULLIF(TRIM(batch_section_name), ''), 'Unknown') AS section,
        student_user_id AS student_id,
        student_name,
        IF(${SCHEDULED_SQL}, ${SESSION_IDENTITY_SQL}, NULL) AS session_key,
        ${SCHEDULED_SQL} AS is_scheduled,
        ${ATTENDED_SQL} AS is_present
      FROM ${attendanceSource()}
      WHERE ${where}
        AND institute_name IS NOT NULL
        AND TRIM(institute_name) != ''
    ),
    per_student AS (
      SELECT
        university, subject, section, student_id,
        ANY_VALUE(student_name) AS student_name,
        COUNTIF(is_present) AS present_n,
        COUNTIF(is_scheduled) AS scheduled_n
      FROM base
      GROUP BY university, subject, section, student_id
    ),
    uni AS (
      SELECT university,
        ROUND(SAFE_DIVIDE(SUM(present_n), SUM(scheduled_n)) * 100, 1) AS overall_pct
      FROM per_student
      GROUP BY university
    ),
    student_roll AS (
      SELECT ${grain.rollKeys},
        ANY_VALUE(student_name) AS student_name,
        ${grain.rollKeys.includes("subject") ? "" : "ANY_VALUE(subject) AS subject,"}
        ${grain.rollKeys.includes("section") ? "" : "ANY_VALUE(section) AS section,"}
        SUM(present_n) AS present_n,
        SUM(scheduled_n) AS scheduled_n
      FROM per_student
      GROUP BY ${grain.rollKeys}
    ),
    at_grain AS (
      SELECT ${grain.select},
        SUM(present_n) AS present_n,
        SUM(scheduled_n) AS scheduled_n,
        COUNT(*) AS students_n,
        COUNTIF(SAFE_DIVIDE(present_n, scheduled_n) * 100 >= 80) AS eligible_n,
        COUNTIF(SAFE_DIVIDE(present_n, scheduled_n) * 100 >= 60 AND SAFE_DIVIDE(present_n, scheduled_n) * 100 < 80) AS recovery_n,
        COUNTIF(SAFE_DIVIDE(present_n, scheduled_n) * 100 >= 50 AND SAFE_DIVIDE(present_n, scheduled_n) * 100 < 60) AS at_risk_n,
        COUNTIF(SAFE_DIVIDE(present_n, scheduled_n) * 100 < 50) AS ineligible_n
      FROM student_roll
      GROUP BY ${grain.keys}
    ),
    sessions AS (
      SELECT ${grain.sessionKeys}, COUNT(DISTINCT session_key) AS sessions_n
      FROM base
      GROUP BY ${grain.sessionKeys}
    )
    SELECT
      g.university, g.subject, g.section, g.student_id, g.student_name,
      uni.overall_pct,
      ROUND(SAFE_DIVIDE(g.present_n, g.scheduled_n) * 100, 1) AS grain_pct,
      g.present_n, g.scheduled_n, IFNULL(s.sessions_n, 0) AS sessions_n,
      g.students_n, g.eligible_n, g.recovery_n, g.at_risk_n, g.ineligible_n
    FROM at_grain g
    JOIN uni USING (university)
    LEFT JOIN sessions s USING (${grain.sessionKeys})
    ORDER BY g.university, grain_pct`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );

  return rows
    .filter((row) => !isExcludedInstitute(row.university))
    .map((row) => {
      const present = Number(row.present_n);
      const scheduled = Number(row.scheduled_n);
      return {
        university: row.university,
        subject: row.subject,
        section: row.section,
        studentId: row.student_id,
        studentName: row.student_name,
        overallPct: Number(row.overall_pct) || 0,
        grainPct: Number(row.grain_pct) || 0,
        present,
        scheduled,
        sessions: Number(row.sessions_n) || 0,
        students: Number(row.students_n) || 0,
        absences: Math.max(scheduled - present, 0),
        eligible: Number(row.eligible_n) || 0,
        recoveryEligible: Number(row.recovery_n) || 0,
        atRisk: Number(row.at_risk_n) || 0,
        ineligible: Number(row.ineligible_n) || 0,
      };
    });
}

export interface AttendanceStatsStudentRow {
  university: string;
  batch: string;
  semester: string;
  /** The row's semester has ended (is_current_semester = 0). */
  ended: boolean;
  subject: string | null;
  section: string;
  unit: string;
  studentId: string;
  studentName: string;
  present: number;
  scheduled: number;
}

export interface AttendanceStatsClassRow {
  university: string;
  batch: string;
  semester: string;
  ended: boolean;
  subject: string | null;
  section: string;
  unit: string;
  sessions: number;
}


/** A student's lowest course attendance as their saved report shows it; it sets the attendance tier. */
export interface ReportLowest {
  pct: number | null;
  subject: string | null;
}

type AttendanceStatsDetail = {
  students: AttendanceStatsStudentRow[];
  classes: AttendanceStatsClassRow[];
  /**
   * Semester view only (no date range): each student's lowest course attendance from
   * spi_report_cache, keyed by id without hyphens, so tiers match the student report.
   */
  reportLowest?: Record<string, ReportLowest>;
};

/**
 * Lowest course attendance from every saved report, refreshed every 10 minutes: the live cache, plus the last
 * saved report (spi_report_history) of students whose semester ended, as Directory reads them.
 */
async function getReportLowest(): Promise<Record<string, ReportLowest>> {
  const key = "attendance-report-lowest:v2";
  const cached = cacheGet<Record<string, ReportLowest>>(key);
  if (cached) return cached;
  type Row = { student_id: string; pct: number | null; course: string | null };
  let rows: Row[];
  try {
    rows = (await db.execute(sql`
      SELECT DISTINCT ON (student_id) student_id, pct, course FROM (
        SELECT student_id, built_at,
               (report->'attendance'->>'lowestPct')::float8 AS pct,
               report->'attendance'->>'lowestCourse' AS course
          FROM spi_report_cache
        UNION ALL
        SELECT h.student_id, h.built_at,
               (h.report->'attendance'->>'lowestPct')::float8,
               h.report->'attendance'->>'lowestCourse'
          FROM spi_report_history h
         WHERE NOT EXISTS (SELECT 1 FROM spi_report_cache c WHERE c.student_id = h.student_id) AND ${sql.raw(savedReportTrackedSql("h"))}
      ) r
      ORDER BY student_id, built_at DESC`)).rows as Row[];
  } catch {
    // spi_report_history not created yet (fresh database): the live cache alone.
    rows = (await db.execute(sql`
      SELECT student_id,
             (report->'attendance'->>'lowestPct')::float8 AS pct,
             report->'attendance'->>'lowestCourse' AS course
        FROM spi_report_cache`)).rows as Row[];
  }
  const out: Record<string, ReportLowest> = {};
  for (const row of rows) out[row.student_id] = { pct: row.pct == null ? null : Number(row.pct), subject: row.course };
  cacheSet(key, out, 10 * 60 * 1000);
  return out;
}

const attendanceStatsDetailInFlight = new Map<string, Promise<AttendanceStatsDetail>>();

/**
 * Each student's semester, exactly as the student report picks it (semesterRowsSql): current-semester rows, or
 * for a student with no current rows at all, their last ended semester (ended_sem). So a batch whose semester
 * ended stays on the page, marked Ended, and so does a student who did not move up with their batch.
 */
export function latestSemesterSql(): string {
  return `(
    is_current_semester = 1
    OR (is_current_semester = 0 AND CONCAT(${studentKeySql("student_user_id")}, CHR(9), TRIM(CAST(semester_title AS STRING))) IN (
      SELECT CONCAT(student_key, CHR(9), sem) FROM (${endedSemestersSelect("all", {})})
    ))
  )`;
}

/**
 * The report's roster (reportEligibility.ts): students with a real campus in the core backend master. Students
 * who left (blank institute there) still have attendance rows, but no report, so they are not counted here either.
 */
export const REPORT_ROSTER_SQL = `${studentKeySql("student_user_id")} IN (${reportEligibleKeysSql()})`;

function attendanceStatsWhere(
  scope: SessionScope,
  opts: {
    dateFrom?: string;
    dateTo?: string;
    campuses?: string[];
    /** One ended semester's rows (pastSemesterSql) in place of each batch's latest semester. */
    past?: { where: string; params: Record<string, unknown> };
  },
): { where: string; params: Record<string, unknown> } {
  const params: Record<string, unknown> = {};
  const hasDates = Boolean(opts.dateFrom && opts.dateTo);
  const clauses = [excludeInstituteSql(), REPORT_ROSTER_SQL];
  if (!hasDates && opts.past) {
    clauses.push(opts.past.where);
    Object.assign(params, opts.past.params);
  } else if (!hasDates) clauses.push(latestSemesterSql());
  if (hasDates) {
    params["dateFrom"] = opts.dateFrom;
    params["dateTo"] = opts.dateTo;
    clauses.push("DATE(date) >= DATE(@dateFrom) AND DATE(date) <= DATE(@dateTo)");
  }
  const campuses = opts.campuses?.length ? opts.campuses : scope.campuses;
  if (campuses && campuses.length > 0) {
    params["campuses"] = campuses;
    clauses.push("institute_name IN UNNEST(@campuses)");
  }
  if (scope.subjects && scope.subjects.length > 0) {
    params["subjects"] = scope.subjects;
    clauses.push("subject_title IN UNNEST(@subjects)");
  }
  clauses.push(
    "institute_name IS NOT NULL",
    "TRIM(institute_name) != ''",
    "semester_title IS NOT NULL",
    "TRIM(semester_title) != ''",
  );
  return { where: clauses.join(" AND "), params };
}

const ATTENDANCE_STATS_DIMS = `
  TRIM(institute_name) AS university,
  COALESCE(NULLIF(TRIM(batch_name), ''), 'Unknown') AS batch,
  COALESCE(NULLIF(TRIM(semester_title), ''), 'Unknown') AS semester,
  is_current_semester = 0 AS ended,
  NULLIF(TRIM(subject_title), '') AS subject,
  COALESCE(NULLIF(TRIM(batch_section_name), ''), 'Unknown') AS section`;

async function loadAttendanceStatsDetail(
  where: string,
  params: Record<string, unknown>,
  withUnit: boolean,
  /** The latest-semester view (no date range): a student with current rows drops ended ones. */
  latestView: boolean,
): Promise<AttendanceStatsDetail> {
  // Ended semesters SPI never tracked are left out of each student's latest semester (untrackedReports.ts).
  await loadUntrackedReports();
  const unitSelect = withUnit ? `,\n          ${SESSION_TITLE_SQL} AS unit` : "";
  const unitGroup = withUnit ? ", unit" : "";
  const [studentRows, classRows, removed] = await Promise.all([
    bqQuery<{
      university: string;
      batch: string;
      semester: string;
      ended: boolean | string;
      subject: string | null;
      section: string;
      unit: string | null;
      student_id: string;
      student_name: string | null;
      present_n: string;
      scheduled_n: string;
      last_date: string | null;
    }>(
      `SELECT
          ${ATTENDANCE_STATS_DIMS}${unitSelect},
          student_user_id AS student_id,
          MAX(student_name) AS student_name,
          COUNTIF(${ATTENDED_SQL}) AS present_n,
          COUNTIF(${SCHEDULED_SQL}) AS scheduled_n,
          -- Sorts like latestBySessionDate: sessions up to today first ("1|"), then the newest date.
          CONCAT(
            IF(LOGICAL_OR(DATE(date) <= CURRENT_DATE('Asia/Kolkata')), '1|', '0|'),
            IFNULL(CAST(COALESCE(MAX(IF(DATE(date) <= CURRENT_DATE('Asia/Kolkata'), DATE(date), NULL)), MAX(DATE(date))) AS STRING), '')
          ) AS last_date
        FROM ${attendanceSource()}
        WHERE ${where}
          AND student_user_id IS NOT NULL
        GROUP BY university, batch, semester, ended, subject, section${unitGroup}, student_id`,
      params,
      BQ_LOCATION,
      BQ_HEAVY_QUERY_TIMEOUT_MS,
    ),
    bqQuery<{
      university: string;
      batch: string;
      semester: string;
      ended: boolean | string;
      subject: string | null;
      section: string;
      unit: string | null;
      sessions_n: string;
    }>(
      `SELECT
          ${ATTENDANCE_STATS_DIMS}${unitSelect},
          COUNT(DISTINCT IF(${SCHEDULED_SQL}, ${SESSION_IDENTITY_SQL}, NULL)) AS sessions_n
        FROM ${attendanceSource()}
        WHERE ${where}
        GROUP BY university, batch, semester, ended, subject, section${unitGroup}`,
      params,
      BQ_LOCATION,
      BQ_HEAVY_QUERY_TIMEOUT_MS,
    ),
    getRemovedCourses(),
  ]);
  const removedIn = (college: string) => removedCoursesIn(removed.value, college);

  const raw: (AttendanceStatsStudentRow & { lastDate: string | null })[] = [];
  for (const row of studentRows) {
    if (!row.university || isExcludedInstitute(row.university) || !row.student_id) continue;
    raw.push({
      lastDate: row.last_date ?? null,
      university: row.university,
      batch: row.batch,
      semester: row.semester,
      ended: row.ended === true || row.ended === "true",
      subject: row.subject,
      section: row.section,
      unit: row.unit ?? "",
      studentId: row.student_id,
      studentName: row.student_name ?? "",
      present: Number(row.present_n) || 0,
      scheduled: Number(row.scheduled_n) || 0,
    });
  }
  // Each student in one place (see onePlacePerStudent): one batch per college, current semester over ended.
  // The place is picked on every session (as the report), then the report's removed courses are dropped.
  const students = dropRemovedCourses(onePlacePerStudent(raw, { dropEndedWhenCurrent: latestView }) as AttendanceStatsStudentRow[], removedIn);
  const classes: AttendanceStatsClassRow[] = [];
  for (const row of classRows) {
    if (!row.university || isExcludedInstitute(row.university)) continue;
    classes.push({
      university: row.university,
      batch: row.batch,
      semester: row.semester,
      ended: row.ended === true || row.ended === "true",
      subject: row.subject,
      section: row.section,
      unit: row.unit ?? "",
      sessions: Number(row.sessions_n) || 0,
    });
  }
  return { students, classes: dropRemovedCourses(classes, removedIn) };
}

/** Current-semester attendance for every campus, shared by all users and refreshed in the background. */
const attendanceStatsSnapshot = createSnapshot("attendance-stats-detail", () => {
  const { where, params } = attendanceStatsWhere({}, {});
  return loadAttendanceStatsDetail(where, params, false, true);
});

/** Changes whenever the shared attendance snapshot refreshes; part of route cache keys. */
export function attendanceStatsVersion(): number {
  return attendanceStatsSnapshot.version();
}

/**
 * Narrows the all-campus snapshot to a user's campuses and subjects. Rows are
 * grouped by campus and subject, so dropping rows gives the same numbers a
 * scoped query would.
 */
function scopeAttendanceDetail(detail: AttendanceStatsDetail, scope: SessionScope): AttendanceStatsDetail {
  const campuses = scope.campuses?.length ? new Set(scope.campuses.map((name) => name.trim())) : null;
  const subjects = scope.subjects?.length ? new Set(scope.subjects.map((name) => name.trim())) : null;
  if (!campuses && !subjects) return detail;
  const keep = (row: { university: string; subject: string | null }) =>
    (!campuses || campuses.has(row.university)) && (!subjects || subjects.has((row.subject ?? "").trim()));
  // A subject-scoped user sees tiers from their own subjects only, not the whole report.
  return {
    students: detail.students.filter(keep),
    classes: detail.classes.filter(keep),
    reportLowest: subjects ? undefined : detail.reportLowest,
  };
}

/**
 * Attendance at student × subject × section, each batch in its latest semester (current, or the last ended
 * one for a batch between semesters; SPI started this semester, so earlier ones are not shown).
 * Unit rows stay on the unit endpoint.
 */
export async function getAttendanceStatsDetail(
  scope: SessionScope,
  opts: { dateFrom?: string; dateTo?: string; term?: string } = {},
): Promise<AttendanceStatsDetail> {
  // An ended semester picked in the Semester filter (no date range): its rows, shared by all users for 30 minutes.
  if (opts.term && !opts.dateFrom && !opts.dateTo) {
    return scopeAttendanceDetail(await pastAttendanceDetail(opts.term), scope);
  }
  // The default view (no date range) reads the shared snapshot; date ranges still query BigQuery.
  if (!opts.dateFrom && !opts.dateTo) {
    const [snapshot, reportLowest] = await Promise.all([
      attendanceStatsSnapshot.get(),
      getReportLowest().catch(() => undefined),
    ]);
    return scopeAttendanceDetail({ ...snapshot, reportLowest }, scope);
  }
  const { where, params } = attendanceStatsWhere(scope, opts);
  const detailKey = `attendance-stats-detail:v6:${JSON.stringify({ scope, dateFrom: opts.dateFrom ?? "", dateTo: opts.dateTo ?? "" })}`;
  const cached = cacheGet<AttendanceStatsDetail>(detailKey);
  if (cached) return cached;
  const existing = attendanceStatsDetailInFlight.get(detailKey);
  if (existing) return existing;

  const pending = loadAttendanceStatsDetail(where, params, false, false).then((payload) => {
    cacheSet(detailKey, payload, 15 * 60 * 1000);
    return payload;
  });
  attendanceStatsDetailInFlight.set(detailKey, pending);
  try {
    return await pending;
  } finally {
    attendanceStatsDetailInFlight.delete(detailKey);
  }
}

/**
 * Attendance rows of one ended semester (the Semester filter): that semester's sessions of the students whose saved
 * report of it ended, at the report's college. Empty when nobody has such a report.
 */
async function pastAttendanceDetail(term: string, withUnit = false, campuses?: string[]): Promise<AttendanceStatsDetail> {
  const places = await pastPlacesSnapshot.get();
  const past = pastSemesterSql(places, { semester: term });
  if (!past) return { students: [], classes: [] };
  const { where, params } = attendanceStatsWhere({}, { past, campuses });
  const key = `attendance-stats-past:v1:${pastPlacesSnapshot.version()}:${term}:${withUnit ? 1 : 0}:${(campuses ?? []).join("||")}`;
  const cached = cacheGet<AttendanceStatsDetail>(key);
  if (cached) return cached;
  const existing = attendanceStatsDetailInFlight.get(key);
  if (existing) return existing;
  const pending = loadAttendanceStatsDetail(where, params, withUnit, false).then((payload) => {
    cacheSet(key, payload, 30 * 60 * 1000);
    return payload;
  });
  attendanceStatsDetailInFlight.set(key, pending);
  try {
    return await pending;
  } finally {
    attendanceStatsDetailInFlight.delete(key);
  }
}

/** Unit rows for the campuses the user picked. Not used by the default page load. */
export async function getAttendanceStatsUnits(
  scope: SessionScope,
  opts: { dateFrom?: string; dateTo?: string; campuses: string[]; term?: string },
): Promise<AttendanceStatsDetail> {
  const campuses = [...new Set(opts.campuses.map((name) => name.trim()).filter(Boolean))];
  if (opts.term && !opts.dateFrom && !opts.dateTo) {
    return scopeAttendanceDetail(await pastAttendanceDetail(opts.term, true, campuses), scope);
  }
  const { where, params } = attendanceStatsWhere(scope, { ...opts, campuses });
  const detailKey = `attendance-stats-units:v3:${JSON.stringify({
    scope,
    campuses,
    dateFrom: opts.dateFrom ?? "",
    dateTo: opts.dateTo ?? "",
  })}`;
  const cached = cacheGet<AttendanceStatsDetail>(detailKey);
  if (cached) return cached;
  const existing = attendanceStatsDetailInFlight.get(detailKey);
  if (existing) return existing;

  const pending = loadAttendanceStatsDetail(where, params, true, !opts.dateFrom && !opts.dateTo).then((payload) => {
    cacheSet(detailKey, payload, 15 * 60 * 1000);
    return payload;
  });
  attendanceStatsDetailInFlight.set(detailKey, pending);
  try {
    return await pending;
  } finally {
    attendanceStatsDetailInFlight.delete(detailKey);
  }
}


export interface AttendanceTrendPoint {
  week: string;
  present: number;
  scheduled: number;
}

/** Weekly present ÷ scheduled for the Overview trend. Same window rules as attendance-stats/detail. */
export async function getAttendanceTrend(
  scope: SessionScope,
  opts: {
    dateFrom?: string;
    dateTo?: string;
    campuses?: string[];
    semesters?: string[];
    sections?: string[];
    subjects?: string[];
  } = {},
): Promise<AttendanceTrendPoint[]> {
  const { where, params } = attendanceStatsWhere(scope, opts);
  let extra = "";
  if (opts.semesters?.length) {
    params["trendSemesters"] = opts.semesters;
    extra += " AND COALESCE(NULLIF(TRIM(semester_title), ''), 'Unknown') IN UNNEST(@trendSemesters)";
  }
  if (opts.sections?.length) {
    params["trendSections"] = opts.sections;
    extra += " AND CONCAT(TRIM(institute_name), CHR(9), COALESCE(NULLIF(TRIM(batch_section_name), ''), 'Unknown')) IN UNNEST(@trendSections)";
  }
  if (opts.subjects?.length) {
    params["trendSubjects"] = opts.subjects;
    extra += " AND TRIM(subject_title) IN UNNEST(@trendSubjects)";
  }
  const rows = await bqQuery<{ week: string; present_n: string; scheduled_n: string }>(
    `SELECT
        FORMAT_DATE('%Y-%m-%d', DATE_TRUNC(DATE(date), WEEK(MONDAY))) AS week,
        COUNTIF(${ATTENDED_SQL}) AS present_n,
        COUNTIF(${SCHEDULED_SQL}) AS scheduled_n
      FROM ${attendanceSource()}
      WHERE ${where}${extra}
        AND student_user_id IS NOT NULL
        AND date IS NOT NULL
        AND DATE(date) <= CURRENT_DATE('Asia/Kolkata')
      GROUP BY week
      ORDER BY week`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  return rows
    .map((row) => ({
      week: String(row.week ?? ""),
      present: Number(row.present_n) || 0,
      scheduled: Number(row.scheduled_n) || 0,
    }))
    .filter((row) => row.week && row.scheduled > 0);
}


export interface SubjectOption {
  campus: string;
  semester: string;
  subject: string;
}

/** Current-semester subjects per campus and semester, scoped to the user (a Capability Manager gets only theirs). */
export async function getSubjectOptions(scope: SessionScope): Promise<SubjectOption[]> {
  const params: Record<string, unknown> = {};
  const where = scopeClause(scope, params);
  const rows = await bqQuery<{ campus: string; semester: string; subject: string }>(
    `SELECT DISTINCT
        TRIM(institute_name) AS campus,
        COALESCE(NULLIF(TRIM(semester_title), ''), 'Unknown') AS semester,
        TRIM(subject_title) AS subject
      FROM ${attendanceSource()}
      WHERE ${where}
        AND TRIM(IFNULL(institute_name, '')) != ''
        AND TRIM(IFNULL(subject_title, '')) != ''
        AND UPPER(TRIM(subject_title)) != 'NULL'`,
    params,
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  return rows
    .filter((row) => row.campus && !isExcludedInstitute(row.campus))
    .map((row) => ({ campus: row.campus, semester: row.semester, subject: row.subject }));
}


/* ------------------------------------------------------------------ */
/*  Assessments summary (GET /api/dashboard/assessments/summary)       */
/* ------------------------------------------------------------------ */

const WORKSPACE = "kossip-helpers.niat_post_onboarding_engagement_ai_analytics_workspace";
const SUMMARY_TABLES = {
  get attendance() {
    return attendanceSource();
  },
  get quiz() {
    return quizSource();
  },
  semesterDetails: `\`${WORKSPACE}.niat_institute_batch_section_semester_details\``,
  sessionResources: `\`${WORKSPACE}.niat_scheduled_session_wise_resource_details\``,
  resourceTypes: `\`${WORKSPACE}.niat_session_wise_resource_details\``,
};

export type SummaryType = "cq" | "mq" | "all" | "skill";
export type { SummaryGroupBy };

const SUMMARY_TYPES: Record<SummaryType, string[]> = {
  cq: ["CLASSROOM_QUIZ"],
  mq: ["MODULE_QUIZ"],
  all: ["CLASSROOM_QUIZ", "MODULE_QUIZ"],
  skill: ["SKILL_ASSESSMENT"],
};

export interface SummaryMetrics {
  scheduled: number;
  conducted: number;
  students: number;
  /** Distinct campuses in the row (Subject-wise: campuses teaching the subject). */
  campuses: number;
  expectedAttempts: number;
  attempted: number;
  notAttempted: number;
  scoreSum: number;
  completionPct: number | null;
  avgScoreAttempted: number | null;
  overallScore: number | null;
  conductedPct: number | null;
}

export interface SummarySemester extends SummaryMetrics {
  id: string;
  campus: string;
  batch: string;
  title: string;
  semester: string;
  startDate: string | null;
  endDate: string | null;
  termWise: boolean;
}

export interface SummaryRow extends SummaryMetrics {
  id: string;
  name: string;
  campus: string | null;
  section: string | null;
  semester: string | null;
  batch: string | null;
  semesterTitle: string | null;
  startDate: string | null;
  endDate: string | null;
  termWise: boolean;
  studentId: string | null;
  semesters: SummarySemester[];
}

export interface AssessmentSummaryResult {
  /** Skill Assessments only: campuses on the roster that have no Skill Assessment data at all. */
  missingCampuses?: string[];
  overall: SummaryMetrics;
  rows: SummaryRow[];
  semesters: SummarySemester[];
  /** Section-wise needs a campus; Student-wise a campus, section or student search. Rows stay empty until then. */
  needsCampus: boolean;
  options: { campuses: string[]; semesters: string[]; sections: { campus: string; section: string }[]; subjects: string[] };
}

/**
 * Every current-semester assessment slot and quiz unit, for all campuses, shared by all users and
 * refreshed in the background. getAssessmentSummary filters and groups it in memory
 * (assessmentSummaryModel.ts) instead of running the summary SQL per request.
 */
const assessmentSnapshot = createSnapshot<AssessmentModel>("assessment-summary", async () => {
  const slotParams: Record<string, unknown> = {};
  const unitParams: Record<string, unknown> = {};
  const [slotRows, unitRows] = await Promise.all([
    bqQuery<Record<string, string | boolean | null>>(
      buildAssessmentSlotsSnapshotSql(SUMMARY_TABLES, scopeClause({}, slotParams), quizScopeClause({}, slotParams, "q")),
      slotParams,
      BQ_LOCATION,
      BQ_HEAVY_QUERY_TIMEOUT_MS,
    ),
    bqQuery<{ section_key: string; subject: string; start_d: string | null; end_d: string | null; unit_type: string; unit: string; done: boolean | string | null }>(
      buildAssessmentUnitsSnapshotSql(SUMMARY_TABLES, scopeClause({}, unitParams)),
      unitParams,
      BQ_LOCATION,
      BQ_HEAVY_QUERY_TIMEOUT_MS,
    ),
  ]);
  const num = (v: unknown) => Number(v) || 0;
  const str = (v: unknown) => (v == null ? null : String(v));
  const slots = slotRows.map((r) => ({
    campus: String(r["campus"]),
    section: String(r["section"]),
    sectionKey: String(r["section_key"] ?? ""),
    subject: String(r["subject"]),
    studentKey: String(r["student_key"]),
    studentId: str(r["student_id"]),
    studentName: str(r["student_name"]),
    startD: str(r["start_d"]),
    endD: str(r["end_d"]),
    batch: String(r["batch"]),
    periodTitle: String(r["period_title"]),
    derived: String(r["derived"]),
    termWise: isTrue(r["term_wise"] as boolean | string | null),
    periodKey: String(r["period_key"]),
    cq: [num(r["cq_total"]), num(r["cq_expected"]), num(r["cq_attempted"]), num(r["cq_score"])] as [number, number, number, number],
    mq: [num(r["mq_total"]), num(r["mq_expected"]), num(r["mq_attempted"]), num(r["mq_score"])] as [number, number, number, number],
  }));
  const units = new Map<string, AssessmentUnit[]>();
  for (const r of unitRows) {
    const key = unitWindowKey(r.section_key ?? "", r.subject, r.start_d, r.end_d);
    const list = units.get(key) ?? [];
    list.push({ unit: r.unit, done: isTrue(r.done), type: r.unit_type });
    units.set(key, list);
  }
  return { slots, units };
});

/**
 * Skill Assessments (skillAssessmentType.ts) in the same slot shape as the quiz snapshot, so the summary model groups
 * and rolls them up the same way. One slot per student × Skill Assessment course (mapped to its report
 * course through skill_assessment_course_map; an unmapped one keeps the assessment team's course code).
 * Counted by round, like the student report (groupSkillAssessments): the attempts of one round (same tag) count once
 * with their best score. A round is held once it has an evaluated attempt, or it closed with no attempt (that one
 * counts as 0); one waiting for evaluation with no other score is left out. Students come from the Skill Assessment
 * data itself, so a campus with no Skill Assessment data has no rows. Units are the rounds of a batch × course; done =
 * held for any student.
 */
const skillSnapshot = createSnapshot<AssessmentModel>("assessment-skill", async () => {
  const attempted = `UPPER(TRIM(IFNULL(attempt_status, ''))) = 'ATTEMPTED'`;
  const evaluated = `UPPER(TRIM(IFNULL(evaluation_status, ''))) = 'EVALUATED'`;
  const closed = `IFNULL(assessment_close_at <= CURRENT_DATETIME('Asia/Kolkata'), TRUE)`;
  const where = `${skillAssessmentSql()}
      AND semester_course_name IS NOT NULL AND institute_name IS NOT NULL AND TRIM(institute_name) != ''
      AND student_user_id IS NOT NULL AND assessment_id IS NOT NULL
      AND ${excludeInstituteSql("institute_name")}`;
  const dims = `TRIM(institute_name) AS campus, TRIM(batch_name) AS batch, TRIM(IFNULL(derived_semester_title, '')) AS derived,
      COALESCE(NULLIF(TRIM(section), ''), '—') AS section, TRIM(semester_course_name) AS sa_course`;
  const dimNames = "campus, batch, derived, section, sa_course";
  const round = "COALESCE(NULLIF(TRIM(assessment_type_raw), ''), CAST(assessment_id AS STRING))";
  // One row per student × course × round.
  const rounds = `SELECT ${dims}, LOWER(REPLACE(CAST(student_user_id AS STRING), '-', '')) AS student_key,
        ANY_VALUE(CAST(student_user_id AS STRING)) AS student_id, ${round} AS sa_round,
        LOGICAL_OR(${attempted} AND ${evaluated}) AS scored,
        MAX(IF(${attempted} AND ${evaluated}, IFNULL(score_percentage, 0), NULL)) AS best,
        LOGICAL_OR(NOT (${attempted}) AND ${closed}) AS missed,
        LOGICAL_OR(${attempted} AND NOT (${evaluated})) AS pending
      FROM ${SKILL_ASSESSMENT_TABLE}
      WHERE ${where}
      GROUP BY ${dimNames}, student_key, sa_round`;
  const held = "(scored OR (missed AND NOT pending))";
  const [slotRows, unitRows, saMap] = await Promise.all([
    bqQuery<Record<string, string | null>>(
      `SELECT ${dimNames}, student_key, ANY_VALUE(student_id) AS student_id,
        COUNT(*) AS total_n,
        COUNTIF(${held}) AS held_n,
        COUNTIF(scored) AS attempted_n,
        SUM(IF(scored, best, 0)) AS score_sum
      FROM (${rounds})
      GROUP BY ${dimNames}, student_key`,
      {},
      BQ_LOCATION,
      BQ_HEAVY_QUERY_TIMEOUT_MS,
    ),
    bqQuery<Record<string, string | null>>(
      `SELECT ${dimNames}, sa_round AS unit, CAST(LOGICAL_OR(${held}) AS STRING) AS done
      FROM (${rounds})
      GROUP BY ${dimNames}, unit`,
      {},
      BQ_LOCATION,
      BQ_HEAVY_QUERY_TIMEOUT_MS,
    ),
    getSkillAssessmentMap(),
  ]);
  const num = (v: unknown) => Number(v) || 0;
  const subjectOf = (r: Record<string, string | null>) => {
    const saCourse = String(r["sa_course"] ?? "");
    return reportCourseIn(saMap.value, String(r["campus"] ?? ""), String(r["batch"] ?? ""), String(r["derived"] ?? ""), saCourse) ?? saCourse;
  };
  const sectionKeyOf = (r: Record<string, string | null>) => `${r["campus"]}\t${r["batch"]}\t${r["section"]}`;
  const slots = slotRows.map((r) => {
    const campus = String(r["campus"]);
    const batch = String(r["batch"]);
    const derived = String(r["derived"] ?? "");
    return {
      campus,
      section: `${batch}-${r["section"]}`,
      sectionKey: sectionKeyOf(r),
      subject: subjectOf(r),
      studentKey: String(r["student_key"]),
      studentId: r["student_id"] ?? null,
      studentName: null,
      startD: null,
      endD: null,
      batch,
      periodTitle: derived,
      derived,
      termWise: false,
      periodKey: `${campus}\t${batch}\t${derived}`,
      cq: [0, 0, 0, 0] as [number, number, number, number],
      mq: [0, 0, 0, 0] as [number, number, number, number],
      sa: [num(r["total_n"]), num(r["held_n"]), num(r["attempted_n"]), num(r["score_sum"])] as [number, number, number, number],
    };
  });
  const units = new Map<string, AssessmentUnit[]>();
  for (const r of unitRows) {
    const key = unitWindowKey(sectionKeyOf(r), subjectOf(r), null, null);
    const list = units.get(key) ?? [];
    // A tag repeats across courses and batches: the unit is batch × semester × course × round.
    list.push({ unit: [r["batch"], r["derived"], subjectOf(r), r["unit"]].join("	"), done: isTrue(r["done"]), type: "SKILL_ASSESSMENT" });
    units.set(key, list);
  }
  return { slots, units };
});

/** Changes whenever a shared assessment snapshot refreshes; part of route cache keys. */
export function assessmentSummaryVersion(): number {
  return assessmentSnapshot.version() * 1000 + skillSnapshot.version();
}

/** Rates from raw sums (sum first, divide last). null when the denominator is 0, never 0%. */
function summaryMetrics(r: SummarySqlRow): SummaryMetrics {
  const expected = Number(r.expected_attempts) || 0;
  const attempted = Number(r.attempted) || 0;
  const scoreSum = Number(r.score_sum) || 0;
  const scheduled = Number(r.scheduled) || 0;
  const conducted = Number(r.conducted) || 0;
  const ratio = (a: number, b: number, k = 1) => (b > 0 ? Math.round((a / b) * k * 100) / 100 : null);
  return {
    scheduled,
    conducted,
    students: Number(r.students) || 0,
    campuses: Number(r.campuses) || 0,
    expectedAttempts: expected,
    attempted,
    notAttempted: Math.max(0, expected - attempted),
    scoreSum: Math.round(scoreSum * 100) / 100,
    completionPct: ratio(attempted, expected, 100),
    avgScoreAttempted: ratio(scoreSum, attempted),
    overallScore: ratio(scoreSum, expected),
    conductedPct: ratio(conducted, scheduled, 100),
  };
}

const isTrue = (v: boolean | string | null) => v === true || v === "true";

function summarySemester(r: SummarySqlRow): SummarySemester {
  return {
    id: r.p ?? "",
    campus: r.r_campus ?? "",
    batch: r.r_batch ?? "",
    title: r.r_period_title ?? "",
    semester: r.r_derived ?? "",
    startDate: r.r_start,
    endDate: r.r_end,
    termWise: isTrue(r.r_term_wise),
    ...summaryMetrics(r),
  };
}

function summaryRow(groupBy: SummaryGroupBy, r: SummarySqlRow, semesters: SummarySemester[]): SummaryRow {
  const name =
    groupBy === "campus" ? r.r_campus
      : groupBy === "subject" ? r.r_subject
        : groupBy === "section" ? r.r_section
          : groupBy === "semester" ? r.r_campus
            : r.r_student_name || r.r_student_id;
  return {
    id: r.g ?? "",
    name: name ?? "—",
    campus: groupBy === "subject" ? null : r.r_campus,
    section: groupBy === "section" || groupBy === "student" ? r.r_section : null,
    semester: groupBy === "section" || groupBy === "semester" || groupBy === "student" ? r.r_derived : null,
    batch: groupBy === "semester" ? r.r_batch : null,
    semesterTitle: groupBy === "semester" ? r.r_period_title : null,
    startDate: groupBy === "semester" ? r.r_start : null,
    endDate: groupBy === "semester" ? r.r_end : null,
    termWise: groupBy === "semester" ? isTrue(r.r_term_wise) : false,
    studentId: groupBy === "student" ? r.r_student_id : null,
    semesters,
    ...summaryMetrics(r),
  };
}

/** Roster campuses (inside the user's scope) that have no Skill Assessment data, so a total is not read as every campus. */
async function campusesWithoutSkillData(scope: SessionScope): Promise<string[]> {
  const [roster, skillModel] = await Promise.all([assessmentSnapshot.get(), skillSnapshot.get()]);
  const scoped = (scope.campuses ?? []).map((name) => name.trim());
  const have = new Set(skillModel.slots.map((slot) => slot.campus));
  const missing = new Set<string>();
  for (const slot of roster.slots) {
    if ((!scoped.length || scoped.includes(slot.campus)) && !have.has(slot.campus) && !isExcludedInstitute(slot.campus)) missing.add(slot.campus);
  }
  return [...missing].sort((a, b) => a.localeCompare(b));
}

/** The requested subjects limited to a user's subject scope; a request outside the scope matches nothing. */
function skillSubjects(requested: string[], scoped: string[]): string[] {
  const allowed = requested.length ? requested.filter((s) => scoped.includes(s)) : scoped;
  return allowed.length ? allowed : ["\u0000none"];
}

export async function getAssessmentSummary(
  scope: SessionScope,
  opts: {
    type: SummaryType;
    groupBy: SummaryGroupBy;
    /** Derived semester label (e.g. "Semester 1"), or "" for every current semester. */
    semester: string;
    campuses: string[];
    sections: string[];
    subjects: string[];
    student: string;
  },
): Promise<AssessmentSummaryResult> {
  const noCampus = !opts.campuses.length && !opts.sections.length;
  const needsCampus =
    (opts.groupBy === "section" && noCampus) || (opts.groupBy === "student" && noCampus && !opts.student.trim());
  // Section- and Student-wise list one campus at a time; until one is picked, run the campus query for the KPI cards.
  const groupBy: SummaryGroupBy = needsCampus ? "campus" : opts.groupBy;

  const params: Record<string, unknown> = {
    types: SUMMARY_TYPES[opts.type],
    fCampuses: opts.campuses,
    fSections: opts.sections,
    fSubjects: opts.subjects,
    fSemester: opts.semester,
    fStudent: opts.student.trim(),
  };
  const attWhere = scopeClause(scope, params);
  const quizWhere = quizScopeClause(scope, params, "q");
  const optionParams: Record<string, unknown> = {};
  const optionWhere = scopeClause(scope, optionParams);

  // Campus-scoped and unscoped users read the shared snapshot. A subject-limited scope also
  // narrows the quiz join by exact course title, which the snapshot cannot repeat, so it queries.
  const skill = opts.type === "skill";
  const [rows, optionRows] = scope.subjects?.length && !skill
    ? await Promise.all([
        bqQuery<SummarySqlRow>(
          buildAssessmentSummarySql(SUMMARY_TABLES, groupBy, attWhere, quizWhere),
          params,
          BQ_LOCATION,
          BQ_HEAVY_QUERY_TIMEOUT_MS,
        ),
        bqQuery<{ campus: string; derived: string; section: string; subject: string }>(
          buildAssessmentOptionsSql(SUMMARY_TABLES, optionWhere),
          optionParams,
          BQ_LOCATION,
          BQ_HEAVY_QUERY_TIMEOUT_MS,
        ),
      ])
    : await (async () => {
        const model = skill ? await skillSnapshot.get() : await assessmentSnapshot.get();
        const scopeCampuses = (scope.campuses ?? []).map((name) => name.trim());
        const summaryRows = summarizeAssessmentModel(model, groupBy, {
          types: SUMMARY_TYPES[opts.type],
          scopeCampuses,
          campuses: opts.campuses,
          semester: opts.semester,
          sections: opts.sections,
          // The Skill Assessment model has no SQL fallback, so a subject-limited scope narrows the subject filter here.
          subjects: skill && scope.subjects?.length ? skillSubjects(opts.subjects, scope.subjects) : opts.subjects,
          student: opts.student.trim(),
        });
        const options = scopedSlots(model, scopeCampuses).map((slot) => ({
          campus: slot.campus,
          derived: slot.derived,
          section: slot.section,
          subject: slot.subject,
        }));
        return [summaryRows, options] as const;
      })();

  const bit = (v: string) => v === "1";
  const overallRow = rows.find((r) => bit(r.gg) && bit(r.gp));
  // Semester-wise rows are the periods, so they double as the semester panel.
  const semesters = rows
    .filter((r) => (groupBy === "semester" ? !bit(r.gg) : bit(r.gg) && !bit(r.gp)))
    .map(summarySemester);
  const rowSemesters = new Map<string, SummarySemester[]>();
  for (const r of rows.filter((x) => !bit(x.gg) && !bit(x.gp))) {
    const list = rowSemesters.get(r.g ?? "") ?? [];
    list.push(summarySemester(r));
    rowSemesters.set(r.g ?? "", list);
  }
  const groupRows = needsCampus
    ? []
    : rows
        .filter((r) => !bit(r.gg) && bit(r.gp))
        .map((r) => summaryRow(groupBy, r, rowSemesters.get(r.g ?? "") ?? []));

  const scoped = optionRows.filter((r) => r.campus && !isExcludedInstitute(r.campus));
  // Semester choices list every current semester; the other lists follow the chosen semester.
  const keep = scoped.filter((r) => !opts.semester || r.derived === opts.semester);
  const uniq = (values: string[]) => [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const sectionMap = new Map<string, { campus: string; section: string }>();
  for (const r of keep) {
    if (opts.campuses.length && !opts.campuses.includes(r.campus)) continue;
    sectionMap.set(`${r.campus}\t${r.section}`, { campus: r.campus, section: r.section });
  }

  const empty: SummarySqlRow = { g: null, p: null, gg: "1", gp: "1", r_campus: null, r_section: null, r_subject: null, r_batch: null, r_period_title: null, r_derived: null, r_term_wise: null, r_start: null, r_end: null, r_student_id: null, r_student_name: null, students: "0", campuses: "0", expected_attempts: "0", attempted: "0", score_sum: "0", scheduled: "0", conducted: "0" };
  return {
    ...(skill ? { missingCampuses: await campusesWithoutSkillData(scope) } : {}),
    overall: summaryMetrics(overallRow ?? empty),
    rows: groupRows,
    semesters,
    needsCampus,
    options: {
      campuses: uniq(keep.map((r) => r.campus)),
      semesters: uniq(scoped.map((r) => r.derived)),
      sections: [...sectionMap.values()].sort((a, b) => a.section.localeCompare(b.section, undefined, { numeric: true })),
      subjects: uniq(keep.filter((r) => !opts.campuses.length || opts.campuses.includes(r.campus)).map((r) => r.subject)),
    },
  };
}
