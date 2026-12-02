import { Router } from "express";
import { allLimits, perNetworkLimit, perStudentLimit } from "../lib/rateLimits.js";
import { db } from "@workspace/db";
import {
  attendanceRequestsTable,
  notificationsTable,
  usersTable,
  type RequestDate,
} from "@workspace/db";
import { and, eq, inArray, or, desc } from "drizzle-orm";
import { requireSession, getSessionFromRequest } from "../lib/auth.js";
import {
  makeCampusAccessToken,
  makeSpiToken,
  spiSharePath,
  verifyCampusAccessToken,
  verifySpiToken,
} from "../lib/spiToken.js";
import { validateStudentId } from "../lib/bigquery.js";
import { cacheGet, cacheSet } from "../lib/cache.js";
import { assertStudentAccess } from "../lib/studentAccess.js";
import { studentKey } from "../lib/testStudents.js";
import { QUIZ_COOKIE_NAME, quizDoneFor } from "../lib/spiQuiz.js";
import { quizFinished } from "../lib/quizTracking.js";
import { buildStudentReport } from "../lib/spiScorecard.js";
import { getCachedPlacement, getCachedReport, getHistoryReport, getHistoryReportFor, getReportSemesters, saveReport } from "../lib/spiReportSync.js";
import { getFinalSpi, getPublishedFinalSemesters } from "../lib/finalSpiStore.js";
import { finalNoticeDone, recordFinalView } from "../lib/finalSpiViews.js";
import { collegeHasSkillAssessments, getSkillAssessmentMap } from "../lib/skillAssessmentMap.js";
import { finalSpiNoticeSemester, readSemesterParam, reportSemesterMenu, reportSemesterTitle, withPublishedSemesters } from "../lib/reportSemesters.js";
import { savedReportEnded } from "../lib/reportEnded.js";
import {
  getStudentOverview,
  getStudentSubjects,
  courseAttendanceConfigVersion,
  getStudentRecentSessions,
  searchStudents,
  getStudentQuizzes,
  getCampusSubjectRecovery,
  getCampusQuizRecovery,
  getRecoverySemesters,
  getRecoveryStudents,
  getQuizRecoveryStudents,
  getCampusSummary,
  type QuizRecoveryStudent,
} from "../lib/queries.js";
import type { Role } from "../lib/rbac.js";
import { scopeForSession } from "../lib/rbac.js";

const router = Router();

// Student report endpoints: 60 a minute per student per network, 3,000 per network (campus Wi-Fi).
const spiPerStudent = perStudentLimit(60, (req) => req.params["studentId"]);
const spiPerNetwork = perNetworkLimit(3000);
const spiLimiter = allLimits(spiPerNetwork, spiPerStudent);

function hasSpiTokenAccess(
  req: Parameters<typeof getSessionFromRequest>[0],
  studentId: string,
): boolean {
  const token = (req.query as Record<string, string | undefined>)["t"];
  return Boolean(token && verifySpiToken(studentId, token));
}

function getBearerOrQueryToken(req: Parameters<typeof getSessionFromRequest>[0]): string {
  const header = req.headers.authorization ?? "";
  if (header.startsWith("Bearer ")) {
    return header.slice("Bearer ".length).trim();
  }
  const query = req.query as Record<string, string | undefined>;
  return query["token"] ?? query["access_token"] ?? query["campusToken"] ?? "";
}

router.post(
  "/spi-token",
  requireSession(),
  async (req, res): Promise<void> => {
    const studentId = String((req.body as { studentId?: string } | undefined)?.studentId ?? "");
    if (!studentId || !validateStudentId.test(studentId)) {
      res.status(400).json({ error: "Valid studentId is required" });
      return;
    }

    try {
      const token = makeSpiToken(studentId);
      const exp = Number(token.split(".")[0]);
      res.json({
        studentId,
        token,
        expiresAt: new Date(exp * 1000).toISOString(),
        shareUrl: `/spi/${studentId}?t=${encodeURIComponent(token)}`,
        apiUrl: `/api/attendance/students/${studentId}/overview?t=${encodeURIComponent(token)}`,
      });
    } catch (err) {
      req.log.error({ err }, "Error generating SPI token");
      res.status(500).json({ error: "Failed to generate SPI token" });
    }
  },
);

router.post(
  "/campus-access-token",
  requireSession(),
  async (req, res): Promise<void> => {
    const campus = String((req.body as { campus?: string } | undefined)?.campus ?? "");
    if (!campus) {
      res.status(400).json({ error: "Valid campus is required" });
      return;
    }

    try {
      const token = makeCampusAccessToken(campus);
      const exp = Number(token.split(".")[0]);
      res.json({
        campus,
        token,
        expiresAt: new Date(exp * 1000).toISOString(),
        summaryUrl: `/api/attendance/campus-summary?campus=${encodeURIComponent(campus)}&token=${encodeURIComponent(token)}`,
        recoveryUrl: `/api/attendance/campus-recovery?campus=${encodeURIComponent(campus)}&token=${encodeURIComponent(token)}`,
      });
    } catch (err) {
      req.log.error({ err }, "Error generating campus access token");
      res.status(500).json({ error: "Failed to generate campus access token" });
    }
  },
);

router.get("/campus-summary", async (req, res): Promise<void> => {
  const campus = String((req.query as Record<string, string | undefined>)["campus"] ?? "");
  const token = getBearerOrQueryToken(req as Parameters<typeof getSessionFromRequest>[0]);

  if (!campus) {
    res.status(400).json({ error: "Campus parameter is required" });
    return;
  }

  if (!verifyCampusAccessToken(campus, token)) {
    res.status(403).json({ error: "Forbidden: invalid campus access token" });
    return;
  }

  try {
    const rows = await getCampusSummary({ campuses: [campus] });
    res.json(rows);
  } catch (err) {
    req.log.error({ err }, "Error fetching campus summary");
    res.status(500).json({ error: "Failed to fetch campus summary" });
  }
});

// Recovery is switched off for now (commented out, not deleted). Uncomment to bring it back.
// router.get("/campus-recovery", async (req, res): Promise<void> => {
//   const campus = String((req.query as Record<string, string | undefined>)["campus"] ?? "");
//   const token = getBearerOrQueryToken(req as Parameters<typeof getSessionFromRequest>[0]);
//
//   if (!campus) {
//     res.status(400).json({ error: "Campus parameter is required" });
//     return;
//   }
//
//   if (!verifyCampusAccessToken(campus, token)) {
//     res.status(403).json({ error: "Forbidden: invalid campus access token" });
//     return;
//   }
//
//   try {
//     const data = await getCampusSubjectRecovery(campus, { campuses: [campus] });
//     res.json(data);
//   } catch (err) {
//     req.log.error({ err }, "Error fetching campus recovery data" );
//     res.status(500).json({ error: "Failed to fetch campus recovery data" });
//   }
// });

async function canAccessStudent(
  req: Parameters<typeof getSessionFromRequest>[0],
  studentId: string,
): Promise<boolean> {
  if (getSessionFromRequest(req)) {
    return assertStudentAccess(req, studentId);
  }
  return hasSpiTokenAccess(req, studentId);
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseRequestDates(
  raw: unknown,
): { dates: RequestDate[]; error?: string } {
  if (!Array.isArray(raw)) {
    return { dates: [], error: "dates must be an array" };
  }
  if (raw.length === 0) {
    return { dates: [], error: "At least one date is required" };
  }
  if (raw.length > 10) {
    return { dates: [], error: "Maximum 10 dates per request" };
  }
  const today = new Date().toISOString().slice(0, 10);
  const seen = new Set<string>();
  const dates: RequestDate[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const d = item as { date?: string; reason?: string };
    const date = String(d.date ?? "").slice(0, 10);
    if (!DATE_RE.test(date)) {
      return { dates: [], error: "Each date must be YYYY-MM-DD" };
    }
    if (date > today) {
      return { dates: [], error: "Future dates are not allowed" };
    }
    if (seen.has(date)) continue;
    seen.add(date);
    dates.push({
      date,
      reason: String(d.reason ?? "").slice(0, 500),
      status: "pending",
      decidedBy: null,
      decidedAt: null,
    });
  }
  if (dates.length === 0) {
    return { dates: [], error: "At least one valid date is required" };
  }
  return { dates };
}

// UNUSED (2026-10-14): no page in the dashboard calls this endpoint. Commented out, not deleted; uncomment to restore.
// // Search students - staff only, scoped
// router.get("/search", requireSession(), async (req, res): Promise<void> => {
//   const session = req.session!;
//   const scope = scopeForSession({
//     role: session.role as Role,
//     campuses: session.campuses,
//     subjects: session.subjects,
//   });
//   const q = (req.query as Record<string, string>)["q"] ?? "";
//   const limit = Math.min(
//     Number((req.query as Record<string, string>)["limit"] ?? "50"),
//     50,
//   );
//   if (!q || q.length < 1) {
//     res.json([]);
//     return;
//   }
//   try {
//     const results = await searchStudents(q, limit, scope);
//     res.json(results);
//   } catch (err) {
//     req.log.error({ err }, "Error searching students");
//     res.status(500).json({ error: "Failed to search students" });
//   }
// });

// Individual student routes - public via SPI token OR staff
router.get(
  "/students/:studentId/overview",
  spiLimiter,
  async (req, res): Promise<void> => {
    const studentId = String(req.params["studentId"] ?? "");
    if (!studentId || !validateStudentId.test(studentId)) {
      res.status(400).json({ error: "Invalid student ID" });
      return;
    }
    if (!(await canAccessStudent(req, studentId))) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const cacheKey = `overview:v2:${courseAttendanceConfigVersion()}:${studentId}`;
    const cached = cacheGet<object>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
    try {
      const data = await getStudentOverview(studentId);
      if (!data) {
        res.status(404).json({ error: "Student not found" });
        return;
      }
      cacheSet(cacheKey, data, 5 * 60 * 1000);
      res.json(data);
    } catch (err) {
      req.log.error({ err }, "Error fetching student overview");
      res.status(500).json({ error: "Failed to fetch student data" });
    }
  },
);

router.get(
  "/students/:studentId/subjects",
  spiLimiter,
  async (req, res): Promise<void> => {
    const studentId = String(req.params["studentId"] ?? "");
    if (!studentId || !validateStudentId.test(studentId)) {
      res.status(400).json({ error: "Invalid student ID" });
      return;
    }
    if (!(await canAccessStudent(req, studentId))) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const cacheKey = `subjects:v3:${courseAttendanceConfigVersion()}:${studentId}`;
    const cached = cacheGet<object[]>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
    try {
      const data = await getStudentSubjects(studentId);
      cacheSet(cacheKey, data, 5 * 60 * 1000);
      res.json(data);
    } catch (err) {
      req.log.error({ err }, "Error fetching student subjects");
      res.status(500).json({ error: "Failed to fetch subject data" });
    }
  },
);

router.get(
  "/students/:studentId/recent",
  spiLimiter,
  async (req, res): Promise<void> => {
    const studentId = String(req.params["studentId"] ?? "");
    if (!studentId || !validateStudentId.test(studentId)) {
      res.status(400).json({ error: "Invalid student ID" });
      return;
    }
    if (!(await canAccessStudent(req, studentId))) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const cacheKey = `recent:${studentId}`;
    const cached = cacheGet<object[]>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
    try {
      const data = await getStudentRecentSessions(studentId);
      cacheSet(cacheKey, data, 5 * 60 * 1000);
      res.json(data);
    } catch (err) {
      req.log.error({ err }, "Error fetching recent sessions");
      res.status(500).json({ error: "Failed to fetch session data" });
    }
  },
);

router.get(
  "/students/:studentId/quizzes",
  spiLimiter,
  async (req, res): Promise<void> => {
    const studentId = String(req.params["studentId"] ?? "");
    if (!studentId || !validateStudentId.test(studentId)) {
      res.status(400).json({ error: "Invalid student ID" });
      return;
    }
    if (!(await canAccessStudent(req, studentId))) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    const cacheKey = `quizzes:${studentId}`;
    const cached = cacheGet<object>(cacheKey);
    if (cached) {
      res.json(cached);
      return;
    }
    try {
      const data = await getStudentQuizzes(studentId);
      cacheSet(cacheKey, data, 5 * 60 * 1000);
      res.json(data);
    } catch (err) {
      req.log.error({ err }, "Error fetching quizzes");
      res.status(500).json({ error: "Failed to fetch quiz data" });
    }
  },
);

// The student SPI scorecard: everything the report shows, worked out on the server.
// Public (2026-10-26): the Learning Portal links to /spi/{student_uid}, which opens
// without a login. Without a staff session the report data is sent only after this student has
// finished the SPI quick quiz (spiQuiz.ts); an unknown UID gets 404 before any quiz. Staff are not gated.
router.get(
  "/students/:studentId/scorecard",
  spiLimiter,
  async (req, res): Promise<void> => {
    const studentId = String(req.params["studentId"] ?? "");
    if (!studentId || !validateStudentId.test(studentId)) {
      res.status(400).json({ error: "Invalid student ID" });
      return;
    }
    res.set("X-Robots-Tag", "noindex, nofollow");
    const student = studentKey(studentId);
    const missingKey = `spiReportMissing:${student}`;
    try {
      // Synced report (spiReportSync.ts). A student the live cache no longer has gets their last saved report
      // from the history, marked as ended only when its semester end date has passed (reportEnded.ts): a
      // student who moved section can be missing from the data while the semester runs. A student in neither
      // is built live once and saved.
      let data = await getCachedReport(student);
      if (!data) {
        const saved = await getHistoryReport(student);
        if (saved) data = { ...saved.report, semester: saved.semester, ...(savedReportEnded(saved.report as { semesterEnd?: unknown }) ? { semesterStatus: "ended" as const } : {}) };
      }
      if (!data) {
        const built = cacheGet<boolean>(missingKey) ? null : await buildStudentReport(studentId);
        if (!built) {
          cacheSet(missingKey, true, 5 * 60 * 1000);
          res.status(404).json({ error: "Student not found" });
          return;
        }
        data = built.scorecard;
        void saveReport(built);
      }
      if (!getSessionFromRequest(req)) {
        if (!quizDoneFor(req.cookies?.[QUIZ_COOKIE_NAME] as string | undefined, student) && !(await quizFinished(student))) {
          res.status(403).json({ error: "quiz_required" });
          return;
        }
      }
      // The Semester menu (students and staff): another saved semester when the link asks for one
      // (?semester=Semester 3); an unknown title keeps the default report. Only SPI-tracked semesters are offered.
      // The menu is worked out from the default report, so it is the same whichever semester is open.
      // A published Final SPI semester is always in the menu (and can be asked for), even if the saved report of it is
      // not marked ended.
      const saved = await getReportSemesters(student);
      const published = await getPublishedFinalSemesters(student);
      const menu = withPublishedSemesters(reportSemesterMenu(saved, data, (data as { semesterStatus?: unknown }).semesterStatus === "ended"), saved, published);
      const current = reportSemesterTitle(data);
      const asked = readSemesterParam(req.query["semester"]);
      if (asked && asked !== current && menu.some((s) => s.semester === asked)) {
        const pick = await getHistoryReportFor(student, asked);
        if (pick) data = { ...pick.report, semester: pick.semester, ...(savedReportEnded(pick.report as { semesterEnd?: unknown }) ? { semesterStatus: "ended" as const } : {}) };
      }
      // Whether the student's college takes Skill Assessments (any mapped course): on a semester with no scores yet the
      // page then shows Skill Assessments as Awaited instead of Unavailable.
      const college = (await getCachedPlacement(student))?.college ?? "";
      const skillAssessmentsAtCollege = college ? collegeHasSkillAssessments((await getSkillAssessmentMap()).value, college) : false;
      // FSA-only SPI generated from Admin → Final SPI for this student's semester (finalSpiStore.ts): the page then
      // shows the Final SPI report card instead of the progress report.
      const shownSemester = reportSemesterTitle(data);
      const finalSpi = shownSemester ? await getFinalSpi(student, shownSemester) : null;
      const staff = Boolean(getSessionFromRequest(req));
      // The student sees a Final SPI score card: counted as opened (Final SPI Analysis). Staff previews are not saved.
      if (finalSpi && !staff) void recordFinalView(student, shownSemester, "opened");
      // "Your SPI Is Out" popup: to every student of a published Final SPI (any result, Skill Debt too), whichever
      // semester the report opens on, until the student clicks View in it. Never to staff opening a student's report.
      const out = finalSpiNoticeSemester(staff, menu, published);
      const finalSpiNotice = out && !(await finalNoticeDone(student, out)) ? { semester: out } : null;
      data = { ...data, semesters: menu, skillAssessmentsAtCollege, ...(finalSpi ? { finalSpi } : {}), ...(finalSpiNotice ? { finalSpiNotice } : {}) };
      res.json(data);
    } catch (err) {
      req.log.error({ err }, "Error building student scorecard");
      res.status(500).json({ error: "Failed to build scorecard" });
    }
  },
);

// "Your SPI Is Out" popup on the student report: shown / Later / View (View stops the popup; "opened" is also saved by
// the scorecard route whenever the score card is sent). Public like the report; only a published semester of that student is saved; staff previews are not.
router.post(
  "/students/:studentId/final-spi-view",
  spiLimiter,
  async (req, res): Promise<void> => {
    const studentId = String(req.params["studentId"] ?? "");
    const body = (req.body ?? {}) as { semester?: unknown; event?: unknown };
    const semester = typeof body.semester === "string" ? body.semester.trim().slice(0, 60) : "";
    const event = body.event === "shown" || body.event === "later" || body.event === "view" ? body.event : null;
    if (!studentId || !validateStudentId.test(studentId) || !semester || !event) {
      res.status(400).json({ error: "Invalid request" });
      return;
    }
    if (getSessionFromRequest(req)) {
      res.status(204).end();
      return;
    }
    const student = studentKey(studentId);
    try {
      const published = await getPublishedFinalSemesters(student);
      if (published.some((s) => s.trim() === semester)) await recordFinalView(student, semester, event);
      res.status(204).end();
    } catch (err) {
      req.log.error({ err }, "Error saving Final SPI view");
      res.status(204).end();
    }
  },
);

// List attendance-correction requests submitted by a student (SPI report).
router.get(
  "/students/:studentId/requests",
  spiLimiter,
  async (req, res): Promise<void> => {
    const studentId = String(req.params["studentId"] ?? "");
    if (!studentId || !validateStudentId.test(studentId)) {
      res.status(400).json({ error: "Invalid student ID" });
      return;
    }
    if (!(await canAccessStudent(req, studentId))) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    try {
      const rows = await db
        .select()
        .from(attendanceRequestsTable)
        .where(eq(attendanceRequestsTable.studentId, studentId))
        .orderBy(desc(attendanceRequestsTable.createdAt));
      res.json(
        rows.map((r) => ({
          id: r.id,
          studentId: r.studentId,
          studentName: r.studentName,
          campus: r.campus,
          dates: r.dates,
          overallStatus: r.overallStatus,
          createdAt: r.createdAt.toISOString(),
        })),
      );
    } catch (err) {
      req.log.error({ err }, "Error fetching student requests");
      res.status(500).json({ error: "Failed to fetch requests" });
    }
  },
);

// Submit an attendance-correction request from the SPI report. Public via the
// SPI token (or a staff session). Routes to the student's campus BOA + all
// admins/superadmins via notifications.
router.post(
  "/students/:studentId/requests",
  spiLimiter,
  async (req, res): Promise<void> => {
    try {
      const studentId = String(req.params["studentId"] ?? "");
      if (!studentId || !validateStudentId.test(studentId)) {
        res.status(400).json({ error: "Invalid student ID" });
        return;
      }
      if (!(await canAccessStudent(req, studentId))) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }

      const body = req.body as { dates?: unknown };
      const parsed = parseRequestDates(body.dates);
      if (parsed.error) {
        res.status(400).json({ error: parsed.error });
        return;
      }
      const dates = parsed.dates;

      const overview = await getStudentOverview(studentId);
      if (!overview) {
        res.status(404).json({ error: "Student not found" });
        return;
      }
      const campus = overview.instituteName ?? "";
      const studentName = overview.studentName ?? "";

      const existing = await db
        .select()
        .from(attendanceRequestsTable)
        .where(eq(attendanceRequestsTable.studentId, studentId));
      for (const reqRow of existing) {
        if (reqRow.overallStatus === "rejected") continue;
        for (const d of dates) {
          if (
            reqRow.dates.some(
              (rd) => rd.date === d.date && rd.status === "pending",
            )
          ) {
            res.status(409).json({
              error: `A pending request already exists for ${d.date}`,
            });
            return;
          }
        }
      }

      const inserted = await db
        .insert(attendanceRequestsTable)
        .values({
          studentId,
          studentName,
          campus,
          dates,
          overallStatus: "pending",
        })
        .returning();
      const request = inserted[0]!;

      const staff = await db
        .select()
        .from(usersTable)
        .where(
          and(
            eq(usersTable.isActive, true),
            or(
              inArray(usersTable.role, ["superadmin", "admin"]),
              eq(usersTable.role, "boa"),
            ),
          ),
        );
      const recipients = staff.filter((u) => {
        if (u.role === "superadmin" || u.role === "admin") return true;
        if (u.role === "boa") {
          return u.campuses.length > 0 && u.campuses.includes(campus);
        }
        return false;
      });

      if (recipients.length > 0) {
        const dateLabel =
          dates.length === 1 ? dates[0]!.date : `${dates.length} dates`;
        await db.insert(notificationsTable).values(
          recipients.map((u) => ({
            userId: u.id,
            requestId: request.id,
            title: `Attendance request from ${studentName || studentId}`,
            body: `${campus || "Unknown campus"} · ${dateLabel}`,
          })),
        );
      }

      res.status(201).json({
        id: request.id,
        studentId: request.studentId,
        studentName: request.studentName,
        campus: request.campus,
        dates: request.dates,
        overallStatus: request.overallStatus,
        createdAt: request.createdAt.toISOString(),
        notifiedCount: recipients.length,
      });
    } catch (err) {
      req.log.error({ err }, "Error submitting attendance request");
      res.status(500).json({ error: "Failed to submit request" });
    }
  },
);

// Instructors can browse this and /recovery/subjects too -- it's what
// powers the Recovery tab's campus/semester pickers, part of their
// read-only view into their own campus/subject's recovery curriculum.
// Recovery is switched off for now (commented out, not deleted). Uncomment to bring it back.
// router.get("/recovery/semesters", requireSession(), async (req, res): Promise<void> => {
//   const session = req.session!;
//   const scope = scopeForSession({
//     role: session.role as Role,
//     campuses: session.campuses,
//     subjects: session.subjects,
//   });
//   const campus = String(req.query["campus"] ?? "");
//   if (!campus) {
//     res.status(400).json({ error: "Campus parameter is required" });
//     return;
//   }
//   try {
//     res.json(await getRecoverySemesters(campus, scope));
//   } catch (err) {
//     req.log.error({ err }, "Error fetching recovery semesters");
//     res.status(500).json({ error: "Failed to fetch recovery semesters" });
//   }
// });

// Recovery dashboard - subject-wise attendance below 80% by campus and semester
// Recovery is switched off for now (commented out, not deleted). Uncomment to bring it back.
// router.get("/recovery/subjects", requireSession(), async (req, res): Promise<void> => {
//   const session = req.session!;
//   const scope = scopeForSession({
//     role: session.role as Role,
//     campuses: session.campuses,
//     subjects: session.subjects,
//   });
//   const campus = (req.query as Record<string, string>)["campus"] ?? "";
//   const semester = (req.query as Record<string, string>)["semester"] ?? "";
//   if (!campus) {
//     res.status(400).json({ error: "Campus parameter is required" });
//     return;
//   }
//   try {
//     const data = await getCampusSubjectRecovery(
//       campus,
//       scope,
//       semester || undefined,
//     );
//     res.json(data);
//   } catch (err) {
//     req.log.error({ err }, "Error fetching subject recovery data");
//     res.status(500).json({ error: "Failed to fetch subject recovery data" });
//   }
// });

// Recovery is switched off for now (commented out, not deleted). Uncomment to bring it back.
// router.get("/recovery/students", requireSession(), async (req, res): Promise<void> => {
//   const session = req.session!;
//   if (session.role === "instructor") {
//     res.status(403).json({ error: "Instructors can only view their assigned recovery sessions" });
//     return;
//   }
//   const scope = scopeForSession({
//     role: session.role as Role,
//     campuses: session.campuses,
//     subjects: session.subjects,
//   });
//   const query = req.query as Record<string, string>;
//   const campus = query["campus"] ?? "";
//   const semester = query["semester"] ?? "";
//   const subject = query["subject"] ?? "";
//   if (!campus || !semester || !subject) {
//     res.status(400).json({ error: "Campus, semester, and subject parameters are required" });
//     return;
//   }
//   try {
//     res.json(await getRecoveryStudents(campus, subject, semester, scope));
//   } catch (err) {
//     req.log.error({ err }, "Error fetching recovery students");
//     res.status(500).json({ error: "Failed to fetch recovery students" });
//   }
// });

function withQuizSpi(student: QuizRecoveryStudent) {
  return { ...student, spiPath: spiSharePath(student.studentId) };
}

// C.Q / M.Q recovery: quizzes not fully completed at 100%
// Recovery is switched off for now (commented out, not deleted). Uncomment to bring it back.
// router.get("/recovery/quiz-subjects", requireSession(), async (req, res): Promise<void> => {
//   const session = req.session!;
//   if (session.role === "instructor") {
//     res.status(403).json({ error: "Instructors can only view their assigned recovery sessions" });
//     return;
//   }
//   const scope = scopeForSession({
//     role: session.role as Role,
//     campuses: session.campuses,
//     subjects: session.subjects,
//   });
//   const campus = (req.query as Record<string, string>)["campus"] ?? "";
//   const semester = (req.query as Record<string, string>)["semester"] ?? "";
//   if (!campus) {
//     res.status(400).json({ error: "Campus parameter is required" });
//     return;
//   }
//   try {
//     const data = await getCampusQuizRecovery(
//       campus,
//       scope,
//       semester || undefined,
//     );
//     res.json({
//       ...data,
//       subjects: data.subjects.map((subject) => ({
//         ...subject,
//         students: subject.students.map(withQuizSpi),
//       })),
//     });
//   } catch (err) {
//     req.log.error({ err }, "Error fetching quiz recovery data");
//     res.status(500).json({ error: "Failed to fetch quiz recovery data" });
//   }
// });

// Recovery is switched off for now (commented out, not deleted). Uncomment to bring it back.
// router.get("/recovery/quiz-students", requireSession(), async (req, res): Promise<void> => {
//   const session = req.session!;
//   if (session.role === "instructor") {
//     res.status(403).json({ error: "Instructors can only view their assigned recovery sessions" });
//     return;
//   }
//   const scope = scopeForSession({
//     role: session.role as Role,
//     campuses: session.campuses,
//     subjects: session.subjects,
//   });
//   const query = req.query as Record<string, string>;
//   const campus = query["campus"] ?? "";
//   const semester = query["semester"] ?? "";
//   const subject = query["subject"] ?? "";
//   if (!campus || !semester || !subject) {
//     res.status(400).json({ error: "Campus, semester, and subject parameters are required" });
//     return;
//   }
//   try {
//     const students = await getQuizRecoveryStudents(campus, subject, semester, scope);
//     res.json(students.map(withQuizSpi));
//   } catch (err) {
//     req.log.error({ err }, "Error fetching quiz recovery students");
//     res.status(500).json({ error: "Failed to fetch quiz recovery students" });
//   }
// });

export default router;
