import React, { useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { Logo, LogoMark } from "./LogoMark";
import { useAuth } from "@/contexts/AuthContext";
import { useLogout } from "@workspace/api-client-react";
import {
  LayoutGrid,
  UsersRound,
  MapPin,
  Inbox,
  Shield,
  Building,
  LogOut,
  User,
  Database,
  Menu,
  X,
  ChevronDown,
  BarChart3,
  AlertTriangle,
  ClipboardCheck,
  BookOpenCheck,
  FileBarChart2,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Link2,
  Award,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { roleLabel } from "@/lib/roleLabels";
import { useUnreadNotificationCount } from "@/hooks/useUnreadNotificationCount";
import { useQueryInboxSummary } from "@/hooks/useQueryInboxSummary";
import { useSaCourseMapSummary } from "@/hooks/useSaCourseMap";
import { FEATURES } from "@/lib/featureFlags";

const REQUEST_ROLES = ["superadmin", "admin", "boa", "hod"];
const QUIZ_ANALYTICS_ROLES = ["superadmin", "admin", "hod", "capability_manager"];

interface NavItem {
  label: string;
  href: string;
  icon: React.ElementType;
}

const mainNav: NavItem[] = [
  { label: "Overview", href: "/dashboard", icon: LayoutGrid },
  { label: "Student Directory", href: "/dashboard/students", icon: UsersRound },
  { label: "Student Attendance Stats", href: "/dashboard/attendance-stats", icon: BarChart3 },
  { label: "SPI Record Dashboard", href: "/dashboard/spi-record", icon: FileBarChart2 },
  { label: "Assessments", href: "/dashboard/assessments", icon: BookOpenCheck },
  { label: "SPI Quiz", href: "/dashboard/spi-quiz", icon: ClipboardCheck },
  { label: "Campus Analytics", href: "/dashboard/campuses", icon: MapPin },
  // { label: "Recovery", href: "/dashboard/recovery", icon: AlertTriangle }, // Recovery is switched off for now
];

const adminNav: NavItem[] = [
  { label: "User Access", href: "/admin/users", icon: Shield },
  { label: "Campus Setup", href: "/admin/campuses", icon: Building },
  { label: "SA Course Mapping", href: "/admin/sa-course-map", icon: Link2 },
];

function NavItemLink({
  item,
  active,
  onNavigate,
  badge,
  collapsed = false,
}: {
  item: NavItem;
  active: boolean;
  onNavigate?: () => void;
  badge?: number;
  collapsed?: boolean;
}) {
  const hasBadge = badge != null && badge > 0;
  return (
    <Link
      href={item.href}
      onClick={onNavigate}
      title={collapsed ? item.label : undefined}
      aria-label={collapsed ? item.label : undefined}
    >
      <div
        className={cn(
          "group relative flex items-center gap-3 rounded-xl py-2.5 pl-3 pr-2 text-[13px] font-medium transition-colors cursor-pointer",
          active
            ? "bg-brand-50 font-semibold text-brand-600"
            : "text-brand-900 hover:bg-slate-50 hover:text-brand-600",
        )}
      >
        <item.icon className="h-[18px] w-[18px] shrink-0 opacity-90" />
        <span
          className={cn(
            "min-w-0 flex-1 truncate whitespace-nowrap transition-opacity duration-200",
            collapsed && "pointer-events-none opacity-0",
          )}
        >
          {item.label}
        </span>
        {hasBadge && !collapsed && (
          <span className="rounded bg-brand-600 px-1.5 py-0.5 text-[10px] font-bold text-white">
            {badge > 99 ? "99+" : badge}
          </span>
        )}
        {hasBadge && collapsed && (
          <span className="absolute left-7 top-1.5 h-2 w-2 rounded-full bg-brand-600 ring-2 ring-white" aria-hidden />
        )}
      </div>
    </Link>
  );
}

function SectionLabel({ collapsed, first, children }: { collapsed: boolean; first?: boolean; children: React.ReactNode }) {
  if (collapsed) {
    return <div className={cn("mx-3 border-t border-slate-200", first ? "mb-2" : "my-3")} aria-hidden />;
  }
  return (
    <p
      className={cn(
        "whitespace-nowrap px-3 pb-2 text-[10px] font-semibold uppercase tracking-wider text-slate-400",
        !first && "pt-5",
      )}
    >
      {children}
    </p>
  );
}

function ProfileMenu({ onNavigate, collapsed = false }: { onNavigate?: () => void; collapsed?: boolean }) {
  const { user } = useAuth();
  const logout = useLogout();
  const [open, setOpen] = useState(false);
  const isSuperadmin = user?.role === "superadmin";

  const handleLogout = () => {
    setOpen(false);
    logout.mutate(undefined, {
      onSuccess: () => {
        window.location.href = "/staff-login";
      },
    });
  };

  return (
    <div className="relative border-t border-slate-200 p-3">
      {open && (
        <div
          className="fixed inset-0 z-30"
          onClick={() => setOpen(false)}
          aria-hidden
        />
      )}
      {open && (
        <div
          className={cn(
            "absolute bottom-full left-3 right-3 z-40 mb-2 rounded-xl border border-slate-200 bg-white py-1 shadow-lg md:bottom-0 md:left-full md:right-auto md:mb-0 md:ml-2 md:w-52",
            collapsed && "left-full right-auto bottom-0 mb-0 ml-2 w-52",
          )}
        >
          <Link
            href="/dashboard/profile"
            onClick={() => {
              setOpen(false);
              onNavigate?.();
            }}
          >
            <div className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm text-brand-900 hover:bg-brand-50">
              <User className="h-4 w-4" /> My Profile
            </div>
          </Link>
          {isSuperadmin && (
            <Link
              href="/dashboard/bigquery"
              onClick={() => {
                setOpen(false);
                onNavigate?.();
              }}
            >
              <div className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm text-brand-900 hover:bg-brand-50">
                <Database className="h-4 w-4" /> Data Explorer
              </div>
            </Link>
          )}
          <div className="my-1 border-t border-slate-200" />
          <button
            onClick={handleLogout}
            className="flex w-full items-center gap-2 px-3 py-2 text-sm text-red-600 hover:bg-red-50"
          >
            <LogOut className="h-4 w-4" /> Sign out
          </button>
        </div>
      )}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left hover:bg-slate-50"
        title={collapsed ? `${user?.name ?? ""} · ${roleLabel(user?.role)}` : undefined}
        aria-label={collapsed ? "Open profile menu" : undefined}
      >
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-brand-300 to-brand-600 text-sm font-semibold text-white">
          {user?.name?.charAt(0).toUpperCase()}
        </div>
        <div className={cn("min-w-0 flex-1 transition-opacity duration-200", collapsed && "opacity-0")}>
          <p className="truncate whitespace-nowrap text-sm font-medium text-brand-900">{user?.name}</p>
          <p className="truncate whitespace-nowrap text-xs text-slate-500">{roleLabel(user?.role)}</p>
        </div>
        <ChevronDown
          className={cn(
            "h-4 w-4 shrink-0 text-slate-400 transition-transform",
            open && "rotate-180",
            collapsed && "hidden",
          )}
        />
      </button>
    </div>
  );
}

function SidebarInner({
  onNavigate,
  collapsed = false,
  onToggle,
}: {
  onNavigate?: () => void;
  collapsed?: boolean;
  onToggle?: () => void;
}) {
  const { user } = useAuth();
  const [location] = useLocation();
  const canManage = user?.role === "superadmin" || user?.role === "admin";
  const canRequests = REQUEST_ROLES.includes(user?.role ?? "");
  const unread = useUnreadNotificationCount(canRequests);
  // Admin and Super Admin only: the count of student queries waiting for a reply.
  const { data: queryInbox } = useQueryInboxSummary(canManage);
  // Admin and Super Admin only: Skill Assessment courses on live reports waiting to be mapped.
  const { data: saMap } = useSaCourseMapSummary(canManage);
  const visibleMainNav = mainNav.filter(
    (item) =>
      (item.href !== "/dashboard/campuses" ||
        (FEATURES.campusAnalytics && user?.role !== "boa" && user?.role !== "cos")) &&
      (item.href !== "/dashboard/spi-quiz" || QUIZ_ANALYTICS_ROLES.includes(user?.role ?? "")),
  );
  const instructorNav: NavItem[] = [
    // { label: "Report recovery", href: "/instructor", icon: ClipboardCheck }, // Recovery is switched off for now
    // { label: "Recovery", href: "/dashboard/recovery", icon: AlertTriangle }, // Recovery is switched off for now
  ];
  const renderedMainNav = user?.role === "instructor" ? instructorNav : visibleMainNav;

  return (
    // No overflow clipping here: the profile menu opens outside the sidebar, to its right.
    // The header and nav clip their own content while the width animates.
    <div className="flex h-full min-w-0 flex-1 flex-col border-r border-slate-200 bg-white">
      <div
        className={cn(
          "flex items-center overflow-hidden border-b border-slate-200 py-4",
          collapsed ? "flex-col gap-3 px-2" : "justify-between gap-2 px-4",
        )}
      >
        {collapsed ? <LogoMark /> : <Logo className="min-w-0 gap-3" />}
        {onToggle && (
          <button
            type="button"
            onClick={onToggle}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            className="shrink-0 rounded-md p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-brand-600"
          >
            {collapsed ? <PanelLeftOpen className="h-[18px] w-[18px]" /> : <PanelLeftClose className="h-[18px] w-[18px]" />}
          </button>
        )}
      </div>

      <nav className={cn("scrollbar-none flex-1 space-y-0.5 overflow-y-auto overflow-x-hidden py-4", collapsed ? "px-1.5" : "px-2")}>
        <SectionLabel collapsed={collapsed} first>
          Main
        </SectionLabel>
        {renderedMainNav.map((item) => (
          <NavItemLink
            key={item.href}
            item={item}
            active={
              location === item.href ||
              (item.href !== "/dashboard" &&
                location.startsWith(`${item.href}/`))
            }
            onNavigate={onNavigate}
            collapsed={collapsed}
          />
        ))}

        {canRequests && (
          <>
            <SectionLabel collapsed={collapsed}>Operations</SectionLabel>
            <NavItemLink
              item={{
                label: "Request Inbox",
                href: "/dashboard/requests",
                icon: Inbox,
              }}
              active={location === "/dashboard/requests"}
              onNavigate={onNavigate}
              badge={unread}
              collapsed={collapsed}
            />
          </>
        )}

        {canManage && (
          <>
            <SectionLabel collapsed={collapsed}>Administration</SectionLabel>
            <NavItemLink
              item={{ label: "Student Queries", href: "/dashboard/queries", icon: MessageSquare }}
              active={location === "/dashboard/queries"}
              onNavigate={onNavigate}
              badge={queryInbox?.needsReply}
              collapsed={collapsed}
            />
            {adminNav.map((item) => (
              <NavItemLink
                key={item.href}
                item={item}
                active={location === item.href}
                onNavigate={onNavigate}
                badge={item.href === "/admin/sa-course-map" ? saMap?.toConfirm : undefined}
                collapsed={collapsed}
              />
            ))}
            {user?.role === "superadmin" && (
              <NavItemLink
                item={{ label: "Final SPI", href: "/admin/final-spi", icon: Award }}
                active={location === "/admin/final-spi"}
                onNavigate={onNavigate}
                collapsed={collapsed}
              />
            )}
          </>
        )}
      </nav>

      <ProfileMenu onNavigate={onNavigate} collapsed={collapsed} />
    </div>
  );
}

const COLLAPSED_KEY = "dashboard-sidebar-collapsed";

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function DashboardLayout({ children }: { children: React.ReactNode }) {
  // Keyed on the path so each page change replays the short fade-in.
  const [location] = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [isCollapsed, setIsCollapsed] = useState(readCollapsed);

  useEffect(() => {
    try {
      window.localStorage.setItem(COLLAPSED_KEY, isCollapsed ? "1" : "0");
    } catch {
      // Storage can be blocked; the toggle still works for this visit.
    }
    // Charts size themselves on window resize; nudge them once the width transition ends.
    const timer = window.setTimeout(() => window.dispatchEvent(new Event("resize")), 220);
    return () => window.clearTimeout(timer);
  }, [isCollapsed]);

  return (
    <div className="min-h-[100dvh] overflow-x-hidden bg-background">
      <aside
        className={cn(
          "fixed inset-y-0 left-0 z-20 hidden transition-[width] duration-200 ease-in-out motion-reduce:transition-none md:flex",
          isCollapsed ? "w-16" : "w-[240px]",
        )}
      >
        <SidebarInner collapsed={isCollapsed} onToggle={() => setIsCollapsed((value) => !value)} />
      </aside>

      <header className="fixed inset-x-0 top-0 z-20 flex h-14 items-center justify-between border-b border-slate-200 bg-white px-4 md:hidden">
        <Logo className="scale-90 origin-left" />
        <button
          type="button"
          onClick={() => setMobileOpen(true)}
          aria-label="Open menu"
          className="rounded-md p-2 text-slate-600 hover:bg-slate-100"
        >
          <Menu className="h-5 w-5" />
        </button>
      </header>

      {mobileOpen && (
        <div className="fixed inset-0 z-40 md:hidden">
          <div
            className="absolute inset-0 bg-slate-900/60"
            onClick={() => setMobileOpen(false)}
            aria-hidden
          />
          <div className="absolute inset-y-0 left-0 w-[240px]">
            <button
              type="button"
              onClick={() => setMobileOpen(false)}
              aria-label="Close menu"
              className="absolute right-2 top-3 z-50 rounded-md p-1.5 text-slate-400 hover:bg-slate-100"
            >
              <X className="h-5 w-5" />
            </button>
            <SidebarInner onNavigate={() => setMobileOpen(false)} />
          </div>
        </div>
      )}

      <main
        className={cn(
          "flex min-h-[100dvh] min-w-0 flex-col overflow-x-hidden overflow-y-auto pt-14 transition-[padding] duration-200 ease-in-out motion-reduce:transition-none md:h-[100dvh] md:pt-0 bg-background",
          isCollapsed ? "md:pl-16" : "md:pl-[240px]",
        )}
      >
        <div key={location} className="flex min-h-0 w-full flex-1 animate-page-in flex-col overflow-x-hidden pl-2 pr-8 sm:pl-3 sm:pr-10 lg:pr-12">
          {children}
        </div>
      </main>
    </div>
  );
}
