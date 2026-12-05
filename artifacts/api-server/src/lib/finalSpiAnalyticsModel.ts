import { pageOf, type Page, type PageRequest } from "./pagination.js";

/**
 * Final SPI Analysis (SPI Analytics page): pure counting over one row per student × published semester (the newest
 * published version of each batch, finalSpiAnalytics.ts loads them). No database here, so it is tested on its own.
 *
 * Stages of a student:
 * - opened   = opened the Final SPI score card at least once (from the popup or the Semester menu);
 * - seen     = saw the popup, has not opened the card (the popup has no Later button any more; older Later clicks,
 *              still in spi_final_views.later_at, are not read and count here);
 * - not_seen = none of these yet.
 * "Saw notice" = popup shown or card opened (a student whose report opens on that semester sees the card with no popup).
 * The date range keeps only events on those days (India), so a student with no event in range counts as not_seen and
 * is left out of the Students table (as on SPI Quiz Analysis).
 */
export type FinalViewStatus = "opened" | "seen" | "not_seen";
export const FINAL_VIEW_STATUSES: FinalViewStatus[] = ["not_seen", "seen", "opened"];
export type FinalResultKind = "spi" | "skill_debt" | "no_fsa";
export const FINAL_RESULT_KINDS: FinalResultKind[] = ["spi", "skill_debt", "no_fsa"];
/** Result Spread bars, in order: SPI bands, then Skill Debt and No FSA. */
export const FINAL_BANDS = ["9–10", "8–9", "7–8", "6–7", "Below 6", "Skill Debt", "No FSA"] as const;
export type FinalBand = (typeof FINAL_BANDS)[number];

export interface FinalViewRow {
  studentId: string;
  name: string | null;
  college: string;
  batch: string;
  semester: string;
  section: string | null;
  /** Published result: "spi" | "on_hold" (Skill Debt) | "no_fsa". */
  status: string;
  spi: number | null;
  /** Skill Debt courses. */
  debt: number;
  /** ISO times or null. */
  popupFirstAt: string | null;
  openedAt: string | null;
}

export interface FinalAnalyticsFilters {
  colleges?: string[];
  /** "college\tbatch". */
  batches?: string[];
  semesters?: string[];
  sections?: string[];
  results?: FinalResultKind[];
  band?: FinalBand;
  /** Students table and export only (the counts show every stage). */
  statuses?: FinalViewStatus[];
  /** YYYY-MM-DD, India. */
  from?: string;
  to?: string;
  /** Part of the name, or the start of the student ID (hyphens optional). */
  student?: string;
  /** Keep each batch on its latest published semester only (Overview with no Semester picked). */
  latestPerBatch?: boolean;
}

export interface FinalGroupRow {
  name: string;
  students: number;
  sawNotice: number;
  opened: number;
  withSpi: number;
  skillDebt: number;
  noFsa: number;
  avgSpi: number | null;
  /** Its batches and semesters, "Batch · Semester", sorted (shown under the name). */
  places: string[];
}

export interface FinalStudentRow {
  studentId: string;
  name: string | null;
  college: string;
  batch: string;
  semester: string;
  section: string | null;
  result: FinalResultKind;
  spi: number | null;
  debt: number;
  status: FinalViewStatus;
  firstSeenAt: string | null;
  openedAt: string | null;
}

export interface FinalAnalytics {
  totals: FinalGroupRow & { seenOnly: number; notSeen: number; batches: number; semesters: string[] };
  groupBy: "college" | "section";
  groups: FinalGroupRow[];
  spread: { band: FinalBand; students: number }[];
  students: Page<FinalStudentRow>;
}

export const resultKind = (r: Pick<FinalViewRow, "status">): FinalResultKind =>
  r.status === "spi" ? "spi" : r.status === "no_fsa" ? "no_fsa" : "skill_debt";

export function bandOf(r: Pick<FinalViewRow, "status" | "spi">): FinalBand {
  const kind = resultKind(r);
  if (kind === "skill_debt") return "Skill Debt";
  if (kind === "no_fsa" || r.spi == null) return "No FSA";
  return r.spi >= 9 ? "9–10" : r.spi >= 8 ? "8–9" : r.spi >= 7 ? "7–8" : r.spi >= 6 ? "6–7" : "Below 6";
}

/** The India calendar day of an ISO time. */
const indiaDay = (iso: string) => new Date(new Date(iso).getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);

/** An event time if it falls in the date range (or no range is set), else null. */
function inRange(iso: string | null, f: FinalAnalyticsFilters): string | null {
  if (!iso) return null;
  const day = indiaDay(iso);
  if (f.from && day < f.from) return null;
  if (f.to && day > f.to) return null;
  return iso;
}

export function viewStatus(r: Pick<FinalViewRow, "popupFirstAt" | "openedAt">): FinalViewStatus {
  if (r.openedAt) return "opened";
  if (r.popupFirstAt) return "seen";
  return "not_seen";
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const mean = (xs: number[]) => (xs.length ? round2(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

function studentMatch(text: string | undefined): ((r: FinalViewRow) => boolean) | null {
  const q = (text ?? "").trim().slice(0, 100).toLowerCase();
  if (!q) return null;
  const id = q.replaceAll("-", "");
  return (r) => (r.name ?? "").toLowerCase().includes(q) || r.studentId.toLowerCase().replaceAll("-", "").startsWith(id);
}

function group(name: string, rows: { row: FinalViewRow; status: FinalViewStatus }[]): FinalGroupRow {
  const spis = rows.filter((x) => resultKind(x.row) === "spi" && x.row.spi != null).map((x) => x.row.spi!);
  return {
    name,
    students: rows.length,
    sawNotice: rows.filter((x) => x.status !== "not_seen").length,
    opened: rows.filter((x) => x.status === "opened").length,
    withSpi: rows.filter((x) => resultKind(x.row) === "spi").length,
    skillDebt: rows.filter((x) => resultKind(x.row) === "skill_debt").length,
    noFsa: rows.filter((x) => resultKind(x.row) === "no_fsa").length,
    avgSpi: mean(spis),
    places: [...new Set(rows.map((x) => `${x.row.batch.trim()} · ${x.row.semester.trim()}`))].sort((a, b) => a.localeCompare(b)),
  };
}

/** Each batch's latest published semester only. */
function latestOnly(rows: FinalViewRow[]): FinalViewRow[] {
  const latest = new Map<string, string>();
  for (const r of rows) {
    const key = `${r.college}\t${r.batch}`;
    const cur = latest.get(key);
    if (!cur || r.semester.localeCompare(cur, undefined, { numeric: true, sensitivity: "base" }) > 0) latest.set(key, r.semester);
  }
  return rows.filter((r) => latest.get(`${r.college}\t${r.batch}`) === r.semester);
}

export function buildFinalAnalytics(source: FinalViewRow[], f: FinalAnalyticsFilters, pageRequest: PageRequest): FinalAnalytics {
  const all = f.latestPerBatch ? latestOnly(source) : source;
  // Place and result filters narrow everything; the date range narrows the events.
  const placed = all.filter((r) => matchesPlace(r, f) && (!f.band || bandOf(r) === f.band));
  const withStatus = placed.map((row) => {
    const events = { popupFirstAt: inRange(row.popupFirstAt, f), openedAt: inRange(row.openedAt, f) };
    return { row, events, status: viewStatus(events) };
  });

  const total = group("All", withStatus);
  const totals = {
    ...total,
    seenOnly: withStatus.filter((x) => x.status === "seen").length,
    notSeen: withStatus.filter((x) => x.status === "not_seen").length,
    batches: new Set(placed.map((r) => `${r.college}\t${r.batch}`)).size,
    semesters: [...new Set(placed.map((r) => r.semester))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })),
  };

  // One college picked: by section; otherwise by college.
  const groupBy: "college" | "section" = f.colleges?.length === 1 ? "section" : "college";
  const byName = new Map<string, typeof withStatus>();
  for (const x of withStatus) {
    const name = groupBy === "section" ? x.row.section ?? "Unknown" : x.row.college;
    byName.set(name, [...(byName.get(name) ?? []), x]);
  }
  const share = (g: FinalGroupRow) => (g.students ? g.opened / g.students : 0);
  const groups = [...byName].map(([name, rows]) => group(name, rows)).sort((a, b) => share(b) - share(a) || b.students - a.students || a.name.localeCompare(b.name));

  // The spread ignores the band filter itself, so every bar stays clickable while one is picked.
  const spreadRows = all.filter((r) => matchesPlace(r, f));
  const spread = FINAL_BANDS.map((band) => ({ band, students: spreadRows.filter((r) => bandOf(r) === band).length }));

  const statuses = f.statuses?.length ? f.statuses : FINAL_VIEW_STATUSES;
  const dated = Boolean(f.from || f.to);
  const match = studentMatch(f.student);
  const listed = withStatus
    .filter((x) => statuses.includes(x.status) && !(dated && x.status === "not_seen") && (!match || match(x.row)))
    .sort((a, b) => {
      const ta = a.events.openedAt ?? a.events.popupFirstAt ?? "";
      const tb = b.events.openedAt ?? b.events.popupFirstAt ?? "";
      return tb.localeCompare(ta) || a.row.college.localeCompare(b.row.college) || a.row.studentId.localeCompare(b.row.studentId);
    });
  const page = pageOf(listed, pageRequest);
  const firstSeen = (e: { popupFirstAt: string | null; openedAt: string | null }) =>
    [e.popupFirstAt, e.openedAt].filter((v): v is string => Boolean(v)).sort()[0] ?? null;
  return {
    totals,
    groupBy,
    groups,
    spread,
    students: {
      ...page,
      rows: page.rows.map(({ row, events, status }) => ({
        studentId: row.studentId,
        name: row.name,
        college: row.college,
        batch: row.batch,
        semester: row.semester,
        section: row.section,
        result: resultKind(row),
        spi: resultKind(row) === "spi" ? row.spi : null,
        debt: row.debt,
        status,
        firstSeenAt: firstSeen(events),
        openedAt: events.openedAt,
      })),
    },
  };
}

/** College, batch, semester, section and result filters (everything but the band and the dates). */
function matchesPlace(r: FinalViewRow, f: FinalAnalyticsFilters): boolean {
  return (
    (!f.colleges?.length || f.colleges.includes(r.college)) &&
    (!f.batches?.length || f.batches.includes(`${r.college}\t${r.batch}`)) &&
    (!f.semesters?.length || f.semesters.includes(r.semester)) &&
    (!f.sections?.length || f.sections.includes(r.section ?? "")) &&
    (!f.results?.length || f.results.includes(resultKind(r)))
  );
}

/** Filter choices: college × batch × semester × section with students. */
export function finalFilterOptions(all: FinalViewRow[]): { college: string; batch: string; semester: string; section: string; students: number }[] {
  const by = new Map<string, { college: string; batch: string; semester: string; section: string; students: number }>();
  for (const r of all) {
    const section = r.section ?? "Unknown";
    const key = [r.college, r.batch, r.semester, section].join("\t");
    const o = by.get(key) ?? { college: r.college, batch: r.batch, semester: r.semester, section, students: 0 };
    o.students += 1;
    by.set(key, o);
  }
  return [...by.values()].sort((a, b) => a.college.localeCompare(b.college) || a.batch.localeCompare(b.batch) || a.semester.localeCompare(b.semester) || a.section.localeCompare(b.section, undefined, { numeric: true }));
}
