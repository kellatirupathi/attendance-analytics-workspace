/* ------------------------------------------------------------------ */
/*  Assessments: Classroom Quiz, Module Quiz, Skill Assessment and    */
/*  Final Skill Assessment. Every tab shares one view (cards, Campus  */
/*  | Students, panel, downloads) from /api/dashboard/assessments/quiz/*. */
/* ------------------------------------------------------------------ */
import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { useQueryParams } from "@/hooks/useQueryParams";
import type { AssessmentTypeId } from "@/lib/assessmentMetrics";
import { NO_FILTERS, type QuizFilters, type QuizType } from "@/lib/quizCoverage";
import { AssessmentTypeTabs } from "@/components/assessments/AssessmentTypeTabs";
import { QuizCoverageTab } from "@/components/assessments/quiz/QuizCoverageTab";

const BASE = "/dashboard/assessments";

const TAB_QUIZ_TYPE: Record<AssessmentTypeId, QuizType> = {
  cq: "CLASSROOM_QUIZ",
  mq: "MODULE_QUIZ",
  skill: "SKILL_ASSESSMENT",
  final: "FINAL_ASSESSMENT",
};

/** Old links (/dashboard/assessments/students, /subjects) open this page. */
export default function Assessments() {
  const [location, setLocation] = useLocation();
  const legacy = location.startsWith(`${BASE}/`);

  useEffect(() => {
    if (legacy) setLocation(BASE, { replace: true });
  }, [legacy, setLocation]);

  return legacy ? null : <AssessmentsPage />;
}

function AssessmentsPage() {
  const query = useQueryParams();
  const [, setLocation] = useLocation();
  // One set of filters for every tab: choosing a college or semester on one tab keeps it on the others.
  const [filters, setFilters] = useState<QuizFilters>(NO_FILTERS);
  const raw = query.get("type") as AssessmentTypeId | null;
  const tab: AssessmentTypeId = raw && raw in TAB_QUIZ_TYPE ? raw : "cq";
  const tabs = <AssessmentTypeTabs value={tab} onChange={(next) => setLocation(next === "cq" ? BASE : `${BASE}?type=${next}`)} />;
  const quizType = TAB_QUIZ_TYPE[tab];
  return <QuizCoverageTab key={tab} quizType={quizType} tabs={tabs} filters={filters} onFiltersChange={setFilters} />;
}
