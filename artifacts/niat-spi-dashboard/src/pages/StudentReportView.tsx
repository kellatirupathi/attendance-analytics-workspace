import { useEffect, useRef, useState, type ReactNode } from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import { RaiseQueryForm } from "@/components/RaiseQueryForm";
import { FEATURES } from "@/lib/featureFlags";
import { AttendanceInfo } from "@/components/AttendanceInfo";
import { ATTENDANCE_LABEL } from "@/lib/attendanceLabel";

/** Temporary note under the report header. Set to false to hide it; nothing else depends on it. */
const SHOW_DATA_FIX_NOTE = true;
const DATA_FIX_NOTE_TEXT =
  "If you see any difference in your Classroom Quiz, Module Quiz, Skill Assessment or Attendance numbers, it will be fixed soon.";

/* ------------------------------------------------------------------ */
/*  Data shape: GET /api/attendance/students/:id/scorecard            */
/*  (built in api-server/src/lib/spiScorecardRules.ts; this page only shows it) */
/* ------------------------------------------------------------------ */
export type CriterionState = "met" | "not_met" | "not_available";
type AttendanceTier = "eligible" | "recovery_eligible" | "at_risk" | "ineligible";
type SkillLevel = "A+" | "A" | "B" | "C" | "D" | "F";

interface QuizPart {
  avgPct: number;
  attempted: number;
  total: number;
}

interface FinalPart {
  state: "written" | "absent" | "awaited";
  scorePct: number | null;
}

interface ScorecardCourse {
  name: string;
  present: number;
  held: number;
  attendancePct: number | null;
  belowTarget: boolean;
  sessionsNeeded: number;
  tier: AttendanceTier | null;
  classroom: QuizPart | null;
  module: QuizPart | null;
  skillAssessment: QuizPart | null;
  /** Missing on reports saved before Final scores were loaded: same as not held yet. */
  finalAssessment?: FinalPart | null;
  courseScore: number | null;
  level: SkillLevel | null;
  points: number | null;
  weight: number | null;
  weightedPoints: number | null;
}

interface SkillDebtCourse {
  name: string;
  weight: number | null;
  courseScore: number;
  level: SkillLevel;
  lowParts: { kind: "classroom" | "module" | "skill"; avgPct: number }[];
}

type NextStep =
  | { kind: "attend_sessions"; course: string; sessions: number }
  | { kind: "pending_classroom"; count: number }
  | { kind: "pending_module"; count: number }
  | { kind: "attend_recovery" }
  | { kind: "final_assessment" }
  | { kind: "on_track" };

export interface StudentScorecard {
  studentId: string;
  studentName: string;
  spi: number | null;
  totalWeightedPoints: number;
  totalWeight: number;
  scoredCourses: number;
  attendance: {
    tier: AttendanceTier | null;
    /** All courses together (present ÷ held), the same figure as the Student Directory. */
    overallPct: number | null;
    present: number;
    held: number;
    lowestPct: number | null;
    lowestCourse: string | null;
    coursesBelow: number;
    coursesWithSessions: number;
    state: CriterionState;
  };
  eligibility: {
    attendance: CriterionState;
    classroom: { state: CriterionState; attempted: number; total: number };
    module: { state: CriterionState; attempted: number; total: number };
    skillAssessment: { state: CriterionState; attempted: number; total: number };
    finalAssessment: CriterionState;
  };
  skillDebt: SkillDebtCourse[];
  courses: ScorecardCourse[];
  nextSteps: NextStep[];
  /** Set only on a saved report of a semester that has ended (the live report has neither). */
  semester?: string;
  semesterStatus?: "ended";
  /** The semester the report covers and its first / last day (YYYY-MM-DD); set by the report sync. */
  semesterTitle?: string | null;
  semesterStart?: string | null;
  semesterEnd?: string | null;
  /** Every semester the student has a saved report for, newest first (the Semester menu; one entry = no menu). */
  semesters?: { semester: string; start: string | null; end: string | null; ended: boolean }[];
  /** The student's college takes Skill Assessments (any mapped course), so a semester without any yet shows them as Awaited. */
  skillAssessmentsAtCollege?: boolean;
  /** SPI from the Final Skill Assessment only, generated from Admin → Final SPI for this semester (api-server fsaOnlySpi.ts). */
  finalSpi?: FinalSpiData;
  /** "Your SPI Is Out": the newest semester with a published Final SPI, until the student clicks View in the popup. */
  finalSpiNotice?: { semester: string };
}

type FinalLevel = SkillLevel | "Ab";

interface FinalSpiData {
  status: "spi" | "on_hold" | "no_fsa";
  /** Shown only when status is "spi". */
  spi: number | null;
  totalWeightedPoints: number;
  totalWeight: number;
  courses: { name: string; weight: number | null; final: FinalPart | null; courseScore?: number | null; level: FinalLevel | null; points: number | null; weightedPoints: number | null }[];
  skillDebt: { name: string; level: "F" | "Ab" }[];
  /** Published with this method (api-server fsaOnlySpi.ts); missing on versions saved before methods existed = FSA only. */
  method?: "fsa_only" | "full";
  rulesVersion?: string;
}

/** The method a Final SPI was published with. */
const finalMethod = (fs: FinalSpiData): "fsa_only" | "full" => fs.method ?? ((fs.rulesVersion ?? "").startsWith("full-") ? "full" : "fsa_only");
const FINAL_BASIS: Record<"fsa_only" | "full", string> = {
  fsa_only: "This semester's SPI is based on the Final Skill Assessment only.",
  full: "This semester's SPI: Classroom Quizzes 10% + Module Quizzes 15% + Skill Assessments 25% + Final Skill Assessment 50%.",
};
/** The words of the basis note that get the marker highlight. */
const BASIS_MARK: Record<"fsa_only" | "full", string> = { fsa_only: "Final Skill Assessment only", full: "Final Skill Assessment 50%" };

/** The basis note under the header: plain text, the key words in bold (no background). */
/**
 * True during the first hour after this browser first opened the report `key` (student + semester), then false;
 * turns itself off when the hour ends while the page is open. The first-open time is kept in localStorage; when
 * storage is blocked every visit counts as a first visit.
 */
function useFirstHour(key: string | null): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    if (!key) return;
    let first = Date.now();
    try {
      const k = `spiInfoFirstSeen:${key}`;
      const saved = Number(localStorage.getItem(k));
      if (saved > 0 && saved <= Date.now()) first = saved;
      else localStorage.setItem(k, String(first));
    } catch {
      /* storage blocked: treat as first visit */
    }
    const left = first + 60 * 60 * 1000 - Date.now();
    setOn(left > 0);
    if (left <= 0) return;
    const t = setTimeout(() => setOn(false), left);
    return () => clearTimeout(t);
  }, [key]);
  return on;
}

function BasisNote({ method, blinkKey }: { method: "fsa_only" | "full"; blinkKey: string | null }) {
  const blink = useFirstHour(blinkKey);
  const text = FINAL_BASIS[method];
  const mark = BASIS_MARK[method];
  const at = text.indexOf(mark);
  return (
    <p
      role="note"
      className="flex items-center gap-2 justify-self-start text-[13.5px] font-semibold text-[#1E40AF]"
    >
      <span className="relative inline-grid shrink-0 place-items-center text-[#2563EB]" data-blink={blink ? "on" : "off"}>
        {blink && <span aria-hidden className="absolute inset-0 animate-ping rounded-full bg-[#2563EB]/35 motion-reduce:hidden" />}
        <span className={blink ? "animate-info-blink motion-reduce:animate-none" : ""}><Icon d={ICONS.info} className="!h-[18px] !w-[18px]" /></span>
      </span>
      {at < 0 ? (
        <span>{text}</span>
      ) : (
        <span>
          {text.slice(0, at)}
          <mark className="bg-transparent font-extrabold text-[#1D4ED8]">{mark}</mark>
          {text.slice(at + mark.length)}
        </span>
      )}
    </p>
  );
}

/**
 * A semester that has just started: courses are listed but no Classroom Quiz, Module Quiz or Skill Assessment has
 * been held in any of them yet (attendance may already be there). Such a report shows "No scores yet" instead of the
 * green "None", Skill Assessments as Awaited (when the college takes them) and a missing course weight as "—".
 */
export function isNewSemester(data: Pick<StudentScorecard, "courses">): boolean {
  return data.courses.length > 0 && data.courses.every((c) => !c.classroom && !c.module && !c.skillAssessment);
}

/** "2026-08-03" -> "3 Aug 2026"; null for anything that is not a date. */
function shortDate(iso: string | null | undefined): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso ?? "");
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

const STATUS_CHIP = "whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold";
const statusChip = (ended: boolean) => `${STATUS_CHIP} ${ended ? "bg-[#EEF1F5] text-[#475569]" : "bg-[#E6F7EC] text-[#15803D]"}`;

/**
 * The Semester menu in the report's colours (Radix Select: keyboard, screen readers, closes on Escape / outside click).
 * Each option: the semester, its dates and a status tag; the open one is ticked.
 */
function SemesterPicker({ title, choices, disabled, onPick }: { title: string; choices: { semester: string; start: string | null; end: string | null; ended: boolean }[]; disabled?: boolean; onPick: (semester: string) => void }) {
  return (
    <SelectPrimitive.Root value={title} onValueChange={(v) => v !== title && onPick(v)} disabled={disabled}>
      <SelectPrimitive.Trigger
        aria-label="Semester"
        className="group inline-flex min-h-11 items-center gap-2 rounded-lg border border-[#CBD7EA] bg-white py-1 pl-3 pr-2.5 text-[13px] font-bold text-[#0B1F4D] transition-colors hover:border-[#2563EB] hover:bg-[#F5F8FF] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2563EB] disabled:cursor-wait disabled:opacity-70 data-[state=open]:border-[#2563EB] data-[state=open]:bg-[#EAF1FF] sm:min-h-9"
      >
        <SelectPrimitive.Value />
        <SelectPrimitive.Icon asChild>
          <svg aria-hidden="true" viewBox="0 0 24 24" className="h-4 w-4 text-[#2563EB] transition-transform duration-150 group-data-[state=open]:rotate-180 motion-reduce:transition-none" fill="none" stroke="currentColor" strokeWidth={2.25} strokeLinecap="round" strokeLinejoin="round"><path d="M6 9l6 6 6-6" /></svg>
        </SelectPrimitive.Icon>
      </SelectPrimitive.Trigger>
      <SelectPrimitive.Portal>
        <SelectPrimitive.Content
          position="popper"
          side="bottom"
          align="end"
          sideOffset={6}
          className="z-50 min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-xl border border-[#DCE6FB] bg-white p-1.5 shadow-[0_12px_32px_rgba(11,31,77,0.16)]"
        >
          <SelectPrimitive.Viewport className="grid gap-0.5">
            {choices.map((c) => {
              const dates = [shortDate(c.start), shortDate(c.end)].filter(Boolean).join(" – ");
              return (
                <SelectPrimitive.Item
                  key={c.semester}
                  value={c.semester}
                  className="relative grid min-h-11 cursor-pointer select-none grid-cols-[18px_minmax(0,1fr)_auto] items-center gap-x-2 rounded-lg py-2 pl-2 pr-2.5 text-left outline-none data-[highlighted]:bg-[#EAF1FF] data-[state=checked]:bg-[#F5F8FF]"
                >
                  <span className="text-[#2563EB]">
                    <SelectPrimitive.ItemIndicator>
                      <svg aria-hidden="true" viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth={2.5} strokeLinecap="round" strokeLinejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg>
                    </SelectPrimitive.ItemIndicator>
                  </span>
                  <span className="grid">
                    <span className="text-[13px] font-bold text-[#0B1F4D]"><SelectPrimitive.ItemText>{c.semester}</SelectPrimitive.ItemText></span>
                    {dates && <span className="text-[11.5px] font-medium text-[#6B7280]">{dates}</span>}
                  </span>
                  <span className={statusChip(c.ended)}>{c.ended ? "Ended" : "In Progress"}</span>
                </SelectPrimitive.Item>
              );
            })}
          </SelectPrimitive.Viewport>
        </SelectPrimitive.Content>
      </SelectPrimitive.Portal>
    </SelectPrimitive.Root>
  );
}

/**
 * The semester the report is for: name, a status tag (words, not colour alone) and the dates. Text colours
 * are dark enough for 4.5:1 on their tag backgrounds. Nothing is shown until the report carries a semester.
 */
function SemesterBadge({ data, onSemester, updating }: { data: StudentScorecard; onSemester?: (semester: string) => void; updating?: boolean }) {
  const title = (data.semester ?? data.semesterTitle ?? "").trim();
  if (!title) return null;
  const ended = data.semesterStatus === "ended";
  const start = shortDate(data.semesterStart);
  const end = shortDate(data.semesterEnd);
  const dates = start && end ? `${start} – ${end}` : start ?? end;
  // A menu only when the student has more than one semester (e.g. Semester 3 ended, Semester 4 now).
  const choices = onSemester && (data.semesters?.length ?? 0) > 1 ? data.semesters! : null;
  return (
    <div className="flex flex-col items-end gap-0.5 rounded-[10px] border border-[#CBD7EA] bg-white px-3 py-1.5 text-right" aria-busy={updating}>
      <p className="flex items-center gap-2 text-[12.5px] font-bold text-[#0B1F4D]">
        {choices ? (
          <SemesterPicker title={title} choices={choices} disabled={updating} onPick={onSemester!} />
        ) : (
          title
        )}
        <span className={statusChip(ended)}>
          {ended ? "Ended" : "In Progress"}
        </span>
      </p>
      {dates && <p className="text-[12px] font-medium text-[#6B7280]">{dates}</p>}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/*  Learning Portal look: white cards, navy text, blue accent         */
/* ------------------------------------------------------------------ */
const C = {
  navy: "#0B1F4D",
  blue: "#2563EB",
  blueSoft: "#EAF1FF",
  blueMid: "#DCE6FB",
  line: "#E6ECF5",
  muted: "#6B7280",
  greySoft: "#F1F4F9",
  red: "#E11D48",
};

type Tone = "green" | "amber" | "orange" | "red" | "grey" | "blue" | "purple";
const TONE: Record<Tone, string> = {
  green: "bg-[#E6F7EC] text-[#16A34A]",
  amber: "bg-[#FFF4DE] text-[#D97706]",
  orange: "bg-[#FFEDE3] text-[#EA580C]",
  red: "bg-[#FDECEF] text-[#E11D48]",
  grey: "bg-[#F1F4F9] text-[#8A94A6]",
  blue: "bg-[#EAF1FF] text-[#2563EB]",
  purple: "bg-[#F5F3FF] text-[#7C3AED]",
};

/** §7.4 eligibility status tiers. */
const TIERS: { id: AttendanceTier; label: string; range: string; tone: Tone; text: string }[] = [
  { id: "eligible", label: "Eligible", range: "≥80%", tone: "green", text: "#16A34A" },
  { id: "recovery_eligible", label: "Recovery Eligible", range: "60–79%", tone: "amber", text: "#D97706" },
  { id: "at_risk", label: "At Risk", range: "50–59%", tone: "orange", text: "#EA580C" },
  { id: "ineligible", label: "Ineligible", range: "<50%", tone: "red", text: "#E11D48" },
];
const tierOf = (id: AttendanceTier) => TIERS.find((t) => t.id === id)!;


const pct1 = (n: number) => `${n.toFixed(1)}%`;
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/* ------------------------------------------------------------------ */
/*  Small building blocks                                             */
/* ------------------------------------------------------------------ */
function Icon({ d, className = "" }: { d: string; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={`h-5 w-5 shrink-0 ${className}`} fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d={d} />
    </svg>
  );
}
const ICONS = {
  chart: "M4 20V14M10 20V8M16 20V11M22 20H2",
  cal: "M3 5h18v16H3zM8 3v4M16 3v4M3 10h18",
  shield: "M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6zM8.5 12l2.5 2.5 4.5-5",
  book: "M2 5h7a3 3 0 0 1 3 3v12a2 2 0 0 0-2-2H2zM22 5h-7a3 3 0 0 0-3 3v12a2 2 0 0 1 2-2h8z",
  pie: "M12 3a9 9 0 1 0 9 9h-9z",
  calc: "M5 2h14v20H5zM8 6h8M8 11h.01M12 11h.01M16 11h.01M8 15h.01M12 15h.01M16 15h.01",
  trophy: "M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0zM17 5h3v2a3 3 0 0 1-3 3M7 5H4v2a3 3 0 0 0 3 3",
  info: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v5M12 8h.01",
  doc: "M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6M8 13h8M8 17h5",
  gauge: "M3 18a9 9 0 0 1 18 0M12 18l4-6",
  chat: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
};

function Card({ className = "", children, onClick }: { className?: string; children: ReactNode; onClick?: () => void }) {
  return (
    <section
      onClick={onClick}
      className={`rounded-[14px] border border-[#E6ECF5] bg-white p-4 shadow-[0_1px_2px_rgba(11,31,77,0.04)] sm:px-[18px] ${className}`}
    >
      {children}
    </section>
  );
}

function CardTitle({ icon, color = C.blue, children }: { icon: string; color?: string; children: ReactNode }) {
  return (
    <h2 className="flex items-center gap-2.5 text-[13px] font-bold text-[#0B1F4D]">
      <span style={{ color }}>
        <Icon d={icon} />
      </span>
      {children}
    </h2>
  );
}

function Tag({ tone, children, className = "" }: { tone: Tone; children: ReactNode; className?: string }) {
  return (
    <span className={`inline-block whitespace-nowrap rounded-full px-[11px] py-1 text-[11px] font-semibold ${TONE[tone]} ${className}`}>
      {children}
    </span>
  );
}

function Chip({ tone, children }: { tone: Tone; children: ReactNode }) {
  return <span className={`inline-block rounded-md px-2.5 py-[3px] text-[11px] font-medium ${TONE[tone]}`}>{children}</span>;
}

/* ------------------------------------------------------------------ */
/*  Top row: SPI · Attendance · Needs Attention                        */
/*  Mid-semester progress report: no SPI number until all 4 parts exist */
/* ------------------------------------------------------------------ */
/** The SPI needs the full Skill Track Score (CQ, MQ, SA, FSA). Until the Final Skill Assessment is in, it is in progress. */
const spiReady = (data: StudentScorecard) => data.eligibility.finalAssessment !== "not_available" && data.spi != null;

/** Each part is filled by the share attempted so far (attempted ÷ held), so an empty part means nothing attempted yet. */
const attemptedShare = (p: { attempted: number; total: number }) => (p.total > 0 ? Math.min(1, p.attempted / p.total) : 0);
const SPI_PARTS: { label: string; weight: number; fill: (d: StudentScorecard) => number }[] = [
  { label: "CQ", weight: 10, fill: (d) => attemptedShare(d.eligibility.classroom) },
  { label: "MQ", weight: 15, fill: (d) => attemptedShare(d.eligibility.module) },
  { label: "SA", weight: 25, fill: (d) => attemptedShare(d.eligibility.skillAssessment) },
  { label: "FSA", weight: 50, fill: (d) => (d.eligibility.finalAssessment === "met" ? 1 : 0) },
];

function SpiCard({ data }: { data: StudentScorecard }) {
  const ready = spiReady(data);
  const fill = ready ? Math.max(0, Math.min(10, data.spi!)) * 10 : 0;
  return (
    <Card>
      <CardTitle icon={ICONS.chart}>Your SPI Score</CardTitle>
      {ready ? (
        <div className="relative mx-auto mt-2 h-[106px] w-[200px]">
          <svg width="200" height="106" viewBox="0 0 200 106" aria-hidden>
            <defs>
              <linearGradient id="spiArc" x1="0" x2="1">
                <stop offset="0" stopColor="#2563EB" />
                <stop offset="1" stopColor="#60A5FA" />
              </linearGradient>
            </defs>
            <path d="M 16 98 A 84 84 0 0 1 184 98" fill="none" stroke="#EEF2F8" strokeWidth="14" strokeLinecap="round" />
            <path d="M 16 98 A 84 84 0 0 1 184 98" fill="none" stroke="url(#spiArc)" strokeWidth="14" strokeLinecap="round" pathLength={100} strokeDasharray={`${fill} 100`} />
          </svg>
          <p className="absolute inset-x-0 bottom-0.5 text-center text-[34px] font-extrabold tabular-nums text-[#0B1F4D]">
            {data.spi!.toFixed(2)} <small className="text-[13px] font-medium text-[#6B7280]">/ 10</small>
          </p>
        </div>
      ) : (
        <>
          <p className="mt-3 text-[34px] font-extrabold leading-none text-[#0B1F4D]">In Progress</p>
          <p className="mt-1.5 text-xs text-[#6B7280]">Calculated once all assessment types are complete</p>
          <div className="mt-[22px] flex gap-1">
            {SPI_PARTS.map((p) => {
              const share = p.fill(data);
              return (
                <div key={p.label} className="grid min-w-0 gap-1.5" style={{ flex: p.weight }} title={`${p.label}: ${Math.round(share * 100)}% attempted`}>
                  <i className="block h-3 overflow-hidden rounded-full bg-[#E2E8F0]">
                    <i className="block h-full rounded-full bg-gradient-to-r from-[#2563EB] to-[#60A5FA]" style={{ width: `${share * 100}%` }} />
                  </i>
                  <span className={`text-center text-[11px] font-semibold ${share > 0 ? "text-[#2563EB]" : "text-[#94A3B8]"}`}>{p.label}</span>
                </div>
              );
            })}
          </div>
        </>
      )}
    </Card>
  );
}

function AttendanceCard({ attendance }: { attendance: StudentScorecard["attendance"] }) {
  const tier = attendance.tier ? tierOf(attendance.tier) : null;
  return (
    <Card>
      <CardTitle icon={ICONS.cal}>Attendance</CardTitle>
      <p className="mt-3 flex flex-wrap items-center gap-3">
        <span className="text-[34px] font-extrabold leading-none tabular-nums text-[#0B1F4D]">
          {attendance.overallPct == null ? "—" : pct1(attendance.overallPct)}
        </span>
        {tier && <Tag tone={tier.tone}>{tier.label}</Tag>}
      </p>
      <p className="mt-1.5 text-xs tabular-nums text-[#6B7280]">
        {attendance.held > 0 ? `${attendance.present} / ${attendance.held} Sessions` : "No Sessions Yet"}
      </p>
      <p className="mt-4 flex items-center gap-[7px] rounded-lg bg-[#EAF1FF] px-2.5 py-1.5 text-[11.5px] text-[#0B1F4D]">
        <span className="min-w-0 flex-1">{ATTENDANCE_LABEL}</span>
        <AttendanceInfo className="self-start text-[#2563EB] hover:text-[#1D4ED8]" />
      </p>
    </Card>
  );
}

/**
 * A course needs attention when its classroom quiz, module quiz or Skill Assessment average so far is below 50%
 * (missed ones count as 0), or when a quiz already held was not attempted (students are still asked to complete
 * every quiz, though completion is no longer an SPI eligibility rule).
 */
const lowPart = (p: QuizPart | null) => p != null && p.avgPct < 50;
const missedPart = (p: QuizPart | null) => p != null && p.total > p.attempted;
const needsAttention = (c: ScorecardCourse) =>
  lowPart(c.classroom) || lowPart(c.module) || lowPart(c.skillAssessment) ||
  missedPart(c.classroom) || missedPart(c.module) || missedPart(c.skillAssessment);

function NeedsAttentionCard({ data, onOpen }: { data: StudentScorecard; onOpen: () => void }) {
  const attention = data.courses.filter(needsAttention).length;
  const noQuizzes = data.courses.filter((c) => !c.classroom && !c.module && !c.skillAssessment).length;
  const onTrack = data.courses.length - attention - noQuizzes;
  const segments = [
    { label: "Needs Attention", n: attention, color: "#F59E0B" },
    { label: "On Track", n: onTrack, color: "#22C55E" },
    { label: "No Scores Yet", n: noQuizzes, color: "#CBD5E1" },
  ];
  // A semester that has just started has no scores: say so in grey, not a green "None".
  const fresh = isNewSemester(data);
  return (
    <Card className={fresh ? "" : attention ? "!border-[#F8DFB0] bg-gradient-to-b from-[#FFFBF2] to-[#FFF4DE]" : "!border-[#BBF7D0] !bg-[#F0FDF4]"}>
      <CardTitle icon={ICONS.gauge} color={fresh ? "#6B7280" : attention ? "#D97706" : "#16A34A"}>Needs Attention</CardTitle>
      <p className={`mt-3 text-[34px] font-extrabold leading-none tabular-nums ${fresh ? "text-[#64748B]" : attention ? "text-[#D97706]" : "text-[#16A34A]"}`}>
        {fresh ? "No Scores Yet" : attention ? `${attention} of ${data.courses.length} ${data.courses.length === 1 ? "Course" : "Courses"}` : "None"}
      </p>
      {!fresh && <p className="mt-1.5 text-xs text-[#6B7280]">{attention ? "Quizzes pending or average below 50%" : "All quizzes attempted, averages 50% or more"}</p>}
      {data.courses.length > 0 && (
        <>
          <div className="mt-4 flex h-3 gap-[3px] overflow-hidden rounded-full">
            {segments.filter((s) => s.n > 0).map((s) => (
              <i key={s.label} className="block" style={{ flex: s.n, backgroundColor: s.color }} />
            ))}
          </div>
          <div className="mt-2 flex flex-wrap gap-x-3.5 gap-y-1 text-[11.5px] tabular-nums">
            {segments.map((s) => (
              <span key={s.label} className="inline-flex items-center gap-1.5">
                <i className="inline-block h-[9px] w-[9px] rounded-full" style={{ backgroundColor: s.color }} />
                {s.label} <b className="text-[#0B1F4D]">{s.n}</b>
              </span>
            ))}
          </div>
        </>
      )}
      {attention > 0 && (
        <button
          type="button"
          onClick={onOpen}
          className="mt-3.5 inline-flex items-center gap-1.5 rounded-full border border-[#F3CF8C] bg-white px-3.5 py-[7px] text-xs font-semibold text-[#D97706]"
        >
          View Details ›
        </button>
      )}
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/*  Pop-ups                                                            */
/* ------------------------------------------------------------------ */
function Overlay({ onClose, className = "", labelledBy, children }: { onClose: () => void; className?: string; labelledBy?: string; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className={`fixed inset-0 z-50 grid bg-[#0B1F4D]/35 ${className}`} onClick={(e) => e.target === e.currentTarget && onClose()} role="dialog" aria-modal="true" aria-labelledby={labelledBy}>
      {children}
    </div>
  );
}

function CloseButton({ onClose }: { onClose: () => void }) {
  return (
    <button type="button" onClick={onClose} className="ml-auto grid h-8 w-8 shrink-0 place-items-center rounded-full border border-[#E6ECF5] bg-white text-[#0B1F4D]" aria-label="Close">
      ✕
    </button>
  );
}

function NeedsAttentionDialog({ data, onClose }: { data: StudentScorecard; onClose: () => void }) {
  const courses = data.courses.filter(needsAttention);
  const part = (p: QuizPart | null) =>
    p ? (
      <>
        {p.avgPct}% <small className="text-[#6B7280]">({p.attempted} of {p.total})</small>
      </>
    ) : (
      "—"
    );
  const toDo = (c: ScorecardCourse) => {
    const pending = [
      c.classroom && c.classroom.total > c.classroom.attempted ? `${c.classroom.total - c.classroom.attempted} Classroom` : null,
      c.module && c.module.total > c.module.attempted ? `${c.module.total - c.module.attempted} Module` : null,
    ].filter(Boolean);
    const skillPending = c.skillAssessment && c.skillAssessment.total > c.skillAssessment.attempted ? c.skillAssessment.total - c.skillAssessment.attempted : 0;
    const parts = [
      pending.length ? `Attempt pending quizzes: ${pending.join(" + ")}` : null,
      skillPending ? `${skillPending} Skill Assessment${skillPending === 1 ? "" : "s"} pending` : null,
    ].filter(Boolean);
    return parts.length ? parts.join(". ") : "Improve your quiz scores";
  };
  return (
    <Overlay onClose={onClose} className="place-items-center p-4">
      <div className="max-h-[90vh] w-full max-w-[820px] overflow-y-auto rounded-[18px] bg-white shadow-[0_24px_60px_rgba(11,31,77,0.25)]">
        <div className="flex items-center gap-3 border-b border-[#F8DFB0] bg-gradient-to-b from-[#FFFBF2] to-[#FFF4DE] px-[22px] py-[18px]">
          <span className="text-[#D97706]"><Icon d={ICONS.gauge} className="!h-[26px] !w-[26px]" /></span>
          <div>
            <h2 className="text-lg font-bold text-[#0B1F4D]">Needs Attention · {plural(courses.length, "Course", "Courses")}</h2>
            <p className="mt-0.5 text-xs text-[#6B7280]">There is still time: every quiz you attempt from now lifts your average</p>
          </div>
          <CloseButton onClose={onClose} />
        </div>
        <div className="px-[22px] pb-[22px] pt-[18px]">
          <div className="overflow-x-auto rounded-[10px] border border-[#E6ECF5]">
            <table className="w-full min-w-[720px] border-collapse text-[12.5px] tabular-nums">
              <thead>
                <tr className="bg-[#EAF1FF] text-left text-[11.5px] text-[#0B1F4D]">
                  {["Course", "Classroom Quizzes", "Module Quizzes", "Skill Assessments", "What to do"].map((h) => (
                    <th key={h} className="px-3 py-[9px] font-semibold">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {courses.map((c) => (
                  <tr key={c.name} className="border-t border-[#F1F4F9]">
                    <td className="px-3 py-2.5 font-medium text-[#0B1F4D]">{c.name}</td>
                    <td className="px-3 py-2.5">{part(c.classroom)}</td>
                    <td className="px-3 py-2.5">{part(c.module)}</td>
                    <td className="px-3 py-2.5">{part(c.skillAssessment)}</td>
                    <td className="px-3 py-2.5">{toDo(c)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </Overlay>
  );
}

/* ------------------------------------------------------------------ */
/*  Current Status: one long strip                                     */
/*  Attendance and the Final are SPI rules (met / not met). Quizzes   */
/*  and Skill Assessments are no longer eligibility rules (Academics), */
/*  so they show only the share completed, with no pass / fail mark.  */
/* ------------------------------------------------------------------ */
function StateDot({ state }: { state: CriterionState }) {
  const style = state === "met" ? "bg-[#22C55E]" : state === "not_met" ? "bg-[#E11D48]" : "bg-[#94A3B8]";
  return (
    <span className={`row-span-2 grid h-6 w-6 place-items-center rounded-full text-xs font-extrabold text-white ${style}`} aria-hidden>
      {state === "met" ? "✓" : state === "not_met" ? "!" : "–"}
    </span>
  );
}

/** Share of held quizzes / rounds attempted, 0–100; null when none held yet. */
const completedPct = (p: { attempted: number; total: number }) => (p.total > 0 ? Math.round(Math.min(1, p.attempted / p.total) * 100) : null);

type StatusRow =
  | { kind: "rule"; name: string; need: string; state: CriterionState; value: string }
  | { kind: "progress"; name: string; pct: number | null; empty: string; courses: string };

function CurrentStatus({ data }: { data: StudentScorecard }) {
  const e = data.eligibility;
  // How many courses the % covers, so 100% in the one course that held a Skill Assessment is not read as all courses.
  const total = data.courses.length;
  const coursesWith = (has: (c: StudentScorecard["courses"][number]) => boolean) => `${data.courses.filter(has).length} of ${total} Courses`;
  const rows: StatusRow[] = [
    { kind: "rule", name: "Attendance", need: "80% per Course", state: e.attendance, value: data.attendance.coursesBelow > 0 ? `${plural(data.attendance.coursesBelow, "Course", "Courses")} Below` : e.attendance === "met" ? "Met" : "—" },
    { kind: "progress", name: "Classroom Quizzes", pct: completedPct(e.classroom), empty: "—", courses: coursesWith((c) => c.classroom != null) },
    { kind: "progress", name: "Module Quizzes", pct: completedPct(e.module), empty: "—", courses: coursesWith((c) => c.module != null) },
    { kind: "progress", name: "Skill Assessments", pct: completedPct(e.skillAssessment), empty: isNewSemester(data) && data.skillAssessmentsAtCollege ? "—" : "Unavailable", courses: coursesWith((c) => c.skillAssessment != null) },
    { kind: "rule", name: "Final Skill Assessment", need: "Mandatory", state: e.finalAssessment, value: e.finalAssessment === "not_available" ? "Upcoming" : e.finalAssessment === "met" ? "Met" : "Not Met" },
  ];
  return (
    <Card>
      <CardTitle icon={ICONS.shield}>Current Status</CardTitle>
      <ul className="mt-3 grid gap-3 tabular-nums sm:grid-cols-2 lg:grid-cols-5">
        {rows.map((row) =>
          row.kind === "rule" ? (
            <li key={row.name} className="grid grid-cols-[26px_1fr] items-center gap-x-2.5 gap-y-1 rounded-xl border border-[#E6ECF5] px-[13px] py-[11px]">
              <StateDot state={row.state} />
              {/* Name on one line, the requirement on the next, so every box breaks the same way. */}
              <span className="text-xs leading-snug">
                {row.name}
                {row.name === "Attendance" && <AttendanceInfo className="ml-1 text-[#6B7280]" />}
                <span className="block text-[#6B7280]">{row.need}</span>
              </span>
              <b className="text-[15px] font-bold text-[#0B1F4D]">{row.value}</b>
            </li>
          ) : (
            <li key={row.name} className="grid content-center gap-1 rounded-xl border border-[#E6ECF5] px-[13px] py-[11px]">
              <span className="text-xs leading-snug">
                {row.name}
                <span className="block text-[#6B7280]">Completed</span>
              </span>
              <b className="text-[15px] font-bold text-[#0B1F4D]">{row.pct == null ? row.empty : `${row.pct}%`}</b>
              {row.pct != null && (
                <i
                  className="block h-1.5 overflow-hidden rounded-full bg-[#E2E8F0]"
                  role="progressbar"
                  aria-label={`${row.name} completed`}
                  aria-valuenow={row.pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <i className="block h-full rounded-full bg-[#2563EB]" style={{ width: `${row.pct}%` }} />
                </i>
              )}
              {row.pct != null && <span className="text-[11px] text-[#6B7280]">In {row.courses}</span>}
            </li>
          ),
        )}
      </ul>
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/*  Course-wise progress (no score / level / points mid-semester)      */
/* ------------------------------------------------------------------ */
/** Final Skill Assessment: the best score; Ab when held and not written; Awaited while the result is pending. */
function FinalCell({ part }: { part: FinalPart | null }) {
  if (!part) return <Chip tone="grey">Upcoming</Chip>;
  if (part.state === "absent") return <Chip tone="red">Ab</Chip>;
  if (part.state === "awaited" || part.scorePct == null) return <Chip tone="purple">Awaited</Chip>;
  return <b className="font-semibold text-[#0B1F4D]">{part.scorePct}%</b>;
}

/** The course's average only; how many were attempted is in Current Status and on the internal dashboard. */
function QuizCell({ part }: { part: QuizPart | null }) {
  if (!part) return <Chip tone="purple">Awaited</Chip>;
  return <b className="font-semibold text-[#0B1F4D]">{part.avgPct}%</b>;
}

function CourseTable({ data, onOpenGuide }: { data: StudentScorecard; onOpenGuide: () => void }) {
  // A semester that has just started: Skill Assessments not held yet are Awaited (the college takes them), and a
  // course weight not set yet is a plain "—".
  const fresh = isNewSemester(data);
  const saAwaited = fresh && data.skillAssessmentsAtCollege === true;
  const sub = "mt-0.5 block text-[10.5px] font-semibold text-[#2563EB]";
  const th = "bg-[#EAF1FF] px-2.5 py-[9px] text-center text-[11.5px] font-semibold leading-tight text-[#0B1F4D]";
  const sep = "border-l border-[#C9D7F5]";
  const td = "border-t border-[#F1F4F9] px-2.5 py-2.5 text-center align-middle";
  return (
    <Card>
      <CardTitle icon={ICONS.book}>
        <span className="text-[15px]">Course-wise Progress</span>
      </CardTitle>
      <div className="mt-3 overflow-x-auto rounded-xl border border-[#E6ECF5]">
        <table className="w-full min-w-[900px] border-collapse text-[12.5px] tabular-nums">
          <thead>
            <tr>
              <th colSpan={3} className="bg-[#DCE6FB]" />
              <th colSpan={4} className={`bg-[#DCE6FB] px-2.5 py-2 text-xs font-bold text-[#0B1F4D] ${sep}`}>Assessments (Weight in SPI)</th>
              <th className={`bg-[#DCE6FB] ${sep}`} />
            </tr>
            <tr>
              <th className={th}>#</th>
              <th className={`${th} !text-left`}>Course</th>
              <th className={th}>
                Attendance <AttendanceInfo className="text-[#6B7280]" />
              </th>
              <th className={`${th} ${sep}`}>Classroom Quizzes<span className={sub}>10%</span></th>
              <th className={th}>Module Quizzes<span className={sub}>15%</span></th>
              <th className={th}>Skill Assessments<span className={sub}>25%</span></th>
              <th className={th}>Final Skill Assessment<span className={sub}>50%</span></th>
              <th className={`${th} ${sep}`}>Credits</th>
            </tr>
          </thead>
          <tbody>
            {data.courses.map((c, i) => {
              const tier = c.tier ? tierOf(c.tier) : null;
              return (
                <tr key={c.name}>
                  <td className={td}>{i + 1}</td>
                  <td className={`${td} !text-left font-medium text-[#0B1F4D]`}>{c.name}</td>
                  <td className={td}>
                    {c.attendancePct == null ? (
                      <Chip tone="purple">Awaited</Chip>
                    ) : (
                      <>
                        <b className="block font-bold" style={{ color: tier?.text }}>{pct1(c.attendancePct)}</b>
                        {tier && <Tag tone={tier.tone} className="mt-[3px] !px-2 !py-0.5 !text-[10px]">{tier.label}</Tag>}
                      </>
                    )}
                  </td>
                  <td className={`${td} ${sep}`}><QuizCell part={c.classroom} /></td>
                  <td className={td}><QuizCell part={c.module} /></td>
                  <td className={td}>{c.skillAssessment ? <QuizCell part={c.skillAssessment} /> : saAwaited ? <Chip tone="purple">Awaited</Chip> : <Chip tone="grey">Unavailable</Chip>}</td>
                  <td className={td}><FinalCell part={c.finalAssessment ?? null} /></td>
                  <td className={`${td} ${sep}`}>
                    {c.weight == null ? (
                      fresh ? <span className="font-semibold text-[#94A3B8]" aria-label="Not set">—</span> : <Chip tone="grey">Not set</Chip>
                    ) : (
                      <span className="inline-grid h-6 min-w-[26px] place-items-center rounded-[7px] bg-[#EAF1FF] px-1.5 font-bold text-[#2563EB]">{c.weight}</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <button
        type="button"
        onClick={onOpenGuide}
        className="mt-3.5 inline-flex items-center gap-1.5 text-[13px] font-semibold text-[#2563EB] underline underline-offset-[3px]"
      >
        <Icon d={ICONS.info} className="!h-4 !w-4" />
        How SPI Score Works
      </button>
    </Card>
  );
}

/* ------------------------------------------------------------------ */
/*  How SPI Score works: one pop-up; the content scrolls inside it    */
/* ------------------------------------------------------------------ */
type GuideSection = "elig" | "weight" | "calc" | "levels" | "att";

const WEIGHT_PARTS = [
  { label: "Classroom Quizzes", pct: 10, color: "#2563EB" },
  { label: "Module Quizzes", pct: 15, color: "#22C55E" },
  { label: "Skill Assessments", pct: 25, color: "#F59E0B" },
  { label: "Final Skill Assessment", pct: 50, color: "#A855F7" },
];

const LEVEL_ROWS: [string, string, number, string, Tone][] = [
  ["A+", "90 – 100", 10, "Exceptional mastery", "green"],
  ["A", "80 – 89.99", 9, "Strong skill-readiness", "green"],
  ["B", "70 – 79.99", 8, "Competent", "blue"],
  ["C", "60 – 69.99", 7, "Developing", "amber"],
  ["D", "50 – 59.99", 6, "Borderline", "amber"],
  ["F", "Below 50", 0, "Skill Debt at semester end", "red"],
  ["Ab", "Absent", 0, "Skill Debt at semester end", "red"],
];

const ELIGIBILITY_RULES: [string, string][] = [
  ["Attendance", "Minimum 80% per course (Recovery Mode if missed)"],
  ["Final Skill Assessment", "Mandatory participation"],
  ["Assessment Honesty", "No malpractice cases"],
];

const ATTENDANCE_ROWS: [string, Tone, string][] = [
  ["Eligible", "green", "80% or more"],
  ["Recovery Eligible", "amber", "60–79%: Recovery Mode, attend recovery classes"],
  ["At Risk", "orange", "50–59%"],
  ["Ineligible", "red", "Below 50%"],
];

const GUIDE_SECTIONS: { id: GuideSection; title: string; icon: string }[] = [
  { id: "elig", title: "Eligibility Criteria", icon: ICONS.shield },
  { id: "weight", title: "SPI Weightage", icon: ICONS.pie },
  { id: "calc", title: "SPI Calculation", icon: ICONS.calc },
  { id: "levels", title: "Skill Level & Points", icon: ICONS.trophy },
  { id: "att", title: "Attendance Status", icon: ICONS.cal },
];

function GuideSectionBody({ id, data }: { id: GuideSection; data: StudentScorecard }) {
  switch (id) {
    case "elig":
      return (
        <>
          <p className="mb-3 text-[12.5px]">You earn SPI only when every requirement below is met.</p>
          <table className="w-full border-collapse text-[12.5px]">
            <tbody>
              {ELIGIBILITY_RULES.map(([rule, need]) => (
                <tr key={rule}>
                  <td className="w-[45%] border-b border-[#F1F4F9] px-2 py-[7px] font-semibold text-[#0B1F4D]">{rule}</td>
                  <td className="border-b border-[#F1F4F9] px-2 py-[7px]">{need}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      );
    case "weight": {
      let offset = 0;
      return (
        <>
          <p className="mb-3 text-[12.5px]">Each assessment carries a weight. The Final Skill Assessment matters most.</p>
          <div className="grid grid-cols-[130px_1fr] items-center gap-[18px]">
            <div className="relative h-[130px] w-[130px]">
              <svg width="130" height="130" viewBox="0 0 130 130" aria-hidden>
                {WEIGHT_PARTS.map((p) => {
                  const circle = (
                    <circle key={p.label} cx="65" cy="65" r="50" fill="none" stroke={p.color} strokeWidth="20" pathLength={100} strokeDasharray={`${p.pct} ${100 - p.pct}`} strokeDashoffset={-offset} transform="rotate(-90 65 65)" />
                  );
                  offset += p.pct;
                  return circle;
                })}
              </svg>
              <p className="absolute inset-0 grid place-items-center text-center text-[11px] text-[#6B7280]">
                <span>Total<b className="block text-lg text-[#0B1F4D]">100%</b></span>
              </p>
            </div>
            <ul className="grid gap-2.5 text-[12.5px]">
              {WEIGHT_PARTS.map((p) => (
                <li key={p.label} className="grid grid-cols-[10px_1fr_auto] items-center gap-2.5">
                  <i className="block h-2.5 w-2.5 rounded-full" style={{ backgroundColor: p.color }} />
                  <span>{p.label}</span>
                  <b className="text-[#0B1F4D]">{p.pct}%</b>
                </li>
              ))}
            </ul>
          </div>
          <p className="mt-3.5 rounded-[10px] bg-[#E6F7EC] px-3 py-2.5 text-[12.5px] font-semibold text-[#16A34A]">
            You need 50% in each assessment component to earn SPI from it.
          </p>
        </>
      );
    }
    case "calc": {
      const box = "rounded-[10px] bg-[#F3F7FE] px-3 py-2.5 text-[12.5px] text-[#0B1F4D]";
      const label = "mb-[3px] block text-[10.5px] font-semibold uppercase tracking-[0.04em] text-[#6B7280]";
      return (
        <>
          <div className="grid gap-2 tabular-nums">
            <div className={box}><span className={label}>Step 1 · Skill Track Score (Per Course)</span>CQ × 10% + MQ × 15% + SA × 25% + FSA × 50%</div>
            <div className={box}><span className={label}>Step 2 · SPI</span>Σ (Points × Credits) ÷ Σ Credits</div>
            <div className="rounded-[10px] bg-[#2563EB] px-3 py-2.5 text-center text-[17px] font-bold text-white">
              {spiReady(data)
                ? `Your SPI = ${data.totalWeightedPoints} ÷ ${data.totalWeight} = ${data.spi!.toFixed(2)} / 10`
                : "Your SPI: Calculated once all assessment types are complete"}
            </div>
          </div>
          <p className="mt-3 text-[12.5px]">Quiz scores count quizzes held so far; a missed quiz counts as 0.</p>
        </>
      );
    }
    case "levels":
      return (
        <table className="w-full border-collapse text-[12.5px] tabular-nums">
          <tbody>
            {LEVEL_ROWS.map(([level, range, points, meaning, tone]) => (
              <tr key={level}>
                <td className="border-b border-[#F1F4F9] px-2 py-[7px]"><Tag tone={tone}>{level}</Tag></td>
                <td className="whitespace-nowrap border-b border-[#F1F4F9] px-2 py-[7px] text-[#6B7280]">{range}</td>
                <td className="border-b border-[#F1F4F9] px-2 py-[7px] font-bold text-[#0B1F4D]">{points}</td>
                <td className="border-b border-[#F1F4F9] px-2 py-[7px]">{meaning}</td>
              </tr>
            ))}
          </tbody>
        </table>
      );
    case "att":
      return (
        <>
          <p className="mb-3 text-[12.5px]">Your attendance status comes from your lowest course. {ATTENDANCE_LABEL}.</p>
          <table className="w-full border-collapse text-[12.5px]">
            <tbody>
              {ATTENDANCE_ROWS.map(([label, tone, meaning]) => (
                <tr key={label}>
                  <td className="w-[45%] border-b border-[#F1F4F9] px-2 py-[7px]"><Tag tone={tone}>{label}</Tag></td>
                  <td className="border-b border-[#F1F4F9] px-2 py-[7px]">{meaning}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      );
  }
}

function SpiGuide({ data, onClose }: { data: StudentScorecard; onClose: () => void }) {
  const scroller = useRef<HTMLDivElement>(null);
  const sections = useRef<Partial<Record<GuideSection, HTMLElement | null>>>({});
  const [current, setCurrent] = useState<GuideSection>(GUIDE_SECTIONS[0].id);

  const jump = (id: GuideSection) => {
    const box = scroller.current, el = sections.current[id];
    if (box && el) box.scrollTo({ top: el.offsetTop - box.offsetTop });
    setCurrent(id);
  };

  const onScroll = () => {
    const box = scroller.current;
    if (!box) return;
    // At the bottom the last (short) sections can't reach the top: mark the last one.
    if (box.scrollTop + box.clientHeight >= box.scrollHeight - 4) {
      setCurrent(GUIDE_SECTIONS[GUIDE_SECTIONS.length - 1].id);
      return;
    }
    const passed = GUIDE_SECTIONS.filter((s) => (sections.current[s.id]?.offsetTop ?? Infinity) - box.offsetTop <= box.scrollTop + 40);
    if (passed.length) setCurrent(passed[passed.length - 1].id);
  };

  return (
    <Overlay onClose={onClose} className="place-items-center p-4">
      <div className="grid max-h-[88vh] w-full max-w-[760px] animate-page-in grid-rows-[auto_auto_minmax(0,1fr)] overflow-hidden rounded-[18px] bg-white shadow-[0_24px_60px_rgba(11,31,77,0.25)]">
        <div className="flex items-center gap-3 border-b border-[#E6ECF5] px-[22px] py-[18px]">
          <span className="text-[#2563EB]"><Icon d={ICONS.doc} className="!h-6 !w-6" /></span>
          <div>
            <h2 className="text-lg font-bold text-[#0B1F4D]">How SPI Score Works</h2>
            <p className="mt-0.5 text-xs text-[#6B7280]">NIAT – SPI Student Edition</p>
          </div>
          <CloseButton onClose={onClose} />
        </div>
        <nav className="flex flex-wrap gap-1.5 border-b border-[#E6ECF5] bg-[#FAFCFF] px-[22px] py-2.5">
          {GUIDE_SECTIONS.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => jump(s.id)}
              className={`rounded-full px-3 py-[7px] text-xs font-semibold ${current === s.id ? "bg-[#EAF1FF] text-[#2563EB]" : "text-[#6B7280] hover:text-[#0B1F4D]"}`}
            >
              {s.title}
            </button>
          ))}
        </nav>
        <div ref={scroller} onScroll={onScroll} className="overflow-y-auto px-[22px] pb-10 pt-1.5">
          {GUIDE_SECTIONS.map((s) => (
            <section key={s.id} ref={(el) => { sections.current[s.id] = el; }} className="border-b border-[#E6ECF5] py-5 last:border-0">
              <h3 className="mb-3 flex items-center gap-2.5 text-base font-bold text-[#0B1F4D]">
                <span className="text-[#2563EB]"><Icon d={s.icon} /></span>
                {s.title}
              </h3>
              <GuideSectionBody id={s.id} data={data} />
            </section>
          ))}
        </div>
      </div>
    </Overlay>
  );
}

/* ------------------------------------------------------------------ */
/*  Final SPI from the Final Skill Assessment only (Admin → Final SPI) */
/*  No attendance, quizzes, Current Status or Needs Attention.        */
/*  Skill Debt (F / Ab): SPI on hold, no Points × Credits or total.  */
/* ------------------------------------------------------------------ */
const LEVEL_TONE: Record<FinalLevel, string> = {
  "A+": "bg-[#DCFCE7] text-[#166534]",
  A: "bg-[#DCFCE7] text-[#166534]",
  B: "bg-[#E0EAFF] text-[#1E40AF]",
  C: "bg-[#E0EAFF] text-[#1E40AF]",
  D: "bg-[#FEF3C7] text-[#92400E]",
  F: "bg-[#FFE4E6] text-[#9F1239]",
  Ab: "bg-[#FFE4E6] text-[#9F1239]",
};

function LevelChip({ level }: { level: FinalLevel }) {
  return <span className={`inline-grid h-6 min-w-[34px] place-items-center rounded-[7px] px-1.5 text-xs font-bold ${LEVEL_TONE[level]}`}>{level}</span>;
}

function Gauge({ value, track = "#EEF2F8", children }: { value: number | null; track?: string; children: ReactNode }) {
  const fill = value == null ? 0 : Math.max(0, Math.min(10, value)) * 10;
  return (
    <div className="relative mx-auto mt-2 h-[106px] w-[200px]">
      <svg width="200" height="106" viewBox="0 0 200 106" aria-hidden>
        <path d="M 16 98 A 84 84 0 0 1 184 98" fill="none" stroke={track} strokeWidth="14" strokeLinecap="round" />
        {value != null && <path d="M 16 98 A 84 84 0 0 1 184 98" fill="none" stroke="#2563EB" strokeWidth="14" strokeLinecap="round" pathLength={100} strokeDasharray={`${fill} 100`} />}
      </svg>
      <div className="absolute inset-x-0 bottom-0.5 text-center">{children}</div>
    </div>
  );
}

/** Courses per level (bar + legend), in level order. Shared by the SPI card and the Skill Debt card. */
function LevelBar({ fs }: { fs: FinalSpiData }) {
  const levels = (["A+", "A", "B", "C", "D", "F", "Ab"] as FinalLevel[])
    .map((l) => [l, fs.courses.filter((c) => c.level === l).length] as const)
    .filter(([, n]) => n > 0);
  const total = levels.reduce((a, [, n]) => a + n, 0);
  if (total === 0) return null;
  return (
    <div className="grid min-w-0 gap-2.5">
      <span className="text-[13px] text-[#6B7280]">Courses by Level · {total}</span>
      <div className="flex h-6 gap-0.5 overflow-hidden rounded-[9px]" role="img" aria-label={levels.map(([l, n]) => `${l} ${plural(n, "course", "courses")}`).join(", ")}>
        {levels.map(([l, n]) => (
          <div key={l} style={{ flexGrow: n }} className={`grid min-w-[44px] basis-0 place-items-center whitespace-nowrap text-xs font-bold ${LEVEL_TONE[l]}`}>
            {l} · {n}
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-x-3.5 gap-y-1 text-xs text-[#6B7280]">
        {levels.map(([l]) => (
          <span key={l} className="inline-flex items-center gap-1.5">
            <i className={`inline-block h-2.5 w-2.5 rounded-[3px] ${LEVEL_TONE[l]}`} />
            {l} {LEVEL_RANGE[l]}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Hero layout: panel and level bar share the card 50 / 50 from lg up (no empty side, bar never stretched); stacked below. */
const HERO_GRID = "grid items-center gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] lg:gap-9";
/** The tinted panel of both cards: main value + caption on the left, status / action on the right, one centred line (stacked below sm). */
const HERO_ROW = "flex flex-col items-center gap-4 rounded-[14px] border px-6 py-5 text-center sm:flex-row sm:justify-between sm:gap-6 sm:text-left lg:min-h-[150px]";
const HERO_LABEL = "text-[11.5px] font-bold uppercase tracking-[0.06em]";

function FinalSpiCard({ fs }: { fs: FinalSpiData }) {
  if (fs.status === "spi") {
    return (
      <Card>
        <CardTitle icon={ICONS.chart}>Your SPI Score</CardTitle>
        <div className={`mt-3 ${HERO_GRID}`}>
          <div className={`${HERO_ROW} border-[#BFD3FF] bg-[#EAF1FF]`} data-hero="spi">
            <div className="flex flex-col items-center gap-2 sm:flex-row sm:gap-5">
              <Gauge value={fs.spi} track="#D3E0F7">
                <p className="text-[44px] font-extrabold leading-none tracking-tight tabular-nums text-[#1E40AF]">
                  {fs.spi!.toFixed(2)} <small className="text-[15px] font-medium tracking-normal text-[#6B7280]">/ 10</small>
                </p>
              </Gauge>
              <div className="grid gap-1">
                <p className={`${HERO_LABEL} text-[#1E40AF]`}>SPI</p>
                <p className="text-[13px] text-[#6B7280]">{fs.totalWeightedPoints} ÷ {fs.totalWeight} Credits</p>
              </div>
            </div>
            {fs.skillDebt.length === 0 && <Tag tone="green" className="shrink-0 !px-3 !py-1 !text-[13px]">No Skill Debt</Tag>}
          </div>
          <LevelBar fs={fs} />
        </div>
      </Card>
    );
  }
  // No Final written (or an on-hold result without debt rows): the plain gauge with the reason.
  return (
    <Card>
      <div className="mx-auto max-w-[280px]">
        <CardTitle icon={ICONS.chart}>Your SPI Score</CardTitle>
        <Gauge value={null}>
          <p className="text-[28px] font-extrabold text-[#B45309]">{fs.status === "no_fsa" ? "Not Available" : "On Hold"}</p>
        </Gauge>
        <p className="mt-2 text-center text-xs text-[#6B7280]">
          {fs.status === "no_fsa" ? "No Final Skill Assessment written" : "Clear your Skill Debt to get your SPI"}
        </p>
      </div>
    </Card>
  );
}

/** How long a student has to clear Skill Debt (popup and "How SPI Score Works"). */
const SKILL_DEBT_TIME_LIMIT = "Clear all Skill Debts within the next cycle.";

/** Score ranges of the levels (policy §3.2), for the level bar's legend. */
/** Same ranges as the "How SPI Score works" table (LEVEL_ROWS), without the spaces around the dash. */
const LEVEL_RANGE = Object.fromEntries(LEVEL_ROWS.map(([level, range]) => [level, range.replace(" – ", "–")])) as Record<FinalLevel, string>;

/** Skill Debt, shown in place of the SPI card: same hero shape, in red. Course names stay in View Details and the table. */
function SkillDebtCard({ fs, onOpen }: { fs: FinalSpiData; onOpen: () => void }) {
  const n = fs.skillDebt.length;
  return (
    <Card className="!border-[#FECDD3]">
      <h2 className="flex items-center gap-2.5 text-[18px] font-extrabold text-[#BE123C]">
        <Icon d={ICONS.shield} className="!h-[22px] !w-[22px]" />
        Skill Debt
      </h2>
      <div className={`mt-3 ${HERO_GRID}`}>
        <div className={`${HERO_ROW} border-[#FECDD3] bg-[#FFF1F2]`} data-hero="debt">
          <div className="flex flex-col items-center gap-2 sm:flex-row sm:gap-4">
            <p className="text-[64px] font-extrabold leading-none tabular-nums text-[#BE123C]">{n}</p>
            <div className="grid gap-1">
              <p className="text-[15px] font-bold text-[#9F1239]">{n === 1 ? "Course in Skill Debt" : "Courses in Skill Debt"}</p>
              <p className="text-[13px] text-[#6B7280]">Clear to get your SPI</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onOpen}
            className="inline-flex min-h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-[#BE123C] px-4 text-[13px] font-semibold text-white hover:bg-[#9F1239] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#BE123C]"
          >
            View Details ›
          </button>
        </div>
        <LevelBar fs={fs} />
      </div>
    </Card>
  );
}

/** The Skill Debt courses (F or Ab) with their Final score, and how to clear them. */
function SkillDebtDialog({ fs, onClose }: { fs: FinalSpiData; onClose: () => void }) {
  const courses = fs.courses.filter((c) => c.level === "F" || c.level === "Ab");
  const th = "px-3 py-2.5 text-left text-[11.5px] font-semibold text-[#0B1F4D]";
  const td = "border-t border-[#F1F4F9] px-3 py-3 align-middle";
  return (
    <Overlay onClose={onClose} className="place-items-center p-4">
      <div className="max-h-[90vh] w-full max-w-[640px] overflow-y-auto rounded-[18px] bg-white shadow-[0_24px_60px_rgba(11,31,77,0.25)]">
        <div className="flex items-center gap-3 border-b border-[#FECDD3] bg-gradient-to-b from-[#FFF7F8] to-[#FFF1F2] px-[22px] py-[18px]">
          <span className="text-[#BE123C]"><Icon d={ICONS.shield} className="!h-[26px] !w-[26px]" /></span>
          <div>
            <h2 className="text-lg font-bold text-[#0B1F4D]">Skill Debt · {plural(courses.length, "Course", "Courses")}</h2>
            <p className="mt-0.5 text-xs text-[#6B7280]">Clear these courses to get your SPI</p>
          </div>
          <CloseButton onClose={onClose} />
        </div>
        <div className="px-[22px] py-4">
          <div className="overflow-x-auto rounded-xl border border-[#E6ECF5]">
            <table className="w-full min-w-[440px] border-collapse text-[12.5px] tabular-nums">
              <thead className="bg-[#FFF1F2]">
                <tr>
                  <th className={th}>Course</th>
                  <th className={`${th} !text-center`}>Final Skill Assessment</th>
                  <th className={`${th} !text-center`}>Level</th>
                  <th className={`${th} !text-center`}>Credits</th>
                </tr>
              </thead>
              <tbody>
                {courses.map((c) => (
                  <tr key={c.name}>
                    <td className={`${td} font-medium text-[#0B1F4D]`}>{c.name}</td>
                    <td className={`${td} text-center`}><FinalScoreCell part={c.final} /></td>
                    <td className={`${td} text-center`}><LevelChip level={c.level!} /></td>
                    <td className={`${td} text-center font-semibold text-[#0B1F4D]`}>{c.weight ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3.5 rounded-[10px] bg-[#FFF1F2] px-3 py-2.5 text-[12.5px] font-semibold text-[#9F1239]">
            Re-attempt the Final Skill Assessment of each course and score 50% or more to clear it.
            <span className="mt-1 block"><strong className="font-bold">Time Limit:</strong> {SKILL_DEBT_TIME_LIMIT}</span>
          </p>
        </div>
      </div>
    </Overlay>
  );
}

function FinalScoreCell({ part }: { part: FinalPart | null }) {
  if (!part) return <span className="font-semibold text-[#94A3B8]" aria-label="No Final Skill Assessment">—</span>;
  if (part.state === "absent") return <Chip tone="red">Absent</Chip>;
  if (part.state === "awaited" || part.scorePct == null) return <Chip tone="purple">Awaited</Chip>;
  return <b className="text-[13.5px] font-semibold text-[#0B1F4D]">{part.scorePct}%</b>;
}

function FinalCourseTable({ fs, onOpenGuide }: { fs: FinalSpiData; onOpenGuide: () => void }) {
  // With Skill Debt the SPI is on hold: no Points × Credits or total, so the number can't be worked out on the page.
  const showCalc = fs.status === "spi";
  const full = finalMethod(fs) === "full";
  const th = "bg-[#EAF1FF] px-2.5 py-[9px] text-center text-[11.5px] font-semibold leading-tight text-[#0B1F4D]";
  const group = "bg-[#DCE6FB] px-2.5 py-2 text-xs font-bold text-[#0B1F4D]";
  const sep = "border-l border-[#C9D7F5]";
  const td = "border-t border-[#F1F4F9] px-2.5 py-2.5 text-center align-middle";
  const sub = "mt-0.5 block text-[10.5px] font-semibold text-[#2563EB]";
  return (
    <Card>
      <CardTitle icon={ICONS.book}>
        <span className="text-[15px]">{showCalc ? "Course-wise SPI" : "Course-wise Result"}</span>
      </CardTitle>
      <div className="mt-3 overflow-x-auto rounded-xl border border-[#E6ECF5]">
        <table className="w-full min-w-[720px] border-collapse text-[12.5px] tabular-nums">
          <thead>
            <tr>
              <th colSpan={2} className="bg-[#DCE6FB]" />
              <th colSpan={full ? 2 : 1} className={`${group} ${sep}`}>
                {full ? "Course Score" : "Final Skill Assessment"}
                <span className={sub}>{full ? "CQ 10 · MQ 15 · SA 25 · FSA 50" : "100%"}</span>
              </th>
              <th colSpan={showCalc ? 4 : 3} className={`${group} ${sep}`}>{showCalc ? "SPI Calculation" : "Course Result"}</th>
            </tr>
            <tr>
              <th className={th}>#</th>
              <th className={`${th} !text-left`}>Course</th>
              <th className={`${th} ${sep}`}>{full ? "FSA" : "Score"}</th>
              {full && <th className={th}>Course Score</th>}
              <th className={`${th} ${sep}`}>Level</th>
              <th className={th}>Points</th>
              <th className={th}>Credits</th>
              {showCalc && <th className={th}>Points × Credits</th>}
            </tr>
          </thead>
          <tbody>
            {fs.courses.map((c, i) => (
              <tr key={c.name}>
                <td className={td}>{i + 1}</td>
                <td className={`${td} !text-left font-medium text-[#0B1F4D]`}>{c.name}</td>
                <td className={`${td} ${sep}`}><FinalScoreCell part={c.final} /></td>
                {full && <td className={td}>{c.courseScore != null ? <b className="text-[13.5px] font-semibold text-[#0B1F4D]">{c.courseScore}%</b> : <span className="text-[#94A3B8]">—</span>}</td>}
                <td className={`${td} ${sep}`}>{c.level ? <LevelChip level={c.level} /> : <span className="text-[#94A3B8]">—</span>}</td>
                <td className={td}><b className="text-[#0B1F4D]">{c.points ?? "—"}</b></td>
                <td className={td}>
                  {c.weight == null ? <span className="text-[#94A3B8]">—</span> : <span className="inline-grid h-6 min-w-[26px] place-items-center rounded-[7px] bg-[#EAF1FF] px-1.5 font-bold text-[#2563EB]">{c.weight}</span>}
                </td>
                {showCalc && <td className={td}><b className="text-[#0B1F4D]">{c.weightedPoints ?? "—"}</b></td>}
              </tr>
            ))}
            {showCalc && (
              <tr className="bg-[#F8FAFF] font-bold text-[#0B1F4D]">
                <td className={`${td} !text-right`} colSpan={full ? 6 : 5}>Total</td>
                <td className={td}>{fs.totalWeight}</td>
                <td className={td}>{fs.totalWeightedPoints}</td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <div className="mt-3.5 flex flex-wrap items-center gap-3">
        {fs.status === "spi" && (
          <p className="rounded-[10px] bg-[#2563EB] px-3.5 py-2.5 text-[15px] font-bold text-white">
            SPI = Σ (Points × Credits) ÷ Σ Credits = {fs.totalWeightedPoints} ÷ {fs.totalWeight} = {fs.spi!.toFixed(2)}
          </p>
        )}
        {fs.status === "on_hold" && (
          <p className="rounded-[10px] bg-[#FFF1F2] px-3.5 py-2.5 text-[15px] font-bold text-[#BE123C]">Skill Debt: {plural(fs.skillDebt.length, "Course", "Courses")} · Clear to get your SPI</p>
        )}
        <button type="button" onClick={onOpenGuide} className="inline-flex items-center gap-1.5 text-[13px] font-semibold text-[#2563EB] underline underline-offset-[3px]">
          <Icon d={ICONS.info} className="!h-4 !w-4" />
          How SPI Score Works
        </button>
      </div>
    </Card>
  );
}

/** "How SPI Score works" for the Final-only semester: Final 100%, levels and points, the SPI and Skill Debt. */
function FinalSpiGuide({ full, onClose }: { full: boolean; onClose: () => void }) {
  const box = "rounded-[10px] bg-[#F3F7FE] px-3 py-2.5 text-[12.5px] text-[#0B1F4D]";
  const label = "mb-[3px] block text-[10.5px] font-semibold uppercase tracking-[0.04em] text-[#6B7280]";
  const h3 = "mb-3 flex items-center gap-2.5 text-base font-bold text-[#0B1F4D]";
  return (
    <Overlay onClose={onClose} className="place-items-center p-4">
      <div className="grid max-h-[88vh] w-full max-w-[680px] animate-page-in grid-rows-[auto_minmax(0,1fr)] overflow-hidden rounded-[18px] bg-white shadow-[0_24px_60px_rgba(11,31,77,0.25)]">
        <div className="flex items-center gap-3 border-b border-[#E6ECF5] px-[22px] py-[18px]">
          <span className="text-[#2563EB]"><Icon d={ICONS.doc} className="!h-6 !w-6" /></span>
          <div>
            <h2 className="text-lg font-bold text-[#0B1F4D]">How SPI Score Works</h2>
            <p className="mt-0.5 text-xs text-[#6B7280]">{full ? "Classroom Quizzes, Module Quizzes, Skill Assessments and the Final Skill Assessment." : "This semester's SPI is based on the Final Skill Assessment only."}</p>
          </div>
          <CloseButton onClose={onClose} />
        </div>
        <div className="overflow-y-auto px-[22px] pb-8 pt-1.5">
          <section className="border-b border-[#E6ECF5] py-5">
            <h3 className={h3}><span className="text-[#2563EB]"><Icon d={ICONS.calc} /></span>SPI Calculation</h3>
            <div className="grid gap-2 tabular-nums">
              <div className={box}>
                <span className={label}>Step 1 · Course</span>
                {full
                  ? "Course score = CQ × 10% + MQ × 15% + SA × 25% + FSA × 50% → Level and Points (a part below 50% earns 0; FSA below 50% is F)"
                  : "Final Skill Assessment score (100%) → Level and Points"}
              </div>
              <div className={box}><span className={label}>Step 2 · SPI</span>Σ (Points × Credits) ÷ Σ Credits</div>
            </div>
          </section>
          <section className="border-b border-[#E6ECF5] py-5">
            <h3 className={h3}><span className="text-[#2563EB]"><Icon d={ICONS.trophy} /></span>Skill Level &amp; Points</h3>
            <table className="w-full border-collapse text-[12.5px]">
              <tbody>
                {LEVEL_ROWS.map(([level, range, points]) => (
                  <tr key={level}>
                    <td className="w-[70px] border-b border-[#F1F4F9] px-2 py-[7px]"><LevelChip level={level as FinalLevel} /></td>
                    <td className="border-b border-[#F1F4F9] px-2 py-[7px]">{range}</td>
                    <td className="border-b border-[#F1F4F9] px-2 py-[7px] text-right font-semibold text-[#0B1F4D]">{points} Points</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <section className="py-5">
            <h3 className={h3}><span className="text-[#E11D48]"><Icon d={ICONS.shield} /></span>Skill Debt</h3>
            <ul className="grid list-disc gap-1.5 pl-5 text-[12.5px]">
              <li>F (Below 50%) or Ab (Absent) in a course is a Skill Debt.</li>
              <li>With a Skill Debt, your SPI is shown only after it is cleared.</li>
              <li>Re-attempt the Final Skill Assessment and score 50% or more to clear it.</li>
              <li><strong className="font-semibold text-[#0B1F4D]">Time Limit:</strong> {SKILL_DEBT_TIME_LIMIT}</li>
            </ul>
          </section>
        </div>
      </div>
    </Overlay>
  );
}

/* ------------------------------------------------------------------ */
/*  Page                                                              */
/* ------------------------------------------------------------------ */
/** `studentId` is set on the student's own report link; it shows "Raise a query". */
/**
 * `onSemester`: switches the report to another saved semester (the Semester menu in the header); `updating` while
 * that semester's report loads (the current one stays on screen).
 */
/** Popup events for Final SPI Analysis; never blocks the page (errors ignored). Staff views are not saved by the server. */
function sendFinalSpiView(studentId: string, semester: string, event: "shown" | "later" | "view") {
  void fetch(`/api/attendance/students/${encodeURIComponent(studentId)}/final-spi-view`, {
    method: "POST",
    credentials: "include",
    keepalive: true,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ semester, event }),
  }).catch(() => {});
}

/**
 * "Your SPI Is Out": to every student of a published Final SPI, whichever semester the report opens on, until the
 * student clicks View. View opens that semester's score card (or just closes when it is already on screen); Later (or
 * Escape / outside click) closes it for this visit.
 */
function FinalSpiNotice({ studentId, semester, onView, onLater }: { studentId: string; semester: string; onView: () => void; onLater: () => void }) {
  const sent = useRef(false);
  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    sendFinalSpiView(studentId, semester, "shown");
  }, [studentId, semester]);
  const later = () => {
    sendFinalSpiView(studentId, semester, "later");
    onLater();
  };
  const view = () => {
    sendFinalSpiView(studentId, semester, "view");
    onView();
  };
  return (
    <Overlay onClose={later} labelledBy="final-spi-notice-title" className="place-items-center p-4 backdrop-blur-[6px]">
      <div className="grid w-full max-w-[400px] justify-items-center gap-2.5 rounded-[20px] bg-white px-6 pb-5 pt-7 text-center shadow-[0_24px_60px_rgba(11,31,77,0.28)]">
        <span className="grid h-14 w-14 place-items-center rounded-full bg-[#EAF1FF] text-[#2563EB]"><Icon d={ICONS.trophy} className="!h-7 !w-7" /></span>
        <h2 id="final-spi-notice-title" className="mt-1 text-xl font-extrabold text-[#0B1F4D]">Your SPI Is Out</h2>
        <p className="text-[14px] text-[#6B7280]">
          Your SPI for <b className="font-bold text-[#0B1F4D]">{semester}</b> is ready.
        </p>
        <div className="mt-2 grid w-full gap-1.5">
          <button
            type="button"
            autoFocus
            onClick={view}
            className="min-h-11 w-full rounded-full bg-[#2563EB] px-5 text-[14px] font-bold text-white hover:bg-[#1D4FD8] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2563EB]"
          >
            View SPI Score Card
          </button>
          <button
            type="button"
            onClick={later}
            className="min-h-11 w-full rounded-full px-5 text-[14px] font-semibold text-[#6B7280] hover:bg-[#F3F7FE] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2563EB]"
          >
            Later
          </button>
        </div>
      </div>
    </Overlay>
  );
}

export default function StudentReportView({ data, studentId, onSemester, updating }: { data: StudentScorecard; studentId?: string; onSemester?: (semester: string) => void; updating?: boolean }) {
  const [attentionOpen, setAttentionOpen] = useState(false);
  const [guideOpen, setGuideOpen] = useState(false);
  const [queryOpen, setQueryOpen] = useState(false);
  const [debtOpen, setDebtOpen] = useState(false);
  const fs = data.finalSpi;
  // Closed for the rest of this visit (the server shows it again next visit until the score card is opened).
  const [noticeClosed, setNoticeClosed] = useState<string | null>(null);
  const notice = data.finalSpiNotice && onSemester && noticeClosed !== data.finalSpiNotice.semester ? data.finalSpiNotice : null;
  const midSemester = !fs && !spiReady(data);
  const ended = data.semesterStatus === "ended";
  const canQuery = FEATURES.raiseQuery && Boolean(studentId) && data.courses.length > 0 && !ended;
  return (
    <div className="min-h-screen bg-[#F4F7FD] text-[13px] text-[#334155]" style={{ fontFamily: '"Inter", system-ui, sans-serif' }}>
      <main aria-busy={updating} className={`mx-auto grid max-w-[1480px] grid-cols-[minmax(0,1fr)] gap-4 px-4 py-[22px] transition-opacity motion-reduce:transition-none sm:px-8 ${canQuery ? "pb-24" : ""} ${updating ? "opacity-60" : ""}`}>
        <header className="flex flex-wrap items-center gap-3.5">
          <span className="text-[#2563EB]"><Icon d={ICONS.chart} className="!h-8 !w-8" /></span>
          <div>
            <h1 className="text-[22px] font-bold text-[#0B1F4D]">{midSemester ? "NIAT – SPI Progress Report" : "NIAT – SPI Student Score Card"}</h1>
            <p className="mt-0.5 text-[13px]">
              Skill Performance Index{ended ? " · Semester Ended" : midSemester ? " · Semester in Progress" : ""}
            </p>
          </div>
          <div className="ml-auto flex flex-col items-end gap-1.5">
            <p className="text-[17px] font-bold text-[#0B1F4D]">{data.studentName}</p>
            <SemesterBadge data={data} onSemester={onSemester} updating={updating} />
          </div>
        </header>

        {SHOW_DATA_FIX_NOTE && !fs && (
          <p className="flex items-start gap-[7px] justify-self-start rounded-lg bg-[#EAF1FF] px-2.5 py-1.5 text-[11.5px] text-[#0B1F4D] sm:items-center">
            <span className="shrink-0 text-[#2563EB]"><Icon d={ICONS.info} className="!h-[15px] !w-[15px]" /></span>
            {DATA_FIX_NOTE_TEXT}
          </p>
        )}

        {fs ? (
          <>
            <BasisNote method={finalMethod(fs)} blinkKey={`${data.studentId ?? ""}|${(data.semester ?? data.semesterTitle ?? "").trim()}`} />
            {/* Skill Debt: the debt card alone (no "On hold" SPI card). Otherwise the SPI card. */}
            {fs.skillDebt.length > 0 ? <SkillDebtCard fs={fs} onOpen={() => setDebtOpen(true)} /> : <FinalSpiCard fs={fs} />}
            <FinalCourseTable fs={fs} onOpenGuide={() => setGuideOpen(true)} />
          </>
        ) : (
          <>
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-[1.15fr_1fr_1fr]">
              <SpiCard data={data} />
              <AttendanceCard attendance={data.attendance} />
              <NeedsAttentionCard data={data} onOpen={() => setAttentionOpen(true)} />
            </div>

            <CourseTable data={data} onOpenGuide={() => setGuideOpen(true)} />

            <CurrentStatus data={data} />
          </>
        )}
      </main>

      {/* Floating, so it is visible without scrolling; the bottom padding keeps it off the last table row. */}
      {canQuery && (
        <button
          type="button"
          onClick={() => setQueryOpen(true)}
          className="fixed bottom-5 right-5 z-40 inline-flex min-h-11 items-center gap-2 rounded-full bg-[#2563EB] px-5 text-[13px] font-semibold text-white shadow-[0_8px_20px_rgba(37,99,235,0.35)] hover:bg-[#1D4ED8] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#2563EB] sm:bottom-6 sm:right-6"
        >
          <Icon d={ICONS.chat} className="!h-4 !w-4" />
          Raise a query
        </button>
      )}

      {attentionOpen && <NeedsAttentionDialog data={data} onClose={() => setAttentionOpen(false)} />}
      {debtOpen && fs && <SkillDebtDialog fs={fs} onClose={() => setDebtOpen(false)} />}
      {notice && (
        <FinalSpiNotice
          studentId={data.studentId}
          semester={notice.semester}
          onLater={() => setNoticeClosed(notice.semester)}
          onView={() => {
            setNoticeClosed(notice.semester);
            if (notice.semester !== (data.semester ?? data.semesterTitle ?? "").trim()) onSemester!(notice.semester);
          }}
        />
      )}
      {guideOpen && (fs ? <FinalSpiGuide full={finalMethod(fs) === "full"} onClose={() => setGuideOpen(false)} /> : <SpiGuide data={data} onClose={() => setGuideOpen(false)} />)}
      {queryOpen && studentId && (
        <RaiseQueryForm
          studentId={studentId}
          subjects={data.courses.map((c) => c.name)}
          onSent={() => undefined}
          onClose={() => setQueryOpen(false)}
        />
      )}
    </div>
  );
}
