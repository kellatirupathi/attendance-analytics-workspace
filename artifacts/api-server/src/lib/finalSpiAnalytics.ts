import { pool } from "@workspace/db";
import { cacheGet, cacheSet } from "./cache.js";
import { excludedInstituteNames } from "./excludedInstitutes.js";
import type { PageRequest } from "./pagination.js";
import type { SessionScope } from "./rbac.js";
import { buildFinalAnalytics, finalFilterOptions, type FinalAnalytics, type FinalAnalyticsFilters, type FinalViewRow } from "./finalSpiAnalyticsModel.js";

/**
 * Loads Final SPI Analysis rows from Postgres: every student of the newest published version of each batch × semester
 * (spi_final_runs / spi_final_results), with name and section from that semester's saved report and the student's
 * popup / score card events (spi_final_views). Read-only; one query, reused for 30 s (paging, CSV). Counting is in
 * finalSpiAnalyticsModel.ts. Excluded institutes and the user's campuses apply; test logins are never published.
 */
const ROWS_SQL = `
  WITH latest AS (
    SELECT DISTINCT ON (TRIM(college), TRIM(batch), TRIM(semester)) id
    FROM spi_final_runs ORDER BY TRIM(college), TRIM(batch), TRIM(semester), id DESC
  )
  SELECT r.student_id, TRIM(r.college) AS college, TRIM(r.batch) AS batch, TRIM(r.semester) AS semester,
         r.status, r.spi, COALESCE(jsonb_array_length(r.result->'skillDebt'), 0) AS debt,
         h.name, h.section,
         VIEWS_COLUMNS
  FROM spi_final_results r
  JOIN latest l ON l.id = r.run_id
  LEFT JOIN LATERAL (
    SELECT x.report->>'studentName' AS name, x.section FROM spi_report_history x
    WHERE x.student_id = r.student_id AND TRIM(x.semester) = TRIM(r.semester)
    ORDER BY x.built_at DESC LIMIT 1
  ) h ON true
  VIEWS_JOIN
  WHERE ($1::text[] IS NULL OR TRIM(r.college) = ANY($1::text[]))
    AND NOT (LOWER(TRIM(r.college)) = ANY($2::text[]))`;

const WITH_VIEWS = {
  columns: "v.popup_first_at, v.later_at, v.opened_at",
  join: "LEFT JOIN spi_final_views v ON v.student_id = r.student_id AND v.semester = TRIM(r.semester) AND NOT v.is_test",
};
const NO_VIEWS = { columns: "NULL::timestamptz AS popup_first_at, NULL::timestamptz AS later_at, NULL::timestamptz AS opened_at", join: "" };

type Raw = {
  student_id: string;
  college: string;
  batch: string;
  semester: string;
  status: string;
  spi: number | string | null;
  debt: number | string;
  name: string | null;
  section: string | null;
  popup_first_at: Date | string | null;
  later_at: Date | string | null;
  opened_at: Date | string | null;
};

const iso = (v: Date | string | null) => (v == null ? null : new Date(v).toISOString());

async function loadRows(scope: SessionScope): Promise<FinalViewRow[]> {
  const key = `final-spi-analytics:rows:${JSON.stringify(scope.campuses ?? null)}`;
  const hit = cacheGet<FinalViewRow[]>(key);
  if (hit) return hit;
  const { rows: tables } = await pool.query<{ results: boolean; views: boolean }>(
    "SELECT to_regclass('spi_final_results') IS NOT NULL AS results, to_regclass('spi_final_views') IS NOT NULL AS views",
  );
  if (!tables[0]?.results) return [];
  const v = tables[0].views ? WITH_VIEWS : NO_VIEWS;
  const sql = ROWS_SQL.replace("VIEWS_COLUMNS", v.columns).replace("VIEWS_JOIN", v.join);
  const { rows } = await pool.query<Raw>(sql, [scope.campuses?.length ? scope.campuses : null, excludedInstituteNames()]);
  const out: FinalViewRow[] = rows.map((r) => ({
    studentId: r.student_id,
    name: r.name,
    college: r.college,
    batch: r.batch,
    semester: r.semester,
    section: r.section,
    status: r.status,
    spi: r.spi == null ? null : Number(r.spi),
    debt: Number(r.debt) || 0,
    popupFirstAt: iso(r.popup_first_at),
    laterAt: iso(r.later_at),
    openedAt: iso(r.opened_at),
  }));
  cacheSet(key, out, 30 * 1000);
  return out;
}

export async function getFinalSpiAnalytics(scope: SessionScope, f: FinalAnalyticsFilters, pageRequest: PageRequest): Promise<FinalAnalytics> {
  return buildFinalAnalytics(await loadRows(scope), f, pageRequest);
}

export async function getFinalSpiFilterOptions(scope: SessionScope) {
  return finalFilterOptions(await loadRows(scope));
}
