import { Router, type Request, type Response } from "express";
import ExcelJS from "exceljs";
import { requireSession } from "../lib/auth.js";
import { scopeForSession, type Role } from "../lib/rbac.js";
import { pageOf, readPageRequest } from "../lib/pagination.js";
import { QUIZ_TYPES } from "../lib/quizCoverageSql.js";
import { coverageModel, type CoverageType } from "../lib/quizCoverage.js";
import { pastPlacesSnapshot } from "../lib/pastSemesters.js";
import { pastSemesterOptions, readTerm } from "../lib/pastSemesterModel.js";
import {
  CAMPUS_SORT,
  STUDENT_SORT,
  campusRows,
  quizFilterOptions,
  quizKpis,
  sortBy,
  studentRows,
  studentSubjectRows,
  todayIst,
  type QuizCoverageModel,
  type QuizFilter,
} from "../lib/quizCoverageModel.js";

/**
 * Assessments tabs: Classroom Quiz (quizType=CLASSROOM_QUIZ), Module Quiz (MODULE_QUIZ), Skill Assessment (SKILL_ASSESSMENT)
 * and Final Skill Assessment (FINAL_ASSESSMENT).
 * All endpoints read the shared snapshot (lib/quizCoverage.ts) and filter it in memory.
 * Filters: college, section, category, subject (each blank = all), always limited to the
 * user's own campuses and subjects.
 */
const router = Router();
router.use(requireSession());

const TYPES: CoverageType[] = [...QUIZ_TYPES, "SKILL_ASSESSMENT", "FINAL_ASSESSMENT"];
const LABEL: Record<CoverageType, string> = { CLASSROOM_QUIZ: "ClassroomQuiz", MODULE_QUIZ: "ModuleQuiz", SKILL_ASSESSMENT: "SkillAssessment", FINAL_ASSESSMENT: "FinalSkillAssessment" };

interface QuizRequest {
  type: CoverageType;
  filter: QuizFilter;
}

/** Reads quizType and the filters; sends the error response itself and returns null when the request is not allowed. */
function readRequest(req: Request, res: Response): QuizRequest | null {
  const session = req.session!;
  const raw = req.query as Record<string, string | string[] | undefined>;
  const one = (key: string) => { const v = raw[key]; return Array.isArray(v) ? v[0] : v; };
  /** Repeated params (college=A&college=B); a name may hold a comma, so no comma splitting. */
  const many = (key: string) => { const v = raw[key]; return [...new Set((Array.isArray(v) ? v : v ? [v] : []).map((x) => x.trim()).filter(Boolean))]; };
  const q: Record<string, string | undefined> = { quizType: one("quizType"), college: one("college"), semester: one("semester"), section: one("section"), category: one("category"), subject: one("subject") };
  const term = one("term");
  const type = (q["quizType"] ?? "CLASSROOM_QUIZ") as CoverageType;
  if (!TYPES.includes(type)) {
    res.status(400).json({ error: "Invalid quizType" });
    return null;
  }
  const scope = scopeForSession({ role: session.role as Role, campuses: session.campuses, subjects: session.subjects });
  const filter: QuizFilter = {
    scopeCampuses: scope.campuses,
    scopeSubjects: scope.subjects,
    colleges: many("college"),
    batches: many("batch").filter((v) => v.includes("	")),
    term: readTerm(term),
    semester: q["semester"],
    sections: many("section"),
    category: q["category"],
    subject: q["subject"],
  };
  if (scope.campuses?.length && filter.colleges!.some((c) => !scope.campuses!.includes(c))) {
    res.status(403).json({ error: "Not permitted for this campus" });
    return null;
  }
  return { type, filter };
}

const fail = (req: Request, res: Response, err: unknown, what: string) => {
  req.log.error({ err }, `Error fetching ${what}`);
  res.status(500).json({ error: `Failed to fetch ${what}` });
};

router.get("/options", async (req, res): Promise<void> => {
  const r = readRequest(req, res);
  if (!r) return;
  try {
    const model = await coverageModel(r.type, r.filter.term);
    const options = quizFilterOptions(model, r.filter);
    // Skill / Final Skill Assessment data does not cover every college: say which colleges (within the user scope) have none.
    let missingColleges: string[] = [];
    if (r.type === "SKILL_ASSESSMENT" || r.type === "FINAL_ASSESSMENT") {
      const quizColleges = quizFilterOptions(await coverageModel("CLASSROOM_QUIZ", r.filter.term), r.filter).colleges;
      const have = new Set(options.colleges);
      missingColleges = quizColleges.filter((c) => !have.has(c));
    }
    // The Semester menu's ended choices (per college; the page keeps those of the colleges picked).
    const pastSemesters = pastSemesterOptions(await pastPlacesSnapshot.get(), r.filter.scopeCampuses);
    res.json({ ...options, missingColleges, pastSemesters });
  } catch (err) {
    fail(req, res, err, "quiz filter options");
  }
});

router.get("/kpis", async (req, res): Promise<void> => {
  const r = readRequest(req, res);
  if (!r) return;
  try {
    const model = await coverageModel(r.type, r.filter.term);
    res.json({ ...quizKpis(model, r.filter), asOf: todayIst() });
  } catch (err) {
    fail(req, res, err, "quiz KPIs");
  }
});

router.get("/campus", async (req, res): Promise<void> => {
  const r = readRequest(req, res);
  if (!r) return;
  try {
    const model = await coverageModel(r.type, r.filter.term);
    const key = String(req.query["sort"] ?? "college");
    const get = CAMPUS_SORT[key] ?? CAMPUS_SORT["college"]!;
    const rows = sortBy(campusRows(model, r.filter), get, req.query["dir"] === "desc" ? -1 : 1, (row) => row.college);
    res.json(pageOf(rows, readPageRequest(req.query as Record<string, unknown>)));
  } catch (err) {
    fail(req, res, err, "quiz campus rows");
  }
});

router.get("/students", async (req, res): Promise<void> => {
  const r = readRequest(req, res);
  if (!r) return;
  try {
    const model = await coverageModel(r.type, r.filter.term);
    const key = String(req.query["sort"] ?? "student");
    const get = STUDENT_SORT[key] ?? STUDENT_SORT["student"]!;
    const search = String(req.query["q"] ?? "").slice(0, 100);
    const rows = sortBy(studentRows(model, r.filter, search), get, req.query["dir"] === "desc" ? -1 : 1, (row) => `${row.name ?? ""} ${row.uid}`);
    res.json(pageOf(rows, readPageRequest(req.query as Record<string, unknown>)));
  } catch (err) {
    fail(req, res, err, "quiz student rows");
  }
});

/** The student side panel: totals and the subject table. Only the user's own scope limits it, not the page filters. */
router.get("/student", async (req, res): Promise<void> => {
  const r = readRequest(req, res);
  if (!r) return;
  const uid = String(req.query["uid"] ?? "").trim();
  if (!uid) {
    res.status(400).json({ error: "uid required" });
    return;
  }
  try {
    const model = await coverageModel(r.type, r.filter.term);
    const scopeOnly: QuizFilter = { scopeCampuses: r.filter.scopeCampuses, scopeSubjects: r.filter.scopeSubjects };
    const subjects = studentSubjectRows(model, scopeOnly, uid).sort((a, b) => a.subject.localeCompare(b.subject, undefined, { sensitivity: "base" }));
    const first = subjects[0];
    if (!first) {
      res.status(404).json({ error: "Student not found" });
      return;
    }
    const total = studentRows(model, scopeOnly).find((s) => s.uid === first.uid);
    res.json({
      uid: first.uid,
      name: first.name,
      college: first.college,
      batch: total?.batch ?? null,
      section: first.section,
      ended: total?.ended ?? false,
      // Each quiz once, as in the Students table (a quiz linked to two courses shows under both in the list below).
      available: total?.available ?? null,
      scheduled: total?.scheduled ?? 0,
      completed: total?.completed ?? 0,
      completionPct: total?.completionPct ?? null,
      avgScore: total?.avgScore ?? null,
      subjects: subjects.map((s) => ({ subject: s.subject, category: s.category, available: s.available, scheduled: s.scheduled, completed: s.completed, completionPct: s.completionPct, avgScore: s.avgScore, awaited: Boolean(s.awaited) })),
    });
  } catch (err) {
    fail(req, res, err, "quiz student panel");
  }
});

/* ---- downloads: every row for the current filters, as .xlsx or .csv ---- */

type Cell = string | number | null;
interface Sheet {
  view: string;
  headers: string[];
  rows: Cell[][];
}

function sheetFor(view: string, model: QuizCoverageModel, filter: QuizFilter, uid: string): Sheet | null {
  const skill = model.mode === "skill";
  const held = skill ? "Held" : "Scheduled";
  const done = "Attempted";
  if (view === "campus") {
    const campus = sortBy(campusRows(model, filter), CAMPUS_SORT["college"]!, 1, (r) => r.college);
    // Skill Assessment: assessments held per semester at each college (each once), one column per semester.
    const sems = skill
      ? [...new Set(campus.flatMap((r) => Object.keys(r.heldBySemester ?? {})))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      : [];
    return {
      view: "CampusSummary",
      headers: ["College", "Sections", "Students", ...(skill ? [] : ["Available (prod sequence)"]), held, ...sems.map((s) => `Held · ${s}`), "Attempt rate %", "Overall score % (missed = 0)", "Semester"],
      rows: campus.map((r) => [r.college, r.sections, r.students, ...(skill ? [] : [r.available]), r.scheduled, ...sems.map((s) => r.heldBySemester?.[s] ?? 0), r.completionPct, r.avgScore, r.ended ? "Ended" : r.endedStudents ? `Running (${r.endedStudents} ended)` : "Running"]),
    };
  }
  if (view === "student") {
    return {
      view: "StudentSummary",
      headers: ["Student", "UID", "College", "Batch", "Semester", "Section", ...(skill ? [] : ["Available (prod sequence)"]), held, done, "Attempt rate %", "Overall score % (missed = 0)", "Semester status"],
      rows: sortBy(studentRows(model, filter), STUDENT_SORT["student"]!, 1, (r) => r.uid).map((r) => [r.name, r.uid, r.college, r.batch, r.semester ?? "", r.section, ...(skill ? [] : [r.available]), r.scheduled, r.completed, r.completionPct, r.avgScore, r.ended ? "Ended" : "Running"]),
    };
  }
  if (view === "student-subject") {
    // A single student's report ignores the page filters; only the user's own scope applies.
    const scoped = uid ? { scopeCampuses: filter.scopeCampuses, scopeSubjects: filter.scopeSubjects } : filter;
    const rows = studentSubjectRows(model, scoped, uid || undefined).sort(
      (a, b) => (a.name ?? "").localeCompare(b.name ?? "", undefined, { sensitivity: "base" }) || a.uid.localeCompare(b.uid) || a.subject.localeCompare(b.subject),
    );
    return {
      view: uid ? "StudentReport" : "StudentBySubject",
      headers: ["Student", "UID", "College", "Section", "Subject category", "Subject", ...(skill ? [] : ["Available (prod sequence)"]), held, done, "Attempt rate %", "Overall score % (missed = 0)", "Status"],
      rows: rows.map((r) => [r.name, r.uid, r.college, r.section, r.category, r.subject, ...(skill ? [] : [r.available]), r.scheduled, r.completed, r.completionPct, r.avgScore, r.awaited ? "Awaited" : "Held"]),
    };
  }
  return null;
}

const csvCell = (v: Cell) => {
  if (v == null) return "";
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

router.get("/download", async (req, res): Promise<void> => {
  const r = readRequest(req, res);
  if (!r) return;
  const format = req.query["format"] === "csv" ? "csv" : "xlsx";
  const uid = String(req.query["uid"] ?? "").trim();
  try {
    const model = await coverageModel(r.type, r.filter.term);
    const sheet = sheetFor(String(req.query["view"] ?? ""), model, r.filter, uid);
    if (!sheet) {
      res.status(400).json({ error: "Invalid view" });
      return;
    }
    const college = (r.filter.colleges?.length === 1 ? r.filter.colleges[0]! : r.filter.colleges?.length ? `${r.filter.colleges.length}-colleges` : "").trim().replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "All";
    const name = `SPI_${LABEL[r.type]}_${sheet.view}_${college}_${todayIst()}.${format}`;
    res.setHeader("Content-Disposition", `attachment; filename="${name}"`);
    res.setHeader("Cache-Control", "no-store");
    if (format === "csv") {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.write("﻿" + sheet.headers.map(csvCell).join(",") + "\r\n");
      let chunk: string[] = [];
      for (const row of sheet.rows) {
        chunk.push(row.map(csvCell).join(","));
        if (chunk.length >= 2000) {
          res.write(chunk.join("\r\n") + "\r\n");
          chunk = [];
        }
      }
      if (chunk.length) res.write(chunk.join("\r\n") + "\r\n");
      res.end();
      return;
    }
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: res, useStyles: false, useSharedStrings: false });
    const ws = wb.addWorksheet(sheet.view.slice(0, 31));
    ws.addRow(sheet.headers).commit();
    for (const row of sheet.rows) ws.addRow(row).commit();
    await ws.commit();
    await wb.commit();
  } catch (err) {
    if (res.headersSent) {
      req.log.error({ err }, "Error while writing quiz download");
      res.end();
      return;
    }
    fail(req, res, err, "quiz download");
  }
});

export default router;
