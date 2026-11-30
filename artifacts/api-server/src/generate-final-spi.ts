/**
 * FSA-only SPI from the Replit Shell (the same thing Admin → Final SPI does):
 *
 *   pnpm --filter @workspace/api-server run spi:final
 *       lists every college + batch + semester with Final Skill Assessment data, its end date and runs
 *   pnpm --filter @workspace/api-server run spi:final -- --college "Annamacharya University" --batch "Annamacharya University Batch -1" --semester "Semester 3" [--csv out.csv]
 *       dry run of one batch: prints the numbers, saves nothing
 *   ... same with --write [--note "first run"]
 *       saves a new run (insert only; refused when the semester has not ended)
 *
 * Uses the database of the environment it runs in (helium in Dev, Prod in production) and BigQuery.
 */
import { writeFileSync } from "node:fs";
import { pool } from "@workspace/db";
import { computeScope, generateFinalSpi, listFinalSpiScopes } from "./lib/finalSpiStore.js";
import { finalSpiCsv } from "./lib/fsaOnlySpi.js";

const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main() {
  const college = arg("--college");
  const batch = arg("--batch");
  const semester = arg("--semester");
  if (!college || !batch || !semester) {
    for (const s of await listFinalSpiScopes()) {
      const last = s.runs[0];
      console.log(
        `${s.college} | ${s.batch} | ${s.semester} · FSA ${s.fsaFrom ?? "?"} · ${s.fsaStudents} students · ends ${s.semesterEnd ?? "?"} (${s.ended ? "ended" : "running"})` +
          (last ? ` · last run #${last.id} ${last.createdAt.slice(0, 16)} SPI ${last.withSpi} / on hold ${last.onHold}${last.isFinal ? " FINAL" : ""}` : " · not generated"),
      );
    }
    return;
  }
  const scope = { college, batch, semester };
  const summary = await computeScope(scope);
  console.log(`${college} | ${batch} | ${semester}`);
  console.log(`  students ${summary.students} · SPI ${summary.withSpi} · on hold (Skill Debt) ${summary.onHold} · no FSA ${summary.noFsa} · average SPI ${summary.averageSpi ?? "—"}`);
  if (summary.unmatchedFinalCourses.length) console.log(`  FSA courses with no report course (map them first): ${summary.unmatchedFinalCourses.join(", ")}`);
  if (summary.finalWithoutReport) console.log(`  students with an FSA but no saved report: ${summary.finalWithoutReport}`);
  const csv = arg("--csv");
  if (csv) {
    writeFileSync(csv, finalSpiCsv(scope, summary.results));
    console.log(`  CSV: ${csv}`);
  }
  if (!args.includes("--write")) {
    console.log("Dry run: nothing saved. Add --write to save.");
    return;
  }
  const saved = await generateFinalSpi(scope, { by: "shell", note: arg("--note") ?? null });
  console.log(saved.ok ? `Saved run #${saved.runId}.` : `Not saved: ${saved.error}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
