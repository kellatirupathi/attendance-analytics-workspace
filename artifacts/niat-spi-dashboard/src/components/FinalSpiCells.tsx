import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Pill } from "@/components/assessments/quiz/quizParts";
import type { FinalSpiBrief } from "@/lib/directoryReport";

/**
 * Table cells for the Final Skill Assessment (FSA) and the published Final SPI, shared by the Student Directory and
 * the SPI Record. Only published Final SPI versions reach these cells (never a Preview), and an on-hold student's
 * number is never sent.
 */

const chip = "inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-center text-xs font-semibold";

/** Value on top, its small label (Final / Ab) under it: keeps the columns narrow. */
export const stack = "inline-flex flex-col items-end gap-0.5";

export const BASIS_LABEL: Record<FinalSpiBrief["method"], string> = { fsa_only: "FSA only", full: "Full" };

/** A student's FSA: the average of the written course scores; "Absent" when every held one was missed; else "Awaited". */
export function FsaCell({ value, absent = 0 }: { value: number | null | undefined; absent?: number }) {
  if (value != null) {
    return (
      <span className="inline-flex flex-col items-end gap-0.5" title={absent > 0 ? `Absent in ${absent} course${absent === 1 ? "" : "s"}` : undefined}>
        <Pill metric="avg" value={value} />
        {absent > 0 && <span className="text-[11px] font-semibold leading-3 text-red-700">{absent} Ab</span>}
      </span>
    );
  }
  if (absent > 0) return <span className={cn(chip, "bg-red-50 text-red-700")}>Absent</span>;
  return <span className={cn(chip, "bg-slate-100 text-slate-500")}>Awaited</span>;
}

/** SPI pill colours (same bands as the Student Directory's SPI). */
export function spiTone(value: number): string {
  return value >= 7 ? "bg-emerald-50 text-emerald-700" : value >= 4.5 ? "bg-amber-50 text-amber-700" : "bg-red-50 text-red-700";
}

/** The small "Final" tag under a published Final SPI (its title names the basis: FSA only / Full). */
export function FinalTag({ method }: { method?: FinalSpiBrief["method"] }) {
  return (
    <span
      title={method ? `Final SPI · ${BASIS_LABEL[method]}` : "Final SPI"}
      className="rounded border border-violet-200 bg-violet-50 px-1 text-[11px] font-semibold leading-[14px] text-violet-700"
    >
      Final
    </span>
  );
}

/**
 * A published Final SPI: the number with a "Final" tag, "On hold" (Skill Debt, number hidden) or "No FSA".
 * Without one, `fallback` (e.g. the expected SPI) is shown.
 */
export function FinalSpiCell({ final, fallback }: { final: FinalSpiBrief | null | undefined; fallback?: ReactNode }) {
  if (!final) return <>{fallback ?? <span className="text-slate-400">–</span>}</>;
  if (final.status === "on_hold") {
    return (
      <span className={stack}>
        <span className={cn(chip, "bg-amber-50 text-amber-800")} title="Final SPI on hold: Skill Debt">On hold</span>
        <FinalTag method={final.method} />
      </span>
    );
  }
  if (final.status === "no_fsa" || final.spi == null) {
    return (
      <span className={stack}>
        <span className={cn(chip, "bg-slate-100 text-slate-600")} title="No Final Skill Assessment written">No FSA</span>
        <FinalTag method={final.method} />
      </span>
    );
  }
  return (
    <span className={stack}>
      <span className={cn(chip, "min-w-[3rem] font-bold tabular-nums", spiTone(final.spi))}>{final.spi.toFixed(2)}</span>
      <FinalTag method={final.method} />
    </span>
  );
}
