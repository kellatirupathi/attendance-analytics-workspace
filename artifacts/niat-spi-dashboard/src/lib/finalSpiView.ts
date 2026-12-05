/**
 * Rules of the Final SPI tab (SPI Record Dashboard), kept apart from React so they can be tested on their own.
 * A batch = college + batch + semester with Final Skill Assessment data (api-server finalSpiStore.ts).
 */
import type { FinalSpiScope, FinalSpiStudentRow, SpiMethod } from "@/hooks/useFinalSpi";

export type BatchStatus = "running" | "method_needed" | "not_published" | "published" | "republish_needed";

export const STATUS_LABEL: Record<BatchStatus, string> = {
  running: "Semester running",
  method_needed: "Method needed",
  not_published: "Not published",
  published: "Published",
  republish_needed: "Method changed",
};

/** What the batch needs next, in the order an admin works: semester ends → method set → publish → (re-publish after a method change). */
export function batchStatus(s: Pick<FinalSpiScope, "ended" | "methodSet" | "method" | "runs">): BatchStatus {
  const latest = s.runs[0];
  if (latest) return s.methodSet && s.method != null && s.method !== latest.method ? "republish_needed" : "published";
  if (!s.ended) return "running";
  if (!s.methodSet) return "method_needed";
  return "not_published";
}

/** Why Publish is off for this batch; null when it can be published. */
export function publishBlockedReason(s: Pick<FinalSpiScope, "ended" | "methodSet" | "semesterEnd">): string | null {
  if (!s.ended) return s.semesterEnd ? `Available after the semester ends (${s.semesterEnd})` : "Available after the semester ends";
  if (!s.methodSet) return "Set the SPI method first";
  return null;
}

export const scopeKey = (s: Pick<FinalSpiScope, "college" | "batch" | "semester">) => `${s.college}\t${s.batch}\t${s.semester}`;

export type StatusFilter = "all" | "action" | BatchStatus;

export interface ScopeFilter {
  q: string;
  college: string;
  status: StatusFilter;
}

/** Needs an admin: method to set, not published, or published with an older method. */
const NEEDS_ACTION: BatchStatus[] = ["method_needed", "not_published", "republish_needed"];

export function filterScopes(rows: FinalSpiScope[], f: ScopeFilter): FinalSpiScope[] {
  const q = f.q.trim().toLowerCase();
  return rows.filter((s) => {
    if (f.college && s.college !== f.college) return false;
    const st = batchStatus(s);
    if (f.status === "action" ? !NEEDS_ACTION.includes(st) : f.status !== "all" && st !== f.status) return false;
    return !q || `${s.college} ${s.batch} ${s.semester}`.toLowerCase().includes(q);
  });
}

/** One line per batch status count, for the table header ("3 batches · 1 method needed · 1 not published"). */
export function statusSummary(rows: FinalSpiScope[]): string {
  const counts = new Map<BatchStatus, number>();
  for (const s of rows) counts.set(batchStatus(s), (counts.get(batchStatus(s)) ?? 0) + 1);
  const parts = (["method_needed", "not_published", "republish_needed"] as BatchStatus[])
    .filter((k) => counts.get(k))
    .map((k) => `${counts.get(k)} ${STATUS_LABEL[k].toLowerCase()}`);
  return [`${rows.length} ${rows.length === 1 ? "batch" : "batches"}`, ...parts].join(" · ");
}

export type StudentFilter = "all" | FinalSpiStudentRow["status"];

/** Status, section ("all" = every section) and a search over ID (dashes ignored) or name. */
export function filterStudents(rows: FinalSpiStudentRow[], status: StudentFilter, q: string, section = "all"): FinalSpiStudentRow[] {
  const text = q.trim().toLowerCase();
  const id = text.replace(/-/g, "");
  return rows.filter(
    (r) =>
      (status === "all" || r.status === status) &&
      (section === "all" || (r.section ?? "") === section) &&
      (!text || r.studentId.toLowerCase().includes(id) || (r.name ?? "").toLowerCase().includes(text)),
  );
}

/** Sections in the rows, sorted ("Section 2" before "Section 10"). */
export function studentSections(rows: FinalSpiStudentRow[]): string[] {
  return [...new Set(rows.map((r) => r.section).filter((s): s is string => Boolean(s)))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

/** Students on hold or with no FSA come after students with an SPI; SPI high to low, then id. */
export function sortStudents(rows: FinalSpiStudentRow[]): FinalSpiStudentRow[] {
  const rank = { spi: 0, on_hold: 1, no_fsa: 2 } as const;
  return [...rows].sort((a, b) => rank[a.status] - rank[b.status] || (b.spi ?? -1) - (a.spi ?? -1) || a.studentId.localeCompare(b.studentId));
}

export const methodOptions: { value: SpiMethod | ""; label: string }[] = [
  { value: "", label: "Not decided" },
  { value: "fsa_only", label: "FSA only" },
  { value: "full", label: "Full (CQ+MQ+SA+FSA)" },
];

export const pct = (v: number | null | undefined) => (v == null ? "–" : `${v.toFixed(1)}%`);

export function fmtDay(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso.length <= 10 ? `${iso}T00:00:00` : iso);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
}

export const csvName = (s: Pick<FinalSpiScope, "college" | "batch" | "semester">, suffix: string) =>
  `final-spi-${s.college}-${s.batch}-${s.semester}-${suffix}.csv`.replace(/[^A-Za-z0-9.-]+/g, "-");

/** The batch's FSA course coverage when some semester course had no FSA; null when complete or unknown. */
export function coverageGap(s: Pick<FinalSpiScope, "coverage">) {
  const c = s.coverage;
  return c && c.courses.length > 0 && c.notHeld.length > 0 ? c : null;
}
