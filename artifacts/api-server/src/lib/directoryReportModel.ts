/**
 * Student Directory built from the saved student reports (spi_report_cache): every number is the one the
 * student's report shows, so the directory and the report always agree.
 *
 *  - Eligible: the report's attendance criterion is met (at least 80% in every course).
 *  - Attendance: the report's overall attendance (present ÷ held, all courses together). For a group of students
 *    the cards use Σ present ÷ Σ held (overallAttendance), as Student Attendance Stats does, not the mean of
 *    the students' percentages.
 *  - Expected SPI: the report's SPI out of 10 (provisional until the Final Skill Assessment is in).
 *  - Skill debt: the report lists at least one skill-debt course.
 *  - Classroom / Module quiz average: best scores of the quizzes held ÷ quizzes held over the student's courses
 *    (a missed quiz counts as 0), the same "Overall score" as the Assessments page.
 *  - Skill Assessment average: the mean of the course best scores on the report.
 * Pure functions only; the route (routes/studentDirectory.ts) loads the data and pages the result.
 */

export interface DirectoryPart {
  avgPct: number;
  total: number;
}

export interface DirectoryCourse {
  name: string;
  classroom: DirectoryPart | null;
  module: DirectoryPart | null;
  skill: DirectoryPart | null;
  /** The course's own attendance %, its score out of 100, its level points (0–10) and whether it is level F (skill debt). */
  attendancePct?: number | null;
  /** The course's sessions attended and held. */
  present?: number;
  held?: number;
  score?: number | null;
  points?: number | null;
  levelF?: boolean;
  /** Final Skill Assessment of the course, from the report: written → its score (total 1); null when not written. */
  fsa?: DirectoryPart | null;
  /** Held and not written (Ab). */
  fsaAbsent?: boolean;
}

/** The published Final SPI of a student's semester (finalSpiStore.ts, newest version): what every page shows once published. */
export interface FinalSpiBrief {
  status: "spi" | "on_hold" | "no_fsa";
  /** Shown only when status is "spi" (kept for staff on hold). */
  spi: number | null;
  method: "fsa_only" | "full";
}

export type AttendanceState = "met" | "not_met" | "not_available";
/** The report's attendance tier, from the student's weakest course (80 / 60 / 50). */
export type ReportTier = "eligible" | "recovery_eligible" | "at_risk" | "ineligible";

export interface DirectoryStudent {
  /** UUID with hyphens, as shown and used in the report link. */
  studentId: string;
  name: string | null;
  college: string;
  /** The batch on the report (the batch of the student's latest session); "Unknown" when the report has none. */
  batch?: string;
  semester: string | null;
  /** Short section, e.g. "S-005" (the same name repeats across the batches of a college). */
  section: string;
  attendancePct: number | null;
  /** Sessions attended and held, all courses together (the report's attendance.present / held). */
  attPresent?: number;
  attHeld?: number;
  attendanceState: AttendanceState;
  /** null when the student has no sessions yet. */
  tier?: ReportTier | null;
  /** Out of 10, or null when the report has none yet. */
  spi: number | null;
  skillDebt: boolean;
  /** True when the semester has ended: the row is the last saved report from spi_report_history. */
  ended?: boolean;
  /**
   * True on a row of an ended semester's saved report, shown only when that semester is picked in the Semester
   * filter. A student can have one current row and past rows (e.g. Semester 4 now, Semester 3 ended).
   */
  past?: boolean;
  courses: DirectoryCourse[];
  /** Set once a Final SPI of this student's semester is published. */
  finalSpi?: FinalSpiBrief | null;
}

export interface DirectoryFilter {
  /** Campuses and subjects the user may see (empty or missing: all). */
  scopeCampuses?: string[];
  scopeSubjects?: string[];
  college?: string;
  /** Several colleges (the page's College menu); `college` still works for one (Overview). */
  colleges?: string[];
  /** "college\tbatch" keys. */
  batches?: string[];
  /**
   * The Semester filter: missing = the current semester (each student's latest report, the rows without `past`);
   * a semester title (e.g. "Semester 3") = the saved reports of that ended semester (the `past` rows).
   */
  term?: string;
  semester?: string;
  section?: string;
  /** "batch\tsection" keys (a section name repeats across batches), or plain section names. */
  sections?: string[];
  subject?: string;
  /** The report's attendance tier. */
  tier?: ReportTier;
  /** Attendance % bounds, 0–100. */
  attMin?: number;
  attMax?: number;
  /** Name or UUID search. */
  q?: string;
}

export interface DirectoryRow {
  studentId: string;
  name: string | null;
  college: string;
  batch: string;
  semester: string | null;
  section: string;
  classroom: number | null;
  module: number | null;
  skill: number | null;
  /** Final Skill Assessment: the average of the written FSA scores of the student's courses; null when none written. */
  fsa: number | null;
  /** Courses held and not written (Ab). */
  fsaAbsent: number;
  /** Expected (interim) SPI from the report. */
  spi: number | null;
  /** Published Final SPI; null until published. Pages show it in place of the expected SPI. */
  finalSpi: FinalSpiBrief | null;
  attendancePct: number | null;
  attPresent: number;
  attHeld: number;
  /** Sums of course scores and course counts behind the averages, so the cards add students up the way each row adds courses. */
  parts: { cqSum: number; cqCount: number; mqSum: number; mqCount: number; saSum: number; saCount: number; fsaSum: number; fsaCount: number };
  eligible: boolean;
  skillDebt: boolean;
  ended?: boolean;
}

/** A course's Final Skill Assessment from the saved report: written → { score, total 1 }; absent → absent; awaited / missing → nothing. */
export function fsaPart(v: unknown): { part: DirectoryPart | null; absent: boolean } {
  if (!v || typeof v !== "object") return { part: null, absent: false };
  const f = v as { state?: unknown; scorePct?: unknown };
  if (f.state === "absent") return { part: null, absent: true };
  const score = f.scorePct == null || f.scorePct === "" ? NaN : Number(f.scorePct);
  return f.state === "written" && Number.isFinite(score) ? { part: { avgPct: score, total: 1 }, absent: false } : { part: null, absent: false };
}

/** The SPI a page shows for a row: the published Final SPI when there is one (null when on hold / no FSA), else the expected SPI. */
export const shownSpi = (r: { spi: number | null; finalSpi?: FinalSpiBrief | null }): number | null =>
  r.finalSpi ? (r.finalSpi.status === "spi" ? r.finalSpi.spi : null) : r.spi;

export interface DirectorySummary {
  students: number;
  avgAttendance: number | null;
  eligible: number;
  notEligible: number;
  /** Quiz averages of the group: the simple average of the course scores (each student × course with a quiz held counts once), as the Assessments "Overall score". */
  classroomAvg: number | null;
  moduleAvg: number | null;
  /** Skill Assessment: the mean of the course best scores, as on Overview. */
  skillAvg: number | null;
  /** Final Skill Assessment: the simple average of the written course FSA scores (absent left out). */
  fsaAvg: number | null;
  avgSpi: number | null;
  skillDebt: number;
  /** Students with a published Final SPI, and the average of those who got one (on hold / no FSA left out). */
  finalSpiStudents: number;
  finalSpiAvg: number | null;
}

export const plain = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
export const batchOf = (s: { batch?: string | null }) => (s.batch ?? "").trim() || "Unknown";
const r1 = (n: number) => Math.round(n * 10) / 10;
const r2 = (n: number) => Math.round(n * 100) / 100;
const mean = (values: number[], round: (n: number) => number): number | null => (values.length ? round(values.reduce((s, v) => s + v, 0) / values.length) : null);
/**
 * Average of one-decimal scores, to one decimal, half up. The sum is taken in whole tenths first, so the result does not
 * depend on the order the scores are added in (floating-point sums of e.g. 34 + 42.4 + 40.8 + 14.6 can land just under
 * 131.8 one way and on it another). Student Directory, Overview and Assessments all use this rule.
 */
export const scoreAverage = (sum: number, count: number): number | null => (count > 0 ? Math.round(Math.round(sum * 10) / count) / 10 : null);

/**
 * Attendance of a group: Σ present ÷ Σ held, cut (not rounded) to one decimal like each report's own %; null when no
 * session is held. A student with more sessions weighs more, as on Student Attendance Stats.
 */
export function overallAttendance(students: { attPresent?: number; attHeld?: number }[]): number | null {
  let present = 0;
  let held = 0;
  for (const s of students) {
    present += s.attPresent ?? 0;
    held += s.attHeld ?? 0;
  }
  return held > 0 ? Math.floor((present * 1000) / held) / 10 : null;
}

/** "Takshasila University Batch 1-S-003" → "S-003". */
export function shortSection(section: string | null | undefined): string {
  const s = (section ?? "").trim();
  const m = s.match(/(S-\d+)$/i);
  return m ? m[1]!.toUpperCase() : s.includes("-") ? s.slice(s.lastIndexOf("-") + 1) : s;
}

/** 32 hex characters → UUID with hyphens; anything else is returned as it is. */
export function hyphenate(id: string): string {
  const s = id.replace(/-/g, "").toLowerCase();
  return /^[0-9a-f]{32}$/.test(s) ? `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}` : id;
}

/** The subject names a request is limited to: the filter's subject, else the user's own subjects; null = every course. */
export function subjectSet(f: DirectoryFilter): Set<string> | null {
  const scope = (f.scopeSubjects ?? []).map(plain).filter(Boolean);
  const chosen = plain(f.subject ?? "");
  if (chosen) return new Set(scope.length && !scope.includes(chosen) ? [] : [chosen]);
  return scope.length ? new Set(scope) : null;
}

/** The Semester filter: current semester rows, or the past rows of the one ended semester picked. */
export function inTerm(s: { past?: boolean; semester?: string | null }, term: string | undefined): boolean {
  return term ? !!s.past && (s.semester ?? "").trim() === term : !s.past;
}

export function matches(s: DirectoryStudent, f: DirectoryFilter, subjects: Set<string> | null): boolean {
  const campuses = f.scopeCampuses ?? [];
  if (campuses.length && !campuses.some((c) => c.trim() === s.college)) return false;
  if (f.college && s.college !== f.college.trim()) return false;
  if (f.colleges?.length && !f.colleges.some((c) => c.trim() === s.college)) return false;
  if (f.batches?.length && !f.batches.includes(`${s.college}\t${batchOf(s)}`)) return false;
  if (!inTerm(s, f.term)) return false;
  if (f.semester && (s.semester ?? "") !== f.semester.trim()) return false;
  if (f.section && s.section !== f.section.trim()) return false;
  if (f.sections?.length && !f.sections.includes(`${batchOf(s)}\t${s.section}`) && !f.sections.includes(s.section)) return false;
  if (subjects && !s.courses.some((c) => subjects.has(plain(c.name)))) return false;
  if (f.tier && s.tier !== f.tier) return false;
  const min = f.attMin ?? 0;
  const max = f.attMax ?? 100;
  if (min > 0 || max < 100) {
    if (s.attendancePct == null || s.attendancePct < min || s.attendancePct > max) return false;
  }
  const q = (f.q ?? "").trim().toLowerCase();
  if (q && !((s.name ?? "").toLowerCase().includes(q) || s.studentId.replace(/-/g, "").includes(q.replace(/-/g, "")))) return false;
  return true;
}

function rowOf(s: DirectoryStudent, subjects: Set<string> | null): DirectoryRow {
  const courses = subjects ? s.courses.filter((c) => subjects.has(plain(c.name))) : s.courses;
  // The report card's course scores, averaged simply: every course with a quiz held counts once (no quiz held = left out).
  const scores = (pick: (c: DirectoryCourse) => DirectoryPart | null) =>
    courses.map(pick).filter((p): p is DirectoryPart => p != null && p.total > 0).map((p) => p.avgPct);
  const cq = scores((c) => c.classroom);
  const mq = scores((c) => c.module);
  const sum = (values: number[]) => values.reduce((a, v) => a + v, 0);
  const skills = courses.map((c) => c.skill).filter((p): p is DirectoryPart => p != null && p.total > 0).map((p) => p.avgPct);
  const fsas = courses.map((c) => c.fsa).filter((p): p is DirectoryPart => p != null && p.total > 0).map((p) => p.avgPct);
  return {
    studentId: s.studentId,
    name: s.name,
    college: s.college,
    batch: batchOf(s),
    semester: s.semester,
    section: s.section,
    classroom: scoreAverage(sum(cq), cq.length),
    module: scoreAverage(sum(mq), mq.length),
    skill: scoreAverage(sum(skills), skills.length),
    fsa: scoreAverage(sum(fsas), fsas.length),
    fsaAbsent: courses.filter((c) => c.fsaAbsent).length,
    parts: { cqSum: sum(cq), cqCount: cq.length, mqSum: sum(mq), mqCount: mq.length, saSum: sum(skills), saCount: skills.length, fsaSum: sum(fsas), fsaCount: fsas.length },
    spi: s.spi,
    finalSpi: s.finalSpi ?? null,
    attendancePct: s.attendancePct,
    attPresent: s.attPresent ?? 0,
    attHeld: s.attHeld ?? 0,
    eligible: s.attendanceState === "met",
    skillDebt: s.skillDebt,
    ...(s.ended ? { ended: true } : {}),
  };
}

/** Students that pass the filters, as table rows (quiz averages limited to the chosen / permitted subjects). */
export function directoryRows(students: DirectoryStudent[], f: DirectoryFilter): DirectoryRow[] {
  const subjects = subjectSet(f);
  return students.filter((s) => matches(s, f, subjects)).map((s) => rowOf(s, subjects));
}

function groupQuizAverages(rows: DirectoryRow[]): Pick<DirectorySummary, "classroomAvg" | "moduleAvg" | "skillAvg" | "fsaAvg"> {
  const t = { cqSum: 0, cqCount: 0, mqSum: 0, mqCount: 0, saSum: 0, saCount: 0, fsaSum: 0, fsaCount: 0 };
  for (const r of rows) for (const k of Object.keys(t) as (keyof typeof t)[]) t[k] += r.parts[k];
  return {
    classroomAvg: scoreAverage(t.cqSum, t.cqCount),
    moduleAvg: scoreAverage(t.mqSum, t.mqCount),
    skillAvg: scoreAverage(t.saSum, t.saCount),
    fsaAvg: scoreAverage(t.fsaSum, t.fsaCount),
  };
}

export function summarize(rows: DirectoryRow[]): DirectorySummary {
  const eligible = rows.filter((r) => r.eligible).length;
  const finals = rows.filter((r) => r.finalSpi);
  return {
    students: rows.length,
    avgAttendance: overallAttendance(rows),
    eligible,
    notEligible: rows.length - eligible,
    ...groupQuizAverages(rows),
    avgSpi: mean(rows.map((r) => r.spi).filter((v): v is number => v != null), r2),
    skillDebt: rows.filter((r) => r.skillDebt).length,
    finalSpiStudents: finals.length,
    finalSpiAvg: mean(finals.filter((r) => r.finalSpi!.status === "spi" && r.finalSpi!.spi != null).map((r) => r.finalSpi!.spi!), r2),
  };
}

/** A batch for the Batch menu: the semester most of its students are on, whether it ended, and its students. */
export interface DirectoryBatchOption {
  campus: string;
  batch: string;
  semester: string;
  ended: boolean;
  students: number;
}

export interface DirectoryOptions {
  colleges: string[];
  batches: DirectoryBatchOption[];
  semesters: string[];
  sections: { college: string; batch: string; semester: string | null; section: string }[];
  subjects: string[];
}

/** Filter choices within the user's scope, for the semester picked (the current one, or one ended semester). */
export function directoryOptions(students: DirectoryStudent[], f: Pick<DirectoryFilter, "scopeCampuses" | "scopeSubjects" | "term">): DirectoryOptions {
  const subjects = subjectSet({ scopeSubjects: f.scopeSubjects });
  const inScope = students.filter((s) => matches(s, { scopeCampuses: f.scopeCampuses, term: f.term }, null));
  const colleges = new Set<string>();
  const semesters = new Set<string>();
  const sections = new Map<string, { college: string; batch: string; semester: string | null; section: string }>();
  const batches = new Map<string, { campus: string; batch: string; students: number; ended: boolean; bySemester: Map<string, number> }>();
  const names = new Map<string, string>();
  for (const s of inScope) {
    if (subjects && !s.courses.some((c) => subjects.has(plain(c.name)))) continue;
    colleges.add(s.college);
    if (s.semester) semesters.add(s.semester);
    const batch = batchOf(s);
    sections.set(`${s.college}\t${batch}\t${s.section}`, { college: s.college, batch, semester: s.semester, section: s.section });
    const b = batches.get(`${s.college}\t${batch}`) ?? { campus: s.college, batch, students: 0, ended: true, bySemester: new Map<string, number>() };
    b.students += 1;
    if (!s.ended) b.ended = false;
    b.bySemester.set(s.semester ?? "", (b.bySemester.get(s.semester ?? "") ?? 0) + 1);
    batches.set(`${s.college}\t${batch}`, b);
    for (const c of s.courses) {
      const key = plain(c.name);
      if (!subjects || subjects.has(key)) if (!names.has(key)) names.set(key, c.name.trim());
    }
  }
  const byText = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
  return {
    colleges: [...colleges].sort(byText),
    batches: [...batches.values()]
      .map((b) => ({
        campus: b.campus,
        batch: b.batch,
        semester: [...b.bySemester.entries()].sort((x, y) => y[1] - x[1] || byText(y[0], x[0]))[0]?.[0] ?? "",
        ended: b.ended,
        students: b.students,
      }))
      .sort((a, b) => byText(a.campus, b.campus) || byText(a.batch, b.batch)),
    semesters: [...semesters].sort(byText),
    sections: [...sections.values()].sort((a, b) => byText(a.college, b.college) || byText(a.batch, b.batch) || byText(a.section, b.section)),
    subjects: [...names.values()].sort(byText),
  };
}

type SortValue = string | number | null;
export const DIRECTORY_SORT: Record<string, (r: DirectoryRow) => SortValue> = {
  college: (r) => r.college,
  batch: (r) => r.batch,
  name: (r) => r.name?.trim() || null,
  semester: (r) => r.semester,
  section: (r) => r.section,
  classroom: (r) => r.classroom,
  module: (r) => r.module,
  skill: (r) => r.skill,
  fsa: (r) => r.fsa,
  spi: (r) => shownSpi(r),
  attendance: (r) => r.attendancePct,
};

/** Blanks last in either direction; ties by college, then name. */
export function sortRows(rows: DirectoryRow[], key: string, dir: 1 | -1): DirectoryRow[] {
  const get = DIRECTORY_SORT[key] ?? DIRECTORY_SORT["college"]!;
  const text = (a: SortValue, b: SortValue) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: "base" });
  return rows.slice().sort((a, b) => {
    const x = get(a);
    const y = get(b);
    if (x == null && y == null) return 0;
    if (x == null) return 1;
    if (y == null) return -1;
    const c = typeof x === "number" && typeof y === "number" ? x - y : text(x, y);
    return c * dir || text(a.college, b.college) || text(a.name ?? "", b.name ?? "") || text(a.studentId, b.studentId);
  });
}
