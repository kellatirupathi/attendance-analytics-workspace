import { pool } from "@workspace/db";
import { logger } from "./logger.js";
import { getCachedPlacement } from "./spiReportSync.js";
import { isTestStudent } from "./testStudents.js";

/**
 * Whether students saw their published Final SPI (Final SPI Analysis on the SPI Analytics page).
 * One row per student × semester in spi_final_views: when the "Your SPI Is Out" popup was first / last shown and how
 * often, when the student clicked Later or View in it, and when they first opened the Final SPI score card (from the
 * popup, the Semester menu or a report that opens on that semester). Rows are created and updated, never deleted.
 * Staff previews are not saved (the routes check the session). A tracking failure is logged and never blocks the student.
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
    popup_viewed_at timestamptz,
    PRIMARY KEY (student_id, semester)
  )`;

let ready: Promise<void> | null = null;

/** Creates spi_final_views only when missing (the published app's user may not own an existing one). */
export function ensureFinalViewsTable(): Promise<void> {
  ready ??= (async () => {
    const { rows } = await pool.query<{ ok: boolean }>("SELECT to_regclass('spi_final_views') IS NOT NULL AS ok");
    if (!rows[0]?.ok) await pool.query(CREATE_VIEWS);
    // Added after the first release; a table made before has no such column yet.
    else await pool.query("ALTER TABLE spi_final_views ADD COLUMN IF NOT EXISTS popup_viewed_at timestamptz");
  })().catch((err) => {
    ready = null;
    throw err;
  });
  return ready;
}

/** shown / later / view = the popup (view: its View button); opened = the Final SPI score card was sent to the student. */
export type FinalViewEvent = "shown" | "later" | "view" | "opened";
export const FINAL_VIEW_EVENTS: FinalViewEvent[] = ["shown", "later", "view", "opened"];

/** SET clause per event. "opened" and the first popup keep their first time; Later keeps the latest click. */
const SET: Record<FinalViewEvent, string> = {
  shown: "popup_first_at = COALESCE(spi_final_views.popup_first_at, now()), popup_last_at = now(), popup_count = spi_final_views.popup_count + 1",
  later: "later_at = now()",
  view: "popup_viewed_at = COALESCE(spi_final_views.popup_viewed_at, now()), opened_at = COALESCE(spi_final_views.opened_at, now())",
  opened: "opened_at = COALESCE(spi_final_views.opened_at, now())",
};
const INSERT_VALUES: Record<FinalViewEvent, string> = {
  shown: "now(), now(), 1, NULL, NULL, NULL",
  later: "NULL, NULL, 0, now(), NULL, NULL",
  view: "NULL, NULL, 0, NULL, now(), now()",
  opened: "NULL, NULL, 0, NULL, now(), NULL",
};

/** Saves one event for a student's published semester, with the student's college, batch and section from the synced report. */
export async function recordFinalView(studentKey: string, semester: string, event: FinalViewEvent): Promise<void> {
  try {
    await ensureFinalViewsTable();
    const [placement, isTest] = await Promise.all([getCachedPlacement(studentKey).catch(() => null), isTestStudent(studentKey).catch(() => false)]);
    await pool.query(
      `INSERT INTO spi_final_views (student_id, semester, college, batch, section, is_test, popup_first_at, popup_last_at, popup_count, later_at, opened_at, popup_viewed_at)
       VALUES ($1, $2, $3, $4, $5, $6, ${INSERT_VALUES[event]})
       ON CONFLICT (student_id, semester) DO UPDATE SET ${SET[event]}`,
      [studentKey, semester.trim(), placement?.college ?? null, placement?.batch ?? null, placement?.section ?? null, isTest],
    );
  } catch (err) {
    logger.error({ err, event }, "Saving spi_final_views failed");
  }
}

/**
 * True when the student clicked View in the "Your SPI Is Out" popup for that semester: the popup then stops. Opening
 * the score card another way (Semester menu, or the report opening on that semester) does not stop it.
 */
export async function finalNoticeDone(studentKey: string, semester: string): Promise<boolean> {
  try {
    const { rows: exists } = await pool.query<{ ok: boolean }>("SELECT to_regclass('spi_final_views') IS NOT NULL AS ok");
    if (!exists[0]?.ok) return false;
    await ensureFinalViewsTable();
    const { rows } = await pool.query<{ done: boolean }>(
      "SELECT popup_viewed_at IS NOT NULL AS done FROM spi_final_views WHERE student_id = $1 AND semester = $2",
      [studentKey, semester.trim()],
    );
    return rows[0]?.done === true;
  } catch (err) {
    logger.error({ err }, "Reading spi_final_views failed");
    return false;
  }
}
