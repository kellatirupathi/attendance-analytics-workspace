import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

/** api-server finalSpiStore.ts FinalSpiRun. */
export interface FinalSpiRun {
  id: number;
  createdAt: string;
  createdBy: string | null;
  rulesVersion: string;
  students: number;
  withSpi: number;
  onHold: number;
  noFsa: number;
  note: string | null;
  isFinal: boolean;
  finalizedAt: string | null;
  finalizedBy: string | null;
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
  semesterEnd: string | null;
  ended: boolean;
  runs: FinalSpiRun[];
}

export interface FinalSpiPreview {
  students: number;
  withSpi: number;
  onHold: number;
  noFsa: number;
  averageSpi: number | null;
  unmatchedFinalCourses: string[];
  finalWithoutReport: number;
  csv: string;
}

export type ScopeKey = Pick<FinalSpiScope, "college" | "batch" | "semester">;

const KEY = ["admin-final-spi"];

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error || `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export function useFinalSpiScopes() {
  return useQuery({
    queryKey: KEY,
    queryFn: async () => json<{ rows: FinalSpiScope[] }>(await fetch("/api/admin/final-spi", { credentials: "include" })),
  });
}

export function usePreviewFinalSpi() {
  return useMutation({ mutationFn: async (scope: ScopeKey) => json<FinalSpiPreview>(await post("/api/admin/final-spi/preview", scope)) });
}

export function useGenerateFinalSpi() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: ScopeKey & { note?: string }) =>
      json<{ runId: number; students: number; withSpi: number; onHold: number; noFsa: number }>(await post("/api/admin/final-spi/generate", input)),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
  });
}

export function useMarkFinalSpiRun() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (runId: number) => json<{ ok: true }>(await post(`/api/admin/final-spi/runs/${runId}/final`, {})),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: KEY }),
  });
}
