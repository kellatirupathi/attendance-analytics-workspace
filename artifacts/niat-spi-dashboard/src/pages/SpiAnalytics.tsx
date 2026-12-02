/* ------------------------------------------------------------------ */
/*  SPI Analytics (left menu; was "SPI Quiz"): two tabs, the link     */
/*  keeps the tab (?tab=final).                                        */
/*  SPI Quiz Analysis: the quick quiz before the student report.       */
/*  Final SPI Analysis: who saw their published Final SPI.             */
/* ------------------------------------------------------------------ */
import { lazy, Suspense, useRef, type KeyboardEvent } from "react";
import { useLocation, useSearch } from "wouter";
import { cn } from "@/lib/utils";
import { FOCUS_RING } from "@/components/assessments/parts";
import SpiQuizAnalytics from "@/pages/SpiQuizAnalytics";

const FinalSpiAnalytics = lazy(() => import("@/pages/FinalSpiAnalytics"));

type Tab = "quiz" | "final";
const TABS: { id: Tab; label: string }[] = [
  { id: "quiz", label: "SPI Quiz Analysis" },
  { id: "final", label: "Final SPI Analysis" },
];

function AnalyticsTabs({ value, onChange }: { value: Tab; onChange: (next: Tab) => void }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    e.preventDefault();
    const i = TABS.findIndex((t) => t.id === value);
    const next = (i + (e.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length;
    onChange(TABS[next]!.id);
    refs.current[next]?.focus();
  };
  return (
    <div role="tablist" aria-label="SPI Analytics" onKeyDown={onKey} className="inline-flex gap-1 rounded-xl bg-slate-100 p-1">
      {TABS.map((t, i) => (
        <button
          key={t.id}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="tab"
          id={`spi-analytics-tab-${t.id}`}
          aria-selected={value === t.id}
          tabIndex={value === t.id ? 0 : -1}
          onClick={() => onChange(t.id)}
          className={cn(
            "min-h-10 rounded-lg px-4 text-sm font-semibold transition-colors",
            value === t.id ? "bg-white text-brand-800 shadow-sm" : "text-slate-600 hover:text-slate-900",
            FOCUS_RING,
          )}
        >
          {t.label}
        </button>
      ))}
    </div>
  );
}

export default function SpiAnalytics() {
  const search = useSearch();
  const [location, setLocation] = useLocation();
  const tab: Tab = new URLSearchParams(search).get("tab") === "final" ? "final" : "quiz";
  const pick = (next: Tab) => setLocation(next === "final" ? `${location}?tab=final` : location, { replace: true });
  const tabs = <AnalyticsTabs value={tab} onChange={pick} />;
  return (
    <div role="tabpanel" aria-labelledby={`spi-analytics-tab-${tab}`}>
      {tab === "final" ? (
        <Suspense fallback={null}>
          <FinalSpiAnalytics tabs={tabs} />
        </Suspense>
      ) : (
        <SpiQuizAnalytics tabs={tabs} />
      )}
    </div>
  );
}
