/**
 * SPI from the Final Skill Assessment only (agreed 2026-11-30 for CDU Batch -1 and Annamacharya Batch -1, Semester 3).
 *
 * Which batches: none in code. A superadmin generates it per college + batch + semester from Admin → Final SPI
 * (finalSpiStore.ts), only after that semester has ended. The normal policy formula stays the default for everyone.
 *
 * Rule, per course (the Final score is the same rule as Skill Assessments: groupFinalAssessments):
 * - written: level and points from the Final score (§3.2 table: 90+ A+ 10 … below 50 F 0);
 * - absent (held, not written): Ab, 0 points;
 * - no Final for the course: left out of the SPI.
 * SPI = Σ (points × credits) ÷ Σ credits over courses with a Final and credits (§3.3). Attendance, quizzes, Skill
 * Assessments and eligibility are not used.
 * Status: "no_fsa" when the student has no Final in any course (no SPI); "on_hold" when any course is F or Ab (Skill
 * Debt: the SPI number is held back from the student, kept for staff); else "spi".
 */
import { groupFinalAssessments, levelFor, type FinalPart, type SkillAssessmentRow, type SkillLevel } from "./spiScorecardRules.js";

export interface FsaOnlyScope {
  college: string;
  batch: string;
  semester: string;
}

/** Bump when the rule below changes; stored with every generated result. */
export const FSA_ONLY_RULES_VERSION = "fsa-only-2026-11-30";

export type FinalLevel = SkillLevel | "Ab";

export interface FinalSpiCourse {
  name: string;
  /** Credits; null when not set (then the course is left out of the SPI). */
  weight: number | null;
  final: FinalPart | null;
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
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * One student's FSA-only SPI from their report courses (name + credits, from the saved report of that semester) and
 * their Final rows already linked to report course names.
 */
export function buildFinalSpi(courses: { name: string; weight: number | null }[], finalRows: SkillAssessmentRow[]): FinalSpiResult {
  const keys = new Set(courses.map((c) => c.name.trim().toLowerCase()));
  const finals = groupFinalAssessments(finalRows, keys);
  const out: FinalSpiCourse[] = courses.map((c) => {
    const final = finals.get(c.name.trim().toLowerCase()) ?? null;
    let level: FinalLevel | null = null;
    let points: number | null = null;
    if (final?.state === "written" && final.scorePct != null) ({ level, points } = levelFor(final.scorePct));
    else if (final?.state === "absent") [level, points] = ["Ab", 0];
    const weight = c.weight ?? null;
    const inSpi = points != null && weight != null && weight > 0;
    return { name: c.name.trim(), weight, final, level, points, weightedPoints: inSpi ? points! * weight! : null };
  });
  const scored = out.filter((c) => c.weightedPoints != null);
  const totalWeightedPoints = scored.reduce((s, c) => s + (c.weightedPoints ?? 0), 0);
  const totalWeight = scored.reduce((s, c) => s + (c.weight ?? 0), 0);
  const skillDebt = out.filter((c) => c.level === "F" || c.level === "Ab").map((c) => ({ name: c.name, level: c.level as "F" | "Ab" }));
  const anyFinal = out.some((c) => c.final != null && c.final.state !== "awaited");
  const spi = anyFinal && totalWeight > 0 ? round2(totalWeightedPoints / totalWeight) : null;
  const status: FinalSpiResult["status"] = !anyFinal ? "no_fsa" : skillDebt.length > 0 ? "on_hold" : "spi";
  return { status, spi: status === "no_fsa" ? null : spi, totalWeightedPoints, totalWeight, courses: out, skillDebt, rulesVersion: FSA_ONLY_RULES_VERSION };
}

/** One CSV row per student for the admin download and the Shell script. */
export function finalSpiCsv(scope: FsaOnlyScope, results: { student: string; result: FinalSpiResult }[]): string {
  const q = (v: unknown) => {
    const s = v == null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = ["College,Batch,Semester,Student ID,Status,SPI,Total points x credits,Total credits,Skill Debt courses,Courses"];
  for (const r of results) {
    const courses = r.result.courses
      .map((c) => `${c.name}: ${c.final?.state === "written" ? c.final.scorePct : c.final?.state ?? "no FSA"} ${c.level ?? ""} ${c.points ?? ""}x${c.weight ?? "-"}`)
      .join(" | ");
    lines.push(
      [scope.college, scope.batch, scope.semester, r.student, r.result.status, r.result.spi, r.result.totalWeightedPoints, r.result.totalWeight,
        r.result.skillDebt.map((d) => `${d.name} (${d.level})`).join("; "), courses].map(q).join(","),
    );
  }
  return "﻿" + lines.join("\r\n");
}
