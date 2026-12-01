import { pool } from "@workspace/db";
import { isExcludedInstitute } from "./excludedInstitutes.js";
import { createSnapshot } from "./snapshot.js";
import { savedReportEndedSql, savedReportTrackedSql } from "./reportEnded.js";
import { PAST_REPORTS_SQL } from "./pastSemesters.js";
import { fsaPart, hyphenate, shortSection, type AttendanceState, type DirectoryCourse, type DirectoryPart, type DirectoryStudent, type FinalSpiBrief } from "./directoryReportModel.js";
import { methodOfRules } from "./fsaOnlySpi.js";
import { logger } from "./logger.js";

/**
 * One copy of the saved student reports (spi_report_cache, rebuilt by the report sync), refreshed in the
 * background (snapshot.ts). The Student Directory reads this copy and filters it in memory, so changing a
 * filter never waits for a database round trip. Read-only: the report code is not touched.
 */
interface Row {
  student_id: string;
  college: string | null;
  batch: string | null;
  semester: string | null;
  section: string | null;
  ended: boolean;
  attendance_pct: string | number | null;
  spi: string | number | null;
  name: string | null;
  att_state: string | null;
  att_tier: string | null;
  att_present: string | number | null;
  att_held: string | number | null;
  debt: number | string | null;
  courses: { n?: string; cq?: unknown; mq?: unknown; sa?: unknown; fsa?: unknown; att?: unknown; p?: unknown; h?: unknown; score?: unknown; pts?: unknown; lvl?: unknown }[] | null;
}

interface FinalRow {
  student_id: string;
  semester: string;
  status: string;
  spi: string | number | null;
  rules_version: string;
  courses: { name?: unknown; final?: unknown }[] | null;
}

/** A published Final SPI and the course FSAs it was worked out from (course name in lower case → the saved FinalPart). */
interface PublishedFinal {
  brief: FinalSpiBrief;
  fsaByCourse: Map<string, unknown>;
}

const courseKey = (name: unknown) => String(name ?? "").trim().toLowerCase();

const finalKey = (student: string, semester: string | null) => `${student}|${(semester ?? "").trim()}`;

/** The newest published Final SPI of every student × semester (finalSpiStore.ts). Empty when the tables don't exist yet. */
async function loadPublishedFinals(): Promise<Map<string, PublishedFinal>> {
  const out = new Map<string, PublishedFinal>();
  const { rows: exists } = await pool.query<{ ok: boolean }>(
    "SELECT to_regclass('spi_final_results') IS NOT NULL AND to_regclass('spi_final_runs') IS NOT NULL AS ok",
  );
  if (!exists[0]?.ok) return out;
  const { rows } = await pool.query<FinalRow>(
    `SELECT DISTINCT ON (r.student_id, TRIM(r.semester)) r.student_id, TRIM(r.semester) AS semester, r.status, r.spi, run.rules_version,
       (SELECT jsonb_agg(jsonb_build_object('name', c->'name', 'final', c->'final')) FROM jsonb_array_elements(COALESCE(r.result->'courses', '[]'::jsonb)) c) AS courses
     FROM spi_final_results r JOIN spi_final_runs run ON run.id = r.run_id
     ORDER BY r.student_id, TRIM(r.semester), run.id DESC`,
  );
  for (const r of rows) {
    const status = r.status === "spi" || r.status === "on_hold" ? r.status : "no_fsa";
    out.set(finalKey(r.student_id, r.semester), {
      brief: { status, spi: status === "spi" ? num(r.spi) : null, method: methodOfRules(r.rules_version) },
      fsaByCourse: new Map((r.courses ?? []).map((c) => [courseKey(c.name), c.final])),
    });
  }
  return out;
}

const num = (v: unknown): number | null => {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const part = (v: unknown): DirectoryPart | null => {
  if (!v || typeof v !== "object") return null;
  const p = v as { avgPct?: unknown; total?: unknown };
  const avgPct = num(p.avgPct);
  const total = num(p.total);
  return avgPct == null || total == null ? null : { avgPct, total };
};

/**
 * The live cache, plus students the cache no longer has: their semester ended, so the hourly sync (which only
 * sees current-semester rows) dropped them. Their last saved report is in spi_report_history; it is shown
 * marked as ended. A student in both places keeps the live row.
 */
const REPORTS_WITH_HISTORY = `(
  SELECT student_id, college, batch, semester, section, attendance_pct, spi, report, built_at, false AS ended FROM spi_report_cache
  UNION ALL
  SELECT h.student_id, h.college, h.batch, h.semester, h.section, h.attendance_pct, h.spi, h.report, h.built_at, ${savedReportEndedSql("h.report")} AS ended
  FROM spi_report_history h
  WHERE NOT EXISTS (SELECT 1 FROM spi_report_cache c WHERE c.student_id = h.student_id) AND ${savedReportTrackedSql("h")}
) r`;
const REPORTS_CACHE_ONLY = "(SELECT student_id, college, batch, semester, section, attendance_pct, spi, report, built_at, false AS ended FROM spi_report_cache) r";
/** Ended semesters' saved reports, one per student × semester, for the Semester filter's ended choices (`past` rows). */
const PAST_REPORTS = `(SELECT student_id, college, batch, semester, section, attendance_pct, spi, report, built_at, true AS ended FROM ${PAST_REPORTS_SQL} p) r`;

async function load(): Promise<DirectoryStudent[]> {
  const select = (source: string, distinct = "r.student_id") =>
    `SELECT DISTINCT ON (${distinct})
        r.student_id, r.college, r.batch, r.semester, r.section, r.attendance_pct, r.spi, r.ended,
        r.report->>'studentName' AS name,
        r.report->'attendance'->>'state' AS att_state,
        r.report->'attendance'->>'tier' AS att_tier,
        r.report->'attendance'->>'present' AS att_present,
        r.report->'attendance'->>'held' AS att_held,
        jsonb_array_length(COALESCE(r.report->'skillDebt', '[]'::jsonb)) AS debt,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('n', c->>'name', 'cq', c->'classroom', 'mq', c->'module', 'sa', c->'skillAssessment', 'fsa', c->'finalAssessment', 'att', c->'attendancePct', 'p', c->'present', 'h', c->'held', 'score', c->'courseScore', 'pts', c->'points', 'lvl', c->>'level'))
                  FROM jsonb_array_elements(COALESCE(r.report->'courses', '[]'::jsonb)) c), '[]'::jsonb) AS courses
     FROM ${source}
     ORDER BY ${distinct}, r.built_at DESC`;
  let rows: Row[];
  let pastRows: Row[] = [];
  try {
    [rows, pastRows] = await Promise.all([
      pool.query<Row>(select(REPORTS_WITH_HISTORY)).then((r) => r.rows),
      pool.query<Row>(select(PAST_REPORTS, "r.student_id, r.semester")).then((r) => r.rows),
    ]);
  } catch {
    // spi_report_history not created yet (fresh database): the live cache alone.
    rows = (await pool.query<Row>(select(REPORTS_CACHE_ONLY))).rows;
  }
  // A failure here must not empty the directory: pages then show the expected SPI as before.
  const finals = await loadPublishedFinals().catch((err) => {
    logger.error({ err }, "Reading published Final SPI for the directory failed");
    return new Map<string, PublishedFinal>();
  });
  const out: DirectoryStudent[] = [];
  const all = [...rows.map((r) => ({ r, past: false })), ...pastRows.map((r) => ({ r, past: true }))];
  for (const { r, past } of all) {
    const college = (r.college ?? "").trim();
    if (!college || isExcludedInstitute(college)) continue;
    const state: AttendanceState = r.att_state === "met" ? "met" : r.att_state === "not_met" ? "not_met" : "not_available";
    const published = finals.get(finalKey(r.student_id, r.semester)) ?? null;
    const courses: DirectoryCourse[] = (r.courses ?? []).map((c) => {
      // Published batch: the course FSA the Final SPI was worked out from (ended semesters' saved reports are not
      // rebuilt, so they may not carry it). Otherwise the saved report's own FSA, when it has one.
      const fsa = fsaPart(published?.fsaByCourse.has(courseKey(c.n)) ? published.fsaByCourse.get(courseKey(c.n)) : c.fsa);
      return { name: String(c.n ?? "").trim(), classroom: part(c.cq), module: part(c.mq), skill: part(c.sa), fsa: fsa.part, ...(fsa.absent ? { fsaAbsent: true } : {}), attendancePct: num(c.att), present: num(c.p) ?? 0, held: num(c.h) ?? 0, score: num(c.score), points: num(c.pts), levelF: c.lvl === "F" };
    }).filter((c) => c.name);
    const finalSpi = published?.brief ?? null;
    out.push({
      studentId: hyphenate(r.student_id),
      name: r.name?.trim() || null,
      college,
      batch: r.batch?.trim() || "Unknown",
      semester: r.semester?.trim() || null,
      section: shortSection(r.section),
      attendancePct: num(r.attendance_pct),
      attPresent: num(r.att_present) ?? 0,
      attHeld: num(r.att_held) ?? 0,
      attendanceState: state,
      tier: (["eligible", "recovery_eligible", "at_risk", "ineligible"] as const).find((t) => t === r.att_tier) ?? null,
      spi: num(r.spi),
      skillDebt: (Number(r.debt) || 0) > 0,
      ...(r.ended ? { ended: true } : {}),
      ...(past ? { past: true } : {}),
      courses,
      ...(finalSpi ? { finalSpi } : {}),
    });
  }
  return out;
}

/**
 * The id of the last successful report sync. The sync runs as its own scheduled job (another process), so the
 * directory copy cannot be told directly; it compares this id instead and reloads as soon as it changes.
 */
async function lastSyncToken(): Promise<string | null> {
  // The India date is part of it: a semester whose end date passes today moves to the ended choices.
  // The newest published Final SPI version too, so a Publish shows on every page without waiting for a sync.
  const { rows } = await pool.query<{ t: string | null }>(
    `SELECT CONCAT(MAX(id)::text, ':', (now() AT TIME ZONE 'Asia/Kolkata')::date::text) AS t FROM spi_report_sync_runs WHERE status = 'success'`,
  );
  let finalId = "";
  try {
    const { rows: f } = await pool.query<{ id: string | null }>(
      "SELECT CASE WHEN to_regclass('spi_final_runs') IS NULL THEN NULL ELSE (SELECT MAX(id)::text FROM spi_final_runs) END AS id",
    );
    finalId = f[0]?.id ?? "";
  } catch {
    // Table missing or unreadable: the sync id alone.
  }
  const t = rows[0]?.t ?? null;
  return t == null ? null : `${t}:f${finalId}`;
}

export const directorySnapshot = createSnapshot<DirectoryStudent[]>("student-directory-reports", load, { token: lastSyncToken });
