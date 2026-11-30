import { courseWeight, getCourseCredits } from "./courseCredits.js";
import {
  getQuizCourseRows,
  getReportIdentities,
  getSkillAssessmentRows,
  getStudentSubjects,
  getSubjectsByStudent,
  type ReportIdentity,
  type StudentSkillAssessment,
  type SubjectAttendance,
} from "./queries.js";
import { loadUntrackedReports } from "./untrackedReports.js";
import { getRemovedCourses, removedCoursesIn } from "./reportRemovedCourses.js";
import { getSkillAssessmentMap, reportCourseIn } from "./skillAssessmentMap.js";
import {
  buildScorecard,
  type SkillAssessmentRow,
  type StudentQuizCourseRow,
  type StudentScorecard,
} from "./spiScorecardRules.js";

export type { StudentScorecard } from "./spiScorecardRules.js";

type ReportConfig = {
  credits: Awaited<ReturnType<typeof getCourseCredits>>;
  saMap: Awaited<ReturnType<typeof getSkillAssessmentMap>>;
  removed: Awaited<ReturnType<typeof getRemovedCourses>>;
};

async function getReportConfig(): Promise<ReportConfig> {
  const [credits, saMap, removed] = await Promise.all([getCourseCredits(), getSkillAssessmentMap(), getRemovedCourses()]);
  return { credits, saMap, removed };
}

/** Bump when a report rule changes in code, so saved reports are rebuilt on the next sync check. */
const REPORT_RULES_VERSION = "fsa-scores-2026-11-30";

/** Changes when the report rules, course credits, the SA map or removed courses change; reports built before are out of date. */
export async function reportConfigVersion(): Promise<string> {
  const { credits, saMap, removed } = await getReportConfig();
  return `${REPORT_RULES_VERSION}:${credits.version}:${saMap.version}:${removed.version}`;
}

/** One student's report from their loaded data: applies the rules in spiScorecardRules.ts. */
function assembleScorecard(
  identity: ReportIdentity,
  subjects: SubjectAttendance[],
  quizRows: StudentQuizCourseRow[],
  skillAssessments: StudentSkillAssessment[],
  finalAssessments: StudentSkillAssessment[],
  { credits, saMap, removed }: ReportConfig,
): StudentScorecard {
  const weighted = subjects.map((subject) => ({ ...subject, weight: courseWeight(credits, subject.courseIds ?? []) }));
  // Skill Assessments and Finals carry the assessment team's course codes; the skill_assessment_course_map
  // table links them to report courses. Unmapped ones stay off the report until the map has them.
  const linked = (rows: StudentSkillAssessment[]): SkillAssessmentRow[] =>
    rows.flatMap((sa) => {
      const course = reportCourseIn(saMap.value, sa.college, sa.batch, sa.semester, sa.saCourse);
      return course ? [{ course, round: `${sa.semester}|${sa.round}`, held: sa.held, attempted: sa.attempted, scorePct: sa.scorePct }] : [];
    });
  const scorecard = buildScorecard(
    identity,
    weighted,
    quizRows,
    removedCoursesIn(removed.value, identity.instituteName),
    linked(skillAssessments),
    linked(finalAssessments),
  );
  // The semester the report covers, for the title tag on the student report.
  return { ...scorecard, semesterTitle: identity.semester, semesterStart: identity.semesterStart, semesterEnd: identity.semesterEnd };
}

export interface BuiltReport {
  identity: ReportIdentity;
  scorecard: StudentScorecard;
  /** True for a student with no current-semester rows: the report covers their last, ended semester. */
  ended?: boolean;
}

/** One student's report, live from BigQuery; null when the student has no current-semester rows. */
export async function buildStudentReport(studentId: string): Promise<BuiltReport | null> {
  // Ended semesters SPI never tracked are not reported (untrackedReports.ts).
  await loadUntrackedReports();
  const [identities, subjects, quizRows, skillAssessments, finalAssessments, config] = await Promise.all([
    getReportIdentities({ studentId }),
    getStudentSubjects(studentId),
    getQuizCourseRows({ studentId }),
    getSkillAssessmentRows({ studentId }),
    getSkillAssessmentRows({ studentId }, "final"),
    getReportConfig(),
  ]);
  const identity = identities[0];
  if (!identity) return null;
  const scorecard = assembleScorecard(
    identity,
    subjects,
    [...quizRows.values()].flat(),
    [...skillAssessments.values()].flat(),
    [...finalAssessments.values()].flat(),
    config,
  );
  return { identity, scorecard };
}

/** The student SPI scorecard, live from BigQuery; null when the student has no current-semester rows. */
export async function getStudentScorecard(studentId: string): Promise<StudentScorecard | null> {
  return (await buildStudentReport(studentId))?.scorecard ?? null;
}

/**
 * Every student's scorecard in one pass: the same queries as the live report, for all students.
 * Current-semester students first; then students with no current-semester rows, reported on their last
 * ended semester (`ended: true`), so their reports keep following the data after the semester ends.
 * The quiz and Skill Assessment queries have no semester filter, so one read serves both groups.
 */
export async function buildAllScorecards(): Promise<BuiltReport[]> {
  // Ended semesters SPI never tracked are not reported (untrackedReports.ts).
  await loadUntrackedReports();
  const [identities, subjects, endedIdentities, endedSubjects, quizRows, skillAssessments, finalAssessments, config] = await Promise.all([
    getReportIdentities("all"),
    getSubjectsByStudent(),
    getReportIdentities("all", "ended"),
    getSubjectsByStudent("ended"),
    getQuizCourseRows("all"),
    getSkillAssessmentRows("all"),
    getSkillAssessmentRows("all", "final"),
    getReportConfig(),
  ]);
  const build = (identity: ReportIdentity, bySubjects: typeof subjects, ended: boolean): BuiltReport => ({
    identity,
    scorecard: assembleScorecard(
      identity,
      bySubjects.get(identity.studentKey) ?? [],
      quizRows.get(identity.studentKey) ?? [],
      skillAssessments.get(identity.studentKey) ?? [],
      finalAssessments.get(identity.studentKey) ?? [],
      config,
    ),
    ...(ended ? { ended: true } : {}),
  });
  return [...identities.map((i) => build(i, subjects, false)), ...endedIdentities.map((i) => build(i, endedSubjects, true))];
}
