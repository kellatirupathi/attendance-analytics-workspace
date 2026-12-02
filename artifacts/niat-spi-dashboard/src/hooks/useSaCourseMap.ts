import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

/** One Skill Assessment course → report course row (api-server saCourseMapAdminModel.ts MappingRow). */
export interface SaCourseMapRow {
  college: string;
  batch: string;
  semester: string;
  saCourse: string;
  reportCourse: string | null;
  status: string;
  mainSaCount: number;
  /** Final Skill Assessments held; null = not counted yet (filled by the next report sync). */
  finalCount: number | null;
  students: number;
  lastSaDate: string | null;
  /** This semester is on the batch's live reports. */
  current: boolean;
  /** Courses on the saved reports of this college, batch and semester. */
  options: string[];
  editable: boolean;
}

export const SA_MAP_KEY = ["admin-sa-course-map"];
export const SA_MAP_SUMMARY_KEY = ["admin-sa-course-map-summary"];

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export type AssessmentKind = "all" | "sa" | "fsa";
export type MapStatusFilter = "to-confirm" | "mapped" | "all";
export type SemesterPeriod = "running" | "ended" | "all";

export interface SaCourseMapQuery {
  kind: AssessmentKind;
  status: MapStatusFilter;
  college: string;
  batch: string;
  semester: string;
  period: SemesterPeriod;
  q: string;
  page: number;
  pageSize: number;
}

/** One page of rows, filtered on the server (api-server saCourseMapAdminModel.ts pageMappingRows). */
export interface SaCourseMapPage {
  rows: SaCourseMapRow[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  counts: { status: Record<MapStatusFilter, number>; kind: Record<AssessmentKind, number> };
  options: { colleges: string[]; batches: string[]; semesters: string[] };
  toConfirm: number;
}

export function saCourseMapParams(q: SaCourseMapQuery): string {
  const p = new URLSearchParams({ kind: q.kind, status: q.status, period: q.period, page: String(q.page), pageSize: String(q.pageSize) });
  if (q.college) p.set("college", q.college);
  if (q.batch) p.set("batch", q.batch);
  if (q.semester) p.set("semester", q.semester);
  if (q.q.trim()) p.set("q", q.q.trim());
  return p.toString();
}

export function useSaCourseMap(q: SaCourseMapQuery, enabled = true) {
  const params = saCourseMapParams(q);
  return useQuery({
    queryKey: [...SA_MAP_KEY, params],
    enabled,
    // Keep the last page on screen while the next one loads (no flash of skeleton rows on every filter change).
    placeholderData: (prev) => prev,
    queryFn: async () => json<SaCourseMapPage>(await fetch(`/api/admin/sa-course-map?${params}`, { credentials: "include" })),
  });
}

/** Admin / Super Admin only (`enabled` false for other roles): rows waiting to be confirmed, for the menu badge. */
export function useSaCourseMapSummary(enabled: boolean) {
  return useQuery({
    queryKey: SA_MAP_SUMMARY_KEY,
    enabled,
    refetchInterval: 5 * 60_000,
    refetchOnWindowFocus: true,
    queryFn: async () => json<{ toConfirm: number }>(await fetch("/api/admin/sa-course-map/summary", { credentials: "include" })),
  });
}

export function useSaveSaCourseMapping() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { college: string; batch: string; saCourse: string; reportCourse: string | null }) =>
      json<SaCourseMapRow>(
        await fetch("/api/admin/sa-course-map", {
          method: "PATCH",
          credentials: "include",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(input),
        }),
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: SA_MAP_KEY });
      void queryClient.invalidateQueries({ queryKey: SA_MAP_SUMMARY_KEY });
    },
  });
}
