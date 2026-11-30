import React, { useState } from "react";
import { Download, Eye, Lock, Sparkles } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import {
  useFinalSpiScopes,
  useGenerateFinalSpi,
  useMarkFinalSpiRun,
  usePreviewFinalSpi,
  type FinalSpiPreview,
  type FinalSpiScope,
} from "@/hooks/useFinalSpi";
import { PageHeader } from "@/components/PageHeader";
import { TableShell } from "@/components/DataTable";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

const HEAD = "h-11 px-3 text-[11px] font-semibold uppercase tracking-wider text-gray-600";
const scopeKey = (s: FinalSpiScope) => `${s.college}\t${s.batch}\t${s.semester}`;
const day = (iso: string | null) =>
  iso ? new Date(iso.length <= 10 ? `${iso}T00:00:00` : iso).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—";

function downloadCsv(csv: string, name: string) {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

const fileName = (s: FinalSpiScope, suffix: string) => `final-spi-${s.college}-${s.batch}-${s.semester}-${suffix}.csv`.replace(/[^A-Za-z0-9.-]+/g, "-");

/**
 * Admin → Final SPI (Super Admin): SPI from the Final Skill Assessment only, per college + batch + semester.
 * Lists every batch with Final data; Generate works only once the semester has ended; a run can be marked final.
 */
export default function AdminFinalSpi() {
  const { data, isLoading, isError, error } = useFinalSpiScopes();
  const rows = data?.rows ?? [];
  const { toast } = useToast();
  const preview = usePreviewFinalSpi();
  const generate = useGenerateFinalSpi();
  const markFinal = useMarkFinalSpiRun();
  const [previewOf, setPreviewOf] = useState<{ scope: FinalSpiScope; data: FinalSpiPreview } | null>(null);
  const [confirmOf, setConfirmOf] = useState<FinalSpiScope | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const runPreview = async (scope: FinalSpiScope) => {
    setBusy(`preview:${scopeKey(scope)}`);
    try {
      setPreviewOf({ scope, data: await preview.mutateAsync(scope) });
    } catch (e) {
      toast({ title: "Preview failed", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  const runGenerate = async () => {
    if (!confirmOf) return;
    const scope = confirmOf;
    setBusy(`generate:${scopeKey(scope)}`);
    try {
      const r = await generate.mutateAsync({ college: scope.college, batch: scope.batch, semester: scope.semester, note: note.trim() || undefined });
      toast({ title: `SPI generated (run #${r.runId})`, description: `${r.withSpi} with SPI · ${r.onHold} on hold · ${r.noFsa} no FSA` });
      setConfirmOf(null);
      setNote("");
    } catch (e) {
      toast({ title: "Not generated", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  const runMarkFinal = async (runId: number) => {
    if (!window.confirm(`Mark run #${runId} as final? Student reports will keep showing this run even if SPI is generated again.`)) return;
    setBusy(`final:${runId}`);
    try {
      await markFinal.mutateAsync(runId);
      toast({ title: `Run #${runId} marked final` });
    } catch (e) {
      toast({ title: "Not marked final", description: (e as Error).message, variant: "destructive" });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex min-w-0 flex-col">
      <PageHeader
        badge="Administration"
        title="Final SPI (FSA only)"
        subtitle="SPI from the Final Skill Assessment only, for batches whose semester has ended. Attendance, quizzes and Skill Assessments are not counted."
      />

      <TableShell className="mt-3 min-w-0">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="border-b border-gray-200 bg-gray-50 hover:bg-gray-50">
                <TableHead className={HEAD}>College</TableHead>
                <TableHead className={HEAD}>Batch</TableHead>
                <TableHead className={HEAD}>Semester</TableHead>
                <TableHead className={HEAD}>FSA held</TableHead>
                <TableHead className={cn(HEAD, "text-right")}>FSA written</TableHead>
                <TableHead className={HEAD}>Semester ends</TableHead>
                <TableHead className={HEAD}>Last run</TableHead>
                <TableHead className={cn(HEAD, "text-right")}>Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {isLoading &&
                Array.from({ length: 4 }, (_, i) => (
                  <TableRow key={i}>
                    <TableCell colSpan={8}><Skeleton className="h-6 w-full" /></TableCell>
                  </TableRow>
                ))}
              {isError && (
                <TableRow>
                  <TableCell colSpan={8} className="py-8 text-center text-sm text-red-600">{(error as Error)?.message ?? "Failed to load"}</TableCell>
                </TableRow>
              )}
              {!isLoading && !isError && rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={8} className="py-8 text-center text-sm text-slate-500">No Final Skill Assessment data yet.</TableCell>
                </TableRow>
              )}
              {rows.map((s) => {
                const key = scopeKey(s);
                const last = s.runs[0];
                const final = s.runs.find((r) => r.isFinal);
                return (
                  <TableRow key={key} className="align-top">
                    <TableCell className="px-3 py-3 font-medium text-slate-900">{s.college}</TableCell>
                    <TableCell className="px-3 py-3">{s.batch}</TableCell>
                    <TableCell className="px-3 py-3">{s.semester}</TableCell>
                    <TableCell className="px-3 py-3">{s.fsaFrom === s.fsaTo ? day(s.fsaFrom) : `${day(s.fsaFrom)} – ${day(s.fsaTo)}`}</TableCell>
                    <TableCell className="px-3 py-3 text-right tabular-nums">{s.fsaWrittenStudents} / {s.fsaStudents}</TableCell>
                    <TableCell className="px-3 py-3">
                      <span className="block">{day(s.semesterEnd)}</span>
                      <span className={cn("mt-1 inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold", s.ended ? "bg-emerald-50 text-emerald-700" : "bg-amber-50 text-amber-700")}>
                        {s.ended ? "Ended" : "Running"}
                      </span>
                    </TableCell>
                    <TableCell className="px-3 py-3 text-sm">
                      {last ? (
                        <>
                          <span className="block font-medium text-slate-900">
                            #{last.id} · {day(last.createdAt)}
                            {last.isFinal && <span className="ml-2 rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-semibold text-blue-700">Final</span>}
                          </span>
                          <span className="block text-slate-600">{last.withSpi} SPI · {last.onHold} on hold · {last.noFsa} no FSA</span>
                          {final && final.id !== last.id && <span className="block text-[12px] text-blue-700">Reports show final run #{final.id}</span>}
                        </>
                      ) : (
                        <span className="text-slate-500">Not generated</span>
                      )}
                    </TableCell>
                    <TableCell className="px-3 py-3">
                      <div className="flex flex-wrap justify-end gap-2">
                        <Button variant="outline" size="sm" onClick={() => runPreview(s)} disabled={busy != null}>
                          <Eye className="mr-1.5 h-4 w-4" aria-hidden />
                          {busy === `preview:${key}` ? "Working…" : "Preview"}
                        </Button>
                        <Button size="sm" onClick={() => setConfirmOf(s)} disabled={busy != null || !s.ended} title={s.ended ? undefined : "Available once the semester has ended"}>
                          <Sparkles className="mr-1.5 h-4 w-4" aria-hidden />
                          Generate SPI
                        </Button>
                        {last && !last.isFinal && (
                          <Button variant="outline" size="sm" onClick={() => runMarkFinal(last.id)} disabled={busy != null}>
                            <Lock className="mr-1.5 h-4 w-4" aria-hidden />
                            Mark final
                          </Button>
                        )}
                        {last && (
                          <Button variant="ghost" size="sm" asChild>
                            <a href={`/api/admin/final-spi/runs/${last.id}/csv`}>
                              <Download className="mr-1.5 h-4 w-4" aria-hidden />
                              CSV
                            </a>
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      </TableShell>

      <Dialog open={previewOf != null} onOpenChange={(o) => !o && setPreviewOf(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Preview: nothing is saved</DialogTitle>
            <DialogDescription>{previewOf ? `${previewOf.scope.college} · ${previewOf.scope.batch} · ${previewOf.scope.semester}` : ""}</DialogDescription>
          </DialogHeader>
          {previewOf && (
            <div className="grid gap-3 text-sm">
              <dl className="grid grid-cols-2 gap-2">
                {[
                  ["Students", previewOf.data.students],
                  ["SPI", previewOf.data.withSpi],
                  ["On hold (Skill Debt)", previewOf.data.onHold],
                  ["No FSA", previewOf.data.noFsa],
                  ["Average SPI (with SPI)", previewOf.data.averageSpi ?? "—"],
                ].map(([label, value]) => (
                  <div key={String(label)} className="rounded-lg border border-slate-200 px-3 py-2">
                    <dt className="text-[12px] text-slate-600">{label}</dt>
                    <dd className="text-lg font-bold text-slate-900">{value}</dd>
                  </div>
                ))}
              </dl>
              {previewOf.data.unmatchedFinalCourses.length > 0 && (
                <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-800">
                  FSA courses not mapped to a report course: {previewOf.data.unmatchedFinalCourses.join(", ")}. Map them on SA Course Mapping first.
                </p>
              )}
              {previewOf.data.finalWithoutReport > 0 && (
                <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-800">{previewOf.data.finalWithoutReport} students wrote an FSA but have no saved report for this semester.</p>
              )}
            </div>
          )}
          <DialogFooter>
            {previewOf && (
              <Button variant="outline" onClick={() => downloadCsv(previewOf.data.csv, fileName(previewOf.scope, "preview"))}>
                <Download className="mr-1.5 h-4 w-4" aria-hidden />
                Download CSV
              </Button>
            )}
            <Button onClick={() => setPreviewOf(null)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={confirmOf != null} onOpenChange={(o) => !o && busy == null && setConfirmOf(null)}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Generate SPI from the Final Skill Assessment only?</DialogTitle>
            <DialogDescription>{confirmOf ? `${confirmOf.college} · ${confirmOf.batch} · ${confirmOf.semester}` : ""}</DialogDescription>
          </DialogHeader>
          <ul className="list-disc space-y-1 pl-5 text-sm text-slate-700">
            <li>Each course's level and points come from its FSA score. Attendance, quizzes and Skill Assessments are not counted.</li>
            <li>A student with F or Ab in any course gets "SPI on hold" (Skill Debt).</li>
            <li>Students see it on their report straight away. Earlier runs are kept.</li>
          </ul>
          <div className="grid gap-1.5">
            <Label htmlFor="final-spi-note">Note (optional)</Label>
            <Textarea id="final-spi-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} rows={2} placeholder="e.g. Approved by Academics on 30 Nov" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOf(null)} disabled={busy != null}>Cancel</Button>
            <Button onClick={runGenerate} disabled={busy != null}>{busy?.startsWith("generate:") ? "Generating…" : "Generate SPI"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
