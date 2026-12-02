/**
 * Final SPI of one batch's ended semester, published by a Super Admin from the SPI page (Final SPI tab).
 *
 * Which method each batch uses is a setting (finalSpiStore.ts spi_final_methods), not code:
 * - "fsa_only" (agreed 2026-11-30 for CDU Batch -1 and Annamacharya Batch -1, Semester 3): the course score is the
 *   Final Skill Assessment score alone.
 * - "full" (NIAT-SPI Execution Plan §3.1): course score = CQ × 10% + MQ × 15% + SA × 25% + FSA × 50%, over the parts
 *   held, re-scaled to 100; a part below 50% earns no credit (§3.2 note).
 *
 * Rule, per course, for both methods (the Final score is the same rule as Skill Assessments: groupFinalAssessments):
 * - FSA written: level and points from the course score (§3.2: 90+ A+ 10 … below 50 F 0). An FSA below 50% is F
 *   whatever the other parts are (§6.1: Final < 50% is a Skill Debt);
 * - FSA absent (held, not written): Ab, 0 points;
 * - no FSA for the course (or not evaluated yet): left out of the SPI.
 * SPI = Σ (points × credits) ÷ Σ credits over courses with a level and credits (§3.3).
 * Status: "no_fsa" when the student has no FSA in any course (no SPI); "on_hold" when any course is F or Ab (Skill
 * Debt: the SPI number is held back from the student, kept for staff); else "spi".
 */
import { groupFinalAssessments, levelFor, type FinalPart, type SkillAssessmentRow, type SkillLevel } from "./spiScorecardRules.js";

export interface FsaOnlyScope {
  college: string;
  batch: string;
  semester: string;
}

export type SpiMethod = "fsa_only" | "full";
export const SPI_METHODS: SpiMethod[] = ["fsa_only", "full"];

/** Weights per part, out of 100 when every part is held (§3.1). */
export const METHOD_WEIGHTS: Record<SpiMethod, { classroom: number; module: number; skill: number; final: number }> = {
  fsa_only: { classroom: 0, module: 0, skill: 0, final: 100 },
  full: { classroom: 10, module: 15, skill: 25, final: 50 },
};

/** Bump when a rule changes; stored with every published version. The prefix names the method. */
export const FSA_ONLY_RULES_VERSION = "fsa-only-2026-11-30";
export const FULL_RULES_VERSION = "full-2026-12-01";
export const RULES_VERSION: Record<SpiMethod, string> = { fsa_only: FSA_ONLY_RULES_VERSION, full: FULL_RULES_VERSION };

export function isSpiMethod(v: unknown): v is SpiMethod {
  return v === "fsa_only" || v === "full";
}

/** The method a stored version was published with (versions before methods existed were all FSA only). */
export function methodOfRules(rulesVersion: string | null | undefined): SpiMethod {
  return (rulesVersion ?? "").startsWith("full-") ? "full" : "fsa_only";
}

export type FinalLevel = SkillLevel | "Ab";

/** A course's CQ / MQ / SA from the saved report: score over the items held; null when none were held. */
export interface CoursePart {
  avgPct: number;
}

export interface FinalSpiCourseInput {
  name: string;
  weight: number | null;
  classroom?: CoursePart | null;
  module?: CoursePart | null;
  skillAssessment?: CoursePart | null;
}

export interface FinalSpiCourse {
  name: string;
  /** Credits; null when not set (then the course is left out of the SPI). */
  weight: number | null;
  final: FinalPart | null;
  /** Course score out of 100 (method "full": the weighted mix; "fsa_only": the FSA score); null without a written FSA. */
  courseScore: number | null;
  level: FinalLevel | null;
  points: number | null;
  /** points × credits; null when the course is not in the SPI. */
  weightedPoints: number | null;
}

export interface FinalSpiResult {
  status: "spi" | "on_hold" | "no_fsa";
  /** Σ (points × credits) ÷ Σ credits, 2 decimals; worked out for "on_hold" too (staff only), null for "no_fsa". */
  spi: number | null;
  totalWeightedPoints: number;
  totalWeight: number;
  courses: FinalSpiCourse[];
  /** Courses with F or Ab. */
  skillDebt: { name: string; level: "F" | "Ab" }[];
  rulesVersion: string;
  /** Missing on results saved before methods existed: read them as "fsa_only" (methodOfRules). */
  method?: SpiMethod;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const credit = (pct: number) => (pct >= 50 ? pct : 0);

/** Course score from the FSA and, for "full", the CQ / MQ / SA held (re-scaled to 100 over the parts held). */
export function courseScoreFor(method: SpiMethod, fsaPct: number, c: FinalSpiCourseInput): number {
  if (method === "fsa_only") return fsaPct;
  const w = METHOD_WEIGHTS.full;
  let sum = credit(fsaPct) * w.final;
  let weight = w.final;
  for (const [part, pw] of [[c.classroom, w.classroom], [c.module, w.module], [c.skillAssessment, w.skill]] as const) {
    if (part && Number.isFinite(part.avgPct)) {
      sum += credit(part.avgPct) * pw;
      weight += pw;
    }
  }
  return round2(sum / weight);
}

/**
 * One student's Final SPI from their report courses (name, credits and, for "full", CQ / MQ / SA from the saved report of
 * that semester) and their Final rows already linked to report course names.
 */
export function buildFinalSpi(courses: FinalSpiCourseInput[], finalRows: SkillAssessmentRow[], method: SpiMethod = "fsa_only"): FinalSpiResult {
  const keys = new Set(courses.map((c) => c.name.trim().toLowerCase()));
  const finals = groupFinalAssessments(finalRows, keys);
  const out: FinalSpiCourse[] = courses.map((c) => {
    const final = finals.get(c.name.trim().toLowerCase()) ?? null;
    let level: FinalLevel | null = null;
    let points: number | null = null;
    let courseScore: number | null = null;
    if (final?.state === "written" && final.scorePct != null) {
      courseScore = courseScoreFor(method, final.scorePct, c);
      ({ level, points } = final.scorePct < 50 ? { level: "F" as const, points: 0 } : levelFor(courseScore));
    } else if (final?.state === "absent") [level, points] = ["Ab", 0];
    const weight = c.weight ?? null;
    const inSpi = points != null && weight != null && weight > 0;
    return { name: c.name.trim(), weight, final, courseScore, level, points, weightedPoints: inSpi ? points! * weight! : null };
  });
  const scored = out.filter((c) => c.weightedPoints != null);
  const totalWeightedPoints = scored.reduce((s, c) => s + (c.weightedPoints ?? 0), 0);
  const totalWeight = scored.reduce((s, c) => s + (c.weight ?? 0), 0);
  const skillDebt = out.filter((c) => c.level === "F" || c.level === "Ab").map((c) => ({ name: c.name, level: c.level as "F" | "Ab" }));
  const anyFinal = out.some((c) => c.final != null && c.final.state !== "awaited");
  const spi = anyFinal && totalWeight > 0 ? round2(totalWeightedPoints / totalWeight) : null;
  const status: FinalSpiResult["status"] = !anyFinal ? "no_fsa" : skillDebt.length > 0 ? "on_hold" : "spi";
  return {
    status, spi: status === "no_fsa" ? null : spi, totalWeightedPoints, totalWeight, courses: out, skillDebt,
    rulesVersion: RULES_VERSION[method], method,
  };
}

/** Numbers for the Final SPI cards: one batch's results (a preview or a published version). */
export interface FinalSpiStats {
  students: number;
  withSpi: number;
  onHold: number;
  noFsa: number;
  /** Students with FSA data (students − no FSA): the denominator of % SPI ≥ 7. */
  cohort: number;
  spiAtLeast7: number;
  /** spiAtLeast7 ÷ cohort × 100, 1 decimal; null when the cohort is empty. */
  spiAtLeast7Pct: number | null;
  /** Course FSAs written / scored 50% or more; pass rate = passed ÷ written × 100, 1 decimal (null when none written). */
  fsaWritten: number;
  fsaPassed: number;
  fsaAbsent: number;
  passRatePct: number | null;
  /** Per course, in first-seen order. */
  courses: { name: string; written: number; passed: number; absent: number; passRatePct: number | null }[];
}

const pct1 = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

export function finalSpiStats(results: FinalSpiResult[]): FinalSpiStats {
  const withSpi = results.filter((r) => r.status === "spi");
  const noFsa = results.filter((r) => r.status === "no_fsa").length;
  const cohort = results.length - noFsa;
  const spiAtLeast7 = withSpi.filter((r) => (r.spi ?? 0) >= 7).length;
  const byCourse = new Map<string, { written: number; passed: number; absent: number }>();
  let fsaWritten = 0;
  let fsaPassed = 0;
  let fsaAbsent = 0;
  for (const r of results) {
    for (const c of r.courses) {
      const row = byCourse.get(c.name) ?? { written: 0, passed: 0, absent: 0 };
      if (c.final?.state === "written" && c.final.scorePct != null) {
        row.written += 1;
        fsaWritten += 1;
        if (c.final.scorePct >= 50) {
          row.passed += 1;
          fsaPassed += 1;
        }
      } else if (c.final?.state === "absent") {
        row.absent += 1;
        fsaAbsent += 1;
      }
      byCourse.set(c.name, row);
    }
  }
  return {
    students: results.length,
    withSpi: withSpi.length,
    onHold: results.filter((r) => r.status === "on_hold").length,
    noFsa,
    cohort,
    spiAtLeast7,
    spiAtLeast7Pct: pct1(spiAtLeast7, cohort),
    fsaWritten,
    fsaPassed,
    fsaAbsent,
    passRatePct: pct1(fsaPassed, fsaWritten),
    courses: [...byCourse].map(([name, v]) => ({ name, ...v, passRatePct: pct1(v.passed, v.written) })),
  };
}

const METHOD_LABEL: Record<SpiMethod, string> = { fsa_only: "FSA only", full: "Full (CQ+MQ+SA+FSA)" };

/** One CSV row per student for the admin download and the Shell script. */
export function finalSpiCsv(
  scope: FsaOnlyScope,
  results: { student: string; result: FinalSpiResult }[],
  /** Name and section per student (finalSpiStore.studentPeople): adds Name and Section after Student ID. */
  people?: Map<string, { name: string | null; section: string | null }>,
): string {
  const q = (v: unknown) => {
    const s = v == null ? "" : String(v);
    return /[",\n\r]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [
    `College,Batch,Semester,SPI method,Student ID,${people ? "Name,Section," : ""}Status,SPI,Total points x credits,Total credits,Skill Debt courses,Courses`,
  ];
  for (const r of results) {
    const method = r.result.method ?? methodOfRules(r.result.rulesVersion);
    const courses = r.result.courses
      .map((c) => {
        const fsa = c.final?.state === "written" ? c.final.scorePct : c.final?.state ?? "no FSA";
        const score = method === "full" && c.courseScore != null ? ` (course ${c.courseScore})` : "";
        return `${c.name}: ${fsa}${score} ${c.level ?? ""} ${c.points ?? ""}x${c.weight ?? "-"}`;
      })
      .join(" | ");
    lines.push(
      [scope.college, scope.batch, scope.semester, METHOD_LABEL[method], r.student,
        ...(people ? [people.get(r.student)?.name ?? "", people.get(r.student)?.section ?? ""] : []), r.result.status, r.result.spi, r.result.totalWeightedPoints, r.result.totalWeight,
        r.result.skillDebt.map((d) => `${d.name} (${d.level})`).join("; "), courses].map(q).join(","),
    );
  }
  return "﻿" + lines.join("\r\n");
}
