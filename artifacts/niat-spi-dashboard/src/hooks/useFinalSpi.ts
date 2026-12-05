import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

/** api-server fsaOnlySpi.ts SpiMethod. */
export type SpiMethod = "fsa_only" | "full";

export const METHOD_LABEL: Record<SpiMethod, string> = { fsa_only: "FSA only", full: "Full" };
export const METHOD_DETAIL: Record<SpiMethod, string> = { fsa_only: "FSA 100%", full: "CQ 10 · MQ 15 · SA 25 · FSA 50" };

/** api-server finalSpiStore.ts FinalSpiRun: one published version. */
export interface FinalSpiRun {
  id: number;
  createdAt: string;
  createdBy: string | null;
  rulesVersion: string;
  method: SpiMethod;
  students: number;
  withSpi: number;
  onHold: number;
  noFsa: number;
  note: string | null;
}

/** One college + batch + semester with Final Skill Assessment data (finalSpiStore.ts FinalSpiScopeRow). */
export interface FinalSpiScope {
  college: string;
  batch: string;
  semester: string;
  fsaFrom: string | null;
  fsaTo: string | null;
  fsaCourses: number;
  fsaStudents: number;
  fsaWrittenStudents: number;
  /** Which semester courses had an FSA (api-server finalCourseCoverage.ts). Missing on an older server. */
  coverage?: FinalCourseCoverage;
  semesterEnd: string | null;
  ended: boolean;
  /** Set for the batch, else the newest version's; null = not decided. */
  method: SpiMethod | null;
  methodSet: boolean;
  /** Newest first: students see runs[0]. */
  runs: FinalSpiRun[];
}

/** api-server finalCourseCoverage.ts FinalCourseCoverage. */
export interface FinalCourseCoverage {
  courses: string[];
  held: string[];
  notHeld: string[];
  notMapped: string[];
}

/** api-server fsaOnlySpi.ts FinalSpiStats. */
export interface FinalSpiStats {
  students: number;
  withSpi: number;
  onHold: number;
  noFsa: number;
  cohort: number;
  spiAtLeast7: number;
  spiAtLeast7Pct: number | null;
  fsaWritten: number;
  fsaPassed: number;
  fsaAbsent: number;
  passRatePct: number | null;
  courses: { name: string; written: number; passed: number; absent: number; passRatePct: number | null }[];
}

export interface FinalSpiStudentRow {
  studentId: string;
  /** From the student's saved report for that semester; null when there is none. */
  name?: string | null;
  section?: string | null;
  status: "spi" | "on_hold" | "no_fsa";
  spi: number | null;
  skillDebt: { name: string; level: "F" | "Ab" }[];
}

export interface FinalSpiPreview {
  method: SpiMethod;
  stats: FinalSpiStats;
  unmatchedFinalCourses: string[];
  finalWithoutReport: number;
  rows: FinalSpiStudentRow[];
  csv: string;
}

export interface FinalSpiVersion {
  runId: number;
  method: SpiMethod;
  stats: FinalSpiStats;
  rows: FinalSpiStudentRow[];
}

export type ScopeKey = Pick<FinalSpiScope, "college" | "batch" | "semester">;

const KEY = ["final-spi"];

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

const send = (method: "POST" | "PUT", url: string, body: unknown) =>
  fetch(url, { method, credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

const scopeOnly = (s: ScopeKey): ScopeKey => ({ college: s.college, batch: s.batch, semester: s.semester });

export function useFinalSpiScopes(enabled = true) {
  return useQuery({
    queryKey: KEY,
    enabled,
    queryFn: async () => json<{ rows: FinalSpiScope[] }>(await fetch("/api/admin/final-spi", { credentials: "include" })),
  });
}

/** A published version's numbers and students; off while there is none. */
export function useFinalSpiVersion(runId: number | null) {
  return useQuery({
    queryKey: [...KEY, "version", runId],
    enabled: runId != null,
    staleTime: 5 * 60_000,
    queryFn: async () => json<FinalSpiVersion>(await fetch(`/api/admin/final-spi/runs/${runId}`, { credentials: "include" })),
  });
}

export function usePreviewFinalSpi() {
  return useMutation({
    mutationFn: async ({ scope, method }: { scope: ScopeKey; method?: SpiMethod }) =>
      json<FinalSpiPreview>(await send("POST", "/api/admin/final-spi/preview", { ...scopeOnly(scope), method })),
  });
}

export function useCompareFinalSpi() {
  return useMutation({
    mutationFn: async (scope: ScopeKey) => json<Record<SpiMethod, FinalSpiStats>>(await send("POST", "/api/admin/final-spi/compare", scopeOnly(scope))),
  });
}

export function useSetFinalSpiMethod() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ scope, method }: { scope: ScopeKey; method: SpiMethod | null }) =>
      json<{ ok: true }>(await send("PUT", "/api/admin/final-spi/method", { ...scopeOnly(scope), method })),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
  });
}

export function usePublishFinalSpi() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: ScopeKey & { note?: string; allowPartial?: boolean }) =>
      json<{ runId: number; students: number; withSpi: number; onHold: number; noFsa: number }>(
        await send("POST", "/api/admin/final-spi/publish", { ...scopeOnly(input), note: input.note, allowPartial: input.allowPartial === true }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
  });
}
