import type { StudentSkillAssessment } from "./queries.js";
import type { QuizCoverageModel, QuizRow, SkillRound } from "./quizCoverageModel.js";
import type { SavedReport } from "./reportCourses.js";
import { plainCourseName } from "./reportRemovedCourses.js";
import { reportCourseIn, type SkillAssessmentMap } from "./skillAssessmentMap.js";
import { groupSkillAssessments, type SkillAssessmentRow } from "./spiScorecardRules.js";

/**
 * Assessments → Final Skill Assessment tab (pure; quizCoverage.ts loads the inputs). Same shape as the Skill Assessment
 * tab ("skill" mode: rounds held and attempted per student × course), with the Final scores worked out the way the
 * report and Admin → Final SPI do: the students and courses of the saved report of that semester, the student's Final
 * rows from BigQuery linked to a report course through the SA course map (Admin → SA Course Mapping), best evaluated
 * attempt per round, a held round with no attempt counts 0 (Absent), an attempt still waiting for evaluation is left
 * out. Saved reports are not read for the Final score itself, because ended semesters saved before the Final was on
 * the report have none.
 */
export interface FinalCoverageInput {
  reports: SavedReport[];
  /** Final Skill Assessment rows by student key (getSkillAssessmentRows(…, "final")). */
  finals: Map<string, StudentSkillAssessment[]>;
  saMap: SkillAssessmentMap;
  /** Course category of a college's course (TECH, MATH, …), null when unknown. */
  categoryOf: (campus: string, course: string) => string | null;
  /** The student's section / name / semester / batch from the Classroom Quiz tab, when known (so every tab agrees). */
  placeOf: (studentKey: string) => { section: string; name: string | null; semester: string | null; batch: string | null; ended: boolean } | undefined;
  shortSection: (batchSection: string | null) => string;
  excluded: (campus: string) => boolean;
}

export function buildFinalCoverage(input: FinalCoverageInput): QuizCoverageModel {
  const rows: QuizRow[] = [];
  const skillRounds: SkillRound[] = [];
  const roundKeys = new Set<string>();
  const skillColleges: { campus: string; batch: string; semester: string }[] = [];
  const collegeKeys = new Set<string>();

  for (const report of input.reports) {
    const campus = (report.campus ?? "").trim();
    if (!campus || input.excluded(campus)) continue;
    // The Classroom Quiz place is of the current semester: used only for a report of that same semester.
    const place = input.placeOf(report.studentKey);
    const known = place && (!place.semester || !report.semester || place.semester.trim() === report.semester.trim()) ? place : undefined;
    const semester = (known?.semester ?? report.semester ?? "").trim();
    const batch = (known?.batch ?? report.batch ?? "").trim() || "Unknown";
    const section = known?.section || input.shortSection(report.section);
    const college = { campus, batch, semester };
    const ck = `${campus}\t${batch}\t${semester}`;
    if (!collegeKeys.has(ck)) {
      collegeKeys.add(ck);
      skillColleges.push(college);
    }

    // The student's Final rows of this college and semester, linked to a course on this report.
    const linked: SkillAssessmentRow[] = [];
    for (const f of input.finals.get(report.studentKey) ?? []) {
      if (f.college.trim() !== campus || f.semester.trim() !== semester) continue;
      const mapped = reportCourseIn(input.saMap, f.college, f.batch, f.semester, f.saCourse);
      const onReport = mapped ? report.courses.find((c) => plainCourseName(c.name) === plainCourseName(mapped)) : undefined;
      if (!onReport) continue;
      linked.push({ course: onReport.name, round: `${f.semester}|${f.round}`, held: f.held, attempted: f.attempted, scorePct: f.scorePct });
      if (f.held) {
        // Every course has its own Final (one tag, e.g. SEM_3_FINAL, for all courses): the course is part of the
        // assessment, so "Held so far" counts college × course, not college × tag as on the Skill Assessment tab.
        const round: SkillRound = { campus, batch, semester, section, subject: onReport.name.trim(), category: input.categoryOf(campus, onReport.name), round: `${f.round} · ${onReport.name.trim()}` };
        const key = [round.campus, round.batch, round.semester, round.section, round.subject, round.round].join("\t");
        if (!roundKeys.has(key)) {
          roundKeys.add(key);
          skillRounds.push(round);
        }
      }
    }
    if (linked.length === 0) continue;
    const parts = groupSkillAssessments(linked, new Set(report.courses.map((c) => c.name.trim().toLowerCase())));
    for (const course of report.courses) {
      const part = parts.get(course.name.trim().toLowerCase());
      if (!part || part.total <= 0) continue;
      rows.push({
        campus,
        section,
        semester: semester || null,
        batch: known?.batch ?? report.batch ?? null,
        ended: known?.ended ?? report.ended,
        studentId: report.studentKey,
        studentName: known?.name || report.name?.trim() || null,
        subject: course.name.trim(),
        category: input.categoryOf(campus, course.name),
        scheduled: part.total,
        completed: Math.min(part.attempted, part.total),
        avgScore: part.avgPct,
        // The course's Final score as on the report (absent = 0): one point per row.
        points: part.avgPct,
        weight: 1,
      });
    }
  }
  const reportCourses = new Map(input.reports.map((r) => [r.studentKey, r.courses.map((c) => c.name.trim())]));
  return { rows, plan: [], mode: "skill", reportCourses, skillRounds, skillColleges };
}

/** Semester titles in order (Semester 10 after Semester 9). */
const semesterOrder = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

/** Each batch's latest semester with a Final held ("college<TAB>batch" → semester title). */
export function latestFinalSemesters(finals: Map<string, StudentSkillAssessment[]>): Map<string, string> {
  const latest = new Map<string, string>();
  for (const rows of finals.values()) {
    for (const f of rows) {
      if (!f.held) continue;
      const key = `${f.college.trim()}\t${f.batch.trim()}`;
      const cur = latest.get(key);
      if (!cur || semesterOrder(f.semester.trim(), cur) > 0) latest.set(key, f.semester.trim());
    }
  }
  return latest;
}
