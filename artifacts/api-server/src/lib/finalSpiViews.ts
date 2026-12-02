import { pool } from "@workspace/db";
import { logger } from "./logger.js";
import { getCachedPlacement } from "./spiReportSync.js";
import { isTestStudent } from "./testStudents.js";

/**
 * Whether students saw their published Final SPI (Final SPI Analysis on the SPI Analytics page).
 * One row per student × semester in spi_final_views: when the "Your SPI Is Out" popup was first / last shown and how
 * often, when the student clicked Later, and when they first opened the Final SPI score card (from the popup or the
 * Semester menu). Rows are created and updated, never deleted. Staff previews are not saved (the routes check the
 * session). A tracking failure is logged and never blocks the student.
 */
const CREATE_VIEWS = `CREATE TABLE IF NOT EXISTS spi_final_views (
    student_id text NOT NULL,
    semester text NOT NULL,
    college text,
    batch text,
    section text,
    is_test boolean NOT NULL DEFAULT false,
    popup_first_at timestamptz,
    popup_last_at timestamptz,
    popup_count integer NOT NULL DEFAULT 0,
    later_at timestamptz,
    opened_at timestamptz,
    PRIMARY KEY (student_id, semester)
  )`;

let ready: Promise<void> | null = null;

/** Creates spi_final_views only when missing (the published app's user may not own an existing one). */
export function ensureFinalViewsTable(): Promise<void> {
  ready ??= (async () => {
    const { rows } = await pool.query<{ ok: boolean }>("SELECT to_regclass('spi_final_views') IS NOT NULL AS ok");
    if (!rows[0]?.ok) await pool.query(CREATE_VIEWS);
  })().catch((err) => {
    ready = null;
    throw err;
  });
  return ready;
}

export type FinalViewEvent = "shown" | "later" | "opened";
export const FINAL_VIEW_EVENTS: FinalViewEvent[] = ["shown", "later", "opened"];

/** SET clause per event. "opened" and the first popup keep their first time; Later keeps the latest click. */
const SET: Record<FinalViewEvent, string> = {
  shown: "popup_first_at = COALESCE(spi_final_views.popup_first_at, now()), popup_last_at = now(), popup_count = spi_final_views.popup_count + 1",
  later: "later_at = now()",
  opened: "opened_at = COALESCE(spi_final_views.opened_at, now())",
};
const INSERT_VALUES: Record<FinalViewEvent, string> = {
  shown: "now(), now(), 1, NULL, NULL",
  later: "NULL, NULL, 0, now(), NULL",
  opened: "NULL, NULL, 0, NULL, now()",
};

/** Saves one event for a student's published semester, with the student's college, batch and section from the synced report. */
export async function recordFinalView(studentKey: string, semester: string, event: FinalViewEvent): Promise<void> {
  try {
    await ensureFinalViewsTable();
    const [placement, isTest] = await Promise.all([getCachedPlacement(studentKey).catch(() => null), isTestStudent(studentKey).catch(() => false)]);
    await pool.query(
      `INSERT INTO spi_final_views (student_id, semester, college, batch, section, is_test, popup_first_at, popup_last_at, popup_count, later_at, opened_at)
       VALUES ($1, $2, $3, $4, $5, $6, ${INSERT_VALUES[event]})
       ON CONFLICT (student_id, semester) DO UPDATE SET ${SET[event]}`,
      [studentKey, semester.trim(), placement?.college ?? null, placement?.batch ?? null, placement?.section ?? null, isTest],
    );
  } catch (err) {
    logger.error({ err, event }, "Saving spi_final_views failed");
  }
}

/** True when the student has opened the Final SPI score card of that semester at least once. */
export async function finalViewOpened(studentKey: string, semester: string): Promise<boolean> {
  try {
    const { rows: exists } = await pool.query<{ ok: boolean }>("SELECT to_regclass('spi_final_views') IS NOT NULL AS ok");
    if (!exists[0]?.ok) return false;
    const { rows } = await pool.query<{ opened: boolean }>(
      "SELECT opened_at IS NOT NULL AS opened FROM spi_final_views WHERE student_id = $1 AND semester = $2",
      [studentKey, semester.trim()],
    );
    return rows[0]?.opened === true;
  } catch (err) {
    logger.error({ err }, "Reading spi_final_views failed");
    return false;
  }
}
