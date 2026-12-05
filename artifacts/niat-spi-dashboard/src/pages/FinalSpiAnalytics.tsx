/* ------------------------------------------------------------------ */
/*  Final SPI Analysis (SPI Analytics page, second tab): who saw the   */
/*  "Your SPI Is Out" popup and opened the Final SPI score card, out   */
/*  of the students of the newest published Final SPI. All counts     */
/*  come from GET /api/dashboard/final-spi; this page only shows them. */
/* ------------------------------------------------------------------ */
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ExternalLink, Search, SearchX, X } from "lucide-react";
import { CheckMenu } from "@/components/SpiRecordFilterBar";
import { ExportMenu, FilterField, fieldTrigger, MoreFiltersSheet, ScopeFilterBar, type FilterChip, type PastSemester, type ScopeBatch, type Term } from "@/components/ScopeFilters";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PageHeader } from "@/components/PageHeader";
import { DateRangeFilter } from "@/components/DateRangeFilter";
import { Body, cell, Head, num, Pager } from "@/components/assessments/quiz/QuizTables";
import { Pill } from "@/components/assessments/quiz/quizParts";
import { ErrorState } from "@/components/PageStates";
import { Section, StatTile } from "@/components/dashboard/overview";
import { FOCUS_RING } from "@/components/assessments/parts";
import { useAuth } from "@/contexts/AuthContext";
import { exportCsv } from "@/lib/csv";
import type { DateRange } from "@/lib/dateRange";
import { cn } from "@/lib/utils";

const ROLES = ["superadmin", "admin", "hod", "capability_manager"];

type Status = "not_seen" | "seen" | "opened";
type Result = "spi" | "skill_debt" | "no_fsa";
const BANDS = ["9–10", "8–9", "7–8", "6–7", "Below 6", "Skill Debt", "No FSA"] as const;
type Band = (typeof BANDS)[number];

interface GroupRow {
  name: string;
  students: number;
  sawNotice: number;
  opened: number;
  withSpi: number;
  skillDebt: number;
  noFsa: number;
  avgSpi: number | null;
  /** "Batch · Semester" of its students (missing on an older server). */
  places?: string[];
}

interface StudentRow {
  studentId: string;
  name: string | null;
  college: string;
  batch: string;
  semester: string;
  section: string | null;
  result: Result;
  spi: number | null;
  debt: number;
  status: Status;
  firstSeenAt: string | null;
  openedAt: string | null;
}

interface Analytics {
  totals: GroupRow & { seenOnly: number; notSeen: number };
  groupBy: "college" | "section";
  groups: GroupRow[];
  spread: { band: Band; students: number }[];
  students: { rows: StudentRow[]; total: number; page: number; pageSize: number; totalPages: number };
}

interface Option {
  college: string;
  batch: string;
  semester: string;
  section: string;
  students: number;
}

interface Draft {
  sections: string[];
  results: Result[];
  statuses: Status[];
  range: DateRange;
}

type SortKey = "name" | "students" | "withSpi" | "skillDebt" | "avgSpi" | "sawNotice" | "opened";

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { credentials: "include" });
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()) as T;
}

const fmtInt = (n: number) => n.toLocaleString("en-IN");
const pct = (n: number, d: number) => (d ? (n / d) * 100 : 0);
const fmtPct = (n: number, d: number) => (d ? `${pct(n, d).toFixed(1)}%` : "–");
const fmtSpi = (n: number | null) => (n == null ? "–" : n.toFixed(2));
const fmtDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "–";

export const FINAL_STATUS: Record<Status, { label: string; className: string }> = {
  opened: { label: "Opened Score Card", className: "bg-emerald-50 text-emerald-800 ring-emerald-200" },
  seen: { label: "Saw Popup", className: "bg-slate-100 text-slate-700 ring-slate-200" },
  not_seen: { label: "Not Seen", className: "bg-rose-50 text-rose-800 ring-rose-200" },
};
const STATUS_ORDER: Status[] = ["not_seen", "seen", "opened"];
const RESULT: Record<Result, { label: string; className: string }> = {
  spi: { label: "SPI", className: "bg-brand-50 text-brand-800 ring-brand-200" },
  skill_debt: { label: "Skill Debt", className: "bg-rose-50 text-rose-800 ring-rose-200" },
  no_fsa: { label: "No FSA", className: "bg-slate-100 text-slate-700 ring-slate-200" },
};
const RESULT_ORDER: Result[] = ["spi", "skill_debt", "no_fsa"];

const chipText = (values: string[], noun: string) => (values.length === 1 ? values[0]! : `${values.length} ${noun}`);

function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return settled;
}

/** The student's report on that published semester. */
const reportPath = (r: Pick<StudentRow, "studentId" | "semester">) => `/spi/${encodeURIComponent(r.studentId)}?semester=${encodeURIComponent(r.semester)}`;

const resultText = (r: StudentRow) => (r.result === "spi" ? `SPI ${fmtSpi(r.spi)}` : r.result === "skill_debt" ? `Skill Debt · ${r.debt}` : "No FSA");

export default function FinalSpiAnalytics({ tabs }: { tabs?: ReactNode }) {
  const { user } = useAuth();
  const allowed = ROLES.includes(user?.role ?? "");
  const [colleges, setColleges] = useState<string[]>([]);
  const [batches, setBatches] = useState<string[]>([]);
  /** "" = every published semester; else one semester title. */
  const [term, setTerm] = useState<Term>("");
  const [moreOpen, setMoreOpen] = useState(false);
  const [draft, setDraft] = useState<Draft>({ sections: [], results: [], statuses: [], range: { dateFrom: "", dateTo: "" } });
  const [sections, setSections] = useState<string[]>([]);
  const [results, setResults] = useState<Result[]>([]);
  const [statuses, setStatuses] = useState<Status[]>([]);
  const [range, setRange] = useState<DateRange>({ dateFrom: "", dateTo: "" });
  const [band, setBand] = useState<Band | "">("");
  const [studentText, setStudentText] = useState("");
  const [pageSize, setPageSize] = useState(50);
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "opened", desc: true });
  const student = useDebounced(studentText.trim(), 400);
  const studentId = useId();

  const params = useMemo(() => {
    const p = new URLSearchParams();
    colleges.forEach((c) => p.append("college", c));
    batches.forEach((b) => p.append("batch", b));
    if (term) p.set("semester", term);
    if (colleges.length || batches.length) sections.forEach((s) => p.append("section", s));
    results.forEach((r) => p.append("result", r));
    statuses.forEach((s) => p.append("status", s));
    if (range.dateFrom) p.set("from", range.dateFrom);
    if (range.dateTo) p.set("to", range.dateTo);
    if (band) p.set("band", band);
    if (student) p.set("student", student);
    return p;
  }, [colleges, batches, term, sections, results, statuses, range, band, student]);
  const viewKey = `${params.toString()}|${pageSize}`;
  const [pageState, setPageState] = useState({ key: viewKey, page: 1 });
  const page = pageState.key === viewKey ? pageState.page : 1;

  const options = useQuery({
    queryKey: ["final-spi-options"],
    queryFn: () => getJson<{ options: Option[] }>("/api/dashboard/final-spi/options"),
    staleTime: 5 * 60_000,
    enabled: allowed,
  });
  const analytics = useQuery({
    queryKey: ["final-spi", viewKey, page],
    queryFn: () => getJson<Analytics>(`/api/dashboard/final-spi?${params.toString()}&page=${page}&pageSize=${pageSize}`),
    placeholderData: keepPreviousData,
    staleTime: 60_000,
    enabled: allowed,
  });

  const opts = useMemo(() => (options.data?.options ?? []).filter((o) => !term || o.semester === term), [options.data, term]);
  const collegeChoices = [...new Set((options.data?.options ?? []).map((o) => o.college))];
  const batchChoices = useMemo<ScopeBatch[]>(() => {
    const byBatch = new Map<string, ScopeBatch>();
    for (const o of opts) {
      const key = `${o.college}\t${o.batch}`;
      const b = byBatch.get(key) ?? { campus: o.college, batch: o.batch, semester: o.semester, ended: true, students: 0 };
      b.students += o.students;
      byBatch.set(key, b);
    }
    return [...byBatch.values()];
  }, [opts]);
  /** Published semesters per college, for the Semester menu. */
  const semesterChoices = useMemo<PastSemester[]>(() => {
    const by = new Map<string, PastSemester>();
    for (const o of options.data?.options ?? []) {
      const key = `${o.college}\t${o.semester}`;
      const s = by.get(key) ?? { college: o.college, semester: o.semester, students: 0 };
      s.students += o.students;
      by.set(key, s);
    }
    return [...by.values()];
  }, [options.data]);
  const sectionChoicesFor = (cols: string[], bats: string[]) =>
    [...new Set(opts.filter((o) => (cols.length || bats.length) && (!cols.length || cols.includes(o.college)) && (!bats.length || bats.includes(`${o.college}\t${o.batch}`))).map((o) => o.section))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const sectionChoices = sectionChoicesFor(colleges, batches);

  if (!allowed) {
    return (
      <div className="px-4 py-10 md:px-8">
        <ErrorState message="This page is for Super Admin, Admin, HOD and Capability Manager." />
      </div>
    );
  }

  const data = analytics.data ?? null;
  const updating = analytics.isPlaceholderData || studentText.trim() !== student;
  const t = data?.totals;

  const chips: FilterChip[] = [
    ...(sections.length ? [{ key: "section", label: `Section: ${chipText(sections, "sections")}`, clear: () => setSections([]) }] : []),
    ...(results.length ? [{ key: "result", label: `Result: ${chipText(results.map((r) => RESULT[r].label), "results")}`, clear: () => setResults([]) }] : []),
    ...(band ? [{ key: "band", label: `Result Spread: ${band}`, clear: () => setBand("") }] : []),
    ...(statuses.length ? [{ key: "status", label: `Status: ${chipText(statuses.map((s) => FINAL_STATUS[s].label), "statuses")}`, clear: () => setStatuses([]) }] : []),
    ...(range.dateFrom || range.dateTo ? [{ key: "dates", label: `Seen ${range.dateFrom || "…"} to ${range.dateTo || "…"}`, clear: () => setRange({ dateFrom: "", dateTo: "" }) }] : []),
  ];
  const moreCount = (sections.length ? 1 : 0) + (results.length ? 1 : 0) + (statuses.length ? 1 : 0) + (range.dateFrom || range.dateTo ? 1 : 0);
  const anyFilter = colleges.length > 0 || batches.length > 0 || term !== "" || studentText.trim() !== "" || chips.length > 0;
  const clearAll = () => {
    setColleges([]);
    setBatches([]);
    setTerm("");
    setSections([]);
    setResults([]);
    setStatuses([]);
    setRange({ dateFrom: "", dateTo: "" });
    setBand("");
    setStudentText("");
  };
  const openMore = () => {
    setDraft({ sections, results, statuses, range });
    setMoreOpen(true);
  };
  const draftDateError = draft.range.dateFrom && draft.range.dateTo && draft.range.dateFrom > draft.range.dateTo ? "From must be on or before To." : "";
  const applyMore = () => {
    if (draftDateError) return;
    setSections(draft.sections);
    setResults(draft.results);
    setStatuses(draft.statuses);
    setRange(draft.range);
    setMoreOpen(false);
  };

  const sortValue = (g: GroupRow): number | string =>
    sort.key === "name" ? g.name.toLowerCase()
    : sort.key === "students" ? g.students
    : sort.key === "withSpi" ? g.withSpi
    : sort.key === "skillDebt" ? g.skillDebt
    : sort.key === "avgSpi" ? (g.avgSpi ?? -1)
    : sort.key === "sawNotice" ? (g.students ? g.sawNotice / g.students : -1)
    : g.students ? g.opened / g.students : -1;
  const groups = [...(data?.groups ?? [])].sort((a, b) => {
    const va = sortValue(a);
    const vb = sortValue(b);
    const cmp = typeof va === "string" ? va.localeCompare(vb as string) : va - (vb as number);
    return (sort.desc ? -cmp : cmp) || a.name.localeCompare(b.name);
  });
  const toggleSort = (key: SortKey) => setSort((s) => (s.key === key ? { key, desc: !s.desc } : { key, desc: key !== "name" }));

  const exportGroups = async () => {
    const label = data?.groupBy === "section" ? "Section" : "College";
    exportCsv(
      `final-spi-${label.toLowerCase()}-wise-${new Date().toISOString().slice(0, 10)}.csv`,
      [label, "Batch · Semester", "Students", "SPI", "Skill Debt", "No FSA", "Avg SPI", "Saw Notice", "Saw Notice %", "Opened Score Card", "Opened %"],
      groups.map((g) => [g.name, (g.places ?? []).join("; "), g.students, g.withSpi, g.skillDebt, g.noFsa, g.avgSpi ?? "", g.sawNotice, Math.round(pct(g.sawNotice, g.students) * 10) / 10, g.opened, Math.round(pct(g.opened, g.students) * 10) / 10]),
    );
  };
  const exportStudents = async () => {
    const all = await getJson<Analytics>(`/api/dashboard/final-spi?${params.toString()}&export=1`);
    exportCsv(
      `final-spi-students-${new Date().toISOString().slice(0, 10)}.csv`,
      ["Student ID", "Name", "College", "Batch", "Semester", "Section", "Result", "SPI", "Skill Debt Courses", "Status", "First Seen", "Opened Score Card"],
      all.students.rows.map((r) => [r.studentId, r.name ?? "", r.college, r.batch, r.semester, r.section ?? "", RESULT[r.result].label, r.spi ?? "", r.debt || "", FINAL_STATUS[r.status].label, r.firstSeenAt ?? "", r.openedAt ?? ""]),
    );
  };

  const funnel = t
    ? [
        { label: "Students", n: t.students },
        { label: "Saw Notice", n: t.sawNotice },
        { label: "Opened Score Card", n: t.opened },
      ]
    : [];
  const spreadMax = Math.max(1, ...(data?.spread ?? []).map((s) => s.students));
  const noMatch = data != null && data.students.total === 0;
  const emptyMessage = !t?.students
    ? "No Final SPI is published for these filters yet."
    : student
      ? `No student matches "${student}" for these filters.`
      : "No data for these filters.";

  return (
    <div className="space-y-5 px-4 pb-10 md:px-8">
      <PageHeader
        title="SPI Analytics"
        subtitle="Did students see their published Final SPI"
        right={
          <ExportMenu
            disabled={!data}
            choices={[
              { title: "Students in these filters", detail: `One row per student (${data ? fmtInt(data.students.total) : "…"}): result, status, dates`, disabled: noMatch, run: exportStudents },
              { title: data?.groupBy === "section" ? "Section-wise table" : "College-wise table", detail: `${fmtInt(groups.length)} rows: students, results, saw notice, opened`, disabled: groups.length === 0, run: exportGroups },
            ]}
          />
        }
      />
      {tabs}

      <ScopeFilterBar
        campusOptions={collegeChoices}
        campuses={colleges}
        onCampuses={(next) => {
          setColleges(next);
          const kept = next.length ? batches.filter((b) => next.includes(b.split("\t")[0]!)) : batches;
          setBatches(kept);
          setSections((cur) => cur.filter((x) => sectionChoicesFor(next, kept).includes(x)));
        }}
        batchOptions={batchChoices}
        batches={batches}
        onBatches={(next) => {
          setBatches(next);
          setSections((cur) => cur.filter((x) => sectionChoicesFor(colleges, next).includes(x)));
        }}
        term={term}
        onTerm={(next) => {
          setTerm(next);
          setBatches([]);
          setSections([]);
        }}
        pastSemesters={semesterChoices}
        allTermLabel="All published"
        moreCount={moreCount}
        onMore={openMore}
        chips={chips}
        anyFilter={anyFilter}
        onClearAll={clearAll}
        updating={updating}
        extra={
          <FilterField label="Student (table and export)">
            <span className="relative block">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
              <Input
                id={studentId}
                type="search"
                placeholder="Name or ID"
                value={studentText}
                onChange={(e) => setStudentText(e.target.value.slice(0, 100))}
                className="h-10 border-slate-300 pl-9 pr-8 [&::-webkit-search-cancel-button]:hidden"
              />
              {studentText && (
                <button type="button" onClick={() => setStudentText("")} aria-label="Clear student search" className={cn("absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700", FOCUS_RING)}>
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </span>
          </FilterField>
        }
      />

      <MoreFiltersSheet
        open={moreOpen}
        onOpenChange={setMoreOpen}
        description="Narrow the counts, charts and table by section, result, status or the day the student saw the notice."
        onReset={() => setDraft({ sections: [], results: [], statuses: [], range: { dateFrom: "", dateTo: "" } })}
        onApply={applyMore}
        applyDisabled={Boolean(draftDateError)}
      >
        <FilterField label="Section">
          <CheckMenu
            chevron
            className={fieldTrigger}
            label={draft.sections.length ? `${draft.sections.length} selected` : sectionChoices.length ? "All sections" : "Pick a college or batch first"}
            options={sectionChoices.map((name) => ({ id: name, label: name }))}
            selected={draft.sections}
            onChange={(next) => setDraft((d) => ({ ...d, sections: next }))}
          />
        </FilterField>
        <FilterField label="Result">
          <CheckMenu
            chevron
            className={fieldTrigger}
            label={draft.results.length ? chipText(draft.results.map((x) => RESULT[x].label), "results") : "All results"}
            options={RESULT_ORDER.map((x) => ({ id: x, label: RESULT[x].label }))}
            selected={draft.results}
            onChange={(next) => setDraft((d) => ({ ...d, results: RESULT_ORDER.filter((x) => next.includes(x)) }))}
          />
        </FilterField>
        <FilterField label="Status (table and export)">
          <CheckMenu
            chevron
            className={fieldTrigger}
            label={draft.statuses.length ? chipText(draft.statuses.map((x) => FINAL_STATUS[x].label), "statuses") : "All statuses"}
            options={STATUS_ORDER.map((x) => ({ id: x, label: FINAL_STATUS[x].label }))}
            selected={draft.statuses}
            onChange={(next) => setDraft((d) => ({ ...d, statuses: STATUS_ORDER.filter((x) => next.includes(x)) }))}
          />
        </FilterField>
        <div className="flex flex-col gap-1.5 text-xs font-medium text-slate-600">
          Saw the notice on
          <DateRangeFilter value={draft.range} onChange={(next) => setDraft((d) => ({ ...d, range: next }))} allDatesLabel="All dates" />
          {draftDateError && <p className="font-medium text-red-700" role="alert">{draftDateError}</p>}
        </div>
      </MoreFiltersSheet>

      {analytics.isError && !data ? (
        <ErrorState onRetry={() => void analytics.refetch()} />
      ) : (
        <>
          <div className="grid grid-cols-1 gap-px overflow-hidden rounded-xl border border-slate-200 bg-slate-200 sm:grid-cols-2 xl:grid-cols-4">
            <StatTile label="Students With Final SPI" value={t ? fmtInt(t.students) : null} hint={t && `${fmtInt(t.withSpi)} SPI · ${fmtInt(t.skillDebt)} Skill Debt · ${fmtInt(t.noFsa)} No FSA`} updating={updating} />
            <StatTile label="Opened Score Card" value={t ? fmtInt(t.opened) : null} hint={t && `${fmtPct(t.opened, t.students)} of students`} updating={updating} />
            <StatTile label="Not Seen Yet" value={t ? fmtInt(t.notSeen) : null} hint={t && `${fmtPct(t.notSeen, t.students)} of students`} updating={updating} />
            <StatTile label="Average SPI" value={t ? fmtSpi(t.avgSpi) : null} hint="students with an SPI" updating={updating} />
          </div>

          <div className="grid gap-5 xl:grid-cols-2">
            <Section title="Funnel" subtitle="each step out of all students" updating={updating} className="rounded-xl border">
              <ol className="space-y-4 p-5">
                {funnel.map((f, i) => {
                  const prev = i > 0 ? funnel[i - 1]!.n : null;
                  return (
                    <li key={f.label} className="grid grid-cols-[110px_1fr_auto] items-center gap-3 text-sm sm:grid-cols-[140px_1fr_170px]">
                      <span className="font-medium text-slate-800">{f.label}</span>
                      <span className="relative block h-7 rounded-md bg-brand-50" aria-hidden="true">
                        <span className={cn("absolute inset-y-0 left-0 rounded-md", i === funnel.length - 1 ? "bg-brand-900" : "bg-brand-600")} style={{ width: `${pct(f.n, t!.students)}%` }} />
                      </span>
                      <span className="text-right tabular-nums">
                        <b className="text-slate-900">{fmtInt(f.n)}</b>{" "}
                        <span className="text-xs text-slate-500">
                          {fmtPct(f.n, t!.students)}
                          {prev != null && <span className="hidden sm:inline"> · {fmtPct(f.n, prev)} of previous</span>}
                        </span>
                      </span>
                    </li>
                  );
                })}
                {t &&
                  [
                    { label: "Saw, Not Opened", n: t.seenOnly, statuses: ["seen"] as Status[], tone: "bg-amber-50", bar: "bg-amber-400" },
                    { label: "Not Seen Yet", n: t.notSeen, statuses: ["not_seen"] as Status[], tone: "bg-rose-50", bar: "bg-rose-400" },
                  ].map((r, i) => (
                    <li key={r.label} className={cn("text-sm", i === 0 && "border-t border-dashed border-slate-200 pt-4")}>
                      <button
                        type="button"
                        onClick={() => setStatuses(r.statuses)}
                        title="Show these students in the table"
                        className={cn("grid w-full grid-cols-[110px_1fr_auto] items-center gap-3 rounded-md text-left sm:grid-cols-[140px_1fr_170px]", FOCUS_RING)}
                      >
                        <span className="font-medium text-slate-800">{r.label}</span>
                        <span className={cn("relative block h-7 rounded-md", r.tone)} aria-hidden="true">
                          <span className={cn("absolute inset-y-0 left-0 rounded-md", r.bar)} style={{ width: `${pct(r.n, t.students)}%` }} />
                        </span>
                        <span className="text-right tabular-nums">
                          <b className="text-slate-900">{fmtInt(r.n)}</b> <span className="text-xs text-slate-500">{fmtPct(r.n, t.students)}</span>
                        </span>
                      </button>
                    </li>
                  ))}
              </ol>
            </Section>

            <Section title="Result Spread" subtitle="students per SPI band · click a bar to filter" updating={updating} className="rounded-xl border">
              <div className="p-5">
                <div className="flex h-44 items-end gap-1.5 border-b border-slate-200" role="group" aria-label="Students per result">
                  {(data?.spread ?? BANDS.map((b) => ({ band: b, students: 0 }))).map((s) => {
                    const selected = band === s.band;
                    const dim = band !== "" && !selected;
                    const debt = s.band === "Skill Debt";
                    const none = s.band === "No FSA";
                    return (
                      <button
                        key={s.band}
                        type="button"
                        aria-pressed={selected}
                        aria-label={`${s.band}: ${fmtInt(s.students)} students${selected ? ", selected" : ""}`}
                        title={`${s.band}: ${fmtInt(s.students)} students`}
                        onClick={() => setBand(selected ? "" : s.band)}
                        className={cn("group flex h-full flex-1 flex-col items-center justify-end gap-1", FOCUS_RING)}
                      >
                        <span className={cn("text-[11px] tabular-nums", selected ? "font-semibold text-brand-900" : "text-slate-500")}>{s.students ? fmtInt(s.students) : ""}</span>
                        <span
                          className={cn(
                            "w-full rounded-t transition-colors duration-150",
                            debt ? (dim ? "bg-rose-200" : "bg-rose-500 group-hover:bg-rose-600") : none ? (dim ? "bg-slate-200" : "bg-slate-400 group-hover:bg-slate-500") : selected ? "bg-brand-900" : dim ? "bg-brand-200 group-hover:bg-brand-400" : "bg-brand-600 group-hover:bg-brand-800",
                          )}
                          style={{ height: `${(s.students / spreadMax) * 100}%`, minHeight: s.students ? 2 : 0 }}
                        />
                      </button>
                    );
                  })}
                </div>
                <div className="mt-1.5 flex gap-1.5" aria-hidden="true">
                  {BANDS.map((b) => (
                    <span key={b} className="flex-1 text-center text-[11px] leading-tight text-slate-500">{b}</span>
                  ))}
                </div>
                <p className="mt-1 text-center text-[11px] text-slate-500">SPI out of 10</p>
              </div>
            </Section>
          </div>

          <Section
            title={data?.groupBy === "section" ? "Section-wise" : "College-wise"}
            subtitle={data?.groupBy === "college" ? "click a college to see its sections" : undefined}
            updating={updating}
            className="rounded-xl border"
          >
            <div className="max-h-[440px] overflow-auto">
              <table className="w-full min-w-[46rem] text-left">
                <Head
                  sticky
                  columns={[
                    { key: "name", label: data?.groupBy === "section" ? "Section" : "College" },
                    { key: "students", label: "Students", align: "right" },
                    { key: "withSpi", label: "SPI", align: "right" },
                    { key: "skillDebt", label: "Skill Debt", align: "right" },
                    { key: "avgSpi", label: "Avg SPI", align: "right" },
                    { key: "sawNotice", label: "Saw Notice", align: "right" },
                    { key: "opened", label: "Opened", align: "right" },
                  ]}
                  sort={{ key: sort.key, dir: sort.desc ? "desc" : "asc" }}
                  onSort={(key) => toggleSort(key as SortKey)}
                />
                <Body loading={!data} empty="No Final SPI published yet" colSpan={7} rowsCount={groups.length}>
                  {groups.map((g) => (
                    <tr key={g.name} className="hover:bg-slate-50">
                      <td className={cn(cell, "max-w-[240px]")}>
                        {data?.groupBy === "college" ? (
                          <button type="button" onClick={() => (setColleges([g.name]), setSections([]))} className={cn("block min-w-0 max-w-full truncate text-left font-medium text-brand-700 hover:underline", FOCUS_RING)} title={g.name}>
                            {g.name}
                          </button>
                        ) : (
                          <span className="block min-w-0 truncate font-medium text-slate-800" title={g.name}>{g.name}</span>
                        )}
                        {g.places && g.places.length > 0 && (
                          <span className="mt-0.5 block min-w-0 truncate text-xs font-normal text-slate-500" title={g.places.join("\n")}>
                            {g.places.length <= 2 ? g.places.join(", ") : `${g.places[0]} +${g.places.length - 1} more`}
                          </span>
                        )}
                      </td>
                      <td className={num}>{fmtInt(g.students)}</td>
                      <td className={num}>{fmtInt(g.withSpi)}</td>
                      <td className={num}>{fmtInt(g.skillDebt)}</td>
                      <td className={cn(num, "font-semibold text-slate-900")}>{fmtSpi(g.avgSpi)}</td>
                      <td className={num} title={`${fmtInt(g.sawNotice)} of ${fmtInt(g.students)} saw the notice`}>{fmtPct(g.sawNotice, g.students)}</td>
                      <td className={num} title={`${fmtInt(g.opened)} of ${fmtInt(g.students)} opened the score card`}>
                        <Pill metric="completion" value={g.students ? Math.round(pct(g.opened, g.students) * 10) / 10 : null} />
                      </td>
                    </tr>
                  ))}
                </Body>
              </table>
            </div>
          </Section>

          <Section title="Students" subtitle={data ? `${fmtInt(data.students.total)} students` : undefined} updating={updating} className="rounded-xl border">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[58rem] text-left">
                <Head
                  columns={[
                    { key: "student", label: "Student" },
                    { key: "college", label: "College" },
                    { key: "semester", label: "Semester" },
                    { key: "section", label: "Section" },
                    { key: "result", label: "Result" },
                    { key: "status", label: "Status" },
                    { key: "seen", label: "First Seen" },
                    { key: "opened", label: "Opened" },
                    { key: "report", label: "Report", sortable: false },
                  ]}
                />
                {!noMatch && (
                  <Body loading={!data} empty="" colSpan={9} rowsCount={data?.students.rows.length ?? 0}>
                    {data?.students.rows.map((r) => (
                      <tr key={`${r.studentId}|${r.semester}`} className="hover:bg-slate-50">
                        <td className={cell}>
                          <span className="block font-medium text-slate-900">{r.name ?? "–"}</span>
                          <span className="block font-mono text-[11px] text-slate-500">{r.studentId}</span>
                        </td>
                        <td className={cell}>
                          <span className="block">{r.college}</span>
                          <span className="block text-[11px] text-slate-500">{r.batch}</span>
                        </td>
                        <td className={cell}>{r.semester}</td>
                        <td className={cell}>{r.section ?? "–"}</td>
                        <td className={cell}>
                          <span className={cn("whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1", RESULT[r.result].className)}>{resultText(r)}</span>
                        </td>
                        <td className={cell}>
                          <span className={cn("whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold ring-1", FINAL_STATUS[r.status].className)}>{FINAL_STATUS[r.status].label}</span>
                        </td>
                        <td className={cell}>{fmtDate(r.firstSeenAt)}</td>
                        <td className={cell}>{fmtDate(r.openedAt)}</td>
                        <td className={cell}>
                          {/* Opens in a new tab with this staff login, so it is not counted and shows no popup. */}
                          <a
                            href={reportPath(r)}
                            target="_blank"
                            rel="noreferrer"
                            aria-label={`View report of ${r.name ?? r.studentId}, ${r.semester} (opens in a new tab)`}
                            className={cn("inline-flex items-center gap-1 whitespace-nowrap text-xs font-semibold text-brand-800 hover:underline", FOCUS_RING)}
                          >
                            View Report <ExternalLink className="h-3 w-3" aria-hidden="true" />
                          </a>
                        </td>
                      </tr>
                    ))}
                  </Body>
                )}
                <tbody>
                  {noMatch && (
                    <tr>
                      <td colSpan={9} className="px-4 py-12">
                        <div className="flex flex-col items-center gap-2 text-center">
                          <SearchX className="h-6 w-6 text-slate-400" aria-hidden="true" />
                          <p className="text-sm font-medium text-slate-800">{emptyMessage}</p>
                          {anyFilter && (
                            <Button type="button" variant="outline" size="sm" onClick={clearAll}>
                              Clear filters
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
            {data && !noMatch && <Pager page={data.students} unit="students" pageSize={pageSize} onPage={(p) => setPageState({ key: viewKey, page: p })} onPageSize={setPageSize} />}
          </Section>
        </>
      )}
    </div>
  );
}
