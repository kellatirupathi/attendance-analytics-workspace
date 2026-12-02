import { lazy, Suspense, type ReactNode } from "react";
import { Switch, Route, Redirect, Router as WouterRouter } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider, ProtectedRoute, useAuth } from "@/contexts/AuthContext";
import { DashboardLayout } from "@/components/DashboardLayout";
import { PageLoader } from "@/components/PageLoader";
import { useQueryParams } from "@/hooks/useQueryParams";
import { FEATURES } from "@/lib/featureFlags";
import { ISO_DATE_RE } from "@/lib/dateRange";

// Pages load on demand so staff only download the feature they visit.
const NotFound = lazy(() => import("@/pages/not-found"));
const Landing = lazy(() => import("@/pages/Landing"));
const StaffLogin = lazy(() => import("@/pages/StaffLogin"));
const StudentLogin = lazy(() => import("@/pages/StudentLogin"));
const Dashboard = lazy(() => import("@/pages/Dashboard"));
const Overview = lazy(() => import("@/pages/Overview"));
const SpiReport = lazy(() => import("@/pages/SpiReport"));
const Students = lazy(() => import("@/pages/Students"));
const Campuses = lazy(() => import("@/pages/Campuses"));
const Profile = lazy(() => import("@/pages/Profile"));
const BigQueryExplorer = lazy(() => import("@/pages/BigQueryExplorer"));
const AdminUsers = lazy(() => import("@/pages/AdminUsers"));
const AdminCampuses = lazy(() => import("@/pages/AdminCampuses"));
const AdminSaCourseMap = lazy(() => import("@/pages/AdminSaCourseMap"));
const AttendanceRequests = lazy(() => import("@/pages/AttendanceRequests"));
const StudentAttendanceStats = lazy(() => import("@/pages/StudentAttendanceStats"));
const SpiRecordDashboard = lazy(() => import("@/pages/SpiRecordDashboard"));
const SubjectAttendanceStudents = lazy(
  () => import("@/pages/SubjectAttendanceStudents"),
);
const CampusWiseStats = lazy(() => import("@/pages/CampusWiseStats"));
const Assessments = lazy(() => import("@/pages/Assessments"));
const SpiAnalytics = lazy(() => import("@/pages/SpiAnalytics"));
const SubjectSessions = lazy(() => import("@/pages/SubjectSessions"));
// Recovery is switched off for now (commented out, not deleted).
// const Recovery = lazy(() => import("@/pages/Recovery"));
// const RecoverySubjectDetail = lazy(
//   () => import("@/pages/RecoverySubjectDetail"),
// );
// const RecoveryQuizSubjectDetail = lazy(
//   () => import("@/pages/RecoveryQuizSubjectDetail"),
// );
// const InstructorRecovery = lazy(() => import("@/pages/InstructorRecovery"));
// const IncentiveTracker = lazy(() => import("@/pages/IncentiveTracker"));
const Reports = lazy(() => import("@/pages/Reports"));
const Queries = lazy(() => import("@/pages/Queries"));

const queryClient = new QueryClient();

/**
 * Old Campus Analytics links land on Student Attendance Stats with the same
 * campus and dates. With the flag on, /campus-analytics opens the page itself.
 */
function CampusAnalyticsRedirect() {
  const query = useQueryParams();
  if (FEATURES.campusAnalytics) return <Redirect to="/dashboard/campuses" replace />;
  const next = new URLSearchParams();
  const campuses = (query.get("campuses") || query.get("campus") || "")
    .split("||")
    .map((name) => name.trim())
    .filter((name) => name && name !== "all");
  if (campuses.length) {
    next.set("campuses", campuses.join("||"));
    // A campus was chosen, so open the section breakdown, as Campus Analytics did.
    next.set("group", "university_section");
  }
  const dateFrom = query.get("dateFrom") || "";
  const dateTo = query.get("dateTo") || "";
  if (ISO_DATE_RE.test(dateFrom) && ISO_DATE_RE.test(dateTo)) {
    next.set("scope", "range");
    next.set("dateFrom", dateFrom);
    next.set("dateTo", dateTo);
  }
  const qs = next.toString();
  return <Redirect to={qs ? `/dashboard/attendance-stats?${qs}` : "/dashboard/attendance-stats"} replace />;
}

function Protected({
  children,
  adminOnly,
  superadminOnly,
  instructorOnly,
  allowInstructor,
}: {
  children: ReactNode;
  adminOnly?: boolean;
  superadminOnly?: boolean;
  instructorOnly?: boolean;
  allowInstructor?: boolean;
}) {
  return (
    <ProtectedRoute
      adminOnly={adminOnly}
      superadminOnly={superadminOnly}
      instructorOnly={instructorOnly}
      allowInstructor={allowInstructor}
    >
      <DashboardLayout>
        <Suspense fallback={<PageLoader />}>{children}</Suspense>
      </DashboardLayout>
    </ProtectedRoute>
  );
}

/**
 * Student report: public, by student UID. Signed-in instructors still go to /instructor.
 */
function ReportRoute() {
  const { user, isLoading } = useAuth();
  if (isLoading) return <PageLoader />;
  if (user?.role === "instructor") return <Redirect to="/instructor" />;
  return <SpiReport />;
}

function Router() {
  return (
    <Suspense fallback={<PageLoader />}>
      <Switch>
        {/* Public */}
        <Route path="/" component={Landing} />
        <Route path="/staff-login" component={StaffLogin} />
        <Route path="/student-login" component={StudentLogin} />
        {/* Student report: public, opens by the student UID alone (the quiz comes first without a staff login). */}
        <Route path="/spi/:studentId" component={ReportRoute} />

        {/* Authenticated dashboard */}
        <Route path="/dashboard">
          <Protected>
            <Overview />
          </Protected>
        </Route>
        {/* The previous Overview, kept as it was. */}
        <Route path="/dashboard/classic">
          <Protected>
            <Dashboard />
          </Protected>
        </Route>
        <Route path="/dashboard/students">
          <Protected>
            <Students />
          </Protected>
        </Route>
        <Route path="/dashboard/attendance-stats/campuses">
          <Protected>
            <CampusWiseStats />
          </Protected>
        </Route>
        <Route path="/dashboard/attendance-stats/sessions">
          <Protected>
            <SubjectSessions />
          </Protected>
        </Route>
        <Route path="/dashboard/attendance-stats/students">
          <Protected>
            <SubjectAttendanceStudents />
          </Protected>
        </Route>
        <Route path="/dashboard/attendance-stats">
          <Protected>
            <StudentAttendanceStats />
          </Protected>
        </Route>
        <Route path="/dashboard/spi-record">
          <Protected>
            <SpiRecordDashboard />
          </Protected>
        </Route>
        {/* SPI Analytics (was SPI Quiz): the old link keeps working. */}
        <Route path="/dashboard/spi-analytics">
          <Protected>
            <SpiAnalytics />
          </Protected>
        </Route>
        <Route path="/dashboard/spi-quiz">
          <Protected>
            <SpiAnalytics />
          </Protected>
        </Route>
        <Route path="/dashboard/assessments/students">
          <Protected>
            <Assessments />
          </Protected>
        </Route>
        <Route path="/dashboard/assessments/subjects">
          <Protected>
            <Assessments />
          </Protected>
        </Route>
        <Route path="/dashboard/assessments">
          <Protected>
            <Assessments />
          </Protected>
        </Route>
        <Route path="/dashboard/campuses">
          {FEATURES.campusAnalytics ? (
            <Protected>
              <Campuses />
            </Protected>
          ) : (
            <CampusAnalyticsRedirect />
          )}
        </Route>
        <Route path="/campus-analytics">
          <CampusAnalyticsRedirect />
        </Route>
        <Route path="/dashboard/queries">
          <Protected adminOnly>
            <Queries />
          </Protected>
        </Route>
        <Route path="/dashboard/reports/skill-debt">
          <Protected>
            <Reports />
          </Protected>
        </Route>
        <Route path="/dashboard/reports/insights">
          <Protected>
            <Reports />
          </Protected>
        </Route>
        <Route path="/dashboard/reports">
          <Protected>
            <Reports />
          </Protected>
        </Route>
        {/* Recovery is switched off for now (commented out, not deleted).
        <Route path="/dashboard/recovery/quiz/:campus/:subject">
          <Protected>
            <RecoveryQuizSubjectDetail />
          </Protected>
        </Route>
        <Route path="/dashboard/recovery/quiz">
          <Protected>
            <Recovery />
          </Protected>
        </Route>
        <Route path="/dashboard/recovery/incentives">
          <Protected>
            <IncentiveTracker />
          </Protected>
        </Route>
        <Route path="/dashboard/recovery/:campus/:subject">
          <Protected allowInstructor>
            <RecoverySubjectDetail />
          </Protected>
        </Route>
        <Route path="/dashboard/recovery">
          <Protected allowInstructor>
            <Recovery />
          </Protected>
        </Route>
        */}
        <Route path="/dashboard/profile">
          <Protected allowInstructor>
            <Profile />
          </Protected>
        </Route>
        {/* Recovery is switched off for now (commented out, not deleted).
        <Route path="/instructor">
          <Protected instructorOnly>
            <InstructorRecovery />
          </Protected>
        </Route>
        */}
        <Route path="/dashboard/requests">
          <Protected>
            <AttendanceRequests />
          </Protected>
        </Route>
        <Route path="/dashboard/bigquery">
          <Protected superadminOnly>
            <BigQueryExplorer />
          </Protected>
        </Route>

        {/* Admin (superadmin/admin) */}
        <Route path="/admin/users">
          <Protected adminOnly>
            <AdminUsers />
          </Protected>
        </Route>
        <Route path="/admin/campuses">
          <Protected adminOnly>
            <AdminCampuses />
          </Protected>
        </Route>
        <Route path="/admin/sa-course-map">
          <Protected adminOnly>
            <AdminSaCourseMap />
          </Protected>
        </Route>
        {/* Final SPI moved to the SPI Record Dashboard (Final SPI tab). */}
        <Route path="/admin/final-spi">
          <Redirect to="/dashboard/spi-record?tab=final" replace />
        </Route>

        {/* 404 fallback — keep last */}
        <Route component={NotFound} />
      </Switch>
    </Suspense>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
          <AuthProvider>
            <Router />
          </AuthProvider>
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
