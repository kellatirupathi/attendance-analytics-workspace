import { bqQuery } from "./bigquery.js";

/**
 * Course credits = course weights for the SPI (NIAT-SPI Execution Plan §3.3).
 *
 * Read from BigQuery niat_semester_course_wise_lp_course_credits (one row per semester course × Learning Portal
 * course, so a semester course can repeat; its credits are the same on every row, and the highest is taken, never
 * a sum). Replaces the PostgreSQL course_credits table (a 17 Oct 2026 snapshot). Ids are matched without hyphens,
 * lower-cased. Rows with a blank id or no credits are skipped; 0 credits is kept (the course stays on the report
 * but is left out of the SPI). A course whose id is not in the table has no weight ("Not set").
 *
 * Re-read at most every 10 minutes. If BigQuery cannot be read, the last good copy is kept; with no copy yet the
 * error is thrown, so no report is built (and saved) with every weight missing.
 */
const RELOAD_MS = 10 * 60 * 1000;

export const COURSE_CREDITS_TABLE =
  "`kossip-helpers.niat_post_onboarding_engagement_ai_analytics_workspace.niat_semester_course_wise_lp_course_credits`";

export const courseIdKey = (id: string) => id.trim().toLowerCase().replace(/-/g, "");

export interface CourseCredits {
  credits: Map<string, number>;
  /** Changes whenever the credits change; part of cache keys. */
  version: string;
}

let cached: { loadedAt: number; value: CourseCredits } | null = null;
let loading: Promise<CourseCredits> | null = null;

/** Credits per id from the table's rows: blank ids and missing / negative credits skipped, highest per id. Pure, for tests. */
export function creditsFromRows(rows: { id: string | null; credits: string | number | null }[]): CourseCredits {
  const credits = new Map<string, number>();
  for (const row of rows) {
    const id = courseIdKey(String(row.id ?? ""));
    const c = row.credits == null || row.credits === "" ? NaN : Number(row.credits);
    if (!id || !Number.isFinite(c) || c < 0) continue;
    credits.set(id, Math.max(credits.get(id) ?? c, c));
  }
  // Content fingerprint (the table has no updated_at): ids and credits in a fixed order.
  let hash = 0;
  for (const [id, c] of [...credits].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    for (const ch of `${id}=${c};`) hash = (Math.imul(hash, 31) + ch.charCodeAt(0)) | 0;
  }
  const total = [...credits.values()].reduce((a, b) => a + b, 0);
  return { credits, version: `credits-bq:${credits.size}:${total}:${(hash >>> 0).toString(36)}` };
}

async function loadFromBigQuery(): Promise<CourseCredits> {
  const rows = await bqQuery<{ id: string | null; credits: string | null }>(
    `SELECT CAST(semester_course_id AS STRING) AS id, CAST(credits AS STRING) AS credits FROM ${COURSE_CREDITS_TABLE}`,
  );
  return creditsFromRows(rows);
}

export async function getCourseCredits(): Promise<CourseCredits> {
  if (cached && Date.now() - cached.loadedAt < RELOAD_MS) return cached.value;
  loading ??= loadFromBigQuery()
    .then((value) => {
      cached = { loadedAt: Date.now(), value };
      return value;
    })
    .catch((err) => {
      if (cached) {
        console.error("[courseCredits] could not read the BigQuery credits table; keeping the last good copy", err);
        return cached.value;
      }
      throw err;
    })
    .finally(() => {
      loading = null;
    });
  return loading;
}

/** The course's weight: the highest credits among its ids; null when none is in the table. */
export function courseWeight(credits: CourseCredits, courseIds: string[]): number | null {
  let weight: number | null = null;
  for (const id of courseIds) {
    const c = credits.credits.get(courseIdKey(id));
    if (c != null) weight = weight == null ? c : Math.max(weight, c);
  }
  return weight;
}
