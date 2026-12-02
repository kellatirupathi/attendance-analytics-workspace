import { getFinalSpiAnalytics, getFinalSpiFilterOptions } from "../lib/finalSpiAnalytics.js";
import { FINAL_BANDS, FINAL_RESULT_KINDS, FINAL_VIEW_STATUSES, type FinalBand, type FinalResultKind, type FinalViewStatus } from "../lib/finalSpiAnalyticsModel.js";
import { Router } from "express";
import { requireSession } from "../lib/auth.js";
import { scopeForSession } from "../lib/rbac.js";
import {
  getCampusSummary,
  getSectionSummary,
  getSubjectSummary,
  getStudentsList,
  getDashboardFilterOptions,
  getSubjectSessions,
  getSessionStudents,
  getCampusSessions,
  getSubjectProdSequence,
  getRecoveryProgress,
  getAttendanceBySessionId,
  getProdSequenceSessionTracker,
  scheduleRecoverySession,
  cancelRecoverySession,
  getRecoverySessionScope,
  getCampusInstructorRoster,
  getAllActiveInstructors,
  getAssessmentCampusSummary,
  getAssessmentSubjects,
  getAssessmentStudents,
  getAssessmentDetail,
  getAssessmentSummary,
  type AssessmentSummaryResult,
  type SummaryGroupBy,
  type SummaryType,
  getAssessmentStudentRows,
  parseDateRange,
  parseSemester,
  dateRangeCacheKey,
  getAttendanceSemesters,
  getInstituteDirectory,
  getSpiAveragesByCampus,
  getSpiAveragesBySection,
  getSpiRecord,
  getSpiRecordDetail,
  searchSpiStudents,
  type SpiRecordGrain,
  getAttendanceGroupStats,
  getAttendanceStatsDetail,
  attendanceStatsVersion,
  assessmentSummaryVersion,
  spiRecordVersion,
  getAttendanceStatsUnits,
  getAttendanceTrend,
  getSubjectOptions,
  type AttendanceGrain,
} from "../lib/queries.js";
import {
  getColumnSelection,
  sanitizeColumns,
  saveDefaultColumns,
  saveUserColumns,
} from "../lib/attendanceStatsColumns.js";
import { REQUIRED_PCT } from "../lib/rbac.js";
import { cacheDeletePrefix, cacheGet, cacheSet } from "../lib/cache.js";
import { spiSharePath } from "../lib/spiToken.js";
import { sendLargeJson } from "../lib/largeJsonResponse.js";
import { pageOf, readPageRequest } from "../lib/pagination.js";
import { DEFAULT_ASSESSMENT_SORT, sortSummaryRows } from "../lib/assessmentSummarySort.js";
import {
  aggregateAttendanceStats,
  attendanceFilterOptions,
  searchAttendanceStudents,
  type AttendanceFilterOptions,
  type AttendanceFilters,
  type AttendanceHeader,
  type AttendanceViewGrain,
  type AttendanceViewRow,
} from "../lib/attendanceStatsAggregate.js";
import { aggregateSpiRecord } from "../lib/spiRecordAggregate.js";
import { buildSpiRecordTable, RECORD_SORT_KEYS, sortRecordRows, type RecordGrain, type RecordSortKey } from "../lib/spiRecordTable.js";
import {
  filterSpiDetail,
  searchSpiDetailStudents,
  spiFilterOptions,
  type SpiViewFilters,
} from "../lib/spiRecordView.js";
import {
  directoryRowsFor,
  sortedDirectoryFor,
  directoryOptions,
  filterDirectory,
  summarizeDirectory,
  type AttendanceTierId,
  type BoundOp,
  type DirectoryFilters,
  type QuizFilter,
  type SortKey,
} from "../lib/studentDirectory.js";
import type { Role } from "../lib/rbac.js";
import { getQuizAnalytics, getQuizFilterOptions, QUIZ_STATUSES, type QuizStatus } from "../lib/quizAnalytics.js";
import { pastPlacesSnapshot } from "../lib/pastSemesters.js";
import { pastSemesterOptions, readTerm } from "../lib/pastSemesterModel.js";
import { BIGQUERY_TO_CURRICULUM_SUBJECT } from "../seed/cdu-curriculum.js";
import quizCoverageRouter from "./quizCoverage.js";
import studentDirectoryRouter from "./studentDirectory.js";

const router = Router();

router.use(requireSession());

// Instructors get a narrow, read-only slice of this router: enough to browse
// their own campus/subject's Recovery tab (prod sequence + session tracker,
// scoped by scopeForSession same as everyone else) so they can see what's
// scheduled, who it's assigned to, and what's been completed. Everything
// else here -- student lists, attendance stats, assessments, scheduling,
// deleting sessions, admin actions -- stays off-limits. A new route is
// blocked by default; add it to this set deliberately, never by accident.
const INSTRUCTOR_ALLOWED_PATHS = new Set([
  "/filters",
  "/prod-sequence",
  // "/recovery-progress", // Recovery is switched off for now
  "/session-tracker",
]);
router.use((req, res, next) => {
  if (
    req.session?.role === "instructor" &&
    !INSTRUCTOR_ALLOWED_PATHS.has(req.path)
  ) {
    res.status(403).json({
      error: "Instructors can only view their assigned recovery sessions",
    });
    return;
  }
  next();
});

// Assessments → Classroom Quiz tab (cards, campus and student tables, student panel, downloads).
router.use("/assessments/quiz", quizCoverageRouter);
router.use("/directory", studentDirectoryRouter);

router.get("/summary", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | undefined>;
  const dateRange = parseDateRange(q);
  const semester = parseSemester(q);
  // lite=1: campus rollup only (Reports / directory counts) — skips the
  // expensive subject + section + worst-student scans.
  const lite = String(req.query["lite"] ?? "") === "1";
  const cacheKey = `summary:v5:${lite ? "lite:" : ""}${session.role}:${JSON.stringify(scope)}:${semester ?? ""}:${dateRangeCacheKey(dateRange)}`;
  const cached = cacheGet<object>(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }
  try {
    if (lite) {
      const campusBreakdown = await getCampusSummary(scope, {
        dateRange,
        semester,
      });
      const totalStudents = campusBreakdown.reduce(
        (s, c) => s + c.studentCount,
        0,
      );
      const totalPresentRecords = campusBreakdown.reduce(
        (s, c) => s + c.presentRecordCount,
        0,
      );
      const totalRecords = campusBreakdown.reduce(
        (s, c) => s + c.totalRecordCount,
        0,
      );
      const avgPct =
        totalRecords > 0
          ? Math.round((totalPresentRecords / totalRecords) * 1000) / 10
          : 0;
      const summary = {
        totalStudents,
        totalCampuses: campusBreakdown.length,
        avgAttendancePct: avgPct,
        subjectsBelow80: 0,
        subjectBreakdown: [],
        campusBreakdown,
        sectionBreakdown: [],
        needsAttention: [],
        updatedAt: new Date().toISOString(),
      };
      cacheSet(cacheKey, summary, 15 * 60 * 1000);
      res.json(summary);
      return;
    }

    const [campusBreakdown, sectionBreakdown, subjectBreakdown, worstStudents] =
      await Promise.all([
        getCampusSummary(scope, { dateRange, semester }),
        getSectionSummary(scope, { dateRange }),
        getSubjectSummary(scope, { dateRange }),
        getStudentsList(scope, { limit: 5, dateRange, semester }),
      ]);
    const totalStudents = campusBreakdown.reduce(
      (s, c) => s + c.studentCount,
      0,
    );
    const totalPresentRecords = campusBreakdown.reduce(
      (s, c) => s + c.presentRecordCount,
      0,
    );
    const totalRecords = campusBreakdown.reduce(
      (s, c) => s + c.totalRecordCount,
      0,
    );
    const avgPct =
      totalRecords > 0
        ? Math.round((totalPresentRecords / totalRecords) * 1000) / 10
        : 0;
    const subjectsBelow80 = subjectBreakdown.filter((s) => s.pct < 80).length;
    const summary = {
      totalStudents,
      totalCampuses: campusBreakdown.length,
      avgAttendancePct: avgPct,
      subjectsBelow80,
      subjectBreakdown,
      campusBreakdown,
      sectionBreakdown,
      needsAttention: worstStudents,
      updatedAt: new Date().toISOString(),
    };
    cacheSet(cacheKey, summary, 15 * 60 * 1000);
    res.json(summary);
  } catch (err) {
    req.log.error({ err }, "Error fetching dashboard summary");
    res.status(500).json({ error: "Failed to fetch dashboard data" });
  }
});

router.get("/filters", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const campus = req.query["campus"] as string | undefined;
  const cacheKey = `filters:v3:${attendanceStatsVersion()}:${session.role}:${JSON.stringify(scope)}:${campus ?? ""}`;
  const cached = cacheGet<object>(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }
  try {
    const options = await getDashboardFilterOptions(scope, {
      campus: campus || undefined,
    });
    cacheSet(cacheKey, options, 15 * 60 * 1000);
    res.json(options);
  } catch (err) {
    req.log.error({ err }, "Error fetching dashboard filters");
    res.status(500).json({ error: "Failed to fetch filter options" });
  }
});

router.get("/semesters", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const campus = String(req.query["campus"] ?? "").trim() || undefined;
  const currentOnly = req.query["current"] === "1";
  if (campus && scope.campuses?.length && !scope.campuses.includes(campus)) {
    res.status(403).json({ error: "Not permitted for this campus" });
    return;
  }
  const cacheKey = `semesters:${currentOnly ? "current:" : ""}${session.role}:${JSON.stringify(scope)}:${campus ?? ""}`;
  const cached = cacheGet<string[]>(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }
  try {
    const semesters = await getAttendanceSemesters(scope, campus, { currentOnly });
    cacheSet(cacheKey, semesters, 15 * 60 * 1000);
    res.json(semesters);
  } catch (err) {
    req.log.error({ err }, "Error fetching attendance semesters");
    res.status(500).json({ error: "Failed to fetch semesters" });
  }
});

router.get("/subjects", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | undefined>;
  const campus = q["campus"] || undefined;
  const dateRange = parseDateRange(q);
  const semester = parseSemester(q);
  const cacheKey = `subjects:v4:${session.role}:${JSON.stringify(scope)}:${campus ?? ""}:${semester ?? ""}:${dateRangeCacheKey(dateRange)}`;
  const cached = cacheGet<object>(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }
  try {
    const subjects = await getSubjectSummary(scope, { campus, dateRange, semester });
    cacheSet(cacheKey, subjects, 15 * 60 * 1000);
    res.json(subjects);
  } catch (err) {
    req.log.error({ err }, "Error fetching subject attendance");
    res.status(500).json({ error: "Failed to fetch subject attendance" });
  }
});

// Mean SPI (0–10) by campus or by section — avoids shipping 5k student rows
// just to average quiz scores on the client (Reports SPI Record).
router.get("/spi-averages", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | undefined>;
  const semester = parseSemester(q);
  const campus = q["campus"]?.trim() || undefined;
  const group = q["group"] === "section" ? "section" : "campus";

  if (group === "section") {
    if (!campus) {
      res.status(400).json({ error: "campus required when group=section" });
      return;
    }
    if (scope.campuses?.length && !scope.campuses.includes(campus)) {
      res.status(403).json({ error: "Not permitted for this campus" });
      return;
    }
  }

  const cacheKey = `spi-avg:v3:${session.role}:${JSON.stringify(scope)}:${group}:${campus ?? ""}:${semester ?? ""}`;
  const cached = cacheGet<object>(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }
  try {
    const payload =
      group === "section"
        ? {
            group: "section" as const,
            campus,
            rows: await getSpiAveragesBySection(scope, { campus: campus!, semester }),
          }
        : {
            group: "campus" as const,
            rows: await getSpiAveragesByCampus(scope, { semester }),
          };
    cacheSet(cacheKey, payload, 15 * 60 * 1000);
    res.json(payload);
  } catch (err) {
    req.log.error({ err }, "Error fetching SPI averages");
    res.status(500).json({ error: "Failed to fetch SPI averages" });
  }
});

function firstQuery(q: Record<string, string | string[] | undefined>, key: string): string {
  const raw = q[key];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return value?.trim() ?? "";
}

function boundQueryNumber(value: string): number | undefined {
  if (!value) return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function queryList(q: Record<string, string | string[] | undefined>, key: string): string[] {
  const raw = q[key];
  const values = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return [...new Set(values.flatMap((value) => value.split("||")).map((item) => item.trim()).filter(Boolean))];
}

const SPI_RECORD_GRAINS = new Set<SpiRecordGrain>([
  "all",
  "campus",
  "semester",
  "section",
  "student",
]);

router.get("/spi-record/detail", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | string[] | undefined>;
  const attendanceRange = (firstQuery(q, "attRange") || "semester_to_date") as "semester_to_date" | "last_30" | "custom" | "all_dates";
  const attendanceFrom = firstQuery(q, "attFrom");
  const attendanceTo = firstQuery(q, "attTo");
  const subjects = queryList(q, "subjects").sort();
  const cacheKey = `spi-record-detail-http:v4:${spiRecordVersion()}:${session.role}:${JSON.stringify(scope)}:${attendanceRange}:${attendanceFrom ?? ""}:${attendanceTo ?? ""}:${subjects.join("||")}`;
  const cached = cacheGet<object>(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }
  try {
    const rows = await getSpiRecordDetail(scope, {
      attendanceRange,
      attendanceFrom,
      attendanceTo,
      subjects: subjects.length ? subjects : undefined,
    });
    const spiPaths: Record<string, string> = {};
    for (const row of rows) {
      if (!spiPaths[row.studentId]) spiPaths[row.studentId] = spiSharePath(row.studentId);
    }
    const body = { rows, spiPaths };
    cacheSet(cacheKey, body, 15 * 60 * 1000);
    res.json(body);
  } catch (err) {
    req.log.error({ err }, "Error fetching SPI record detail");
    res.status(500).json({ error: "Failed to fetch SPI record" });
  }
});

function spiAttendanceWindow(q: Record<string, string | string[] | undefined>) {
  return {
    attendanceRange: (firstQuery(q, "attRange") || "semester_to_date") as "semester_to_date" | "last_30" | "custom" | "all_dates",
    attendanceFrom: firstQuery(q, "attFrom"),
    attendanceTo: firstQuery(q, "attTo"),
  };
}

function spiViewFilters(q: Record<string, string | string[] | undefined>): SpiViewFilters {
  return {
    campuses: queryList(q, "campuses"),
    semesters: queryList(q, "semesters"),
    sections: queryList(q, "sections").filter((value) => value.includes("\t")),
    students: queryList(q, "students").filter((value) => value.includes("\t")),
  };
}

/**
 * SPI Record, one page at a time: the table rows for the page, the header
 * totals and the filter choices, aggregated on the server from the cached SPI
 * detail. SPI and attendance bounds (spiOp/spiA/spiB, attOp/attA/attB) apply
 * only when sent. `export=1` returns every row for CSV.
 */
router.get("/spi-record/rows", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | string[] | undefined>;
  const grain = (firstQuery(q, "group") || "campus") as SpiRecordGrain;
  if (!SPI_RECORD_GRAINS.has(grain)) {
    res.status(400).json({ error: "Invalid group" });
    return;
  }
  const filters = spiViewFilters(q);
  if (scope.campuses?.length && filters.campuses.some((name) => !scope.campuses!.includes(name))) {
    res.status(403).json({ error: "Not permitted for this campus" });
    return;
  }
  const pageRequest = readPageRequest(q);
  try {
    const detail = await getSpiRecordDetail(scope, spiAttendanceWindow(q));
    const { summary, rows } = aggregateSpiRecord(filterSpiDetail(detail, filters), grain, {
      spiOp: firstQuery(q, "spiOp") || undefined,
      spiA: boundQueryNumber(firstQuery(q, "spiA")),
      spiB: boundQueryNumber(firstQuery(q, "spiB")),
      attendanceOp: firstQuery(q, "attOp") || undefined,
      attendanceA: boundQueryNumber(firstQuery(q, "attA")),
      attendanceB: boundQueryNumber(firstQuery(q, "attB")),
      singleCampus: filters.campuses.length === 1,
    });
    const page = pageOf(rows, pageRequest);
    const body = {
      ...page,
      rows: page.rows.map((row) => ({ ...row, spiPath: row.studentId ? spiSharePath(row.studentId) : null })),
      summary,
      options: spiFilterOptions(detail, filters),
    };
    if (pageRequest.all) await sendLargeJson(req, res, body);
    else res.json(body);
  } catch (err) {
    req.log.error({ err }, "Error fetching SPI record rows");
    if (!res.headersSent && !res.destroyed) {
      res.status(500).json({ error: "Failed to fetch SPI record" });
    }
  }
});

const RECORD_GRAINS = new Set<RecordGrain>(["campus", "semester", "section", "student"]);

/**
 * SPI Record Dashboard table: Campus / Semester / Section / Student-wise rows, one page at a
 * time, with the KPI totals and filter choices. Filters: campuses, semesters, sections, grade
 * and q (student name or id). `export=1` returns every row for CSV.
 */
router.get("/spi-record/table", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | string[] | undefined>;
  const grain = (firstQuery(q, "group") || "campus") as RecordGrain;
  if (!RECORD_GRAINS.has(grain)) {
    res.status(400).json({ error: "Invalid group" });
    return;
  }
  const filters = spiViewFilters(q);
  if (scope.campuses?.length && filters.campuses.some((name) => !scope.campuses!.includes(name))) {
    res.status(403).json({ error: "Not permitted for this campus" });
    return;
  }
  const sortKey = (RECORD_SORT_KEYS as readonly string[]).includes(firstQuery(q, "sort")) ? (firstQuery(q, "sort") as RecordSortKey) : "";
  const pageRequest = readPageRequest(q);
  try {
    const detail = await getSpiRecordDetail(scope, {});
    const { summary, rows } = buildSpiRecordTable(filterSpiDetail(detail, filters), grain, {
      grade: firstQuery(q, "grade"),
      search: firstQuery(q, "q"),
    });
    const page = pageOf(sortRecordRows(rows, sortKey, firstQuery(q, "dir") === "desc" ? -1 : 1), pageRequest);
    const body = {
      ...page,
      rows: page.rows.map((row) => ({ ...row, spiPath: row.studentId ? spiSharePath(row.studentId) : null })),
      summary,
      options: spiFilterOptions(detail, filters),
    };
    if (pageRequest.all) await sendLargeJson(req, res, body);
    else res.json(body);
  } catch (err) {
    req.log.error({ err }, "Error fetching SPI record table");
    if (!res.headersSent && !res.destroyed) {
      res.status(500).json({ error: "Failed to fetch SPI record" });
    }
  }
});

const DIRECTORY_SORT_KEYS = new Set<SortKey>(["name", "studentId", "campus", "section", "semester", "attendance", "classroom", "module", "spi", "skill"]);
const DIRECTORY_TIERS = new Set<AttendanceTierId>(["eligible", "recovery", "at_risk", "ineligible"]);
const DIRECTORY_BOUND_OPS = new Set(["gte", "lte", "between"]);

/**
 * Students page, one page at a time: one row per student and campus, filtered,
 * sorted and paged on the server from the cached SPI detail, plus the header
 * totals and filter choices. `export=1` returns every row for CSV.
 */
router.get("/student-directory", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | string[] | undefined>;
  const op = (key: string) => (DIRECTORY_BOUND_OPS.has(firstQuery(q, key)) ? firstQuery(q, key) : "") as BoundOp;
  const quiz = firstQuery(q, "quiz");
  const filters: DirectoryFilters = {
    search: firstQuery(q, "q"),
    campuses: queryList(q, "campuses"),
    semesters: queryList(q, "semesters"),
    sections: queryList(q, "sections").filter((value) => value.includes("\t")),
    tiers: queryList(q, "tiers").filter((id): id is AttendanceTierId => DIRECTORY_TIERS.has(id as AttendanceTierId)),
    spiOp: op("spiOp"),
    spiA: firstQuery(q, "spiA"),
    spiB: firstQuery(q, "spiB"),
    attOp: op("attOp"),
    attA: firstQuery(q, "attA"),
    attB: firstQuery(q, "attB"),
    quiz: (["missing_classroom", "missing_module", "missing_both"].includes(quiz) ? quiz : "") as QuizFilter,
  };
  if (scope.campuses?.length && filters.campuses.some((name) => !scope.campuses!.includes(name))) {
    res.status(403).json({ error: "Not permitted for this campus" });
    return;
  }
  const sortKey = (DIRECTORY_SORT_KEYS.has(firstQuery(q, "sort") as SortKey) ? firstQuery(q, "sort") : "name") as SortKey;
  const sortDir: 1 | -1 = firstQuery(q, "dir") === "desc" ? -1 : 1;
  const subjects = queryList(q, "subjects").sort();
  const pageRequest = readPageRequest(q);
  try {
    const detail = await getSpiRecordDetail(scope, {
      ...spiAttendanceWindow(q),
      subjects: subjects.length ? subjects : undefined,
    });
    // Rows and sort orders are built once per snapshot; a request only filters (keeping the order), pages and sums.
    const allRows = directoryRowsFor(detail);
    const filtered = filterDirectory(sortedDirectoryFor(detail, sortKey, sortDir), filters);
    const page = pageOf(filtered, pageRequest);
    const body = {
      ...page,
      rows: page.rows.map((row) => ({ ...row, spiPath: spiSharePath(row.studentId) })),
      summary: summarizeDirectory(filtered),
      options: directoryOptions(allRows, filters),
    };
    if (pageRequest.all) await sendLargeJson(req, res, body);
    else res.json(body);
  } catch (err) {
    req.log.error({ err }, "Error fetching student directory");
    if (!res.headersSent && !res.destroyed) {
      res.status(500).json({ error: "Failed to load students" });
    }
  }
});

/** Roles that see the SPI quiz analytics (not BOA or instructors). */
const QUIZ_ANALYTICS_ROLES = new Set<Role>(["superadmin", "admin", "hod", "capability_manager"]);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Filter choices for SPI quiz analytics: current-semester college × semester × section. */
router.get("/spi-quiz/options", async (req, res): Promise<void> => {
  const session = req.session!;
  if (!QUIZ_ANALYTICS_ROLES.has(session.role as Role)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const scope = scopeForSession({ role: session.role as Role, campuses: session.campuses, subjects: session.subjects });
  try {
    const term = readTerm(firstQuery(req.query as Record<string, string | string[] | undefined>, "term"));
    const [options, places] = await Promise.all([getQuizFilterOptions(scope, term), pastPlacesSnapshot.get()]);
    res.json({ options, pastSemesters: pastSemesterOptions(places, scope.campuses) });
  } catch (err) {
    req.log.error({ err }, "Error fetching SPI quiz options");
    res.status(500).json({ error: "Failed to load filters" });
  }
});

/**
 * SPI quiz analytics: funnel, college/section-wise, score spread, question-wise and one page of
 * students. `export=1` returns every student row for CSV.
 */
router.get("/spi-quiz", async (req, res): Promise<void> => {
  const session = req.session!;
  if (!QUIZ_ANALYTICS_ROLES.has(session.role as Role)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const scope = scopeForSession({ role: session.role as Role, campuses: session.campuses, subjects: session.subjects });
  const q = req.query as Record<string, string | string[] | undefined>;
  // Repeated params (college=A&college=B); a campus name may hold a comma, so no comma splitting.
  const multi = (key: string): string[] => {
    const raw = q[key];
    return [...new Set((Array.isArray(raw) ? raw : raw ? [raw] : []).map((v) => v.trim()).filter(Boolean))];
  };
  const colleges = multi("college");
  if (scope.campuses?.length && colleges.some((c) => !scope.campuses!.includes(c))) {
    res.status(403).json({ error: "Not permitted for this campus" });
    return;
  }
  const from = firstQuery(q, "from");
  const to = firstQuery(q, "to");
  const score = firstQuery(q, "score");
  try {
    const data = await getQuizAnalytics(
      scope,
      {
        colleges,
        batches: multi("batch").filter((v) => v.includes("\t")),
        term: readTerm(firstQuery(q, "term")),
        semesters: multi("semester"),
        sections: colleges.length || multi("batch").length ? multi("section") : [],
        statuses: multi("status").filter((s): s is QuizStatus => (QUIZ_STATUSES as string[]).includes(s)),
        from: ISO_DAY.test(from) ? from : undefined,
        to: ISO_DAY.test(to) ? to : undefined,
        score: /^\d{1,3}$/.test(score) ? Number(score) : undefined,
        includeTest: firstQuery(q, "test") === "1",
        student: firstQuery(q, "student").trim().slice(0, 100) || undefined,
      },
      readPageRequest(q),
    );
    res.set("Cache-Control", "no-store");
    res.json(data);
  } catch (err) {
    req.log.error({ err }, "Error fetching SPI quiz analytics");
    if (!res.headersSent) res.status(500).json({ error: "Failed to load quiz analytics" });
  }
});

/** Filter choices for Final SPI Analysis: college × batch × semester × section of the published Final SPI. */
router.get("/final-spi/options", async (req, res): Promise<void> => {
  const session = req.session!;
  if (!QUIZ_ANALYTICS_ROLES.has(session.role as Role)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const scope = scopeForSession({ role: session.role as Role, campuses: session.campuses, subjects: session.subjects });
  try {
    res.json({ options: await getFinalSpiFilterOptions(scope) });
  } catch (err) {
    req.log.error({ err }, "Error fetching Final SPI filters");
    res.status(500).json({ error: "Failed to load filters" });
  }
});

/**
 * Final SPI Analysis (SPI Analytics page): who saw the "Your SPI Is Out" popup and opened the Final SPI score card,
 * out of the students of the newest published Final SPI. `export=1` returns every student row for CSV.
 */
router.get("/final-spi", async (req, res): Promise<void> => {
  const session = req.session!;
  if (!QUIZ_ANALYTICS_ROLES.has(session.role as Role)) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const scope = scopeForSession({ role: session.role as Role, campuses: session.campuses, subjects: session.subjects });
  const q = req.query as Record<string, string | string[] | undefined>;
  const multi = (key: string): string[] => {
    const raw = q[key];
    return [...new Set((Array.isArray(raw) ? raw : raw ? [raw] : []).map((v) => v.trim()).filter(Boolean))];
  };
  const colleges = multi("college");
  if (scope.campuses?.length && colleges.some((c) => !scope.campuses!.includes(c))) {
    res.status(403).json({ error: "Not permitted for this campus" });
    return;
  }
  const from = firstQuery(q, "from");
  const to = firstQuery(q, "to");
  const band = firstQuery(q, "band");
  try {
    const data = await getFinalSpiAnalytics(
      scope,
      {
        colleges,
        batches: multi("batch").filter((v) => v.includes("\t")),
        semesters: multi("semester"),
        sections: colleges.length || multi("batch").length ? multi("section") : [],
        results: multi("result").filter((s): s is FinalResultKind => (FINAL_RESULT_KINDS as string[]).includes(s)),
        band: (FINAL_BANDS as readonly string[]).includes(band) ? (band as FinalBand) : undefined,
        statuses: multi("status").filter((s): s is FinalViewStatus => (FINAL_VIEW_STATUSES as string[]).includes(s)),
        from: ISO_DAY.test(from) ? from : undefined,
        to: ISO_DAY.test(to) ? to : undefined,
        student: firstQuery(q, "student").trim().slice(0, 100) || undefined,
      },
      readPageRequest(q),
    );
    res.set("Cache-Control", "no-store");
    res.json(data);
  } catch (err) {
    req.log.error({ err }, "Error fetching Final SPI analytics");
    if (!res.headersSent) res.status(500).json({ error: "Failed to load Final SPI analytics" });
  }
});

/** Student picker for SPI Record: up to 20 matches for `q` (2+ characters). */
router.get("/spi-record/student-search", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | string[] | undefined>;
  try {
    const detail = await getSpiRecordDetail(scope, spiAttendanceWindow(q));
    res.json({ students: searchSpiDetailStudents(detail, spiViewFilters(q), firstQuery(q, "q")) });
  } catch (err) {
    req.log.error({ err }, "Error searching SPI record students");
    res.status(500).json({ error: "Failed to search students" });
  }
});

// UNUSED (2026-10-14): no page in the dashboard calls this endpoint. Commented out, not deleted; uncomment to restore.
// router.get("/spi-record", requireSession(), async (req, res): Promise<void> => {
//   const session = req.session!;
//   const scope = scopeForSession({
//     role: session.role as Role,
//     campuses: session.campuses,
//     subjects: session.subjects,
//   });
//   const q = req.query as Record<string, string | string[] | undefined>;
//   const grain = (firstQuery(q, "group") || "campus") as SpiRecordGrain;
//   if (!SPI_RECORD_GRAINS.has(grain)) {
//     res.status(400).json({ error: "Invalid group" });
//     return;
//   }
//   const campuses = queryList(q, "campuses");
//   const singleCampus = firstQuery(q, "campus");
//   if (singleCampus && !campuses.includes(singleCampus)) campuses.push(singleCampus);
//   if (campuses.some((name) => scope.campuses?.length && !scope.campuses.includes(name))) {
//     res.status(403).json({ error: "Not permitted for this campus" });
//     return;
//   }
//   const semesters = queryList(q, "semesters");
//   const singleSemester = firstQuery(q, "semester");
//   if (singleSemester && !semesters.includes(singleSemester)) semesters.push(singleSemester);
//   const sections = queryList(q, "sections").map((value) => {
//     const [campus, section] = value.split("\t");
//     return { campus: campus ?? "", section: section ?? "" };
//   }).filter((pair) => pair.campus && pair.section);
//   const studentIds = queryList(q, "students");
//   const attendanceRange = (firstQuery(q, "attRange") || "semester_to_date") as "semester_to_date" | "last_30" | "custom" | "all_dates";
//   const attendanceFrom = firstQuery(q, "attFrom");
//   const attendanceTo = firstQuery(q, "attTo");
//   const spiOp = firstQuery(q, "spiOp");
//   const attendanceOp = firstQuery(q, "attOp");
//   const spiA = boundQueryNumber(firstQuery(q, "spiA"));
//   const spiB = boundQueryNumber(firstQuery(q, "spiB"));
//   const attendanceA = boundQueryNumber(firstQuery(q, "attA"));
//   const attendanceB = boundQueryNumber(firstQuery(q, "attB"));
//   const allSemesters = semesters.length === 0 && firstQuery(q, "scope") === "all";
//   const cacheKey = `spi-record:v9:${session.role}:${JSON.stringify(scope)}:${grain}:${campuses.join("|")}:${sections.map((pair) => `${pair.campus}/${pair.section}`).join("|")}:${studentIds.join("|")}:${semesters.join("|")}:${allSemesters}:${attendanceRange}:${attendanceFrom ?? ""}:${attendanceTo ?? ""}:${spiOp}:${spiA ?? ""}:${spiB ?? ""}:${attendanceOp}:${attendanceA ?? ""}:${attendanceB ?? ""}`;
//   const cached = cacheGet<object>(cacheKey);
//   if (cached) {
//     res.json(cached);
//     return;
//   }
//   try {
//     const payload = await getSpiRecord(scope, {
//       grain,
//       semesters,
//       allSemesters,
//       campuses,
//       sections,
//       studentIds,
//       attendanceRange,
//       attendanceFrom,
//       attendanceTo,
//       spiOp,
//       spiA,
//       spiB,
//       attendanceOp,
//       attendanceA,
//       attendanceB,
//     });
//     const body = {
//       ...payload,
//       rows: payload.rows.map((row) => ({
//         ...row,
//         spiPath: row.studentId ? spiSharePath(row.studentId) : null,
//       })),
//     };
//     cacheSet(cacheKey, body, 15 * 60 * 1000);
//     res.json(body);
//   } catch (err) {
//     req.log.error({ err }, "Error fetching SPI record");
//     res.status(500).json({ error: "Failed to fetch SPI record" });
//   }
// });

// UNUSED (2026-10-14): no page in the dashboard calls this endpoint. Commented out, not deleted; uncomment to restore.
// router.get("/spi-record/students", requireSession(), async (req, res): Promise<void> => {
//   const session = req.session!;
//   const scope = scopeForSession({
//     role: session.role as Role,
//     campuses: session.campuses,
//     subjects: session.subjects,
//   });
//   const q = req.query as Record<string, string | string[] | undefined>;
//   const search = firstQuery(q, "q");
//   if (search.length < 2) {
//     res.json([]);
//     return;
//   }
//   const campuses = queryList(q, "campuses");
//   const sections = queryList(q, "sections").map((value) => {
//     const [campus, section] = value.split("\t");
//     return { campus: campus ?? "", section: section ?? "" };
//   }).filter((pair) => pair.campus && pair.section);
//   try {
//     res.json(await searchSpiStudents(scope, { search, campuses, sections }));
//   } catch (err) {
//     req.log.error({ err }, "Error searching SPI students");
//     res.status(500).json({ error: "Failed to search students" });
//   }
// });

router.get(
  "/prod-sequence",
  requireSession(),
  async (req, res): Promise<void> => {
    const session = req.session!;
    const scope = scopeForSession({
      role: session.role as Role,
      campuses: session.campuses,
      subjects: session.subjects,
    });
    const query = req.query as Record<string, string | undefined>;
    const campus = query["campus"];
    const subject = query["subject"];
    const semester = query["semester"] || undefined;
    if (!campus || !subject) {
      res.status(400).json({ error: "campus and subject required" });
      return;
    }
    if (scope.campuses?.length && !scope.campuses.includes(campus)) {
      res.status(403).json({ error: "Not permitted for this campus" });
      return;
    }
    if (scope.subjects?.length && !scope.subjects.includes(subject)) {
      res.status(403).json({ error: "Not permitted for this subject" });
      return;
    }

    const cacheKey = `prod-sequence:${session.role}:${JSON.stringify(scope)}:${campus}:${subject}:${semester ?? ""}`;
    const cached = cacheGet<object>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
    try {
      const rows = await getSubjectProdSequence(campus, subject, semester);
      cacheSet(cacheKey, rows, 60 * 1000);
      res.json(rows);
    } catch (err) {
      req.log.error({ err }, "Error fetching subject prod sequence");
      res.status(500).json({ error: "Failed to fetch subject prod sequence" });
    }
  },
);

// Staff-only institute directory: running semesters, subjects, sections,
// and student counts. Scope-filtered so a BOA only sees their campuses.
router.get(
  "/institute-directory",
  requireSession(),
  async (req, res): Promise<void> => {
    const session = req.session!;
    const scope = scopeForSession({
      role: session.role as Role,
      campuses: session.campuses,
      subjects: session.subjects,
    });
    const campus =
      (req.query as Record<string, string | undefined>)["campus"] || undefined;
    const cacheKey = `institute-directory:${session.role}:${JSON.stringify(scope)}:${campus ?? ""}`;
    const cached = cacheGet<object>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
    try {
      const rows = await getInstituteDirectory(scope, { campus });
      cacheSet(cacheKey, rows, 60 * 1000);
      res.json(rows);
    } catch (err) {
      req.log.error({ err }, "Error fetching institute directory");
      res.status(500).json({ error: "Failed to fetch institute directory" });
    }
  },
);

// Campus rollup for the Campus-wise Stats view. Scope-filtered like every
// other dashboard route, so a BOA only ever sees their own campuses.
router.get("/campuses", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const dateRange = parseDateRange(req.query as Record<string, string | undefined>);
  const semester = parseSemester(req.query as Record<string, string | undefined>);
  const cacheKey = `campuses:v4:${session.role}:${JSON.stringify(scope)}:${semester ?? ""}:${dateRangeCacheKey(dateRange)}`;
  const cached = cacheGet<object>(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }
  try {
    const campuses = await getCampusSummary(scope, { dateRange, semester });
    const payload = campuses.map((c) => ({
      ...c,
      belowRequirement: c.pct < REQUIRED_PCT,
    }));
    cacheSet(cacheKey, payload, 15 * 60 * 1000);
    res.json(payload);
  } catch (err) {
    req.log.error({ err }, "Error fetching campus stats");
    res.status(500).json({ error: "Failed to fetch campus stats" });
  }
});

// Every session at one campus, flattened across subjects — powers the
// campus drill-down table.
router.get(
  "/campus-sessions",
  requireSession(),
  async (req, res): Promise<void> => {
    const session = req.session!;
    if (session.role === "instructor") {
      res.status(403).json({ error: "Instructors can only view their assigned recovery sessions" });
      return;
    }
    const scope = scopeForSession({
      role: session.role as Role,
      campuses: session.campuses,
      subjects: session.subjects,
    });
    const q = req.query as Record<string, string | undefined>;
    const campus = q["campus"];
    if (!campus) {
      res.status(400).json({ error: "campus required" });
      return;
    }
    const section = q["section"] || undefined;
    const dateRange = parseDateRange(q);
    const semester = parseSemester(q);
    const cacheKey = `campus-sessions:${session.role}:${JSON.stringify(scope)}:${campus}:${section ?? ""}:${semester ?? ""}:${dateRangeCacheKey(dateRange)}`;
    const cached = cacheGet<object>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
    try {
      const rows = await getCampusSessions(scope, { campus, section, dateRange, semester });
      cacheSet(cacheKey, rows, 60 * 1000);
      res.json(rows);
    } catch (err) {
      req.log.error({ err }, "Error fetching campus sessions");
      res.status(500).json({ error: "Failed to fetch campus sessions" });
    }
  },
);

// Session (unit) rollup inside one subject.
router.get("/sessions", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | undefined>;
  const subject = q["subject"];
  if (!subject) {
    res.status(400).json({ error: "subject required" });
    return;
  }
  const campus = q["campus"] || undefined;
  const section = q["section"] || undefined;
  const dateRange = parseDateRange(q);
  const semester = parseSemester(q);
  const cacheKey = `sessions:${session.role}:${JSON.stringify(scope)}:${subject}:${campus ?? ""}:${section ?? ""}:${semester ?? ""}:${dateRangeCacheKey(dateRange)}`;
  const cached = cacheGet<object>(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }
  try {
    const sessions = await getSubjectSessions(scope, {
      subject,
      campus,
      section,
      dateRange,
      semester,
    });
    cacheSet(cacheKey, sessions, 60 * 1000);
    res.json(sessions);
  } catch (err) {
    req.log.error({ err }, "Error fetching subject sessions");
    res.status(500).json({ error: "Failed to fetch sessions" });
  }
});

// Per-student attendance for a single session of a subject.
router.get(
  "/session-students",
  requireSession(),
  async (req, res): Promise<void> => {
    const session = req.session!;
    if (session.role === "instructor") {
      res.status(403).json({ error: "Instructors can only view their assigned recovery sessions" });
      return;
    }
    const scope = scopeForSession({
      role: session.role as Role,
      campuses: session.campuses,
      subjects: session.subjects,
    });
    const q = req.query as Record<string, string | undefined>;
    const subject = q["subject"];
    const sessionTitle = q["sessionTitle"];
    if (!subject || !sessionTitle) {
      res.status(400).json({ error: "subject and sessionTitle required" });
      return;
    }
    try {
      const students = await getSessionStudents(scope, {
        subject,
        sessionTitle,
        date: q["date"] || undefined,
        campus: q["campus"] || undefined,
        section: q["section"] || undefined,
        semester: parseSemester(q),
      });
      const withPaths = students.map((s) => ({
        ...s,
        spiPath: spiSharePath(s.studentId),
      }));
      res.json(withPaths);
    } catch (err) {
      req.log.error({ err }, "Error fetching session students");
      res.status(500).json({ error: "Failed to fetch session students" });
    }
  },
);

router.get("/students", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | undefined>;
  const search = q["search"];
  const rawLimit = Number(q["limit"] ?? 200);
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(rawLimit, 1), 5000)
    : 200;
  const campus = q["campus"] || undefined;
  const section = q["section"] || undefined;
  const subject = q["subject"] || undefined;
  const attendanceBand = q["attendanceBand"] || undefined;
  const dateRange = parseDateRange(q);
  const semester = parseSemester(q);
  const cacheKey = `students:v2:${session.role}:${JSON.stringify(scope)}:${search ?? ""}:${limit}:${campus ?? ""}:${section ?? ""}:${subject ?? ""}:${attendanceBand ?? ""}:${semester ?? ""}:${dateRangeCacheKey(dateRange)}`;
  const cached = cacheGet<object>(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }
  try {
    const students = await getStudentsList(scope, {
      search,
      limit,
      campus,
      section,
      subject,
      attendanceBand,
      dateRange,
      semester,
    });
    const withPaths = students.map((s) => ({
      studentId: s.studentId,
      studentName: s.studentName,
      instituteName: s.instituteName ?? "",
      sectionName: s.sectionName ?? null,
      presentCount: s.presentCount ?? 0,
      totalCount: s.totalCount ?? 0,
      attendancePct: s.attendancePct ?? 0,
      classroomAvg: s.classroomAvg ?? null,
      moduleAvg: s.moduleAvg ?? null,
      spiPath: spiSharePath(s.studentId),
    }));
    cacheSet(cacheKey, withPaths, 10 * 60 * 1000);
    res.json(withPaths);
  } catch (err) {
    req.log.error({ err }, "Error fetching dashboard students");
    res.status(500).json({ error: "Failed to fetch student list" });
  }
});

// Recovery progress for one subject at one campus.
// Recovery is switched off for now (commented out, not deleted). Uncomment to bring it back.
// router.get(
//   "/recovery-progress",
//   requireSession(),
//   async (req, res): Promise<void> => {
//     const session = req.session!;
//     const scope = scopeForSession({
//       role: session.role as Role,
//       campuses: session.campuses,
//       subjects: session.subjects,
//     });
//     const q = req.query as Record<string, string | undefined>;
//     const campus = q["campus"];
//     const bigQuerySubject = q["subject"];
//     const section = q["section"] || undefined;
//     const semester = q["semester"] || undefined;
//     if (!campus || !bigQuerySubject) {
//       res.status(400).json({ error: "campus and subject required" });
//       return;
//     }
//
//     if (scope.campuses?.length && !scope.campuses.includes(campus)) {
//       res.status(403).json({ error: "Not permitted for this campus" });
//       return;
//     }
//     if (scope.subjects?.length && !scope.subjects.includes(bigQuerySubject)) {
//       res.status(403).json({ error: "Not permitted for this subject" });
//       return;
//     }
//
//     const cacheKey = `recovery-progress:${session.role}:${JSON.stringify(scope)}:${campus}:${bigQuerySubject}:${section ?? ""}:${semester ?? ""}`;
//     const cached = cacheGet<object>(cacheKey);
//     if (cached) {
//       res.json(cached);
//       return;
//     }
//
//     try {
//       // Same source as the session-tracker table below this card: completed
//       // lecture sessions from the live BigQuery prod sequence, matched to
//       // their recovery status by curriculum subject. Attendance percentages
//       // aren't needed for this card's counts, so an empty map is fine.
//       const recoverySubject =
//         BIGQUERY_TO_CURRICULUM_SUBJECT[bigQuerySubject] ?? bigQuerySubject;
//       const tracker = await getProdSequenceSessionTracker(
//         campus,
//         bigQuerySubject,
//         new Map(),
//         section,
//         semester,
//         recoverySubject,
//       );
//       const totalTopics = tracker.length;
//       const topicsRecovered = tracker.filter(
//         (row) => row.status === "recovered",
//       ).length;
//
//       const progress = await getRecoveryProgress(
//         campus,
//         recoverySubject,
//         totalTopics,
//         topicsRecovered,
//       );
//       cacheSet(cacheKey, progress, 60 * 1000);
//       res.json(progress);
//     } catch (err) {
//       req.log.error({ err }, "Error fetching recovery progress");
//       res.status(500).json({ error: "Failed to fetch recovery progress" });
//     }
//   },
// );

// Full curriculum delivery state for one subject at one campus. Topics and
// their delivery status come straight from the live BigQuery prod sequence
// (not the Postgres recovery_topics cache, which only reflects whatever the
// sync:recovery-curriculum script last wrote); attendance is joined by
// session_id, not title, since the attendance and prod-sequence tables name
// sessions differently. See getAttendanceBySessionId / getProdSequenceSessionTracker
// in lib/queries.ts for why.
router.get(
  "/session-tracker",
  requireSession(),
  async (req, res): Promise<void> => {
    const session = req.session!;
    const scope = scopeForSession({
      role: session.role as Role,
      campuses: session.campuses,
      subjects: session.subjects,
    });
    const q = req.query as Record<string, string | undefined>;
    const campus = q["campus"];
    const bigQuerySubject = q["subject"];
    const section = q["section"] || undefined;
    const semester = q["semester"] || undefined;
    if (!campus || !bigQuerySubject) {
      res.status(400).json({ error: "campus and subject required" });
      return;
    }

    if (scope.campuses?.length && !scope.campuses.includes(campus)) {
      res.status(403).json({ error: "Not permitted for this campus" });
      return;
    }
    if (scope.subjects?.length && !scope.subjects.includes(bigQuerySubject)) {
      res.status(403).json({ error: "Not permitted for this subject" });
      return;
    }

    const cacheKey = `session-tracker:${session.role}:${JSON.stringify(scope)}:${campus}:${bigQuerySubject}:${section ?? ""}:${semester ?? ""}`;
    const cached = cacheGet<object>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }

    try {
      const recoverySubject =
        BIGQUERY_TO_CURRICULUM_SUBJECT[bigQuerySubject] ?? bigQuerySubject;
      const attendanceBySessionId = await getAttendanceBySessionId(
        campus,
        bigQuerySubject,
        semester,
        section,
      );
      const tracker = await getProdSequenceSessionTracker(
        campus,
        bigQuerySubject,
        attendanceBySessionId,
        section,
        semester,
        recoverySubject,
      );
      cacheSet(cacheKey, tracker, 60 * 1000);
      res.json(tracker);
    } catch (err) {
      req.log.error({ err }, "Error fetching recovery session tracker");
      res.status(500).json({ error: "Failed to fetch recovery session tracker" });
    }
  },
);

// Active instructor roster for one campus, sourced from BigQuery's
// niat_instructor_details -- what the scheduler's instructor picker lists.
// Recovery is switched off for now (commented out, not deleted). Uncomment to bring it back.
// router.get(
//   "/recovery-instructors",
//   requireSession(),
//   async (req, res): Promise<void> => {
//     const session = req.session!;
//     if (session.role === "instructor") {
//       res.status(403).json({
//         error: "Instructors can only view their assigned recovery sessions",
//       });
//       return;
//     }
//     // `all=true` is the "backup instructor" escape hatch: when a campus's own
//     // roster can't cover a session, the BOA team needs to see every active
//     // instructor, not just this campus's own. Deliberately not scope-checked
//     // against the requester's own campuses -- browsing names for a backup
//     // pick doesn't touch any campus's data, and the session itself (which
//     // *is* scope-checked) still records its own campus separately.
//     const showAll = req.query["all"] === "true";
//     const campus = (req.query["campus"] as string | undefined) ?? "";
//     if (!showAll) {
//       const scope = scopeForSession({
//         role: session.role as Role,
//         campuses: session.campuses,
//         subjects: session.subjects,
//       });
//       if (!campus) {
//         res.status(400).json({ error: "campus required" });
//         return;
//       }
//       if (scope.campuses?.length && !scope.campuses.includes(campus)) {
//         res.status(403).json({ error: "Not permitted for this campus" });
//         return;
//       }
//     }
//     const cacheKey = showAll
//       ? "recovery-instructors:__all__"
//       : `recovery-instructors:${campus}`;
//     const cached = cacheGet<object>(cacheKey);
//     if (cached) {
//       res.json(cached);
//       return;
//     }
//     try {
//       const instructors = showAll
//         ? await getAllActiveInstructors()
//         : await getCampusInstructorRoster(campus);
//       cacheSet(cacheKey, instructors, 5 * 60 * 1000);
//       res.json(instructors);
//     } catch (err) {
//       req.log.error({ err }, "Error fetching campus instructor roster");
//       res.status(500).json({ error: "Failed to fetch instructor roster" });
//     }
//   },
// );

// Books a future recovery session for a set of not-yet-recovered topics.
// campus/subject follow the same conventions as session-tracker above: the
// caller passes the raw BigQuery subject_title, which is resolved here to
// the curriculum subject before touching recovery_sessions/recovery_topics.
// Recovery is switched off for now (commented out, not deleted). Uncomment to bring it back.
// router.post(
//   "/recovery-sessions",
//   requireSession(),
//   async (req, res): Promise<void> => {
//     const session = req.session!;
//     if (session.role === "instructor") {
//       res.status(403).json({
//         error: "Instructors can only view their assigned recovery sessions",
//       });
//       return;
//     }
//     const scope = scopeForSession({
//       role: session.role as Role,
//       campuses: session.campuses,
//       subjects: session.subjects,
//     });
//     const body = req.body as {
//       campus?: string;
//       subject?: string;
//       section?: string;
//       scheduledDate?: string;
//       startTime?: string;
//       endTime?: string;
//       instructorName?: string;
//       instructorUserId?: string;
//       employeeId?: string;
//       isBackupInstructor?: boolean;
//       studentsExpected?: number;
//       topicTitles?: string[];
//     };
//     const campus = body.campus;
//     const bigQuerySubject = body.subject;
//     if (!campus || !bigQuerySubject) {
//       res.status(400).json({ error: "campus and subject required" });
//       return;
//     }
//     if (scope.campuses?.length && !scope.campuses.includes(campus)) {
//       res.status(403).json({ error: "Not permitted for this campus" });
//       return;
//     }
//     if (scope.subjects?.length && !scope.subjects.includes(bigQuerySubject)) {
//       res.status(403).json({ error: "Not permitted for this subject" });
//       return;
//     }
//
//     const scheduledDate = body.scheduledDate ?? "";
//     if (!/^\d{4}-\d{2}-\d{2}$/.test(scheduledDate)) {
//       res.status(400).json({ error: "scheduledDate must be YYYY-MM-DD" });
//       return;
//     }
//     const instructorName = (body.instructorName ?? "").trim();
//     if (!instructorName) {
//       res.status(400).json({ error: "instructorName required" });
//       return;
//     }
//     const topicTitles = Array.isArray(body.topicTitles)
//       ? body.topicTitles.filter(
//           (t): t is string => typeof t === "string" && t.trim().length > 0,
//         )
//       : [];
//     if (topicTitles.length === 0) {
//       res.status(400).json({ error: "Select at least one topic" });
//       return;
//     }
//     const studentsExpected =
//       typeof body.studentsExpected === "number" &&
//       Number.isFinite(body.studentsExpected)
//         ? Math.max(0, Math.round(body.studentsExpected))
//         : undefined;
//
//     const recoverySubject =
//       BIGQUERY_TO_CURRICULUM_SUBJECT[bigQuerySubject] ?? bigQuerySubject;
//
//     try {
//       const result = await scheduleRecoverySession({
//         campus,
//         subject: recoverySubject,
//         section: body.section,
//         scheduledDate,
//         startTime: body.startTime,
//         endTime: body.endTime,
//         instructorName,
//         instructorUserId: body.instructorUserId || undefined,
//         employeeId: body.employeeId || undefined,
//         isBackupInstructor: !!body.isBackupInstructor,
//         studentsExpected,
//         topicTitles,
//       });
//       if (!result.ok) {
//         res.status(400).json({ error: result.error });
//         return;
//       }
//       cacheDeletePrefix("session-tracker:");
//       cacheDeletePrefix("recovery-progress:");
//       res.status(201).json(result.session);
//     } catch (err) {
//       req.log.error({ err }, "Error scheduling recovery session");
//       res.status(500).json({ error: "Failed to schedule recovery session" });
//     }
//   },
// );

// Deletes a mistakenly-booked recovery session -- only while it's still
// "planned" (nothing reported on it yet). Its topics revert to "pending" so
// they show back up in the tracker to be rescheduled.
// Recovery is switched off for now (commented out, not deleted). Uncomment to bring it back.
// router.delete(
//   "/recovery-sessions/:id",
//   requireSession(),
//   async (req, res): Promise<void> => {
//     const session = req.session!;
//     if (session.role === "instructor") {
//       res.status(403).json({
//         error: "Instructors can only view their assigned recovery sessions",
//       });
//       return;
//     }
//     const idParam = req.params["id"];
//     const id = Array.isArray(idParam) ? (idParam[0] ?? "") : (idParam ?? "");
//     const uuidPattern =
//       /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
//     if (!uuidPattern.test(id)) {
//       res.status(400).json({ error: "Invalid recovery session id" });
//       return;
//     }
//     const target = await getRecoverySessionScope(id);
//     if (!target) {
//       res.status(404).json({ error: "Recovery session not found" });
//       return;
//     }
//     const scope = scopeForSession({
//       role: session.role as Role,
//       campuses: session.campuses,
//       subjects: session.subjects,
//     });
//     if (scope.campuses?.length && !scope.campuses.includes(target.campus)) {
//       res.status(403).json({ error: "Not permitted for this campus" });
//       return;
//     }
//     // scope.subjects carries raw BigQuery subject names (how it's assigned on
//     // the user), while a stored session's subject is already resolved to the
//     // curriculum code -- map before comparing, same as session-tracker does.
//     if (scope.subjects?.length) {
//       const allowedCurriculumSubjects = scope.subjects.map(
//         (subject) => BIGQUERY_TO_CURRICULUM_SUBJECT[subject] ?? subject,
//       );
//       if (!allowedCurriculumSubjects.includes(target.subject)) {
//         res.status(403).json({ error: "Not permitted for this subject" });
//         return;
//       }
//     }
//
//     try {
//       const result = await cancelRecoverySession(id);
//       if (!result.ok) {
//         res.status(result.status).json({ error: result.error });
//         return;
//       }
//       cacheDeletePrefix("session-tracker:");
//       cacheDeletePrefix("recovery-progress:");
//       res.status(204).send();
//     } catch (err) {
//       req.log.error({ err }, "Error deleting recovery session");
//       res.status(500).json({ error: "Failed to delete recovery session" });
//     }
//   },
// );

// UNUSED (2026-10-14): no page in the dashboard calls this endpoint. Commented out, not deleted; uncomment to restore.
// router.get(
//   "/assessment-campuses",
//   requireSession(),
//   async (req, res): Promise<void> => {
//     const session = req.session!;
//     const scope = scopeForSession({
//       role: session.role as Role,
//       campuses: session.campuses,
//       subjects: session.subjects,
//     });
//     const q = req.query as Record<string, string | undefined>;
//     const campus = q["campus"] || undefined;
//     const semester = q["semester"] || undefined;
//     const cacheKey = `assessment-campuses:${session.role}:${JSON.stringify(scope)}:${campus ?? ""}:${semester ?? ""}`;
//     const cached = cacheGet<object>(cacheKey);
//     if (cached) {
//       res.json(cached);
//       return;
//     }
//     try {
//       const campuses = await getAssessmentCampusSummary(scope, {
//         campus,
//         semester,
//       });
//       cacheSet(cacheKey, campuses, 60 * 1000);
//       res.json(campuses);
//     } catch (err) {
//       req.log.error({ err }, "Error fetching assessment campus stats");
//       res.status(500).json({ error: "Failed to fetch assessment campus stats" });
//     }
//   },
// );

// UNUSED (2026-10-14): no page in the dashboard calls this endpoint. Commented out, not deleted; uncomment to restore.
// router.get(
//   "/assessment-subjects",
//   requireSession(),
//   async (req, res): Promise<void> => {
//     const session = req.session!;
//     const scope = scopeForSession({
//       role: session.role as Role,
//       campuses: session.campuses,
//       subjects: session.subjects,
//     });
//     const q = req.query as Record<string, string | undefined>;
//     const campus = q["campus"];
//     const semester = q["semester"] || undefined;
//     if (!campus) {
//       res.status(400).json({ error: "campus required" });
//       return;
//     }
//     const cacheKey = `assessment-subjects:${session.role}:${JSON.stringify(scope)}:${campus}:${semester ?? ""}`;
//     const cached = cacheGet<object>(cacheKey);
//     if (cached) {
//       res.json(cached);
//       return;
//     }
//     try {
//       const subjects = await getAssessmentSubjects(scope, { campus, semester });
//       cacheSet(cacheKey, subjects, 60 * 1000);
//       res.json(subjects);
//     } catch (err) {
//       req.log.error({ err }, "Error fetching assessment subjects");
//       res.status(500).json({ error: "Failed to fetch assessment subjects" });
//     }
//   },
// );

// UNUSED (2026-10-14): no page in the dashboard calls this endpoint. Commented out, not deleted; uncomment to restore.
// router.get(
//   "/assessment-students",
//   requireSession(),
//   async (req, res): Promise<void> => {
//     const session = req.session!;
//     const scope = scopeForSession({
//       role: session.role as Role,
//       campuses: session.campuses,
//       subjects: session.subjects,
//     });
//     const q = req.query as Record<string, string | undefined>;
//     const campus = q["campus"] || undefined;
//     const subject = q["subject"] || undefined;
//     const semester = q["semester"] || undefined;
//     const search = q["search"] || undefined;
//     const rawLimit = Number(q["limit"] ?? 2000);
//     const limit = Number.isFinite(rawLimit)
//       ? Math.min(Math.max(rawLimit, 1), 5000)
//       : 2000;
//     const cacheKey = `assessment-students:${session.role}:${JSON.stringify(scope)}:${campus ?? ""}:${subject ?? ""}:${semester ?? ""}:${search ?? ""}:${limit}`;
//     const cached = cacheGet<object>(cacheKey);
//     if (cached) {
//       res.json(cached);
//       return;
//     }
//     try {
//       const students = await getAssessmentStudents(scope, {
//         campus,
//         subject,
//         semester,
//         search,
//         limit,
//       });
//       const payload = students.map((s) => ({
//         ...s,
//         spiPath: spiSharePath(s.studentId),
//       }));
//       cacheSet(cacheKey, payload, 60 * 1000);
//       res.json(payload);
//     } catch (err) {
//       req.log.error({ err }, "Error fetching assessment students");
//       res.status(500).json({ error: "Failed to fetch assessment students" });
//     }
//   },
// );

const SUMMARY_TYPE_VALUES: SummaryType[] = ["cq", "mq", "all", "skill"];
const SUMMARY_GROUP_VALUES: SummaryGroupBy[] = ["campus", "subject", "section", "semester", "student"];

/** Assessments page: slot-model metrics with roll-ups for one assessment type and group-by. */
router.get(
  "/assessments/summary",
  requireSession(),
  async (req, res): Promise<void> => {
    const session = req.session!;
    const scope = scopeForSession({
      role: session.role as Role,
      campuses: session.campuses,
      subjects: session.subjects,
    });
    const q = req.query as Record<string, string | undefined>;
    const list = (key: string) => [...new Set((q[key] ?? "").split("||").map((v) => v.trim()).filter(Boolean))].sort();
    const type = (q["type"] ?? "cq") as SummaryType;
    const groupBy = (q["groupBy"] ?? "campus") as SummaryGroupBy;
    if (!SUMMARY_TYPE_VALUES.includes(type) || !SUMMARY_GROUP_VALUES.includes(groupBy)) {
      res.status(400).json({ error: "Invalid type or groupBy" });
      return;
    }
    const semesterParam = (q["semester"] ?? "").trim();
    const semester = semesterParam === "current" ? "" : semesterParam;
    const campuses = list("campuses");
    const sections = list("sections").filter((s) => s.includes("\t"));
    const subjects = list("subjects");
    const student = (q["student"] ?? "").trim().slice(0, 100);
    if (scope.campuses?.length && campuses.some((name) => !scope.campuses!.includes(name))) {
      res.status(403).json({ error: "Not permitted for this campus" });
      return;
    }
    const opts = { type, groupBy, semester, campuses, sections, subjects, student };
    const cacheKey = `assessments-summary:v4:${assessmentSummaryVersion()}:${session.role}:${JSON.stringify(scope)}:${JSON.stringify(opts)}`;
    // Rows are sorted and paged per request from the cached full result, so changing page or sort never re-queries BigQuery.
    const sortKey = (typeof req.query["sort"] === "string" && req.query["sort"]) || DEFAULT_ASSESSMENT_SORT;
    const sortDir: 1 | -1 = req.query["dir"] === "desc" ? -1 : 1;
    const pageRequest = readPageRequest(req.query as Record<string, unknown>);
    const sendPage = (summary: AssessmentSummaryResult) => {
      const page = pageOf(sortSummaryRows(summary.rows, sortKey, sortDir), pageRequest);
      res.json({
        ...summary,
        ...page,
        rows: page.rows.map((row) => ({ ...row, spiPath: row.studentId ? spiSharePath(row.studentId) : null })),
      });
    };
    const cached = cacheGet<AssessmentSummaryResult>(cacheKey);
    if (cached) {
      sendPage(cached);
      return;
    }
    try {
      const summary = await getAssessmentSummary(scope, opts);
      cacheSet(cacheKey, summary, 15 * 60 * 1000);
      sendPage(summary);
    } catch (err) {
      req.log.error({ err }, "Error fetching assessment summary");
      res.status(500).json({ error: "Failed to fetch assessment summary" });
    }
  },
);

router.get(
  "/assessment-detail",
  requireSession(),
  async (req, res): Promise<void> => {
    const session = req.session!;
    const scope = scopeForSession({
      role: session.role as Role,
      campuses: session.campuses,
      subjects: session.subjects,
    });
    const cacheKey = `assessment-detail:v2:${session.role}:${JSON.stringify(scope)}`;
    const cached = cacheGet<object>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
    try {
      const detail = await getAssessmentDetail(scope);
      cacheSet(cacheKey, detail, 15 * 60 * 1000);
      res.json(detail);
    } catch (err) {
      req.log.error({ err }, "Error fetching assessment detail");
      res.status(500).json({ error: "Failed to fetch assessment detail" });
    }
  },
);

// UNUSED (2026-10-14): no page in the dashboard calls this endpoint. Commented out, not deleted; uncomment to restore.
// router.get(
//   "/assessment-student-rows",
//   requireSession(),
//   async (req, res): Promise<void> => {
//     const session = req.session!;
//     const scope = scopeForSession({
//       role: session.role as Role,
//       campuses: session.campuses,
//       subjects: session.subjects,
//     });
//     const q = req.query as Record<string, string | undefined>;
//     const campuses = (q["campuses"] ?? "")
//       .split("||")
//       .map((name) => name.trim())
//       .filter(Boolean);
//     const studentIds = (q["students"] ?? "")
//       .split("||")
//       .map((id) => id.trim())
//       .filter(Boolean);
//     const subjects = [
//       ...new Set(
//         [...(q["subjects"] ?? "").split("||"), q["subject"] ?? ""]
//           .map((name) => name.trim())
//           .filter(Boolean),
//       ),
//     ].sort();
//     if (!campuses.length && !studentIds.length) {
//       res.status(400).json({ error: "campus or student required" });
//       return;
//     }
//     if (scope.campuses?.length) {
//       const outside = campuses.filter((name) => !scope.campuses!.includes(name));
//       if (outside.length) {
//         res.status(403).json({ error: "Not permitted for this campus" });
//         return;
//       }
//     }
//     const cacheKey = `assessment-student-rows:v2:${session.role}:${JSON.stringify(scope)}:${campuses.join("||")}:${studentIds.join("||")}:${subjects.join("||")}`;
//     const cached = cacheGet<object>(cacheKey);
//     if (cached) {
//       res.json(cached);
//       return;
//     }
//     try {
//       const students = await getAssessmentStudentRows(scope, {
//         campuses: campuses.length ? campuses : undefined,
//         studentIds: studentIds.length ? studentIds : undefined,
//         subjects: subjects.length ? subjects : undefined,
//       });
//       const payload = students.map((student) => ({
//         ...student,
//         spiPath: spiSharePath(student.studentId),
//       }));
//       cacheSet(cacheKey, payload, 15 * 60 * 1000);
//       res.json(payload);
//     } catch (err) {
//       req.log.error({ err }, "Error fetching assessment student rows");
//       res.status(500).json({ error: "Failed to fetch assessment students" });
//     }
//   },
// );

const ATTENDANCE_GRAINS = new Set<AttendanceGrain>([
  "university",
  "university_subject",
  "university_section",
  "university_student",
]);

function closedDateScope(q: Record<string, string | undefined>): {
  semester?: string;
  dateFrom?: string;
  dateTo?: string;
} {
  const from = q["dateFrom"]?.trim();
  const to = q["dateTo"]?.trim();
  const day = q["date"]?.trim();
  const iso = /^\d{4}-\d{2}-\d{2}$/;
  const semester = q["semester"]?.trim() || undefined;
  if (day && iso.test(day)) return { dateFrom: day, dateTo: day, semester };
  if ((from && iso.test(from)) || (to && iso.test(to))) {
    const start = from && iso.test(from) ? from : to!;
    const end = to && iso.test(to) ? to : from!;
    return start <= end
      ? { dateFrom: start, dateTo: end, semester }
      : { dateFrom: end, dateTo: start, semester };
  }
  return semester ? { semester } : {};
}

router.get("/attendance-stats/detail", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | undefined>;
  const dates = closedDateScope(q);
  const cacheKey = `attendance-stats-detail-http:v7:${attendanceStatsVersion()}:${session.role}:${JSON.stringify(scope)}:${dates.dateFrom ?? ""}:${dates.dateTo ?? ""}`;
  try {
    const cached = cacheGet<object>(cacheKey);
    if (cached) {
      await sendLargeJson(req, res, cached);
      return;
    }
    const detail = await getAttendanceStatsDetail(scope, { dateFrom: dates.dateFrom, dateTo: dates.dateTo });
    const spiPaths: Record<string, string> = {};
    for (const row of detail.students) {
      if (!spiPaths[row.studentId]) spiPaths[row.studentId] = spiSharePath(row.studentId);
    }
    const body = { ...detail, spiPaths };
    cacheSet(cacheKey, body, 15 * 60 * 1000);
    await sendLargeJson(req, res, body);
  } catch (err) {
    req.log.error({ err }, "Error fetching attendance stats detail");
    if (!res.headersSent && !res.destroyed) {
      res.status(500).json({ error: "Failed to fetch attendance stats" });
    }
  }
});

router.get("/attendance-stats/units", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | undefined>;
  const requested = (q["campuses"] ?? "")
    .split("||")
    .map((name) => name.trim())
    .filter(Boolean);
  if (!requested.length) {
    res.status(400).json({ error: "Select a campus for unit-wise attendance" });
    return;
  }
  if (scope.campuses?.length && requested.some((name) => !scope.campuses!.includes(name))) {
    res.status(403).json({ error: "Not permitted for this campus" });
    return;
  }
  const dates = closedDateScope(q);
  const cacheKey = `attendance-stats-units-http:v3:${session.role}:${JSON.stringify(scope)}:${requested.slice().sort().join("||")}:${dates.dateFrom ?? ""}:${dates.dateTo ?? ""}`;
  try {
    const cached = cacheGet<object>(cacheKey);
    if (cached) {
      await sendLargeJson(req, res, cached);
      return;
    }
    const detail = await getAttendanceStatsUnits(scope, {
      campuses: requested,
      dateFrom: dates.dateFrom,
      dateTo: dates.dateTo,
    });
    cacheSet(cacheKey, detail, 15 * 60 * 1000);
    await sendLargeJson(req, res, detail);
  } catch (err) {
    req.log.error({ err }, "Error fetching attendance stats units");
    if (!res.headersSent && !res.destroyed) {
      res.status(500).json({ error: "Failed to fetch unit attendance" });
    }
  }
});

const ATTENDANCE_VIEW_GRAINS = new Set<AttendanceViewGrain>([
  "university",
  "university_batch",
  "university_subject",
  "university_section",
  "university_unit",
  "university_student",
]);

/**
 * Campus, batch ("campus\tbatch"), semester status (running / ended), semester, section ("campus\tsection"),
 * student ("campus\tstudentId") and subject filters from the query.
 */
function attendanceViewFilters(q: Record<string, string | string[] | undefined>): AttendanceFilters {
  return {
    campuses: queryList(q, "campuses"),
    batches: queryList(q, "batches").filter((value) => value.includes("\t")),
    term: readTerm(firstQuery(q, "term")),
    semesters: queryList(q, "semesters"),
    sections: queryList(q, "sections").filter((value) => value.includes("\t")),
    students: queryList(q, "students").filter((value) => value.includes("\t")),
    subjects: queryList(q, "subjects"),
  };
}


const ATTENDANCE_SORTERS: Record<string, (row: AttendanceViewRow) => string | number | null> = {
  university: (r) => r.university,
  batch: (r) => r.batch,
  semester: (r) => r.semester,
  subject: (r) => r.subject,
  section: (r) => r.section,
  unit: (r) => r.unit,
  student: (r) => r.studentName || r.studentId,
  overallPct: (r) => (r.campusScheduled > 0 ? r.overallPct : null),
  grainPct: (r) => (r.scheduled > 0 ? r.grainPct : null),
  present: (r) => r.present,
  scheduled: (r) => r.scheduled,
  sessions: (r) => r.sessions,
  students: (r) => r.students,
  absences: (r) => r.absences,
  eligible: (r) => r.eligible,
  recoveryEligible: (r) => r.recoveryEligible,
  atRisk: (r) => r.atRisk,
  ineligible: (r) => r.ineligible,
};

/** Search (campus, subject, section, unit, student name or id) and sort on the already aggregated rows. */
function searchAndSortAttendanceRows(rows: AttendanceViewRow[], search: string, sortKey: string, dir: 1 | -1): AttendanceViewRow[] {
  const needle = search.trim().toLowerCase();
  let out = rows;
  if (needle) {
    out = rows.filter((r) => [r.university, r.batch, r.subject, r.section, r.unit, r.studentName, r.studentId].some((v) => (v ?? "").toLowerCase().includes(needle)));
  }
  const get = ATTENDANCE_SORTERS[sortKey];
  if (!get) return out;
  return out.slice().sort((a, b) => {
    const x = get(a);
    const y = get(b);
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: "base" })) * dir;
  });
}

/**
 * Student Attendance Stats, one page at a time: the table rows for the page,
 * the header totals and the filter choices. Aggregates the cached
 * attendance-stats detail on the server, so the browser gets 50 rows instead
 * of every student × subject row. `export=1` returns every row for CSV.
 *
 * The aggregate for one set of filters (0.2–1 s over every college) is kept for
 * a few minutes, so paging, sorting and searching the same view only slice it.
 */
router.get("/attendance-stats/rows", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | string[] | undefined>;
  const grain = (firstQuery(q, "group") || "university") as AttendanceViewGrain;
  if (!ATTENDANCE_VIEW_GRAINS.has(grain)) {
    res.status(400).json({ error: "Invalid group" });
    return;
  }
  const filters = attendanceViewFilters(q);
  if (scope.campuses?.length && filters.campuses.some((name) => !scope.campuses!.includes(name))) {
    res.status(403).json({ error: "Not permitted for this campus" });
    return;
  }
  const dates = closedDateScope(q as Record<string, string | undefined>);
  const pageRequest = readPageRequest(q);
  const viewKey = `attendance-view:v2:${attendanceStatsVersion()}:${JSON.stringify(scope)}:${dates.dateFrom ?? ""}:${dates.dateTo ?? ""}:${grain}:${JSON.stringify(filters)}`;
  try {
    let view = cacheGet<{ rows: AttendanceViewRow[]; summary: AttendanceHeader; options: AttendanceFilterOptions }>(viewKey);
    if (!view) {
      const detail = await getAttendanceStatsDetail(scope, { dateFrom: dates.dateFrom, dateTo: dates.dateTo, term: filters.term });
      const summary = aggregateAttendanceStats(detail.students, detail.classes, "university", filters, detail.reportLowest).summary;
      let rows: AttendanceViewRow[] = [];
      if (grain !== "university_unit") {
        rows = aggregateAttendanceStats(detail.students, detail.classes, grain, filters, detail.reportLowest).rows;
      } else if (filters.campuses.length || filters.batches?.length) {
        const unitCampuses = filters.campuses.length
          ? filters.campuses
          : [...new Set(filters.batches!.map((key) => key.split("\t")[0]!))];
        const units = await getAttendanceStatsUnits(scope, { campuses: unitCampuses, dateFrom: dates.dateFrom, dateTo: dates.dateTo, term: filters.term });
        rows = aggregateAttendanceStats(units.students, units.classes, grain, filters).rows;
      }
      // The Semester menu's ended choices (per college; the page keeps those of the colleges picked).
      const pastSemesters = pastSemesterOptions(await pastPlacesSnapshot.get(), scope.campuses);
      view = { rows, summary, options: { ...attendanceFilterOptions(detail.students, filters), pastSemesters } };
      cacheSet(viewKey, view, 5 * 60 * 1000);
    }
    const rows = searchAndSortAttendanceRows(view.rows, firstQuery(q, "q").slice(0, 100), firstQuery(q, "sort"), firstQuery(q, "dir") === "desc" ? -1 : 1);
    const page = pageOf(rows, pageRequest);
    const body = {
      ...page,
      rows: page.rows.map((row) => ({ ...row, spiPath: row.studentId ? spiSharePath(row.studentId) : null })),
      summary: view.summary,
      options: view.options,
    };
    if (pageRequest.all) await sendLargeJson(req, res, body);
    else res.json(body);
  } catch (err) {
    req.log.error({ err }, "Error fetching attendance stats rows");
    if (!res.headersSent && !res.destroyed) {
      res.status(500).json({ error: "Failed to fetch attendance stats" });
    }
  }
});

/** Student picker for Student Attendance Stats: up to 20 matches for `q` (2+ characters). */
router.get("/attendance-stats/student-search", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | string[] | undefined>;
  const dates = closedDateScope(q as Record<string, string | undefined>);
  const filters = attendanceViewFilters(q);
  try {
    const detail = await getAttendanceStatsDetail(scope, { dateFrom: dates.dateFrom, dateTo: dates.dateTo, term: filters.term });
    res.json({ students: searchAttendanceStudents(detail.students, filters, firstQuery(q, "q")) });
  } catch (err) {
    req.log.error({ err }, "Error searching attendance students");
    res.status(500).json({ error: "Failed to search students" });
  }
});

router.get("/subject-options", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const cacheKey = `subject-options:v1:${session.role}:${JSON.stringify(scope)}`;
  const cached = cacheGet<object>(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }
  try {
    const body = { options: await getSubjectOptions(scope) };
    cacheSet(cacheKey, body, 15 * 60 * 1000);
    res.json(body);
  } catch (err) {
    req.log.error({ err }, "Error fetching subject options");
    res.status(500).json({ error: "Failed to fetch subjects" });
  }
});

router.get("/attendance-stats/trend", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  const scope = scopeForSession({
    role: session.role as Role,
    campuses: session.campuses,
    subjects: session.subjects,
  });
  const q = req.query as Record<string, string | string[] | undefined>;
  const campuses = queryList(q, "campuses");
  if (scope.campuses?.length && campuses.some((name) => !scope.campuses!.includes(name))) {
    res.status(403).json({ error: "Not permitted for this campus" });
    return;
  }
  const semesters = queryList(q, "semesters");
  const sections = queryList(q, "sections").filter((value) => value.includes("\t"));
  const subjects = queryList(q, "subjects").sort();
  const dates = closedDateScope({ dateFrom: firstQuery(q, "dateFrom"), dateTo: firstQuery(q, "dateTo") });
  const cacheKey = `attendance-trend:v2:${session.role}:${JSON.stringify(scope)}:${campuses.slice().sort().join("||")}:${semesters.slice().sort().join("||")}:${sections.slice().sort().join("||")}:${subjects.join("||")}:${dates.dateFrom ?? ""}:${dates.dateTo ?? ""}`;
  const cached = cacheGet<object>(cacheKey);
  if (cached) {
    res.json(cached);
    return;
  }
  try {
    const points = await getAttendanceTrend(scope, {
      campuses,
      semesters,
      sections,
      subjects,
      dateFrom: dates.dateFrom,
      dateTo: dates.dateTo,
    });
    const body = { points };
    cacheSet(cacheKey, body, 15 * 60 * 1000);
    res.json(body);
  } catch (err) {
    req.log.error({ err }, "Error fetching attendance trend");
    res.status(500).json({ error: "Failed to fetch attendance trend" });
  }
});

// UNUSED (2026-10-14): no page in the dashboard calls this endpoint. Commented out, not deleted; uncomment to restore.
// router.get("/attendance-group", requireSession(), async (req, res): Promise<void> => {
//   const session = req.session!;
//   const scope = scopeForSession({
//     role: session.role as Role,
//     campuses: session.campuses,
//     subjects: session.subjects,
//   });
//   const q = req.query as Record<string, string | undefined>;
//   const grain = q["group"] as AttendanceGrain;
//   if (!ATTENDANCE_GRAINS.has(grain)) {
//     res.status(400).json({ error: "group is required" });
//     return;
//   }
//   const campus = q["campus"]?.trim() || undefined;
//   if (campus && scope.campuses?.length && !scope.campuses.includes(campus)) {
//     res.status(403).json({ error: "Not permitted for this campus" });
//     return;
//   }
//   const dates = closedDateScope(q);
//   const cacheKey = `attendance-group:v2:${session.role}:${JSON.stringify(scope)}:${grain}:${campus ?? ""}:${dates.semester ?? ""}:${dates.dateFrom ?? ""}:${dates.dateTo ?? ""}`;
//   const cached = cacheGet<object>(cacheKey);
//   if (cached) {
//     res.json(cached);
//     return;
//   }
//   try {
//     const rows = await getAttendanceGroupStats(scope, { grain, campus, ...dates });
//     const payload = rows.map((row) => ({
//       ...row,
//       spiPath: row.studentId ? spiSharePath(row.studentId) : null,
//     }));
//     cacheSet(cacheKey, payload, 10 * 60 * 1000);
//     res.json(payload);
//   } catch (err) {
//     req.log.error({ err }, "Error fetching attendance group stats");
//     res.status(500).json({ error: "Failed to fetch attendance stats" });
//   }
// });

router.get("/attendance-stats/columns", requireSession(), async (req, res): Promise<void> => {
  const session = req.session!;
  try {
    const selection = await getColumnSelection(session.sub);
    res.json({
      columns: selection.columns,
      personalized: selection.personalized,
      canSetDefault: session.role === "superadmin",
    });
  } catch (err) {
    req.log.error({ err }, "Error reading attendance column prefs");
    res.status(500).json({ error: "Failed to load columns" });
  }
});

router.put("/attendance-stats/columns", requireSession(), async (req, res): Promise<void> => {
  const columns = sanitizeColumns(req.body?.columns);
  if (!columns) {
    res.status(400).json({ error: "columns must be a list" });
    return;
  }
  try {
    await saveUserColumns(req.session!.sub, columns);
    res.json({ columns, personalized: true });
  } catch (err) {
    req.log.error({ err }, "Error saving attendance column prefs");
    res.status(500).json({ error: "Failed to save columns" });
  }
});

router.put(
  "/attendance-stats/columns/default",
  requireSession(),
  async (req, res): Promise<void> => {
    if (req.session!.role !== "superadmin") {
      res.status(403).json({ error: "Only a Super Admin can set the default columns" });
      return;
    }
    const columns = sanitizeColumns(req.body?.columns);
    if (!columns) {
      res.status(400).json({ error: "columns must be a list" });
      return;
    }
    try {
      await saveDefaultColumns(columns);
      res.json({ columns });
    } catch (err) {
      req.log.error({ err }, "Error saving default attendance columns");
      res.status(500).json({ error: "Failed to save default columns" });
    }
  },
);

export default router;
