/**
 * Assessments → Classroom Quiz tab: types, API calls and the colour bands.
 * The numbers come from /api/dashboard/assessments/quiz/*; the browser only displays them.
 */

export type QuizType = "CLASSROOM_QUIZ" | "MODULE_QUIZ" | "SKILL_ASSESSMENT" | "FINAL_ASSESSMENT";

/**
 * Skill Assessment and Final Skill Assessment: the same tab, but the counts are rounds held and attempted (best attempt
 * per round), as on the student report.
 */
export const isSkill = (type: QuizType) => type === "SKILL_ASSESSMENT" || type === "FINAL_ASSESSMENT";
export const isFinal = (type: QuizType) => type === "FINAL_ASSESSMENT";

export const QUIZ_LABEL: Record<QuizType, { name: string; short: string }> = {
  CLASSROOM_QUIZ: { name: "Classroom Quiz", short: "classroom quiz" },
  MODULE_QUIZ: { name: "Module Quiz", short: "module quiz" },
  SKILL_ASSESSMENT: { name: "Skill Assessment", short: "skill assessment" },
  FINAL_ASSESSMENT: { name: "Final Skill Assessment", short: "final skill assessment" },
};

const API = "/api/dashboard/assessments/quiz";

/** One place for the colour thresholds (percent). A value at or above `green` is green, at or above `amber` is amber, else red. */
export const BANDS = {
  completion: { green: 40, amber: 25 },
  avg: { green: 80, amber: 60 },
} as const;

export type BandMetric = keyof typeof BANDS;
export type Band = "green" | "amber" | "red" | "none";

export function bandOf(metric: BandMetric, value: number | null): Band {
  if (value == null) return "none";
  const b = BANDS[metric];
  return value >= b.green ? "green" : value >= b.amber ? "amber" : "red";
}

export interface QuizFilters {
  colleges: string[];
  /** "college	batch" keys. */
  batches: string[];
  /** The Semester filter: "" = the current semester; a semester title = that ended semester. */
  term: string;
  /** "batch	section" keys: a section name repeats across the batches of a college. */
  sections: string[];
  category: string;
  subject: string;
}
export const NO_FILTERS: QuizFilters = { colleges: [], batches: [], term: "", sections: [], category: "", subject: "" };

export interface QuizKpis {
  available: number;
  scheduledSoFar: number;
  completionRate: number | null;
  avgScore: number | null;
  avgBestScore: number | null;
  quizzesCompleted: number;
  quizzesScheduled: number;
  counts: { campus: number; student: number; studentSubject: number };
  /** Skill Assessment: colleges with at least one assessment held, of the colleges in the filters. */
  collegesCovered?: number;
  collegesTotal?: number;
  asOf: string;
}

export interface QuizOptions {
  colleges: string[];
  batches: { campus: string; batch: string; semester: string; ended: boolean; students: number }[];
  semesters: string[];
  sections: { college: string; batch: string; semester?: string; section: string }[];
  categories: string[];
  subjects: { college: string; subject: string; category: string | null }[];
  /** Skill Assessment only: colleges in the user's scope that have no Skill Assessment data. */
  missingColleges?: string[];
  /** Ended semesters per college, for the Semester menu. */
  pastSemesters?: { semester: string; college: string; students: number }[];
}

export interface CampusRow {
  college: string;
  sections: number;
  students: number;
  /** Planned in the prod sequence; null on Skill Assessment. */
  available: number | null;
  scheduled: number;
  endedStudents: number;
  ended: boolean;
  completionPct: number | null;
  avgScore: number | null;
  /** Skill Assessment: assessments held at the college per semester (each assessment once). */
  heldBySemester?: Record<string, number>;
}

export interface StudentRow {
  uid: string;
  name: string | null;
  college: string;
  batch: string;
  semester: string | null;
  section: string;
  available: number | null;
  scheduled: number;
  ended: boolean;
  completed: number;
  completionPct: number | null;
  avgScore: number | null;
}

export interface Page<T> {
  rows: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface StudentPanel {
  uid: string;
  name: string | null;
  college: string;
  batch: string | null;
  section: string;
  ended: boolean;
  /** Quizzes planned for the student (prod sequence); null on Skill Assessment. */
  available: number | null;
  scheduled: number;
  completed: number;
  completionPct: number | null;
  avgScore: number | null;
  subjects: { subject: string; category: string | null; available: number | null; scheduled: number; completed: number; completionPct: number | null; avgScore: number | null; awaited?: boolean }[];
}

export type DownloadView = "campus" | "student" | "student-subject";

/** The filters as the server reads them; lists repeat their key (college=A&college=B). */
function query(type: QuizType, f: Partial<QuizFilters>, extra: Record<string, string | number | undefined> = {}): string {
  const p = new URLSearchParams({ quizType: type });
  const lists: [string, string[] | undefined][] = [["college", f.colleges], ["batch", f.batches], ["section", f.sections]];
  for (const [k, values] of lists) for (const v of values ?? []) p.append(k, v);
  const single: Record<string, string | number | undefined> = { term: f.term, category: f.category, subject: f.subject, ...extra };
  for (const [k, v] of Object.entries(single)) if (v !== undefined && v !== "") p.set(k, String(v));
  return p.toString();
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, { credentials: "include" });
  if (!res.ok) throw new Error(`Request failed (${res.status})`);
  return (await res.json()) as T;
}

export const quizApi = {
  /** Choices for the semester picked, and the ended semesters to offer. */
  options: (type: QuizType, term = "") => getJson<QuizOptions>(`/options?${query(type, { term })}`),
  kpis: (type: QuizType, f: QuizFilters) => getJson<QuizKpis>(`/kpis?${query(type, f)}`),
  campus: (type: QuizType, f: QuizFilters, o: { sort: string; dir: string; page: number; pageSize: number }) =>
    getJson<Page<CampusRow>>(`/campus?${query(type, f, o)}`),
  students: (type: QuizType, f: QuizFilters, o: { sort: string; dir: string; page: number; pageSize: number; q: string }) =>
    getJson<Page<StudentRow>>(`/students?${query(type, f, o)}`),
  student: (type: QuizType, uid: string, term = "") => getJson<StudentPanel>(`/student?${query(type, { term }, { uid })}`),
  /** A link the browser can follow: the server streams every row for these filters. */
  downloadUrl: (type: QuizType, f: QuizFilters, view: DownloadView, format: "xlsx" | "csv", uid?: string) =>
    `${API}/download?${query(type, uid ? { term: f.term } : f, { view, format, uid })}`,
};

/** "2026-10-28" → "28 Oct 2026". */
export function formatAsOf(iso: string | undefined): string {
  if (!iso) return "";
  const d = new Date(`${iso}T00:00:00`);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}
