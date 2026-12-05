/**
 * Final SPI (fsaOnlySpi.ts), published by a Super Admin from the SPI page (Final SPI tab), kept apart from the report sync.
 *
 * - The list of batches comes from the data: every college + batch + semester with Final Skill Assessment rows in
 *   BigQuery, with its semester end date from the saved reports. Publishing is allowed only once that semester ended
 *   and a method is set.
 * - spi_final_methods: the SPI method per college + batch + semester ("fsa_only" or "full"); no row = not decided.
 * - spi_final_runs: one row per Publish (a "version": scope, rules version = method, counts, who).
 * - spi_final_results: one row per student per version. INSERT ONLY: never updated or deleted, so every version stays,
 *   whatever later happens to BigQuery or to the student.
 * Every version is published: the report shows a student's result from the newest version of that semester.
 * (is_final / finalized_* are left from the earlier "Mark final" step and are no longer used.)
 * The report sync never touches these tables. The app creates them when missing (Dev and Prod alike).
 */
import { pool } from "@workspace/db";
import { bqQuery, BQ_HEAVY_QUERY_TIMEOUT_MS, BQ_LOCATION } from "./bigquery.js";
import { cacheGet, cacheSet, cacheDeletePrefix } from "./cache.js";
import { logger } from "./logger.js";
import { getSkillAssessmentRows, SKILL_ASSESSMENT_TABLE, type StudentSkillAssessment } from "./queries.js";
import { getSkillAssessmentMap, reportCourseIn } from "./skillAssessmentMap.js";
import { savedReportLatestCopySql, todayInIndia } from "./reportEnded.js";
import { finalAssessmentSql } from "./skillAssessmentType.js";
import {
  buildFinalSpi,
  finalSpiStats,
  methodOfRules,
  RULES_VERSION,
  type FinalSpiCourseInput,
  type FinalSpiResult,
  type FinalSpiStats,
  type FsaOnlyScope,
  type SpiMethod,
} from "./fsaOnlySpi.js";
import type { SkillAssessmentRow } from "./spiScorecardRules.js";
import { coverageComplete, finalCourseCoverage, type FinalCourseCoverage } from "./finalCourseCoverage.js";

const CREATE_RUNS = `CREATE TABLE IF NOT EXISTS spi_final_runs (
    id serial PRIMARY KEY,
    college text NOT NULL,
    batch text NOT NULL,
    semester text NOT NULL,
    rules_version text NOT NULL,
    students integer NOT NULL,
    with_spi integer NOT NULL,
    on_hold integer NOT NULL,
    no_fsa integer NOT NULL,
    note text,
    created_by text,
    is_final boolean NOT NULL DEFAULT false,
    finalized_at timestamptz,
    finalized_by text,
    created_at timestamptz NOT NULL DEFAULT now()
  )`;

const CREATE_RESULTS = `CREATE TABLE IF NOT EXISTS spi_final_results (
    id bigserial PRIMARY KEY,
    run_id integer NOT NULL REFERENCES spi_final_runs(id),
    student_id text NOT NULL,
    college text NOT NULL,
    batch text NOT NULL,
    semester text NOT NULL,
    status text NOT NULL,
    spi real,
    result jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`;

const CREATE_INDEX = "CREATE INDEX IF NOT EXISTS spi_final_results_student ON spi_final_results (student_id, semester)";

const CREATE_METHODS = `CREATE TABLE IF NOT EXISTS spi_final_methods (
    college text NOT NULL,
    batch text NOT NULL,
    semester text NOT NULL,
    method text NOT NULL,
    updated_by text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (college, batch, semester)
  )`;

let ready: Promise<void> | null = null;

/** Creates the three tables only when missing (the published app's user may not own existing ones). */
function ensureFinalTables(): Promise<void> {
  ready ??= (async () => {
    const { rows } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = current_schema() AND table_name IN ('spi_final_runs', 'spi_final_results', 'spi_final_methods')`,
    );
    const have = new Set(rows.map((r) => r.table_name));
    if (!have.has("spi_final_runs")) await pool.query(CREATE_RUNS);
    if (!have.has("spi_final_results")) {
      await pool.query(CREATE_RESULTS);
      await pool.query(CREATE_INDEX);
    }
    if (!have.has("spi_final_methods")) await pool.query(CREATE_METHODS);
  })().catch((err) => {
    ready = null;
    throw err;
  });
  return ready;
}

const sameScope = (a: FsaOnlyScope, b: FsaOnlyScope) =>
  a.college.trim() === b.college.trim() && a.batch.trim() === b.batch.trim() && a.semester.trim() === b.semester.trim();

export interface FinalSpiRun {
  id: number;
  createdAt: string;
  createdBy: string | null;
  rulesVersion: string;
  method: SpiMethod;
  students: number;
  withSpi: number;
  onHold: number;
  noFsa: number;
  note: string | null;
  isFinal: boolean;
  finalizedAt: string | null;
  finalizedBy: string | null;
}

export interface FinalSpiScopeRow extends FsaOnlyScope {
  fsaFrom: string | null;
  fsaTo: string | null;
  fsaCourses: number;
  fsaStudents: number;
  fsaWrittenStudents: number;
  /** Which semester courses had an FSA (finalCourseCoverage.ts). */
  coverage: FinalCourseCoverage;
  /** Semester end date from the saved reports (YYYY-MM-DD); null when none has one. */
  semesterEnd: string | null;
  /** True once semesterEnd is before today in India. Generating needs it. */
  ended: boolean;
  /** The method set for this batch; else the method of its newest version; null = not decided. */
  method: SpiMethod | null;
  /** True when the method comes from the setting (false: taken from the newest version, or not decided). */
  methodSet: boolean;
  /** Newest first; every version is published (students see the first). */
  runs: FinalSpiRun[];
}

/** Every college + batch + semester with Final Skill Assessment rows, newest first, with its runs. */
export async function listFinalSpiScopes(): Promise<FinalSpiScopeRow[]> {
  const fsa = await bqQuery<{
    college: string; batch: string; semester: string; fsa_from: string | null; fsa_to: string | null;
    courses: string; students: string; written: string; course_codes: string | null;
  }>(
    `SELECT TRIM(institute_name) AS college, TRIM(batch_name) AS batch, TRIM(derived_semester_title) AS semester,
       CAST(MIN(DATE(assessment_open_at)) AS STRING) AS fsa_from, CAST(MAX(DATE(assessment_open_at)) AS STRING) AS fsa_to,
       COUNT(DISTINCT TRIM(semester_course_name)) AS courses, COUNT(DISTINCT student_user_id) AS students,
       ARRAY_TO_STRING(ARRAY_AGG(DISTINCT TRIM(semester_course_name) IGNORE NULLS), '|') AS course_codes,
       COUNT(DISTINCT IF(UPPER(TRIM(IFNULL(attempt_status, ''))) = 'ATTEMPTED', student_user_id, NULL)) AS written
     FROM ${SKILL_ASSESSMENT_TABLE}
     WHERE ${finalAssessmentSql()} AND institute_name IS NOT NULL AND batch_name IS NOT NULL AND derived_semester_title IS NOT NULL
     GROUP BY 1, 2, 3`,
    {},
    BQ_LOCATION,
    BQ_HEAVY_QUERY_TIMEOUT_MS,
  );
  const ends = (
    await pool.query<{ college: string; batch: string; semester: string; semester_end: string | null }>(
      `SELECT TRIM(college) AS college, TRIM(batch) AS batch, TRIM(semester) AS semester, MAX(LEFT(report->>'semesterEnd', 10)) AS semester_end
       FROM spi_report_history WHERE batch IS NOT NULL GROUP BY 1, 2, 3`,
    )
  ).rows;
  const [runs, methods, courseCounts, map] = await Promise.all([listRuns(), listMethods(), reportCourseCounts(fsa), getSkillAssessmentMap()]);
  const today = todayInIndia();
  return fsa
    .map((r) => {
      const scope = { college: r.college, batch: r.batch, semester: r.semester };
      const semesterEnd = ends.find((e) => sameScope(e, scope))?.semester_end ?? null;
      const own = runs.filter((run) => sameScope(run.scope, scope)).map((run) => run.run);
      const set = methods.find((m) => sameScope(m, scope))?.method ?? null;
      const counts = courseCounts.get(scopeId(scope));
      const coverage = finalCourseCoverage(
        counts?.courses ?? [],
        counts?.students ?? 0,
        (r.course_codes ?? "").split("|"),
        (code) => reportCourseIn(map.value, scope.college, scope.batch, scope.semester, code),
      );
      return {
        ...scope,
        fsaFrom: r.fsa_from,
        fsaTo: r.fsa_to,
        fsaCourses: Number(r.courses) || 0,
        fsaStudents: Number(r.students) || 0,
        fsaWrittenStudents: Number(r.written) || 0,
        coverage,
        semesterEnd,
        ended: semesterEnd != null && semesterEnd < today,
        method: set ?? own[0]?.method ?? null,
        methodSet: set != null,
        runs: own,
      };
    })
    .sort((a, b) => (b.fsaTo ?? "").localeCompare(a.fsaTo ?? "") || a.college.localeCompare(b.college));
}

const scopeId = (s: FsaOnlyScope) => [s.college, s.batch, s.semester].map((x) => x.trim().toLowerCase()).join("|");

/** Per scope: its students (newest saved copy of that semester's report) and how many carry each course. One query. */
async function reportCourseCounts(scopes: FsaOnlyScope[]): Promise<Map<string, { students: number; courses: { course: string; students: number }[] }>> {
  const out = new Map<string, { students: number; courses: { course: string; students: number }[] }>();
  if (scopes.length === 0) return out;
  const { rows } = await pool.query<{ college: string; batch: string; semester: string; course: string | null; students: number; total: number }>(
    `WITH s AS (
       SELECT DISTINCT ON (h.student_id, TRIM(h.college), TRIM(h.batch), TRIM(h.semester))
         h.student_id, TRIM(h.college) AS college, TRIM(h.batch) AS batch, TRIM(h.semester) AS semester, h.report
       FROM spi_report_history h
       WHERE (TRIM(h.college), TRIM(h.batch), TRIM(h.semester)) IN (SELECT * FROM unnest($1::text[], $2::text[], $3::text[]))
         AND ${savedReportLatestCopySql("h")}
       ORDER BY h.student_id, TRIM(h.college), TRIM(h.batch), TRIM(h.semester), h.built_at DESC),
     t AS (SELECT college, batch, semester, count(*)::int AS total FROM s GROUP BY 1, 2, 3)
     SELECT s.college, s.batch, s.semester, TRIM(co->>'name') AS course, count(*)::int AS students, t.total
     FROM s JOIN t USING (college, batch, semester)
       CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.report->'courses') = 'array' THEN s.report->'courses' ELSE '[]'::jsonb END) co
     GROUP BY 1, 2, 3, 4, t.total`,
    [scopes.map((x) => x.college.trim()), scopes.map((x) => x.batch.trim()), scopes.map((x) => x.semester.trim())],
  );
  for (const r of rows) {
    const id = scopeId(r);
    const entry = out.get(id) ?? { students: r.total, courses: [] };
    if (r.course) entry.courses.push({ course: r.course, students: r.students });
    out.set(id, entry);
  }
  return out;
}

async function listRuns(): Promise<{ scope: FsaOnlyScope; run: FinalSpiRun }[]> {
  const { rows: exists } = await pool.query<{ ok: boolean }>("SELECT to_regclass('spi_final_runs') IS NOT NULL AS ok");
  if (!exists[0]?.ok) return [];
  const { rows } = await pool.query<{
    id: number; college: string; batch: string; semester: string; rules_version: string; students: number; with_spi: number;
    on_hold: number; no_fsa: number; note: string | null; created_by: string | null; is_final: boolean;
    finalized_at: string | null; finalized_by: string | null; created_at: string;
  }>(
    `SELECT id, college, batch, semester, rules_version, students, with_spi, on_hold, no_fsa, note, created_by, is_final,
       finalized_at::text, finalized_by, created_at::text FROM spi_final_runs ORDER BY id DESC`,
  );
  return rows.map((r) => ({
    scope: { college: r.college, batch: r.batch, semester: r.semester },
    run: {
      id: r.id, createdAt: r.created_at, createdBy: r.created_by, rulesVersion: r.rules_version, method: methodOfRules(r.rules_version), students: r.students,
      withSpi: r.with_spi, onHold: r.on_hold, noFsa: r.no_fsa, note: r.note, isFinal: r.is_final,
      finalizedAt: r.finalized_at, finalizedBy: r.finalized_by,
    },
  }));
}

async function listMethods(): Promise<(FsaOnlyScope & { method: SpiMethod })[]> {
  const { rows: exists } = await pool.query<{ ok: boolean }>("SELECT to_regclass('spi_final_methods') IS NOT NULL AS ok");
  if (!exists[0]?.ok) return [];
  const { rows } = await pool.query<FsaOnlyScope & { method: string }>("SELECT college, batch, semester, method FROM spi_final_methods");
  return rows.filter((r): r is FsaOnlyScope & { method: SpiMethod } => r.method === "fsa_only" || r.method === "full");
}

/** Sets (or, with null, clears to "not decided") the SPI method of one batch. Takes effect on the next Publish. */
export async function setFinalSpiMethod(scope: FsaOnlyScope, method: SpiMethod | null, by: string | null): Promise<void> {
  await ensureFinalTables();
  const key = [scope.college.trim(), scope.batch.trim(), scope.semester.trim()];
  if (method == null) {
    await pool.query("DELETE FROM spi_final_methods WHERE college = $1 AND batch = $2 AND semester = $3", key);
    return;
  }
  await pool.query(
    `INSERT INTO spi_final_methods (college, batch, semester, method, updated_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (college, batch, semester) DO UPDATE SET method = EXCLUDED.method, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [...key, method, by],
  );
}

export interface StudentFinalSpi {
  student: string;
  courses: FinalSpiCourseInput[];
  result: FinalSpiResult;
}

export interface ScopeSummary {
  scope: FsaOnlyScope;
  method: SpiMethod;
  stats: FinalSpiStats;
  students: number;
  withSpi: number;
  onHold: number;
  noFsa: number;
  averageSpi: number | null;
  /** Final courses (as Topin names them) that no report course matched: map them on Admin → SA Course Mapping. */
  unmatchedFinalCourses: string[];
  /** Students with Final rows but no saved report of that semester. */
  finalWithoutReport: number;
  results: StudentFinalSpi[];
}

type SavedPart = { avgPct: number } | null | undefined;
type SavedCourse = { name: string; weight?: number | null; classroom?: SavedPart; module?: SavedPart; skillAssessment?: SavedPart };

export type StudentPerson = { name: string | null; section: string | null };

/**
 * Name and section of every student in one scope, from the newest saved copy of that semester's report
 * (spi_report_history). For the batch detail table and the CSV. Reads only; a student with no saved report is absent.
 */
export async function studentPeople(scope: FsaOnlyScope): Promise<Map<string, StudentPerson>> {
  const { rows } = await pool.query<{ student_id: string; name: string | null; section: string | null }>(
    `SELECT h.student_id, NULLIF(TRIM(h.report->>'studentName'), '') AS name, NULLIF(TRIM(h.section), '') AS section
     FROM spi_report_history h
     WHERE TRIM(h.college) = $1 AND TRIM(h.batch) = $2 AND TRIM(h.semester) = $3 AND ${savedReportLatestCopySql("h")}
     ORDER BY h.built_at`,
    [scope.college.trim(), scope.batch.trim(), scope.semester.trim()],
  );
  // Oldest first, so the newest copy of a student wins.
  return new Map(rows.map((r) => [r.student_id, { name: r.name, section: r.section }]));
}

/** Works out the Final SPI of every student in one scope with one method, from the saved report courses and BigQuery Finals. Reads only. */
export async function computeScope(scope: FsaOnlyScope, method: SpiMethod = "fsa_only", finals?: Map<string, StudentSkillAssessment[]>): Promise<ScopeSummary> {
  const [{ rows }, map, finalRows] = await Promise.all([
    pool.query<{ student_id: string; report: { courses?: SavedCourse[] } }>(
      `SELECT h.student_id, h.report FROM spi_report_history h
       WHERE TRIM(h.college) = $1 AND TRIM(h.batch) = $2 AND TRIM(h.semester) = $3 AND ${savedReportLatestCopySql("h")}`,
      [scope.college.trim(), scope.batch.trim(), scope.semester.trim()],
    ),
    getSkillAssessmentMap(),
    finals ? Promise.resolve(finals) : getSkillAssessmentRows("all", "final"),
  ]);
  const unmatched = new Set<string>();
  const inScope = (r: StudentSkillAssessment) => sameScope(r, scope);
  const linkedFor = (student: string): SkillAssessmentRow[] =>
    (finalRows.get(student) ?? []).filter(inScope).flatMap((f) => {
      const course = reportCourseIn(map.value, f.college, f.batch, f.semester, f.saCourse);
      if (!course) {
        unmatched.add(f.saCourse);
        return [];
      }
      return [{ course, round: `${f.semester}|${f.round}`, held: f.held, attempted: f.attempted, scorePct: f.scorePct }];
    });
  const reported = new Set(rows.map((r) => r.student_id));
  const results: StudentFinalSpi[] = rows.map((r) => {
    const courses: FinalSpiCourseInput[] = (r.report.courses ?? []).map((c) => ({
      name: c.name,
      weight: c.weight ?? null,
      classroom: c.classroom ?? null,
      module: c.module ?? null,
      skillAssessment: c.skillAssessment ?? null,
    }));
    return { student: r.student_id, courses, result: buildFinalSpi(courses, linkedFor(r.student_id), method) };
  });
  let finalWithoutReport = 0;
  for (const [student, list] of finalRows) if (!reported.has(student) && list.some(inScope)) finalWithoutReport += 1;
  const spis = results.filter((s) => s.result.status === "spi").map((s) => s.result.spi ?? 0);
  return {
    scope,
    method,
    stats: finalSpiStats(results.map((s) => s.result)),
    students: results.length,
    withSpi: spis.length,
    onHold: results.filter((s) => s.result.status === "on_hold").length,
    noFsa: results.filter((s) => s.result.status === "no_fsa").length,
    averageSpi: spis.length ? Math.round((spis.reduce((a, b) => a + b, 0) / spis.length) * 100) / 100 : null,
    unmatchedFinalCourses: [...unmatched].sort(),
    finalWithoutReport,
    results,
  };
}

/**
 * Publishes a new version of a scope (insert only, one transaction) with the batch's method: students see it at once.
 * Refuses a scope whose semester has not ended, one with no method set, one with no Final rows, and one with no saved
 * reports. Returns the version id and the summary.
 */
export async function publishFinalSpi(
  scope: FsaOnlyScope,
  { by, note, allowPartial = false }: { by: string | null; note?: string | null; allowPartial?: boolean },
): Promise<{ ok: true; runId: number; summary: ScopeSummary } | { ok: false; error: string }> {
  const row = (await listFinalSpiScopes()).find((s) => sameScope(s, scope));
  if (!row) return { ok: false, error: "No Final Skill Assessment data for this college, batch and semester" };
  if (!row.ended) return { ok: false, error: `The semester has not ended yet${row.semesterEnd ? ` (ends ${row.semesterEnd})` : ""}` };
  if (!row.methodSet || !row.method) return { ok: false, error: "Set the SPI method for this batch first" };
  const cov = row.coverage;
  const partial = !coverageComplete(cov);
  if (partial && !allowPartial) {
    return {
      ok: false,
      error: `Final Skill Assessment held for ${cov.held.length} of ${cov.courses.length} courses (not held: ${cov.notHeld.join(", ")}). Confirm to publish with these courses only.`,
    };
  }
  const coverageNote = partial ? `FSA held for ${cov.held.length} of ${cov.courses.length} courses; not held: ${cov.notHeld.join(", ")}` : null;
  note = [note?.trim() || null, coverageNote].filter(Boolean).join(" · ").slice(0, 1000) || null;
  const method = row.method;
  const summary = await computeScope(scope, method);
  if (summary.students === 0) return { ok: false, error: "No saved reports for this college, batch and semester" };
  await ensureFinalTables();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO spi_final_runs (college, batch, semester, rules_version, students, with_spi, on_hold, no_fsa, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
      [scope.college, scope.batch, scope.semester, RULES_VERSION[method], summary.students, summary.withSpi, summary.onHold, summary.noFsa, note ?? null, by],
    );
    const runId = rows[0]!.id;
    const BATCH = 200;
    for (let i = 0; i < summary.results.length; i += BATCH) {
      const part = summary.results.slice(i, i + BATCH);
      // $1 run, $2–$4 scope, then 4 per student.
      const values = part.map((_, j) => `($1, $2, $3, $4, $${j * 4 + 5}, $${j * 4 + 6}, $${j * 4 + 7}, $${j * 4 + 8}::jsonb)`);
      await client.query(
        `INSERT INTO spi_final_results (run_id, college, batch, semester, student_id, status, spi, result) VALUES ${values.join(", ")}`,
        [runId, scope.college, scope.batch, scope.semester, ...part.flatMap((s) => [s.student, s.result.status, s.result.spi, JSON.stringify(s.result)])],
      );
    }
    await client.query("COMMIT");
    cacheDeletePrefix("spiFinal:");
    logger.info({ runId, scope, method, students: summary.students, by }, "Final SPI published");
    return { ok: true, runId, summary };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** The saved results of one version, for the CSV and the batch detail. */
export async function runResults(
  runId: number,
): Promise<{ scope: FsaOnlyScope; method: SpiMethod; results: { student: string; result: FinalSpiResult }[] } | null> {
  await ensureFinalTables();
  const { rows: run } = await pool.query<FsaOnlyScope & { rules_version: string }>(
    "SELECT college, batch, semester, rules_version FROM spi_final_runs WHERE id = $1",
    [runId],
  );
  if (!run[0]) return null;
  const { rules_version, ...scope } = run[0];
  const { rows } = await pool.query<{ student_id: string; result: FinalSpiResult }>(
    "SELECT student_id, result FROM spi_final_results WHERE run_id = $1 ORDER BY student_id",
    [runId],
  );
  return { scope, method: methodOfRules(rules_version), results: rows.map((r) => ({ student: r.student_id, result: r.result })) };
}

/**
 * A student's Final SPI for one semester: from the newest published version; null when none.
 * Never fails the report: an error or missing table gives null.
 */
/** Semesters with a published Final SPI for this student (any version). Cached under spiFinal:, which a publish clears. */
export async function getPublishedFinalSemesters(studentKey: string): Promise<string[]> {
  const key = `spiFinal:semesters:${studentKey}`;
  const hit = cacheGet<{ v: string[] }>(key);
  if (hit) return hit.v;
  try {
    const { rows: exists } = await pool.query<{ ok: boolean }>("SELECT to_regclass('spi_final_results') IS NOT NULL AS ok");
    let v: string[] = [];
    if (exists[0]?.ok) {
      const { rows } = await pool.query<{ semester: string }>(
        "SELECT DISTINCT TRIM(semester) AS semester FROM spi_final_results WHERE student_id = $1",
        [studentKey],
      );
      v = rows.map((r) => r.semester);
    }
    cacheSet(key, { v }, 10 * 60 * 1000);
    return v;
  } catch (err) {
    logger.error({ err }, "Reading spi_final_results semesters failed");
    return [];
  }
}

export async function getFinalSpi(studentKey: string, semester: string): Promise<FinalSpiResult | null> {
  const key = `spiFinal:${studentKey}:${semester}`;
  const hit = cacheGet<{ v: FinalSpiResult | null }>(key);
  if (hit) return hit.v;
  try {
    const { rows: exists } = await pool.query<{ ok: boolean }>("SELECT to_regclass('spi_final_results') IS NOT NULL AS ok");
    let v: FinalSpiResult | null = null;
    if (exists[0]?.ok) {
      const { rows } = await pool.query<{ result: FinalSpiResult }>(
        `SELECT r.result FROM spi_final_results r JOIN spi_final_runs run ON run.id = r.run_id
         WHERE r.student_id = $1 AND TRIM(r.semester) = $2
         ORDER BY run.id DESC LIMIT 1`,
        [studentKey, semester.trim()],
      );
      v = rows[0]?.result ?? null;
    }
    cacheSet(key, { v }, 10 * 60 * 1000);
    return v;
  } catch (err) {
    logger.error({ err }, "Reading spi_final_results failed");
    return null;
  }
}
