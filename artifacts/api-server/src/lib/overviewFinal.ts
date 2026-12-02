import { scoreAverage, type DirectoryFilter } from "./directoryReportModel.js";
import { getFinalSpiAnalytics } from "./finalSpiAnalytics.js";
import { coverageModel } from "./quizCoverage.js";
import { campusRows, filterRows, quizKpis, type QuizCoverageModel, type QuizFilter } from "./quizCoverageModel.js";

/**
 * Overview: the Final Skill Assessment and Final SPI figures, from the same sources as their own pages, so the numbers
 * agree: FSA from the Assessments → Final Skill Assessment data (absent = 0, each batch on its latest semester with a
 * Final when no Semester is picked), Final SPI from the published results (Final SPI Analysis, each batch on its latest
 * published semester). Filters are the Overview's (the Student Directory's); Subject narrows the FSA only.
 */
export interface OverviewFinal {
  fsa: {
    avg: number | null;
    written: number;
    held: number;
    colleges: { name: string; students: number; avg: number | null }[];
    subjects: { name: string; avg: number | null }[];
  };
  final: {
    students: number;
    withSpi: number;
    skillDebt: number;
    noFsa: number;
    avgSpi: number | null;
    opened: number;
    batches: number;
    semesters: string[];
    groupBy: "college" | "section";
    groups: { name: string; students: number; withSpi: number; avgSpi: number | null }[];
  };
}

/** Overview section ids are "batch<TAB>section" with the report's section ("CDU Batch -1-S-015"); the Assessments rows use "S-015". */
function quizSections(ids: string[]): string[] {
  const out = new Set<string>();
  for (const id of ids) {
    const [batch, section] = id.includes("\t") ? [id.slice(0, id.indexOf("\t")), id.slice(id.indexOf("\t") + 1)] : ["", id];
    const short = section.match(/(S-\d+)$/i)?.[1]?.toUpperCase() ?? section;
    for (const s of new Set([section, short])) out.add(batch ? `${batch}\t${s}` : s);
  }
  return [...out];
}

/** Simple average of course scores per subject (each student × course once), as the Assessments tables. */
function subjectAverages(model: QuizCoverageModel, f: QuizFilter): { name: string; avg: number | null }[] {
  const by = new Map<string, number[]>();
  for (const r of filterRows(model, f)) {
    if (r.scheduled <= 0 || r.points == null) continue;
    (by.get(r.subject) ?? by.set(r.subject, []).get(r.subject)!).push(r.points);
  }
  return [...by].map(([name, pts]) => ({ name, avg: scoreAverage(pts.reduce((a, b) => a + b, 0), pts.length) }));
}

export async function overviewFinal(filter: DirectoryFilter): Promise<OverviewFinal> {
  const colleges = filter.colleges?.length ? filter.colleges : filter.college ? [filter.college] : [];
  const sections = filter.sections ?? [];
  const qf: QuizFilter = {
    scopeCampuses: filter.scopeCampuses,
    scopeSubjects: filter.scopeSubjects,
    colleges,
    batches: filter.batches,
    term: filter.term,
    sections: quizSections(sections),
    subject: filter.subject || undefined,
  };
  const [model, final] = await Promise.all([
    coverageModel("FINAL_ASSESSMENT", filter.term || undefined),
    getFinalSpiAnalytics(
      { campuses: filter.scopeCampuses },
      {
        colleges,
        batches: filter.batches,
        semesters: filter.term ? [filter.term] : [],
        // Final rows carry the report's full section name.
        sections: sections.map((id) => (id.includes("\t") ? id.slice(id.indexOf("\t") + 1) : id)),
        latestPerBatch: !filter.term,
      },
      { page: 1, pageSize: 1, all: false },
    ),
  ]);
  const k = quizKpis(model, qf);
  const t = final.totals;
  return {
    fsa: {
      avg: k.avgScore,
      written: k.quizzesCompleted,
      held: k.quizzesScheduled,
      colleges: campusRows(model, qf).map((r) => ({ name: r.college, students: r.students, avg: r.avgScore })),
      subjects: subjectAverages(model, qf),
    },
    final: {
      students: t.students,
      withSpi: t.withSpi,
      skillDebt: t.skillDebt,
      noFsa: t.noFsa,
      avgSpi: t.avgSpi,
      opened: t.opened,
      batches: t.batches,
      semesters: t.semesters,
      groupBy: final.groupBy,
      groups: final.groups.map((g) => ({ name: g.name, students: g.students, withSpi: g.withSpi, avgSpi: g.avgSpi })),
    },
  };
}
