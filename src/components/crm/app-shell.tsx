import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import {
  Bell,
  BarChart3,
  ClipboardList,
  FileClock,
  Building2,
  Map as MapIcon,
  Menu,
  Settings,
  ShieldCheck,
  Users,
  UserCheck,
  Hexagon,
  ListChecks,
  LogOut,
  UserCog,
  KeyRound,
  FolderOpen,
  Images,
  Clock,
  NotebookPen,
  MessagesSquare,
} from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useCommDoorbell } from "@/lib/comm/data";
import { useMe, type Me } from "@/hooks/use-me";
import { initials } from "@/lib/crm";
import { cn } from "@/lib/utils";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { useLocationSharing } from "@/hooks/use-location-sharing";

import { ProfileSetup } from "./profile-setup";
import { PersonAvatar } from "./person-avatar";

type NavItem = {
  to: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  show: (me: Me) => boolean;
};

const NAV: NavItem[] = [
  { to: "/map", label: "Map", icon: MapIcon, show: () => true },
  { to: "/leads", label: "Leads", icon: ClipboardList, show: () => true },
  { to: "/communications", label: "Communications", icon: MessagesSquare, show: () => true },
  { to: "/files", label: "Files", icon: FolderOpen, show: () => true },
  { to: "/pictures", label: "Pictures", icon: Images, show: () => true },
  { to: "/attendance", label: "Attendance", icon: Clock, show: () => true },
  { to: "/notes", label: "Notes", icon: NotebookPen, show: () => true },
  { to: "/tasks", label: "Tasks", icon: ListChecks, show: () => true },
  { to: "/territories", label: "Territories", icon: Hexagon, show: () => true },
  { to: "/teams", label: "Teams", icon: Building2, show: (m) => m.isAdmin || m.isManager },
  { to: "/employees", label: "Employees", icon: Users, show: (m) => m.isAdmin || m.isManager },
  { to: "/reports", label: "Reports", icon: BarChart3, show: () => true },
];
const ADMIN_NAV: NavItem[] = [
  { to: "/approvals", label: "Approvals", icon: UserCheck, show: (m) => m.isAdmin },
  { to: "/members", label: "Members", icon: UserCog, show: (m) => m.isAdmin },
  { to: "/roles", label: "Roles", icon: KeyRound, show: (m) => m.isAdmin },
  { to: "/audit", label: "Audit log", icon: FileClock, show: (m) => m.isAdmin },
  { to: "/organization", label: "Organization", icon: ShieldCheck, show: (m) => m.isAdmin },
];

export function useUnreadCount() {
  const me = useMe();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ["notifications", "unread"],
    queryFn: async () => {
      const { count, error } = await supabase
        .from("notifications")
        .select("id", { count: "exact", head: true })
        .eq("user_id", me.id)
        .is("read_at", null);
      if (error) throw error;
      return count ?? 0;
    },
  });
  useEffect(() => {
    const channel = supabase
      .channel(`notifications-${me.id}-${Math.random().toString(36).slice(2)}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "notifications", filter: `user_id=eq.${me.id}` },
        () => {
          void qc.invalidateQueries({ queryKey: ["notifications"] });
        },
      )
      .subscribe();
    return () => {
      void supabase.removeChannel(channel);
    };
  }, [me.id, qc]);
  return q.data ?? 0;
}

function RailLink({ item, active, compact }: { item: NavItem; active: boolean; compact: boolean }) {
  const Icon = item.icon;
  const link = (
    <Link
      to={item.to}
      aria-label={compact ? item.label : undefined}
      className={cn(
        "group min-h-10 items-center rounded-md text-sm font-medium text-sidebar-foreground/80 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
        compact
          ? "mx-auto grid size-10 place-items-center"
          : "grid h-10 w-full grid-cols-[40px_minmax(0,1fr)] gap-1 pr-3 [&>svg]:justify-self-center",
        active && "bg-sidebar-accent text-sidebar-accent-foreground",
      )}
    >
      <Icon className="size-[18px] shrink-0" />
      {!compact && <span className="min-w-0 truncate">{item.label}</span>}
    </Link>
  );
  if (!compact) return link;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{link}</TooltipTrigger>
      <TooltipContent side="right">{item.label}</TooltipContent>
    </Tooltip>
  );
}

function MobileLink({
  item,
  active,
  onNavigate,
}: {
  item: NavItem;
  active: boolean;
  onNavigate: () => void;
}) {
  const Icon = item.icon;
  return (
    <Link
      to={item.to}
      onClick={onNavigate}
      className={cn(
        "flex items-center gap-3 rounded-lg px-3 py-2 text-sm font-medium hover:bg-sidebar-accent",
        active && "bg-sidebar-accent text-sidebar-accent-foreground",
      )}
    >
      <Icon className="size-4 shrink-0" /> {item.label}
    </Link>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const me = useMe();
  useCommDoorbell(me.profile.organization_id);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [mobileOpen, setMobileOpen] = useState(false);
  const unread = useUnreadCount();
  const qc = useQueryClient();
  const navigate = useNavigate();
  useLocationSharing(); // keeps sending positions while the employee has sharing switched on

  useEffect(() => {
    // light-touch "last active" heartbeat (at most every 5 minutes)
    const last = me.profile.last_active_at ? new Date(me.profile.last_active_at).getTime() : 0;
    if (Date.now() - last > 5 * 60_000) {
      void supabase
        .from("profiles")
        .update({ last_active_at: new Date().toISOString() })
        .eq("id", me.id);
    }
  }, [me.id, me.profile.last_active_at]);

  const isActive = (to: string) => pathname === to || pathname.startsWith(to + "/");
  // The map gets an icon-only rail for more room; every other section shows names.
  const compactRail = isActive("/map");
  const main = NAV.filter((n) => n.show(me));
  const admin = ADMIN_NAV.filter((n) => n.show(me));

  async function signOut() {
    await qc.cancelQueries();
    qc.clear();
    await supabase.auth.signOut();
    navigate({ to: "/auth", replace: true });
  }

  const userMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="size-10 shrink-0 rounded-full"
          aria-label="Account menu"
        >
          <PersonAvatar person={me.profile} className="size-9 border" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="end" className="w-56">
        <DropdownMenuLabel>
          <div className="truncate text-sm">{me.profile.full_name || me.email}</div>
          <div className="text-xs font-normal capitalize text-muted-foreground">
            {me.role ?? "member"}
          </div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link to="/profile">
            <UserCog /> Profile
          </Link>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link to="/settings">
            <Settings /> Settings
          </Link>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={signOut}>
          <LogOut /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  const bell = (
    <Link
      to="/notifications"
      className="relative flex size-10 shrink-0 items-center justify-center rounded-md text-sidebar-foreground/80 hover:bg-sidebar-accent"
      aria-label={`Notifications (${unread} unread)`}
    >
      <Bell className="size-[18px]" />
      {unread > 0 && (
        <span className="absolute -right-0.5 -top-0.5 flex min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-semibold leading-4 text-destructive-foreground">
          {unread > 99 ? "99+" : unread}
        </span>
      )}
    </Link>
  );

  return (
    <TooltipProvider delayDuration={300}>
      <div className="flex h-dvh overflow-hidden bg-background">
        <aside
          data-compact={compactRail}
          className={cn(
            "hidden shrink-0 flex-col overflow-hidden border-r bg-sidebar py-4 transition-[width] duration-200 md:flex",
            compactRail ? "w-16" : "w-52",
          )}
        >
          <Link
            to="/map"
            className={cn(
              "mb-4 flex h-10 items-center gap-2 text-sm font-bold",
              compactRail ? "mx-auto w-10 justify-center" : "mx-3",
            )}
            aria-label="SIMEX CRM home"
          >
            <span className="grid size-10 shrink-0 place-items-center rounded-md bg-primary text-primary-foreground">
              SX
            </span>
            {!compactRail && <span className="truncate">SIMEX CRM</span>}
          </Link>
          <nav
            className={cn(
              "flex min-h-0 w-full flex-1 flex-col gap-1 overflow-x-hidden overflow-y-auto",
              compactRail ? "items-center px-2" : "px-3",
            )}
            aria-label="Main"
          >
            {main.map((n) => (
              <RailLink key={n.to} item={n} active={isActive(n.to)} compact={compactRail} />
            ))}
            {admin.length > 0 && <div className="mx-2 my-2 border-t" />}
            {admin.map((n) => (
              <RailLink key={n.to} item={n} active={isActive(n.to)} compact={compactRail} />
            ))}
          </nav>
          <div
            className={cn(
              "mt-3 flex items-center gap-2 border-t pt-3",
              compactRail ? "w-full flex-col px-2" : "mx-3 justify-between",
            )}
          >
            {bell}
            {userMenu}
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="grid h-14 shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 border-b bg-card px-3 md:hidden">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setMobileOpen(true)}
              aria-label="Open menu"
            >
              <Menu />
            </Button>
            <span className="min-w-0 truncate text-center text-sm font-bold">SIMEX CRM</span>
            <div className="flex items-center gap-1">
              {bell}
              {userMenu}
            </div>
          </header>
          <main className="crm-workspace min-h-0 min-w-0 flex-1 overflow-y-auto">
            {me.profile.onboarding_completed_at ? (
              children
            ) : (
              <div className="mx-auto max-w-lg p-4 sm:p-6">
                <h1 className="mb-6 text-xl font-semibold">Complete your profile</h1>
                <ProfileSetup onboarding />
              </div>
            )}
          </main>
        </div>

        <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
          <SheetContent side="left" className="w-72 max-w-[90vw] overflow-y-auto bg-sidebar p-4">
            <SheetTitle className="mb-4">SIMEX CRM</SheetTitle>
            <nav className="flex flex-col gap-1">
              {main.map((n) => (
                <MobileLink
                  key={n.to}
                  item={n}
                  active={isActive(n.to)}
                  onNavigate={() => setMobileOpen(false)}
                />
              ))}
              {admin.length > 0 && <div className="my-2 border-t" />}
              {admin.map((n) => (
                <MobileLink
                  key={n.to}
                  item={n}
                  active={isActive(n.to)}
                  onNavigate={() => setMobileOpen(false)}
                />
              ))}
            </nav>
          </SheetContent>
        </Sheet>
      </div>
    </TooltipProvider>
  );
}

export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: React.ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3 border-b bg-card px-4 py-4 lg:flex-row lg:items-end lg:justify-between sm:px-6">
      <div className="min-w-0">
        <h1 className="break-words text-xl font-semibold">{title}</h1>
        {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && (
        <div className="grid min-w-0 grid-cols-2 items-center gap-2 sm:flex sm:flex-wrap lg:shrink-0 [&>*]:min-w-0 [&>*]:max-w-full [&>*:last-child:nth-child(odd)]:col-span-2">
          {actions}
        </div>
      )}
    </div>
  );
}

export function PageBody({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return <div className={cn("min-w-0 break-words p-4 sm:p-6", className)}>{children}</div>;
}
