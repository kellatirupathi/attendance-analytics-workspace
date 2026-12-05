import { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowLeft, Check, ChevronRight, Circle, Download, Eye, GitCompare, Search, Send } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import {
  METHOD_DETAIL,
  METHOD_LABEL,
  useCompareFinalSpi,
  useFinalSpiScopes,
  useFinalSpiVersion,
  usePreviewFinalSpi,
  usePublishFinalSpi,
  useSetFinalSpiMethod,
  type FinalCourseCoverage,
  type FinalSpiPreview,
  type FinalSpiScope,
  type FinalSpiStats,
  type FinalSpiStudentRow,
  type SpiMethod,
} from "@/hooks/useFinalSpi";
import {
  batchStatus,
  coverageGap,
  csvName,
  filterScopes,
  filterStudents,
  fmtDay,
  methodOptions,
  pct,
  publishBlockedReason,
  scopeKey,
  sortStudents,
  studentSections,
  statusSummary,
  STATUS_LABEL,
  type BatchStatus,
  type StatusFilter,
  type StudentFilter,
} from "@/lib/finalSpiView";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

const field = "h-10 rounded-lg border border-slate-300 bg-white px-3 text-sm text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-600";
const th = "whitespace-nowrap px-3 py-2.5 text-left text-[11px] font-semibold uppercase tracking-wider text-slate-600";
const td = "whitespace-nowrap px-3 py-2.5 text-sm text-slate-700";
const PAGE = 50;

const STATUS_TONE: Record<BatchStatus, string> = {
  running: "bg-slate-100 text-slate-700",
  method_needed: "bg-amber-100 text-amber-900",
  not_published: "bg-amber-50 text-amber-800",
  published: "bg-emerald-100 text-emerald-800",
  republish_needed: "bg-orange-100 text-orange-900",
};

function StatusChip({ status }: { status: BatchStatus }) {
  return <span className={cn("inline-flex whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-semibold", STATUS_TONE[status])}>{STATUS_LABEL[status]}</span>;
}

function downloadCsv(csv: string, name: string) {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** The SPI method of one batch, read only (Admin): its name, or "Not set". */
function MethodText({ scope }: { scope: FinalSpiScope }) {
  const m = scope.methodSet ? scope.method : null;
  return (
    <span className={cn("inline-flex h-9 items-center rounded-lg border px-3 text-sm", m ? "border-slate-200 bg-slate-50 text-slate-800" : "border-amber-300 bg-amber-50 text-amber-900")}>
      {m ? METHOD_LABEL[m] : "Not set"}
    </span>
  );
}

/** The SPI method of one batch: a select for the Super Admin (saved on change), plain text for an Admin. */
function MethodSelect({ scope, label, canPublish = true }: { scope: FinalSpiScope; label: string; canPublish?: boolean }) {
  if (!canPublish) return <MethodText scope={scope} />;
  return <MethodPicker scope={scope} label={label} />;
}

function MethodPicker({ scope, label }: { scope: FinalSpiScope; label: string }) {
  const setMethod = useSetFinalSpiMethod();
  const { toast } = useToast();
  const value = scope.methodSet ? (scope.method ?? "") : "";
  const onChange = async (next: string) => {
    const method = next === "" ? null : (next as SpiMethod);
    try {
      await setMethod.mutateAsync({ scope, method });
      const published = scope.runs[0];
      toast({
        title: method ? `Method set: ${METHOD_LABEL[method]}` : "Method cleared",
        description: published && method && method !== published.method ? "Students still see the published version until you re-publish." : undefined,
      });
    } catch (e) {
      toast({ title: "Method not saved", description: (e as Error).message, variant: "destructive" });
    }
  };
  return (
    <select
      aria-label={label}
      value={value}
      disabled={setMethod.isPending}
      onChange={(e) => void onChange(e.target.value)}
      className={cn(field, "h-9 min-w-[150px]", !scope.methodSet && "border-amber-400 bg-amber-50")}
    >
      {methodOptions.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

/* ------------------------------------------------------------------ */
/*  Batch list                                                         */
/* ------------------------------------------------------------------ */

/** Held / Not Held / Not Mapped course lists of one batch. */
function CoverageLists({ c, cols = 1 }: { c: FinalCourseCoverage; cols?: 1 | 2 | 3 }) {
  const group = (title: string, items: string[], tone: string, icon: "held" | "not") =>
    items.length > 0 && (
      <div className="flex min-w-0 flex-col gap-1.5">
        <p className={cn("text-[11px] font-semibold uppercase tracking-wider", tone)}>
          {title} ({items.length})
        </p>
        <ul className="flex flex-col gap-1">
          {items.map((name) => (
            <li key={name} className="flex items-start gap-2 text-sm text-slate-800">
              {icon === "held" ? (
                <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-hidden />
              ) : (
                <Circle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden />
              )}
              <span className="min-w-0 break-words">{name}</span>
            </li>
          ))}
        </ul>
      </div>
    );
  return (
    <div className={cn("grid gap-3", cols === 2 && "sm:grid-cols-2", cols === 3 && "sm:grid-cols-3")}>
      {group("Held", c.held, "text-emerald-700", "held")}
      {group("Not Held", c.notHeld, "text-amber-700", "not")}
      {group("FSA Not Mapped", c.notMapped, "text-slate-600", "not")}
    </div>
  );
}

/** Batches table cell: "3 of 6 Courses", one bar per course, and the course names on click. */
function CoverageCell({ scope }: { scope: FinalSpiScope }) {
  const c = scope.coverage;
  if (!c || c.courses.length === 0) return <span className="text-sm text-slate-500">–</span>;
  const missing = c.notHeld.length;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="fsa-coverage"
          className="-mx-2 -my-1 flex min-h-[44px] flex-col justify-center gap-1.5 rounded-lg px-2 py-1 text-left hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-600 data-[state=open]:bg-indigo-50"
          aria-label={`Final Skill Assessment held for ${c.held.length} of ${c.courses.length} courses in ${scope.college} ${scope.batch}. Show course names`}
        >
          <span className="flex items-center gap-2 whitespace-nowrap">
            <span className={cn("text-sm font-bold tabular-nums", missing ? "text-amber-700" : "text-emerald-700")}>
              {c.held.length} of {c.courses.length}
            </span>
            {missing > 0 && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">{missing} Not Held</span>}
          </span>
          <span className="flex gap-[3px]" aria-hidden>
            {c.courses.map((name) => (
              <span
                key={name}
                className={cn("h-1.5 w-4 rounded-sm", c.held.includes(name) ? "bg-emerald-600" : "bg-slate-200 outline-dashed outline-1 -outline-offset-1 outline-amber-600")}
              />
            ))}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 max-w-[calc(100vw-32px)] bg-white p-4">
        <p className="mb-3 flex items-baseline justify-between gap-2 text-sm font-semibold text-slate-900">
          <span className="min-w-0 truncate">{scope.college} · {scope.semester}</span>
          <span className="shrink-0 text-xs font-normal text-slate-600">{c.held.length} of {c.courses.length}</span>
        </p>
        <CoverageLists c={c} />
      </PopoverContent>
    </Popover>
  );
}

function BatchList({ rows, onOpen, canPublish }: { rows: FinalSpiScope[]; onOpen: (s: FinalSpiScope) => void; canPublish: boolean }) {
  const [q, setQ] = useState("");
  const [college, setCollege] = useState("");
  const [status, setStatus] = useState<StatusFilter>("all");
  const colleges = useMemo(() => [...new Set(rows.map((r) => r.college))].sort(), [rows]);
  const shown = filterScopes(rows, { q, college, status });
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-xs font-medium text-slate-600">
          Search
          <span className="relative">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden />
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="College or batch" className={cn(field, "w-64 pl-9")} />
          </span>
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-slate-600">
          College
          <select value={college} onChange={(e) => setCollege(e.target.value)} className={cn(field, "w-56")}>
            <option value="">All colleges</option>
            {colleges.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-xs font-medium text-slate-600">
          Status
          <select value={status} onChange={(e) => setStatus(e.target.value as StatusFilter)} className={cn(field, "w-48")}>
            <option value="all">All</option>
            <option value="action">Needs action</option>
            <option value="method_needed">Method needed</option>
            <option value="not_published">Not published</option>
            <option value="republish_needed">Method changed</option>
            <option value="published">Published</option>
            <option value="running">Semester running</option>
          </select>
        </label>
      </div>

      <section aria-label="Batches with Final Skill Assessment data" className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-slate-200 px-4 py-3">
          <h2 className="text-sm font-semibold text-slate-900">Batches</h2>
          <p className="text-xs text-slate-600" aria-live="polite">{statusSummary(shown)}</p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1000px] border-collapse">
            <thead className="bg-slate-50">
              <tr>
                <th className={th}>College · Batch</th>
                <th className={th}>Semester</th>
                <th className={th}>Ends</th>
                <th className={cn(th, "whitespace-normal leading-tight")}>Final Skill<br />Assessment</th>
                <th className={th}>SPI method</th>
                <th className={cn(th, "text-right")}>Students</th>
                <th className={cn(th, "text-right")}>Got SPI</th>
                <th className={th}>Status</th>
              </tr>
            </thead>
            <tbody>
              {shown.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center text-sm text-slate-500">
                    {rows.length === 0 ? "No Final Skill Assessment data yet." : "No batch matches these filters."}
                  </td>
                </tr>
              )}
              {shown.map((s) => {
                const st = batchStatus(s);
                const v = s.runs[0];
                return (
                  <tr key={scopeKey(s)} className="border-t border-slate-100">
                    <td className="max-w-[250px] px-3 py-1.5 text-sm">
                      <button
                        type="button"
                        onClick={() => onOpen(s)}
                        aria-label={`Open ${s.college} ${s.batch} ${s.semester}`}
                        className="group -mx-2 flex min-h-[44px] w-[calc(100%+16px)] flex-col justify-center rounded-lg px-2 text-left hover:bg-slate-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-600"
                      >
                        <span className="flex w-full items-center gap-1">
                          <span className="block min-w-0 truncate font-medium text-violet-700 group-hover:underline" title={s.college}>{s.college}</span>
                          <ChevronRight className="h-4 w-4 shrink-0 text-slate-400" aria-hidden />
                        </span>
                        <span className="block w-full truncate text-xs text-slate-600" title={s.batch}>{s.batch}</span>
                      </button>
                    </td>
                    <td className={td}>{s.semester}</td>
                    <td className={td}>{fmtDay(s.semesterEnd)}</td>
                    <td className="px-3 py-2"><CoverageCell scope={s} /></td>
                    <td className="px-3 py-2"><MethodSelect scope={s} label={`SPI method for ${s.college} ${s.batch} ${s.semester}`} canPublish={canPublish} /></td>
                    <td className={cn(td, "text-right tabular-nums")}>{v ? v.students.toLocaleString("en-IN") : s.fsaStudents.toLocaleString("en-IN")}</td>
                    <td className={cn(td, "text-right tabular-nums")}>{v ? v.withSpi.toLocaleString("en-IN") : "–"}</td>
                    <td className="px-3 py-2"><StatusChip status={st} /></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Batch detail                                                       */
/* ------------------------------------------------------------------ */

function Card({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
      <span className="text-xs font-medium text-slate-600">{label}</span>
      <span className={cn("text-2xl font-bold tabular-nums tracking-tight text-slate-900", tone)}>{value}</span>
      {sub && <span className="text-xs text-slate-600">{sub}</span>}
    </div>
  );
}

const n = (v: number) => v.toLocaleString("en-IN");

function StatsView({ stats }: { stats: FinalSpiStats }) {
  return (
    <>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-3">
        <Card label="Students" value={n(stats.students)} />
        <Card label="Got SPI" value={n(stats.withSpi)} tone="text-emerald-700" />
        <Card label="Skill Debt" value={n(stats.onHold)} tone="text-orange-700" />
        <Card label="No FSA data" value={n(stats.noFsa)} />
        <Card label="Students with SPI ≥ 7" value={pct(stats.spiAtLeast7Pct)} sub={`${n(stats.spiAtLeast7)} of ${n(stats.cohort)} with FSA data`} />
        <Card label="Assessment pass rate" value={pct(stats.passRatePct)} sub={`${n(stats.fsaPassed)} of ${n(stats.fsaWritten)} FSAs written`} />
      </div>
      {stats.courses.length > 0 && (
        <section aria-label="Pass rate by course" className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
          <h3 className="mb-3 text-sm font-semibold text-slate-900">Pass rate by course (FSA 50% or more)</h3>
          <ul className="grid gap-2.5">
            {stats.courses.map((c) => {
              const v = c.passRatePct ?? 0;
              return (
                <li key={c.name} className="grid grid-cols-[minmax(140px,280px)_1fr_auto] items-center gap-3 text-sm">
                  <span className="truncate text-slate-800" title={c.name}>{c.name}</span>
                  <span className="h-2.5 overflow-hidden rounded-full bg-slate-100" aria-hidden>
                    <span className={cn("block h-full rounded-full", v < 50 ? "bg-orange-600" : "bg-blue-600")} style={{ width: `${Math.min(100, v)}%` }} />
                  </span>
                  <span className="w-28 text-right tabular-nums text-slate-700">
                    <b className="text-slate-900">{pct(c.passRatePct)}</b> · {n(c.passed)}/{n(c.written)}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </>
  );
}

const STUDENT_STATUS: Record<FinalSpiStudentRow["status"], { label: string; tone: string; dot: string }> = {
  spi: { label: "Got SPI", tone: "border-emerald-200 bg-emerald-50 text-emerald-800", dot: "bg-emerald-500" },
  on_hold: { label: "Skill Debt", tone: "border-orange-200 bg-orange-50 text-orange-900", dot: "bg-orange-500" },
  no_fsa: { label: "No FSA", tone: "border-slate-200 bg-slate-50 text-slate-700", dot: "bg-slate-400" },
};

/** One Skill Debt course: its name and level (F = below 50%, Ab = absent). */
function DebtChip({ name, level }: { name: string; level: "F" | "Ab" }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-orange-200 bg-white py-0.5 pl-2 pr-1 text-xs text-slate-800">
      {name}
      <span
        className={cn("rounded px-1.5 py-px text-[11px] font-bold", level === "Ab" ? "bg-slate-200 text-slate-800" : "bg-red-100 text-red-800")}
        title={level === "Ab" ? "Absent" : "Below 50%"}
      >
        {level}
      </span>
    </span>
  );
}

function StudentsTable({ rows }: { rows: FinalSpiStudentRow[] }) {
  const [status, setStatus] = useState<StudentFilter>("all");
  const [q, setQ] = useState("");
  const [section, setSection] = useState("all");
  const [page, setPage] = useState(1);
  const sorted = useMemo(() => sortStudents(rows), [rows]);
  const sections = useMemo(() => studentSections(rows), [rows]);
  const shown = filterStudents(sorted, status, q, section);
  const pages = Math.max(1, Math.ceil(shown.length / PAGE));
  const current = Math.min(page, pages);
  const first = (current - 1) * PAGE;
  useEffect(() => setPage(1), [status, q, section]);
  return (
    <section aria-label="Students" className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
      <div className="flex flex-wrap items-end justify-between gap-3 border-b border-slate-200 px-4 py-3">
        <h3 className="pb-2 text-sm font-semibold text-slate-900">Students</h3>
        <div className="flex w-full flex-wrap items-end gap-3 sm:w-auto">
          <div className="flex w-full flex-col gap-1 sm:w-64">
            <Label htmlFor="final-students-q" className="text-xs font-medium text-slate-600">
              Student
            </Label>
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden />
              <input id="final-students-q" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name or ID" className={cn(field, "h-9 w-full pl-8")} />
            </div>
          </div>
          {sections.length > 1 && (
            <div className="flex w-full flex-col gap-1 sm:w-44">
              <Label htmlFor="final-students-section" className="text-xs font-medium text-slate-600">
                Section
              </Label>
              <Select value={section} onValueChange={setSection}>
                <SelectTrigger id="final-students-section" className="h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Sections</SelectItem>
                  {sections.map((x) => (
                    <SelectItem key={x} value={x}>
                      {x}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="flex w-full flex-col gap-1 sm:w-40">
            <Label htmlFor="final-students-status" className="text-xs font-medium text-slate-600">
              Status
            </Label>
            <Select value={status} onValueChange={(v) => setStatus(v as StudentFilter)}>
              <SelectTrigger id="final-students-status" className="h-9">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All</SelectItem>
                <SelectItem value="spi">Got SPI</SelectItem>
                <SelectItem value="on_hold">Skill Debt</SelectItem>
                <SelectItem value="no_fsa">No FSA</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[1080px] table-fixed border-collapse">
          <colgroup>
            <col className="w-12" />
            <col className="w-52" />
            <col className="w-28" />
            <col className="w-64" />
            <col className="w-32" />
            <col className="w-16" />
            <col />
          </colgroup>
          <thead className="bg-slate-50">
            <tr className="border-b border-slate-200">
              <th className={cn(th, "text-right")}>#</th>
              <th className={th}>Name</th>
              <th className={th}>Section</th>
              <th className={th}>Student ID</th>
              <th className={th}>Status</th>
              <th className={cn(th, "text-right")}>SPI</th>
              <th className={th}>Skill Debt Courses</th>
            </tr>
          </thead>
          <tbody>
            {shown.length === 0 && (
              <tr>
                <td colSpan={7} className="px-4 py-8 text-center text-sm text-slate-500">
                  No student matches.
                </td>
              </tr>
            )}
            {shown.slice(first, first + PAGE).map((r, i) => {
              const st = STUDENT_STATUS[r.status];
              return (
                <tr key={r.studentId} className="border-t border-slate-100 even:bg-slate-50/50 hover:bg-violet-50/40">
                  <td className={cn(td, "text-right tabular-nums text-slate-500")}>{first + i + 1}</td>
                  <td className={cn(td, "truncate font-medium text-slate-900")} title={r.name ?? undefined}>
                    {r.name ?? <span className="font-normal text-slate-400">–</span>}
                  </td>
                  <td className={cn(td, "truncate")} title={r.section ?? undefined}>
                    {r.section ?? <span className="text-slate-400">–</span>}
                  </td>
                  <td className={cn(td, "truncate font-mono text-[12px] text-slate-600")} title={r.studentId}>
                    {r.studentId}
                  </td>
                  <td className="px-3 py-2.5">
                    <span className={cn("inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-0.5 text-xs font-semibold", st.tone)}>
                      <span className={cn("h-1.5 w-1.5 rounded-full", st.dot)} aria-hidden />
                      {st.label}
                    </span>
                  </td>
                  <td className={cn(td, "text-right font-semibold tabular-nums text-slate-900")}>
                    {r.status === "spi" && r.spi != null ? r.spi.toFixed(2) : <span className="text-slate-400">–</span>}
                  </td>
                  <td className="px-3 py-2">
                    {r.skillDebt.length ? (
                      <div className="flex flex-wrap gap-1.5">
                        {r.skillDebt.map((d) => (
                          <DebtChip key={d.name} name={d.name} level={d.level} />
                        ))}
                      </div>
                    ) : (
                      <span className="text-sm text-slate-400">–</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 px-4 py-2.5 text-xs text-slate-600">
        <span className="tabular-nums">
          {shown.length ? `${n(first + 1)}–${n(Math.min(first + PAGE, shown.length))} of ${n(shown.length)}` : "0"} {shown.length === 1 ? "student" : "students"} · Skill Debt: the SPI is not shown to the student.
        </span>
        {pages > 1 && (
          <span className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={current <= 1} onClick={() => setPage(current - 1)}>
              Previous
            </Button>
            <span className="tabular-nums">
              Page {current} of {pages}
            </span>
            <Button variant="outline" size="sm" disabled={current >= pages} onClick={() => setPage(current + 1)}>
              Next
            </Button>
          </span>
        )}
      </div>
    </section>
  );
}

function ComparePanel({ scope, onClose }: { scope: FinalSpiScope; onClose: () => void }) {
  const compare = useCompareFinalSpi();
  const { mutate } = compare;
  const key = scopeKey(scope);
  // Once per batch opened (not on every list refetch, which gives a new scope object).
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => mutate(scope), [mutate, key]);
  const d = compare.data;
  const rows: [string, (s: FinalSpiStats) => string][] = [
    ["Got SPI", (s) => n(s.withSpi)],
    ["Skill Debt", (s) => n(s.onHold)],
    ["No FSA data", (s) => n(s.noFsa)],
    ["Students with SPI ≥ 7", (s) => `${pct(s.spiAtLeast7Pct)} (${n(s.spiAtLeast7)})`],
  ];
  return (
    <section aria-label="Compare SPI methods" className="overflow-hidden rounded-xl border border-indigo-200 bg-white shadow-sm">
      <div className="flex items-center justify-between gap-3 border-b border-slate-200 px-4 py-3">
        <h3 className="text-sm font-semibold text-slate-900">Compare methods · nothing is saved</h3>
        <Button variant="ghost" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
      {compare.isPending && (
        <div className="grid gap-2 p-4" aria-busy>
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-6 w-full" />
          <Skeleton className="h-6 w-2/3" />
        </div>
      )}
      {compare.isError && <p className="px-4 py-6 text-sm text-red-700" role="alert">{compare.error.message}</p>}
      {d && (
        <div className="overflow-x-auto">
          <table className="w-full min-w-[520px] border-collapse">
            <thead className="bg-slate-50">
              <tr>
                <th className={th}><span className="sr-only">Measure</span></th>
                {(["fsa_only", "full"] as SpiMethod[]).map((m) => (
                  <th key={m} className={cn(th, "text-right normal-case tracking-normal")}>
                    <span className="block text-[13px] text-slate-900">{METHOD_LABEL[m]}</span>
                    <span className="block font-normal text-slate-600">{METHOD_DETAIL[m]}</span>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(([label, get]) => (
                <tr key={label} className="border-t border-slate-100">
                  <td className={td}>{label}</td>
                  <td className={cn(td, "text-right font-semibold tabular-nums text-slate-900")}>{get(d.fsa_only)}</td>
                  <td className={cn(td, "text-right font-semibold tabular-nums text-slate-900")}>{get(d.full)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="border-t border-slate-100 px-4 py-2.5 text-xs text-slate-600">The pass rate is the same for both: it counts FSA scores only ({pct(d.fsa_only.passRatePct)}).</p>
        </div>
      )}
    </section>
  );
}

function BatchDetail({ scope, onBack, canPublish }: { scope: FinalSpiScope; onBack: () => void; canPublish: boolean }) {
  const { toast } = useToast();
  const status = batchStatus(scope);
  const latest = scope.runs[0] ?? null;
  const version = useFinalSpiVersion(latest?.id ?? null);
  const preview = usePreviewFinalSpi();
  const publish = usePublishFinalSpi();
  const [previewData, setPreviewData] = useState<FinalSpiPreview | null>(null);
  const [compareOpen, setCompareOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [note, setNote] = useState("");
  const [partialOk, setPartialOk] = useState(false);
  const gap = coverageGap(scope);
  const blocked = publishBlockedReason(scope);
  const title = `${scope.college} · ${scope.batch} · ${scope.semester}`;

  // A preview belongs to the method it was made with: drop it when the method changes.
  useEffect(() => setPreviewData(null), [scope.method, scope.methodSet]);

  const runPreview = async () => {
    try {
      setPreviewData(await preview.mutateAsync({ scope, method: scope.methodSet && scope.method ? scope.method : "fsa_only" }));
    } catch (e) {
      toast({ title: "Preview failed", description: (e as Error).message, variant: "destructive" });
    }
  };
  const runPublish = async () => {
    try {
      const r = await publish.mutateAsync({ ...scope, note: note.trim() || undefined, allowPartial: gap != null && partialOk });
      toast({ title: `Published version #${r.runId}`, description: `${n(r.withSpi)} with SPI · ${n(r.onHold)} on hold · ${n(r.noFsa)} no FSA` });
      setConfirmOpen(false);
      setNote("");
      setPartialOk(false);
      setPreviewData(null);
    } catch (e) {
      toast({ title: "Not published", description: (e as Error).message, variant: "destructive" });
    }
  };

  const line =
    status === "running"
      ? `Semester ends ${fmtDay(scope.semesterEnd)}. Publish after it ends.`
      : latest
        ? `Students see version #${latest.id} · ${fmtDay(latest.createdAt)} · ${METHOD_LABEL[latest.method]}`
        : "Students don't see Final SPI yet";
  const shownStats = previewData?.stats ?? version.data?.stats ?? null;
  const shownRows = previewData?.rows ?? version.data?.rows ?? null;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="outline" size="sm" onClick={onBack}>
          <ArrowLeft className="mr-1.5 h-4 w-4" aria-hidden />
          All batches
        </Button>
        <h2 className="text-lg font-bold text-slate-900">{title}</h2>
      </div>

      <section aria-label="Publish Final SPI" className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-sm">
        <div className="flex flex-wrap items-center gap-2.5">
          <StatusChip status={status} />
          <span className="text-sm text-slate-700">{line}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <MethodSelect scope={scope} label="SPI method" canPublish={canPublish} />
          <Button variant="outline" size="sm" onClick={() => setCompareOpen((v) => !v)} aria-expanded={compareOpen}>
            <GitCompare className="mr-1.5 h-4 w-4" aria-hidden />
            Compare
          </Button>
          <Button variant="outline" size="sm" onClick={() => void runPreview()} disabled={preview.isPending}>
            <Eye className="mr-1.5 h-4 w-4" aria-hidden />
            {preview.isPending ? "Working…" : "Preview"}
          </Button>
          {latest ? (
            <Button variant="outline" size="sm" asChild>
              <a href={`/api/admin/final-spi/runs/${latest.id}/csv`}>
                <Download className="mr-1.5 h-4 w-4" aria-hidden />
                CSV
              </a>
            </Button>
          ) : (
            <Button variant="outline" size="sm" disabled={!previewData} onClick={() => previewData && downloadCsv(previewData.csv, csvName(scope, "preview"))} title={previewData ? undefined : "Preview first"}>
              <Download className="mr-1.5 h-4 w-4" aria-hidden />
              CSV
            </Button>
          )}
          {canPublish && (
            <span title={blocked ?? undefined}>
              <Button size="sm" variant={latest ? "outline" : "default"} disabled={blocked != null || publish.isPending} onClick={() => setConfirmOpen(true)}>
                <Send className="mr-1.5 h-4 w-4" aria-hidden />
                {latest ? "Re-publish" : "Publish"}
              </Button>
            </span>
          )}
        </div>
      </section>
      {canPublish && blocked && status !== "published" && <p className="-mt-2 text-xs text-slate-600">{blocked}.</p>}
      {!canPublish && (
        <p className="-mt-2 text-xs text-slate-600" role="note">
          View only: you can preview, compare and download. Only a Super Admin can set the SPI method and publish.
        </p>
      )}
      {status === "republish_needed" && scope.method && latest && (
        <p className="rounded-lg bg-orange-50 px-3 py-2 text-sm text-orange-900" role="status">
          Method is now {METHOD_LABEL[scope.method]}. Students still see version #{latest.id} ({METHOD_LABEL[latest.method]}) until {canPublish ? "you re-publish" : "a Super Admin re-publishes"}.
        </p>
      )}

      {gap && (
        <section aria-label="Final Skill Assessment coverage" className="flex gap-3 rounded-xl border border-amber-300 bg-amber-50 px-4 py-4">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" aria-hidden />
          <div className="flex min-w-0 flex-1 flex-col gap-3">
            <div>
              <p className="text-sm font-bold text-amber-950">
                Final Skill Assessment Held For {gap.held.length} Of {gap.courses.length} Courses
              </p>
              <p className="text-sm text-amber-900">SPI Counts Only {gap.held.length} {gap.held.length === 1 ? "Course" : "Courses"} If Published Now.</p>
            </div>
            <div className="rounded-lg border border-amber-200 bg-white p-3">
              <CoverageLists c={gap} cols={gap.notMapped.length ? 3 : 2} />
            </div>
          </div>
        </section>
      )}

      {compareOpen && <ComparePanel scope={scope} onClose={() => setCompareOpen(false)} />}

      {previewData && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-sm text-indigo-950" role="status">
          <span>
            Preview · {METHOD_LABEL[previewData.method]} · not saved, students see nothing.
          </span>
          <Button variant="ghost" size="sm" onClick={() => setPreviewData(null)}>
            {latest ? "Back to published version" : "Close preview"}
          </Button>
        </div>
      )}
      {previewData && previewData.unmatchedFinalCourses.length > 0 && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">
          FSA courses not mapped to a report course: {previewData.unmatchedFinalCourses.join(", ")}. Map them on Assessment Mapping before publishing.
        </p>
      )}
      {previewData && previewData.finalWithoutReport > 0 && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">{n(previewData.finalWithoutReport)} students wrote an FSA but have no saved report for this semester; they are not in the numbers.</p>
      )}

      {shownStats && shownRows ? (
        <>
          <StatsView stats={shownStats} />
          <StudentsTable key={previewData ? "preview" : `v${latest?.id}`} rows={shownRows} />
        </>
      ) : latest && version.isLoading ? (
        <div className="grid gap-3" aria-busy>
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      ) : latest && version.isError ? (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">{version.error.message}</p>
      ) : (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white px-4 py-10 text-center text-sm text-slate-600">
          Not published yet. Use <b>Preview</b> to see the numbers{canPublish ? " before publishing" : ""}.
        </div>
      )}

      <Dialog open={canPublish && confirmOpen} onOpenChange={(o) => !publish.isPending && setConfirmOpen(o)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{latest ? "Re-publish Final SPI?" : "Publish Final SPI?"}</DialogTitle>
            <DialogDescription>{title}</DialogDescription>
          </DialogHeader>
          <ul className="list-disc space-y-1 pl-5 text-sm text-slate-700">
            <li>Method: {scope.method ? `${METHOD_LABEL[scope.method]} (${METHOD_DETAIL[scope.method]})` : "—"}.</li>
            <li>{latest ? "This replaces what students see. The earlier version is kept." : "Students see it on their report straight away."}</li>
            <li>F or Ab in any course puts the SPI on hold (Skill Debt).</li>
          </ul>
          {gap && (
            <div className="flex flex-col gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3">
              <p className="text-sm font-semibold text-amber-950">
                FSA held for {gap.held.length} of {gap.courses.length} courses. Not held: {gap.notHeld.join(", ")}.
              </p>
              <label htmlFor="final-spi-partial" className="flex items-start gap-2 text-sm text-amber-950">
                <Checkbox id="final-spi-partial" checked={partialOk} onCheckedChange={(v) => setPartialOk(v === true)} className="mt-0.5" />
                <span>Publish with {gap.held.length} {gap.held.length === 1 ? "course" : "courses"} only. Not held courses are left out of SPI.</span>
              </label>
            </div>
          )}
          <div className="grid gap-1.5">
            <Label htmlFor="final-spi-note">Note (optional)</Label>
            <Textarea id="final-spi-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={2} placeholder="e.g. Approved by Academics on 30 Nov" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)} disabled={publish.isPending}>
              Cancel
            </Button>
            <Button onClick={() => void runPublish()} disabled={publish.isPending || (gap != null && !partialOk)}>
              {publish.isPending ? "Publishing…" : latest ? "Re-publish" : "Publish"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Tab                                                                */
/* ------------------------------------------------------------------ */

/**
 * SPI Record Dashboard → Final SPI: every batch with FSA data, its method, and publishing. Super Admin: everything.
 * Admin (canPublish false): view, Preview, Compare and CSV for their colleges; no method change, no Publish (the
 * server refuses those too).
 */
export function FinalSpiTab({ canPublish = false }: { canPublish?: boolean }) {
  const { data, isLoading, isError, error } = useFinalSpiScopes();
  const [openKey, setOpenKey] = useState<string | null>(null);
  const rows = data?.rows ?? [];
  const open = openKey ? rows.find((r) => scopeKey(r) === openKey) ?? null : null;

  if (isLoading)
    return (
      <div className="grid gap-3 pt-4" aria-busy>
        <Skeleton className="h-10 w-full max-w-xl" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  if (isError)
    return (
      <p className="mt-4 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
        {(error as Error)?.message ?? "Failed to load"}
      </p>
    );
  return (
    <div className="pt-4">
      {open ? (
        <BatchDetail
          scope={open}
          canPublish={canPublish}
          onBack={() => {
            setOpenKey(null);
            window.scrollTo({ top: 0 });
          }}
        />
      ) : (
        <BatchList
          rows={rows}
          canPublish={canPublish}
          onOpen={(s) => {
            setOpenKey(scopeKey(s));
            window.scrollTo({ top: 0 });
          }}
        />
      )}
    </div>
  );
}
