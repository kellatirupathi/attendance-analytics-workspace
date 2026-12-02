/**
 * Admin view of the Skill Assessment course map (skill_assessment_course_map): which Skill Assessment course
 * (the assessment team's code, e.g. PROBABILITY_AND_STATISTICS) counts toward which course on the student report,
 * per college, batch and semester. The report sync adds new codes as "To confirm"; they stay off the report until an
 * admin picks the report course here. Pure functions; the database side is saCourseMapAdmin.ts.
 */

export const STATUS_MAPPED = "Mapped";
export const STATUS_TO_CONFIRM = "To confirm";

const plain = (s: string | null | undefined) => (s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
const groupKey = (college: string, batch: string, semester: string) => [college, batch, semester].map(plain).join("|");

export interface MapTableRow {
  college: string;
  batch: string;
  semester: string | null;
  saCourse: string;
  reportCourse: string | null;
  status: string | null;
  mainSaCount: number | null;
  /** Final Skill Assessments held for this course (not MOCK); null until the report sync has counted them. */
  finalCount?: number | null;
  students: number | null;
  lastSaDate: string | null;
}

/** A course on the saved student reports of one college, batch and semester. */
export interface ReportCourseRow {
  college: string;
  batch: string;
  semester: string;
  course: string;
  /** From the live reports (spi_report_cache); false = an ended semester's report (spi_report_history). */
  current: boolean;
}

export interface MappingRow {
  college: string;
  batch: string;
  semester: string;
  saCourse: string;
  reportCourse: string | null;
  status: string;
  mainSaCount: number;
  /** Final Skill Assessments held; null = not counted yet (before the first report sync with this count). */
  finalCount: number | null;
  students: number;
  lastSaDate: string | null;
  /** The batch's live reports are this semester: a change shows on student reports after the next sync. */
  current: boolean;
  /** Courses on the saved reports of this college, batch and semester: the only choices allowed. */
  options: string[];
  /** Can be mapped here: status To confirm or Mapped. "No course name in SA table" rows need a data fix instead. */
  editable: boolean;
}

/** Report courses per college × batch × semester, sorted; whether any live report has that semester. */
export function reportCourseIndex(rows: ReportCourseRow[]): Map<string, { options: string[]; current: boolean }> {
  const byKey = new Map<string, { names: Map<string, string>; current: boolean }>();
  for (const r of rows) {
    const name = r.course?.trim();
    if (!name) continue;
    const key = groupKey(r.college, r.batch, r.semester);
    let entry = byKey.get(key);
    if (!entry) byKey.set(key, (entry = { names: new Map(), current: false }));
    if (r.current) entry.current = true;
    // One spelling per course (first seen; live reports are listed first).
    if (!entry.names.has(plain(name))) entry.names.set(plain(name), name);
  }
  const out = new Map<string, { options: string[]; current: boolean }>();
  for (const [key, e] of byKey) out.set(key, { options: [...e.names.values()].sort((a, b) => a.localeCompare(b)), current: e.current });
  return out;
}

export function isEditableStatus(status: string | null | undefined): boolean {
  const s = plain(status);
  return s === plain(STATUS_MAPPED) || s === plain(STATUS_TO_CONFIRM);
}

/**
 * The rows the admin page lists: rows with a semester only (rows without one are the old list the report never
 * uses), excluded colleges left out. To confirm on a live report first, then by college, batch, semester, course.
 */
export function buildMappingRows(map: MapTableRow[], reports: ReportCourseRow[], isExcluded: (college: string) => boolean): MappingRow[] {
  const index = reportCourseIndex(reports);
  const rows: MappingRow[] = [];
  for (const m of map) {
    const semester = m.semester?.trim();
    if (!semester || isExcluded(m.college)) continue;
    const found = index.get(groupKey(m.college, m.batch, semester));
    const status = m.status?.trim() || STATUS_TO_CONFIRM;
    rows.push({
      college: m.college,
      batch: m.batch,
      semester,
      saCourse: m.saCourse,
      reportCourse: m.reportCourse?.trim() || null,
      status,
      mainSaCount: Number(m.mainSaCount) || 0,
      finalCount: m.finalCount == null ? null : Number(m.finalCount) || 0,
      students: Number(m.students) || 0,
      lastSaDate: m.lastSaDate,
      current: found?.current ?? false,
      options: found?.options ?? [],
      editable: isEditableStatus(status),
    });
  }
  const rank = (r: MappingRow) => (needsAction(r) ? 0 : 1);
  return rows.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.college.localeCompare(b.college) ||
      a.batch.localeCompare(b.batch) ||
      a.semester.localeCompare(b.semester) ||
      a.saCourse.localeCompare(b.saCourse),
  );
}

/** Waiting for an admin and it matters now: To confirm, on a live report. */
export function needsAction(r: Pick<MappingRow, "status" | "current">): boolean {
  return r.current && plain(r.status) === plain(STATUS_TO_CONFIRM);
}

export function toConfirmCount(rows: MappingRow[]): number {
  return rows.filter(needsAction).length;
}

/** The report course as the reports spell it, or null when it is not one of the choices. */
export function pickReportCourse(options: string[], input: string | null | undefined): string | null {
  const want = plain(input);
  if (!want) return null;
  return options.find((o) => plain(o) === want) ?? null;
}

/** The PATCH body, checked: college, batch and SA course are required text; report course is text, null or absent (= clear). */
export function parseMappingInput(
  body: unknown,
): { ok: true; value: { college: string; batch: string; saCourse: string; reportCourse: string | null } } | { ok: false; error: string } {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const college = text(b["college"]);
  const batch = text(b["batch"]);
  const saCourse = text(b["saCourse"]);
  if (!college || !batch || !saCourse) return { ok: false, error: "college, batch and saCourse are required" };
  const rc = b["reportCourse"];
  if (rc != null && typeof rc !== "string") return { ok: false, error: "reportCourse must be text or null" };
  return { ok: true, value: { college, batch, saCourse, reportCourse: rc == null ? null : rc } };
}

export type MappingChange =
  | { ok: true; reportCourse: string | null; status: string }
  | { ok: false; code: 400 | 404 | 409; error: string };

/**
 * What a save does to one row: a report course → Mapped; empty → back to To confirm.
 * Refused when the row is not editable or the course is not on that college, batch and semester's reports.
 */
export function planMappingChange(row: MappingRow | undefined, input: string | null | undefined): MappingChange {
  if (!row) return { ok: false, code: 404, error: "Mapping row not found" };
  if (!row.editable) return { ok: false, code: 409, error: `This row cannot be mapped here (status: ${row.status})` };
  if (input == null || !String(input).trim()) return { ok: true, reportCourse: null, status: STATUS_TO_CONFIRM };
  const course = pickReportCourse(row.options, input);
  if (!course) return { ok: false, code: 400, error: "That course is not on the student reports for this college, batch and semester" };
  return { ok: true, reportCourse: course, status: STATUS_MAPPED };
}

/* ---------------- Filters and paging (the admin page shows what the server returns) ---------------- */

/** "sa": the course has Skill Assessments; "fsa": it has a Final Skill Assessment. One row can be both. */
export type AssessmentKind = "all" | "sa" | "fsa";
export type MapStatusFilter = "to-confirm" | "mapped" | "all";
/** Semester Status filter: "running" = the batch's live reports are this semester; "ended" = not; "all". */
export type SemesterPeriod = "running" | "ended" | "all";

export interface MapFilter {
  kind: AssessmentKind;
  status: MapStatusFilter;
  college: string | null;
  batch: string | null;
  semester: string | null;
  period: SemesterPeriod;
  q: string;
}

export const MAP_PAGE_SIZES = [25, 50, 100, 200];

const one = (v: unknown): string => (Array.isArray(v) ? one(v[0]) : typeof v === "string" ? v.trim() : "");

/** The page's query string, checked. Unknown values fall back to the defaults (All, running semesters, page 1, 50 rows). */
export function parseMapQuery(query: Record<string, unknown>): { filter: MapFilter; page: number; pageSize: number } {
  const kind = one(query["kind"]);
  const status = one(query["status"]);
  const period = one(query["period"]);
  const page = Math.max(1, Math.floor(Number(one(query["page"]))) || 1);
  const size = Number(one(query["pageSize"]));
  return {
    filter: {
      kind: kind === "sa" || kind === "fsa" ? kind : "all",
      status: status === "to-confirm" || status === "mapped" ? status : "all",
      college: one(query["college"]) || null,
      batch: one(query["batch"]) || null,
      semester: one(query["semester"]) || null,
      period: period === "ended" || period === "all" ? period : "running",
      q: one(query["q"]).toLowerCase(),
    },
    page,
    pageSize: MAP_PAGE_SIZES.includes(size) ? size : 50,
  };
}

export const hasSkillAssessment = (r: Pick<MappingRow, "mainSaCount">) => r.mainSaCount > 0;
export const hasFinalAssessment = (r: Pick<MappingRow, "finalCount">) => (r.finalCount ?? 0) > 0;
const isMappedRow = (r: MappingRow) => plain(r.status) === plain(STATUS_MAPPED);
const isToConfirmRow = (r: MappingRow) => plain(r.status) === plain(STATUS_TO_CONFIRM);

const kindOk = (r: MappingRow, k: AssessmentKind) => k === "all" || (k === "sa" ? hasSkillAssessment(r) : hasFinalAssessment(r));
const statusOk = (r: MappingRow, s: MapStatusFilter) => s === "all" || (s === "mapped" ? isMappedRow(r) : isToConfirmRow(r));
const textOk = (r: MappingRow, q: string) =>
  !q || [r.college, r.batch, r.semester, r.saCourse, r.reportCourse ?? ""].some((v) => v.toLowerCase().includes(q));
const eq = (a: string, b: string | null) => b == null || plain(a) === plain(b);

export interface MapPage {
  rows: MappingRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  /** Counts for the tabs: each ignores its own filter and keeps the others. */
  counts: { status: Record<MapStatusFilter, number>; kind: Record<AssessmentKind, number> };
  /** Dropdown choices: colleges in scope, batches of the chosen college, semesters of the chosen college and batch. */
  options: { colleges: string[]; batches: string[]; semesters: string[] };
  /** Rows waiting for an admin on a live report (all rows, no filter): the menu badge. */
  toConfirm: number;
}

const sorted = (xs: Iterable<string>) => [...new Set(xs)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

/** One page of rows for the filter, with the tab counts and dropdown choices. Row order is buildMappingRows' order. */
export function pageMappingRows(all: MappingRow[], f: MapFilter, page: number, pageSize: number): MapPage {
  const scoped = all.filter((r) => f.period === "all" || (f.period === "running" ? r.current : !r.current));
  const place = scoped.filter((r) => eq(r.college, f.college) && eq(r.batch, f.batch) && eq(r.semester, f.semester) && textOk(r, f.q));
  const counts = {
    status: {
      "to-confirm": place.filter((r) => kindOk(r, f.kind) && isToConfirmRow(r)).length,
      mapped: place.filter((r) => kindOk(r, f.kind) && isMappedRow(r)).length,
      all: place.filter((r) => kindOk(r, f.kind)).length,
    },
    kind: {
      all: place.filter((r) => statusOk(r, f.status)).length,
      sa: place.filter((r) => statusOk(r, f.status) && hasSkillAssessment(r)).length,
      fsa: place.filter((r) => statusOk(r, f.status) && hasFinalAssessment(r)).length,
    },
  };
  const matching = place.filter((r) => kindOk(r, f.kind) && statusOk(r, f.status));
  const totalPages = Math.max(1, Math.ceil(matching.length / pageSize));
  const p = Math.min(page, totalPages);
  const inCollege = scoped.filter((r) => eq(r.college, f.college));
  return {
    rows: matching.slice((p - 1) * pageSize, p * pageSize),
    total: matching.length,
    page: p,
    pageSize,
    totalPages,
    counts,
    options: {
      colleges: sorted(scoped.map((r) => r.college)),
      batches: f.college ? sorted(inCollege.map((r) => r.batch)) : [],
      semesters: sorted(inCollege.filter((r) => eq(r.batch, f.batch)).map((r) => r.semester)),
    },
    toConfirm: toConfirmCount(all),
  };
}
