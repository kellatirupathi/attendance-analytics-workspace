import React, { useEffect, useState } from "react";
import { format } from "date-fns";
import { Link2, Search, X } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import {
  useSaCourseMap,
  useSaCourseMapSummary,
  useSaveSaCourseMapping,
  type AssessmentKind,
  type MapStatusFilter,
  type SemesterPeriod,
  type SaCourseMapRow,
} from "@/hooks/useSaCourseMap";
import { PageHeader } from "@/components/PageHeader";
import { TablePagination, TableShell } from "@/components/DataTable";
import { SearchableSelect, campusSelectOptions } from "@/components/SearchableSelect";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

const NOT_MAPPED = "__not_mapped__";
const ALL = "all";
const COLUMNS = 11;

const rowKey = (r: Pick<SaCourseMapRow, "college" | "batch" | "saCourse">) => `${r.college}\t${r.batch}\t${r.saCourse}`;
const isToConfirm = (r: SaCourseMapRow) => r.status.trim().toLowerCase() === "to confirm";

const HEAD = "h-11 px-3 text-[11px] font-semibold uppercase tracking-wider text-gray-600";

/*
 * On wide screens (lg+) the first four columns (College, Batch, Semester, Course Code) stay in place while the rest of
 * the table scrolls sideways, so the row being mapped stays readable. Fixed widths give each column its left offset;
 * sticky cells need an opaque background. On phones nothing is pinned (it would cover the screen).
 */
const PIN = [
  "lg:sticky lg:left-0 w-44 min-w-44 max-w-44",
  "lg:sticky lg:left-44 w-40 min-w-40 max-w-40",
  "lg:sticky lg:left-84 w-28 min-w-28 max-w-28",
  "lg:sticky lg:left-112 w-56 min-w-56 max-w-56 lg:border-r lg:border-gray-200 lg:shadow-[4px_0_6px_-4px_rgba(15,23,42,0.15)]",
];
const PIN_HEAD = "lg:z-20 bg-gray-50";

const PERIODS: [SemesterPeriod, string][] = [
  ["running", "Running"],
  ["ended", "Ended"],
  ["all", "All"],
];

const KIND_TABS: [AssessmentKind, string][] = [
  ["all", "All"],
  ["sa", "Skill Assessment"],
  ["fsa", "Final Skill Assessment"],
];
const STATUS_TABS: [MapStatusFilter, string][] = [
  ["to-confirm", "To Confirm"],
  ["mapped", "Mapped"],
  ["all", "All"],
];

/** Waits `ms` after the last change: the search box does not send a request per key press. */
function useDebounced<T>(value: T, ms = 300): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

/**
 * Administration → Assessment Mapping: links each Skill Assessment / Final Skill Assessment course code to a
 * report course. Filters, counts and paging come from the server (GET /api/admin/sa-course-map); this page only shows them.
 */
export default function AdminSaCourseMap() {
  const summary = useSaCourseMapSummary(true);
  const [kind, setKind] = useState<AssessmentKind>("all");
  const [chosenStatus, setStatus] = useState<MapStatusFilter | null>(null);
  const [college, setCollege] = useState("");
  const [batch, setBatch] = useState("");
  const [semester, setSemester] = useState("");
  const [period, setPeriod] = useState<SemesterPeriod>("running");
  const [search, setSearch] = useState("");
  const q = useDebounced(search);
  const [pageSize, setPageSize] = useState(50);

  // Open on "To Confirm" when something is waiting, else on every row.
  const status: MapStatusFilter | null =
    chosenStatus ?? (summary.data ? (summary.data.toConfirm > 0 ? "to-confirm" : "all") : summary.isError ? "all" : null);

  // Any filter change goes back to page 1.
  const viewKey = [kind, status, college, batch, semester, period, q, pageSize].join("|");
  const [pageState, setPageState] = useState({ key: viewKey, page: 1 });
  const page = pageState.key === viewKey ? pageState.page : 1;
  // Forget the old page once the filters change, so going back to earlier filters (Clear Filters) starts on page 1 too.
  useEffect(() => setPageState((s) => (s.key === viewKey ? s : { key: viewKey, page: 1 })), [viewKey]);

  const { data, isLoading, isFetching, isError, error } = useSaCourseMap(
    { kind, status: status ?? "all", college, batch, semester, period, q, page, pageSize },
    status !== null,
  );
  const rows = data?.rows ?? [];
  const options = data?.options ?? { colleges: [], batches: [], semesters: [] };
  const filtered = Boolean(college || batch || semester || q.trim() || kind !== "all" || period !== "running");

  const pickCollege = (v: string) => {
    setCollege(v === ALL ? "" : v);
    setBatch("");
    setSemester("");
  };
  const pickBatch = (v: string) => {
    setBatch(v === ALL ? "" : v);
    setSemester("");
  };
  const clearFilters = () => {
    setKind("all");
    pickCollege(ALL);
    setPeriod("running");
    setSearch("");
  };

  return (
    <div className="flex min-w-0 flex-col">
      <PageHeader
        badge="Administration"
        title="Assessment Mapping"
        subtitle="Link each Skill Assessment and Final Skill Assessment course to its course on the student report. Changes show on reports after the next report sync."
      />

      <div role="tablist" aria-label="Assessment type" className="flex gap-1 overflow-x-auto border-b border-slate-200 pt-2">
        {KIND_TABS.map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={kind === value}
            onClick={() => {
              setKind(value);
              // Final Skill Assessments are held at the end of a semester, which then counts as ended: show every
              // semester on that tab, and running semesters on the others.
              setPeriod(value === "fsa" ? "all" : "running");
            }}
            className={cn(
              "-mb-px min-h-11 whitespace-nowrap border-b-2 px-4 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500",
              kind === value ? "border-brand-600 text-brand-700" : "border-transparent text-slate-600 hover:text-slate-900",
            )}
          >
            {label}
            {data && <span className="ml-1.5 tabular-nums text-slate-500">({data.counts.kind[value].toLocaleString("en-IN")})</span>}
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-end gap-3 py-3">
        <FilterField label="College">
          <SearchableSelect
            value={college || ALL}
            onValueChange={pickCollege}
            options={campusSelectOptions(options.colleges, "All Colleges")}
            searchPlaceholder="Search college"
            className="w-full sm:w-64"
          />
        </FilterField>
        <FilterField label="Batch" htmlFor="sa-map-batch">
          <Select value={batch || ALL} onValueChange={pickBatch} disabled={!college}>
            <SelectTrigger id="sa-map-batch" className="h-9 w-full sm:w-44" title={college ? undefined : "Pick a college first"}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All Batches</SelectItem>
              {options.batches.map((b) => (
                <SelectItem key={b} value={b}>
                  {b}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FilterField>
        <FilterField label="Semester" htmlFor="sa-map-semester">
          <Select value={semester || ALL} onValueChange={(v) => setSemester(v === ALL ? "" : v)}>
            <SelectTrigger id="sa-map-semester" className="h-9 w-full sm:w-40">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={ALL}>All Semesters</SelectItem>
              {options.semesters.map((m) => (
                <SelectItem key={m} value={m}>
                  {m}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FilterField>
        <FilterField label="Semester Status" htmlFor="sa-map-period">
          <Select value={period} onValueChange={(v) => setPeriod(v as SemesterPeriod)}>
            <SelectTrigger
              id="sa-map-period"
              className="h-9 w-full sm:w-36"
              title="Running: the batch is in this semester now. Ended: the semester is over."
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {PERIODS.map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </FilterField>
        <FilterField label="Mapping Status">
          <div role="group" aria-label="Status" className="inline-flex rounded-md border border-slate-200 bg-white p-0.5">
            {STATUS_TABS.map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-pressed={status === value}
                onClick={() => setStatus(value)}
                className={cn(
                  "min-h-8 rounded px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500",
                  status === value ? "bg-brand-600 text-white" : "text-slate-700 hover:bg-slate-100",
                )}
              >
                {label}
                {data && (
                  <span className={cn("ml-1 tabular-nums", status === value ? "text-white/80" : "text-slate-500")}>
                    ({data.counts.status[value].toLocaleString("en-IN")})
                  </span>
                )}
              </button>
            ))}
          </div>
        </FilterField>
        <div className="relative w-full sm:ml-auto sm:w-64">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden />
          <Input
            aria-label="Search college or course"
            placeholder="Search college or course"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-8"
          />
        </div>
        {filtered && (
          <Button variant="ghost" size="sm" className="h-9 text-slate-600" onClick={clearFilters}>
            <X className="mr-1 h-4 w-4" aria-hidden />
            Clear Filters
          </Button>
        )}
      </div>

      {/* min-w-0: the wide table scrolls inside its box instead of widening the page on phones. */}
      <TableShell className={cn("min-w-0 transition-opacity", isFetching && !isLoading && "opacity-70")}>
        <div className="overflow-x-auto" aria-busy={isFetching}>
          <Table>
            <TableHeader>
              <TableRow className="border-b border-gray-200 bg-gray-50 hover:bg-gray-50">
                <TableHead className={cn(HEAD, PIN[0], PIN_HEAD)}>College</TableHead>
                <TableHead className={cn(HEAD, PIN[1], PIN_HEAD)}>Batch</TableHead>
                <TableHead className={cn(HEAD, PIN[2], PIN_HEAD)}>Semester</TableHead>
                <TableHead className={cn(HEAD, PIN[3], PIN_HEAD)}>Course Code (Data)</TableHead>
                <TableHead className={HEAD}>Assessment Type</TableHead>
                <TableHead className={cn(HEAD, "text-right")}>Students</TableHead>
                <TableHead className={cn(HEAD, "text-right")} title="Skill Assessments held for this course (practice ones not counted)">Skill Assessments Held</TableHead>
                <TableHead className={cn(HEAD, "text-right")} title="Final Skill Assessments held for this course">Final Skill Assessments Held</TableHead>
                <TableHead className={HEAD}>Last Held On</TableHead>
                <TableHead className={cn(HEAD, "min-w-[18rem]")}>Report Course</TableHead>
                <TableHead className={HEAD}>Status</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading || status === null ? (
                Array.from({ length: 5 }).map((_, i) => (
                  <TableRow key={i} className="border-b border-gray-200">
                    {Array.from({ length: COLUMNS }).map((__, j) => (
                      <TableCell key={j} className="py-3">
                        <Skeleton className="h-5 w-full max-w-[10rem]" />
                      </TableCell>
                    ))}
                  </TableRow>
                ))
              ) : isError ? (
                <TableRow>
                  <TableCell colSpan={COLUMNS} className="h-28 text-center text-sm text-red-700" role="alert">
                    {error instanceof Error ? error.message : "Could not load the mapping."}
                  </TableCell>
                </TableRow>
              ) : rows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={COLUMNS} className="h-32 text-center">
                    <div className="flex flex-col items-center gap-2 text-gray-500">
                      <Link2 className="h-8 w-8 text-gray-400" aria-hidden />
                      <p className="text-sm font-medium text-gray-700">
                        {status === "to-confirm" && !filtered ? "Nothing to confirm" : "No rows match"}
                      </p>
                      {status === "to-confirm" && !filtered && (
                        <p className="text-xs text-gray-500">New assessment courses appear here after a report sync.</p>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ) : (
                rows.map((r) => <MappingTableRow key={rowKey(r)} row={r} />)
              )}
            </TableBody>
          </Table>
        </div>
        {data && data.total > 0 && (
          <TablePagination
            page={data.page}
            totalPages={data.totalPages}
            totalItems={data.total}
            pageSize={pageSize}
            itemLabel={data.total === 1 ? "course" : "courses"}
            onPageChange={(p) => setPageState({ key: viewKey, page: p })}
            onPageSizeChange={setPageSize}
          />
        )}
      </TableShell>
    </div>
  );
}

function FilterField({ label, htmlFor, children }: { label: string; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div className="flex w-full flex-col gap-1 sm:w-auto">
      <Label htmlFor={htmlFor} className="text-xs font-medium text-slate-600">
        {label}
      </Label>
      {children}
    </div>
  );
}

/** SA / FSA chips: which assessments this course code had. */
function TypeChips({ row }: { row: SaCourseMapRow }) {
  const sa = row.mainSaCount > 0;
  const fsa = (row.finalCount ?? 0) > 0;
  if (!sa && !fsa) return <span className="whitespace-nowrap text-xs text-slate-500">{row.finalCount == null ? "Not counted yet" : "—"}</span>;
  return (
    <div className="flex flex-col items-start gap-1">
      {sa && (
        <span className="whitespace-nowrap rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-800">
          Skill Assessment
        </span>
      )}
      {fsa && (
        <span className="whitespace-nowrap rounded-full border border-violet-200 bg-violet-50 px-2 py-0.5 text-xs font-medium text-violet-800">
          Final Skill Assessment
        </span>
      )}
    </div>
  );
}

function MappingTableRow({ row }: { row: SaCourseMapRow }) {
  const { toast } = useToast();
  const save = useSaveSaCourseMapping();
  const saved = row.reportCourse ?? NOT_MAPPED;
  const [draft, setDraft] = useState(saved);
  useEffect(() => setDraft(saved), [saved]);
  // The saved course may be spelt differently from the reports (older rows): keep it selectable so nothing is lost.
  const options = row.reportCourse && !row.options.includes(row.reportCourse) ? [row.reportCourse, ...row.options] : row.options;
  const canEdit = row.editable && row.options.length > 0;
  const changed = draft !== saved;
  const pending = isToConfirm(row) && row.current;
  // Pinned cells cover the rows scrolling under them, so they carry the row's background themselves.
  const pin = cn("lg:z-10", pending ? "bg-amber-50" : "bg-white group-hover:bg-gray-50");

  const onSave = () => {
    save.mutate(
      { college: row.college, batch: row.batch, saCourse: row.saCourse, reportCourse: draft === NOT_MAPPED ? null : draft },
      {
        onSuccess: (r) =>
          toast({ title: r.reportCourse ? `Mapped to ${r.reportCourse}` : "Set back to To Confirm", description: `${row.college} · ${row.saCourse}` }),
        onError: (err) => toast({ variant: "destructive", title: "Not saved", description: err instanceof Error ? err.message : undefined }),
      },
    );
  };

  return (
    <TableRow className={cn("group border-b border-gray-200", pending ? "bg-amber-50" : "bg-white hover:bg-gray-50")}>
      <TableCell className={cn(pin, PIN[0], "py-3 font-medium text-gray-900")}>{row.college}</TableCell>
      <TableCell className={cn(pin, PIN[1], "text-sm text-gray-700")}>{row.batch}</TableCell>
      <TableCell className={cn(pin, PIN[2], "whitespace-nowrap text-sm text-gray-700")}>{row.semester}</TableCell>
      <TableCell className={cn(pin, PIN[3], "break-all font-mono text-xs text-gray-700")}>{row.saCourse}</TableCell>
      <TableCell>
        <TypeChips row={row} />
      </TableCell>
      <TableCell className="text-right text-sm tabular-nums text-gray-700">{row.students.toLocaleString("en-IN")}</TableCell>
      <TableCell className="text-right text-sm tabular-nums text-gray-700">{row.mainSaCount}</TableCell>
      <TableCell className="text-right text-sm tabular-nums text-gray-700">{row.finalCount ?? "—"}</TableCell>
      <TableCell className="whitespace-nowrap text-sm text-gray-600">
        {row.lastSaDate ? format(new Date(`${row.lastSaDate}T00:00:00`), "d MMM yyyy") : "—"}
      </TableCell>
      <TableCell>
        {canEdit ? (
          <div className="flex items-center gap-2">
            <Select value={draft} onValueChange={setDraft} disabled={save.isPending}>
              <SelectTrigger className="h-9 min-w-[14rem]" aria-label={`Report course for ${row.saCourse}, ${row.college}`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NOT_MAPPED}>Not Mapped</SelectItem>
                {options.map((o) => (
                  <SelectItem key={o} value={o}>
                    {o}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {changed && (
              <Button size="sm" className="h-9 bg-brand-600 text-white hover:bg-brand-700" onClick={onSave} disabled={save.isPending}>
                {save.isPending ? "Saving…" : "Save"}
              </Button>
            )}
          </div>
        ) : (
          <div className="text-sm">
            <span className="text-gray-900">{row.reportCourse ?? "—"}</span>
            <p className="text-xs text-gray-500">{row.editable ? "No saved report for this semester" : "Needs a course name in the data"}</p>
          </div>
        )}
      </TableCell>
      <TableCell>
        <StatusLabel status={row.status} />
      </TableCell>
    </TableRow>
  );
}

function StatusLabel({ status }: { status: string }) {
  const s = status.trim().toLowerCase();
  const tone =
    s === "mapped"
      ? "border-emerald-200 bg-emerald-50 text-emerald-800"
      : s === "to confirm"
        ? "border-amber-200 bg-amber-50 text-amber-900"
        : "border-slate-200 bg-slate-50 text-slate-700";
  const label = s === "to confirm" ? "To Confirm" : s === "mapped" ? "Mapped" : status;
  return <span className={cn("inline-flex whitespace-nowrap rounded-full border px-2 py-0.5 text-xs font-medium", tone)}>{label}</span>;
}
