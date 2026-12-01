/**
 * Final SPI from the Replit Shell (the same thing the SPI page's Final SPI tab does):
 *
 *   pnpm --filter @workspace/api-server run spi:final
 *       lists every college + batch + semester with Final Skill Assessment data, its end date, method and versions
 *   pnpm --filter @workspace/api-server run spi:final -- --college "Annamacharya University" --batch "Annamacharya University Batch -1" --semester "Semester 3" [--method fsa_only|full] [--csv out.csv]
 *       dry run of one batch: prints the numbers, saves nothing (method: --method, else the batch's, else fsa_only)
 *   ... same with --write [--note "first version"]
 *       publishes a new version with the batch's method (insert only; refused when the semester has not ended or no
 *       method is set: set it on the SPI page first)
 *
 * Uses the database of the environment it runs in (helium in Dev, Prod in production) and BigQuery.
 */
import { writeFileSync } from "node:fs";
import { pool } from "@workspace/db";
import { computeScope, listFinalSpiScopes, publishFinalSpi } from "./lib/finalSpiStore.js";
import { finalSpiCsv, isSpiMethod } from "./lib/fsaOnlySpi.js";

const args = process.argv.slice(2);
const arg = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};

async function main() {
  const college = arg("--college");
  const batch = arg("--batch");
  const semester = arg("--semester");
  const scopes = await listFinalSpiScopes();
  if (!college || !batch || !semester) {
    for (const s of scopes) {
      const last = s.runs[0];
      console.log(
        `${s.college} | ${s.batch} | ${s.semester} · FSA ${s.fsaFrom ?? "?"} · ${s.fsaStudents} students · ends ${s.semesterEnd ?? "?"} (${s.ended ? "ended" : "running"})` +
          ` · method ${s.methodSet ? s.method : "not decided"}` +
          (last ? ` · version #${last.id} ${last.createdAt.slice(0, 16)} SPI ${last.withSpi} / on hold ${last.onHold}` : " · not published"),
      );
    }
    return;
  }
  const scope = { college, batch, semester };
  const asked = arg("--method");
  if (asked && !isSpiMethod(asked)) throw new Error(`--method must be fsa_only or full, not "${asked}"`);
  const own = scopes.find((s) => s.college === college && s.batch === batch && s.semester === semester);
  const method = asked && isSpiMethod(asked) ? asked : own?.method ?? "fsa_only";
  const summary = await computeScope(scope, method);
  console.log(`${college} | ${batch} | ${semester} · method ${method}`);
  console.log(`  students ${summary.students} · SPI ${summary.withSpi} · on hold (Skill Debt) ${summary.onHold} · no FSA ${summary.noFsa} · average SPI ${summary.averageSpi ?? "—"}`);
  console.log(`  SPI >= 7 ${summary.stats.spiAtLeast7Pct ?? "—"}% · pass rate ${summary.stats.passRatePct ?? "—"}%`);
  if (summary.unmatchedFinalCourses.length) console.log(`  FSA courses with no report course (map them first): ${summary.unmatchedFinalCourses.join(", ")}`);
  if (summary.finalWithoutReport) console.log(`  students with an FSA but no saved report: ${summary.finalWithoutReport}`);
  const csv = arg("--csv");
  if (csv) {
    writeFileSync(csv, finalSpiCsv(scope, summary.results));
    console.log(`  CSV: ${csv}`);
  }
  if (!args.includes("--write")) {
    console.log("Dry run: nothing saved. Add --write to publish.");
    return;
  }
  const saved = await publishFinalSpi(scope, { by: "shell", note: arg("--note") ?? null });
  console.log(saved.ok ? `Published version #${saved.runId}.` : `Not published: ${saved.error}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
