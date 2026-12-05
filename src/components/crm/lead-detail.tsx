import { LeadHeading } from "./lead-heading";
import { LeadProgress } from "./lead-progress";
import { AssetWorkspace } from "./asset-workspace";
import { LeadCommunications } from "@/components/comm/lead-communications";
import { leadCommEventsOptions } from "@/lib/comm/data";
import { PersonIdentity } from "./person-avatar";
import { useMemo, useState } from "react";
import { useIsMobile } from "@/hooks/use-mobile";
import { useLeadTabVisibility } from "@/hooks/use-lead-tab-visibility";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  ArrowRightLeft,
  CalendarPlus,
  CheckCircle2,
  ChevronDown,
  Edit3,
  ExternalLink,
  MapPin,
  MoreHorizontal,
  NotebookPen,
  Phone,
  Mail,
  Trash2,
  UserPlus,
  X,
  Users,
  Circle,
} from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useMe } from "@/hooks/use-me";
import { usePeopleMap, useTeamsMap, personName } from "@/hooks/use-directory";
import {
  leadDetailQueryOptions,
  territoriesQueryOptions,
  useInvalidateLead,
  useLead,
  type Lead,
} from "@/hooks/use-leads";
import {
  ACTIVITY_LABEL,
  COLLAB_ROLES,
  LOST_REASONS,
  TRANSFER_REASONS,
  formatMoney,
  isTaskOverdue,
  leadCode,
  statusMeta,
  errMsg,
} from "@/lib/crm";
import { cn } from "@/lib/utils";
import {
  ErrorState,
  KV,
  Loading,
  PriorityBadge,
  Section,
  StatusBadge,
  TimeAgo,
  fmtDate,
} from "./common";
import { ActivityDialog, CollaboratorDialog, OwnershipDialog, StatusDialog } from "./lead-actions";
import { LeadFormDialog } from "./lead-form";
import { TaskDialog, type Task } from "./task-dialog";

export function LeadDetail({
  leadId,
  compact,
  onClose,
  onShowOnMap,
}: {
  leadId: string;
  compact?: boolean;
  onClose?: () => void;
  onShowOnMap?: (l: Lead) => void;
}) {
  const { data, isLoading, error } = useLead(leadId);
  if (isLoading) return <Loading />;
  if (error)
    return (
      <div className="p-4">
        <ErrorState error={error} />
      </div>
    );
  if (!data?.lead)
    return (
      <div className="p-6 text-sm text-muted-foreground">
        This lead doesn't exist or you don't have access to it.
      </div>
    );
  return (
    <LeadDetailInner
      lead={data.lead}
      access={data.access}
      compact={compact}
      onClose={onClose}
      onShowOnMap={onShowOnMap}
    />
  );
}

function LeadDetailInner({
  lead,
  access,
  compact,
  onClose,
  onShowOnMap,
}: {
  lead: Lead;
  access: string | null;
  compact?: boolean | undefined;
  onClose?: (() => void) | undefined;
  onShowOnMap?: ((l: Lead) => void) | undefined;
}) {
  const me = useMe();
  const people = usePeopleMap();
  const teams = useTeamsMap();
  const navigate = useNavigate();
  const invalidate = useInvalidateLead();
  const detail = useQuery(leadDetailQueryOptions(lead.id));
  const commEvents = useQuery(leadCommEventsOptions(lead.id));
  const activities = detail.data?.activities;
  const messageEvents = commEvents.data;
  const timeline = useMemo(() => {
    type Activity = NonNullable<typeof activities>[number];
    type CommEvent = NonNullable<typeof messageEvents>[number];
    const items: (
      { kind: "activity"; at: string; a: Activity } | { kind: "comm"; at: string; m: CommEvent }
    )[] = [
      ...(activities ?? []).map((a) => ({ kind: "activity" as const, at: a.occurred_at, a })),
      ...(messageEvents ?? []).map((m) => ({
        kind: "comm" as const,
        at: m.provider_timestamp ?? m.created_at,
        m,
      })),
    ];
    return items.sort((x, y) => Date.parse(y.at) - Date.parse(x.at));
  }, [activities, messageEvents]);
  const { data: territories = [] } = useQuery(territoriesQueryOptions);
  const [dlg, setDlg] = useState<
    null | "edit" | "status" | "assign" | "request" | "collab" | "activity" | "task" | "delete"
  >(null);
  const [editTask, setEditTask] = useState<Task | null>(null);
  const hideTabsOnScroll = useIsMobile(1024);
  const {
    hidden: tabsHidden,
    scrollRef,
    onScroll: onDetailScroll,
    reset: resetTabs,
  } = useLeadTabVisibility(hideTabsOnScroll, lead.id);

  const isMgr = access === "admin" || access === "manager";
  const canEdit = ["admin", "manager", "owner", "creator", "editor"].includes(access ?? "");
  const canContribute = canEdit || access === "contributor";
  const canCollab = isMgr || access === "owner";
  const territory = territories.find((t) => t.id === lead.territory_id);
  const owner = lead.owner_id ? people.get(lead.owner_id) : null;
  const pending = detail.data?.transfers.find((t) => t.status === "pending");
  const canReview =
    pending &&
    (me.isAdmin || (!pending.is_cross_team && me.managedTeamIds.includes(lead.team_id ?? "")));

  async function review(approve: boolean) {
    if (!pending) return;
    const { error } = await supabase.rpc("review_lead_transfer", {
      _request_id: pending.id,
      _approve: approve,
    });
    if (error) return void toast.error(error.message);
    toast.success(approve ? "Transfer approved" : "Transfer rejected");
    invalidate(lead.id);
  }
  async function cancelRequest() {
    if (!pending) return;
    const { error } = await supabase.rpc("cancel_lead_transfer", { _request_id: pending.id });
    if (error) return void toast.error(error.message);
    invalidate(lead.id);
  }
  async function removeCollab(userId: string) {
    const { error } = await supabase.rpc("remove_lead_collaborator", {
      _lead_id: lead.id,
      _user_id: userId,
    });
    if (error) return void toast.error(error.message);
    toast.success("Collaborator removed");
    invalidate(lead.id);
  }
  async function del() {
    const { error } = await supabase.rpc("soft_delete_lead", { _lead_id: lead.id });
    if (error) return void toast.error(errMsg(error));
    toast.success("Lead deleted");
    invalidate(lead.id);
    setDlg(null);
    onClose?.();
    if (!compact) navigate({ to: "/leads" });
  }
  async function setTaskStatus(t: Task, status: Task["status"]) {
    const { error } = await supabase.from("tasks").update({ status }).eq("id", t.id);
    if (error) return void toast.error(error.message);
    invalidate(lead.id);
  }

  const tasks = detail.data?.tasks ?? [];
  const openTasks = tasks.filter((t) => t.status === "pending" || t.status === "in_progress");

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      {!!detail.data?.failedSections.length && (
        <p role="status" className="border-b px-4 py-2 text-sm text-destructive">
          Could not load {detail.data.failedSections.join(", ")}.{" "}
          <button type="button" className="underline" onClick={() => void detail.refetch()}>
            Retry
          </button>
        </p>
      )}
      <div className="max-h-[42%] shrink-0 overflow-y-auto border-b p-4">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2 font-mono text-[11px] text-muted-foreground">
              {leadCode(lead.lead_number)}{" "}
              {access && (
                <Badge variant="outline" className="h-4 px-1.5 font-sans text-[10px] capitalize">
                  {access}
                </Badge>
              )}
            </div>
            <div className="mt-1">
              <LeadHeading lead={lead} as={compact ? "h2" : "h1"} />
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {compact && (
              <Button variant="ghost" size="icon" asChild aria-label="Open full page">
                <Link to="/leads/$leadId" params={{ leadId: lead.id }}>
                  <ExternalLink />
                </Link>
              </Button>
            )}
            {onClose && (
              <Button variant="ghost" size="icon" onClick={onClose} aria-label="Close panel">
                <X />
              </Button>
            )}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            onClick={() => canEdit && setDlg("status")}
            disabled={!canEdit}
            className="group inline-flex items-center gap-1"
          >
            <StatusBadge status={lead.status} />
            {canEdit && (
              <ChevronDown className="size-3 text-muted-foreground group-hover:text-foreground" />
            )}
          </button>
          <PriorityBadge priority={lead.priority} />
          {lead.status === "lost" && lead.lost_reason && (
            <span className="text-xs text-muted-foreground">
              · {LOST_REASONS.find((r) => r.value === lead.lost_reason)?.label}
            </span>
          )}
        </div>
        <div className="mt-3 grid grid-cols-2 gap-2 [&>button]:w-full">
          {canContribute && (
            <Button size="sm" variant="outline" onClick={() => setDlg("activity")}>
              <NotebookPen /> Log activity
            </Button>
          )}
          {canContribute && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setEditTask(null);
                setDlg("task");
              }}
            >
              <CalendarPlus /> Follow-up
            </Button>
          )}
          {isMgr ? (
            <Button size="sm" onClick={() => setDlg("assign")}>
              <ArrowRightLeft /> {lead.owner_id ? "Transfer" : "Assign"}
            </Button>
          ) : (
            !pending && (
              <Button size="sm" variant="outline" onClick={() => setDlg("request")}>
                <ArrowRightLeft /> Request transfer
              </Button>
            )
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="outline" aria-label="More actions">
                <MoreHorizontal />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {canEdit && (
                <DropdownMenuItem onClick={() => setDlg("edit")}>
                  <Edit3 /> Edit lead
                </DropdownMenuItem>
              )}
              {canEdit && (
                <DropdownMenuItem onClick={() => setDlg("status")}>
                  <Circle /> Change status
                </DropdownMenuItem>
              )}
              {canContribute && (
                <DropdownMenuItem onClick={() => setDlg("activity")}>
                  <MapPin /> Record visit / check-in
                </DropdownMenuItem>
              )}
              {canCollab && (
                <DropdownMenuItem onClick={() => setDlg("collab")}>
                  <UserPlus /> Add collaborator
                </DropdownMenuItem>
              )}
              {isMgr && !pending && (
                <DropdownMenuItem onClick={() => setDlg("request")}>
                  <ArrowRightLeft /> Request cross-team transfer
                </DropdownMenuItem>
              )}
              {lead.latitude != null && onShowOnMap && (
                <DropdownMenuItem onClick={() => onShowOnMap(lead)}>
                  <MapPin /> Show on map
                </DropdownMenuItem>
              )}
              {lead.latitude != null && !onShowOnMap && (
                <DropdownMenuItem asChild>
                  <Link to="/map" search={{ lead: lead.id }}>
                    <MapPin /> Open on map
                  </Link>
                </DropdownMenuItem>
              )}
              {isMgr && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem className="text-destructive" onClick={() => setDlg("delete")}>
                    <Trash2 /> Delete lead
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        <LeadProgress lead={lead} editable={canEdit} details />
        {pending && (
          <div className="mt-3 rounded-lg border border-warning/50 bg-warning/10 p-3 text-sm">
            <p className="font-medium">
              Transfer pending{" "}
              {pending.is_cross_team && (
                <Badge variant="outline" className="ml-1">
                  Cross-team
                </Badge>
              )}
            </p>
            <p className="mt-0.5 text-muted-foreground">
              To {personName(people.get(pending.to_owner_id))} ·{" "}
              {TRANSFER_REASONS.find((r) => r.value === pending.reason)?.label}
              {pending.notes ? ` · ${pending.notes}` : ""} · requested by{" "}
              {personName(people.get(pending.requested_by ?? ""))}
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              {canReview && (
                <Button size="sm" onClick={() => review(true)}>
                  Approve
                </Button>
              )}
              {canReview && (
                <Button size="sm" variant="outline" onClick={() => review(false)}>
                  Reject
                </Button>
              )}
              {pending.requested_by === me.id && (
                <Button size="sm" variant="ghost" onClick={cancelRequest}>
                  Cancel request
                </Button>
              )}
            </div>
          </div>
        )}
      </div>

      <Tabs
        defaultValue="overview"
        className="flex min-h-0 flex-1 flex-col gap-0"
        onValueChange={resetTabs}
      >
        <div data-testid="lead-tabs" data-compact={tabsHidden} className="min-h-0 shrink-0 bg-card">
          <div className="min-h-0 overflow-hidden">
            <div className="border-b">
              <TabsList
                className={cn(
                  "mx-3 grid h-auto w-[calc(100%-1.5rem)] grid-cols-4 gap-1 transition-all duration-200 motion-reduce:transition-none sm:mx-4 sm:w-[calc(100%-2rem)] [&>button]:px-2 [&>button]:transition-all",
                  tabsHidden
                    ? "my-1.5 [&>button]:min-h-7 [&>button]:py-0.5 [&>button]:text-xs"
                    : "my-3 [&>button]:min-h-10 [&>button]:text-sm",
                  !compact && "lg:grid-cols-7",
                )}
              >
                <TabsTrigger value="overview">Overview</TabsTrigger>
                <TabsTrigger value="activity">Activity</TabsTrigger>
                <TabsTrigger value="tasks">
                  Tasks
                  {openTasks.length > 0 && (
                    <span className="ml-1 text-xs text-muted-foreground">{openTasks.length}</span>
                  )}
                </TabsTrigger>
                <TabsTrigger value="history">History</TabsTrigger>
                <TabsTrigger value="files">Files</TabsTrigger>
                <TabsTrigger value="pictures">Pictures</TabsTrigger>
                <TabsTrigger value="messages">Messages</TabsTrigger>
              </TabsList>
            </div>
          </div>
        </div>
        <div
          ref={scrollRef}
          onScroll={onDetailScroll}
          data-testid="lead-detail-scroll"
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3 [overflow-anchor:none] sm:p-4"
        >
          <TabsContent value="overview" className="mt-0 space-y-5">
            <Section title="Contact">
              <dl>
                <KV label="Contact person">{lead.contact_person || "—"}</KV>
                <KV label="Phone">
                  {lead.phone ? (
                    <a
                      className="inline-flex items-center gap-1 text-primary hover:underline"
                      href={`tel:${lead.phone}`}
                    >
                      <Phone className="size-3" />
                      {lead.phone}
                    </a>
                  ) : (
                    "—"
                  )}
                </KV>
                <KV label="Email">
                  {lead.email ? (
                    <a
                      className="inline-flex items-center gap-1 text-primary hover:underline"
                      href={`mailto:${lead.email}`}
                    >
                      <Mail className="size-3" />
                      {lead.email}
                    </a>
                  ) : (
                    "—"
                  )}
                </KV>
                <KV label="Source">{lead.source || "—"}</KV>
                <KV label="Lead date">{fmtDate(lead.lead_date)}</KV>
                <KV label="Next follow-up">{fmtDate(lead.next_follow_up_at, true)}</KV>
              </dl>
              {lead.description && (
                <p className="whitespace-pre-wrap rounded-lg bg-muted p-3 text-sm">
                  {lead.description}
                </p>
              )}
            </Section>
            <Section title="Ownership">
              <dl>
                <KV label="Assigned to">
                  {owner ? (
                    <PersonIdentity person={owner} />
                  ) : (
                    <span className="text-warning">Not assigned yet</span>
                  )}
                </KV>
                <KV label="Primary owner">
                  {owner ? (
                    <PersonIdentity person={owner} />
                  ) : (
                    <span className="text-warning">Unassigned</span>
                  )}
                </KV>
                <KV label="Owning team">{teams.get(lead.team_id ?? "")?.name ?? "—"}</KV>
                <KV label="Created by">
                  {personName(people.get(lead.created_by ?? ""))} · {fmtDate(lead.created_at)}
                </KV>
                <KV label="Assigned by">
                  {lead.assigned_by
                    ? `${personName(people.get(lead.assigned_by))} · ${fmtDate(lead.assigned_at)}`
                    : "—"}
                </KV>
              </dl>
              <div className="space-y-1.5 pt-1">
                <div className="flex items-center justify-between text-sm">
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <Users className="size-3.5" /> Collaborators
                  </span>
                  {canCollab && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7"
                      onClick={() => setDlg("collab")}
                    >
                      <UserPlus /> Add
                    </Button>
                  )}
                </div>
                {(detail.data?.collaborators ?? []).length === 0 && (
                  <p className="text-sm text-muted-foreground">No collaborators.</p>
                )}
                {(detail.data?.collaborators ?? []).map((c) => (
                  <div
                    key={c.id}
                    className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-md border px-2.5 py-1.5 text-sm"
                  >
                    <span>
                      {personName(people.get(c.user_id))}{" "}
                      <span className="text-xs text-muted-foreground">
                        · {COLLAB_ROLES.find((r) => r.value === c.role)?.label}
                      </span>
                    </span>
                    {(canCollab || c.user_id === me.id) && (
                      <Button
                        size="icon"
                        variant="ghost"
                        className="size-7"
                        onClick={() => removeCollab(c.user_id)}
                        aria-label="Remove collaborator"
                      >
                        <X />
                      </Button>
                    )}
                  </div>
                ))}
              </div>
            </Section>
            <Section title="Location">
              <dl>
                <KV label="Address">{lead.address || "—"}</KV>
                <KV label="Coordinates">
                  {lead.latitude != null ? (
                    <span className="font-mono text-xs">
                      {lead.latitude.toFixed(5)}, {lead.longitude?.toFixed(5)}
                    </span>
                  ) : (
                    <span className="text-warning">Not mapped</span>
                  )}
                </KV>
                <KV label="Territory">
                  {territory ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2 rounded-sm" style={{ background: territory.color }} />
                      {territory.name}
                    </span>
                  ) : (
                    "—"
                  )}
                </KV>
              </dl>
            </Section>
            {(lead.project_type ||
              lead.estimated_value != null ||
              lead.boq_status ||
              lead.boq_notes) && (
              <Section title="Project">
                <dl>
                  <KV label="Project type">{lead.project_type || "—"}</KV>
                  <KV label="Estimated value">{formatMoney(lead.estimated_value)}</KV>
                  <KV label="BOQ status">{lead.boq_status || "—"}</KV>
                  {lead.boq_notes && <KV label="BOQ notes">{lead.boq_notes}</KV>}
                </dl>
              </Section>
            )}
          </TabsContent>

          <TabsContent value="files" className="mt-0">
            <AssetWorkspace category="file" leadId={lead.id} />
          </TabsContent>
          <TabsContent value="pictures" className="mt-0">
            <AssetWorkspace category="picture" leadId={lead.id} />
          </TabsContent>
          <TabsContent value="messages" className="mt-0">
            <LeadCommunications key={lead.id} lead={lead} canEdit={canEdit} />
          </TabsContent>
          <TabsContent value="activity" className="mt-0">
            {detail.isLoading ? (
              <Loading />
            ) : (
              <ol className="relative space-y-4 border-l pl-5">
                {timeline.map((entry) =>
                  entry.kind === "comm" ? (
                    <li
                      key={`comm-${entry.m.id}`}
                      className="relative"
                      data-testid="timeline-communication"
                    >
                      <span className="absolute -left-[26px] top-1 size-3 rounded-full border-2 border-card bg-accent-foreground" />
                      <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
                        <Link
                          to="/communications"
                          search={{ c: entry.m.conversation_id }}
                          className="font-semibold text-foreground underline-offset-2 hover:underline"
                        >
                          {entry.m.comm_conversations.channel === "whatsapp" ? "WhatsApp" : "Email"}{" "}
                          {entry.m.direction === "inbound" ? "received" : "sent"}
                        </Link>
                        <span>
                          {entry.m.direction === "outbound" && entry.m.sender_id
                            ? personName(people.get(entry.m.sender_id))
                            : (entry.m.comm_conversations.contact_name ??
                              entry.m.comm_conversations.contact_address)}
                        </span>
                        <span>· {fmtDate(entry.at, true)}</span>
                      </div>
                      <p className="mt-0.5 line-clamp-3 whitespace-pre-wrap text-sm">
                        {entry.m.subject ? `${entry.m.subject} — ` : ""}
                        {entry.m.body || `[${entry.m.kind}]`}
                      </p>
                    </li>
                  ) : (
                    (() => {
                      const a = entry.a;
                      return (
                        <li key={a.id} className="relative">
                          <span
                            className={cn(
                              "absolute -left-[26px] top-1 size-3 rounded-full border-2 border-card",
                              [
                                "lead_assignment",
                                "lead_transfer",
                                "status_change",
                                "collaborator_change",
                                "lead_created",
                              ].includes(a.type)
                                ? "bg-muted-foreground"
                                : "bg-primary",
                            )}
                          />
                          <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
                            <span className="font-semibold text-foreground">
                              {ACTIVITY_LABEL[a.type]}
                            </span>
                            <span>{personName(people.get(a.user_id ?? ""))}</span>
                            <span>· {fmtDate(a.occurred_at, true)}</span>
                          </div>
                          <p className="mt-0.5 whitespace-pre-wrap text-sm">{a.description}</p>
                        </li>
                      );
                    })()
                  ),
                )}
                {timeline.length === 0 && (
                  <p className="text-sm text-muted-foreground">No activity yet.</p>
                )}
              </ol>
            )}
          </TabsContent>

          <TabsContent value="tasks" className="mt-0 space-y-2">
            {canContribute && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setEditTask(null);
                  setDlg("task");
                }}
              >
                <CalendarPlus /> Schedule follow-up
              </Button>
            )}
            {(["open", "done"] as const).map((group) => {
              const list = tasks.filter((t) =>
                group === "open"
                  ? t.status === "pending" || t.status === "in_progress"
                  : t.status === "completed" || t.status === "cancelled",
              );
              if (list.length === 0) return null;
              return (
                <div key={group} className="space-y-1.5 pt-2">
                  <p className="text-xs font-semibold uppercase tracking-[0.12em] text-muted-foreground">
                    {group === "open" ? "Upcoming" : "Completed & cancelled"}
                  </p>
                  {list.map((t) => {
                    const overdue = isTaskOverdue(t);
                    return (
                      <div
                        key={t.id}
                        className={cn(
                          "flex items-start gap-2 rounded-lg border p-2.5 text-sm",
                          overdue && "border-destructive/40 bg-destructive/5",
                        )}
                      >
                        <button
                          className="mt-0.5 text-muted-foreground hover:text-success disabled:opacity-50"
                          disabled={t.status === "completed" || t.status === "cancelled"}
                          onClick={() => setTaskStatus(t, "completed")}
                          aria-label="Mark complete"
                        >
                          {t.status === "completed" ? (
                            <CheckCircle2 className="size-4 text-success" />
                          ) : (
                            <Circle className="size-4" />
                          )}
                        </button>
                        <button
                          className="min-w-0 flex-1 text-left"
                          onClick={() => {
                            setEditTask(t);
                            setDlg("task");
                          }}
                        >
                          <p
                            className={cn(
                              "font-medium",
                              t.status === "cancelled" && "line-through text-muted-foreground",
                            )}
                          >
                            {t.title}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {personName(people.get(t.assigned_to ?? ""))} ·{" "}
                            {t.due_at ? fmtDate(t.due_at, true) : "No due date"}
                            {overdue && (
                              <span className="ml-1 font-medium text-destructive">· Overdue</span>
                            )}
                            {t.kind !== "manual" && (
                              <span className="ml-1">
                                · {t.kind === "site_visit" ? "Site visit" : "On-hold reminder"}
                              </span>
                            )}
                          </p>
                        </button>
                      </div>
                    );
                  })}
                </div>
              );
            })}
            {tasks.length === 0 && (
              <p className="pt-2 text-sm text-muted-foreground">No tasks for this lead.</p>
            )}
          </TabsContent>

          <TabsContent value="history" className="mt-0 space-y-5">
            <Section title="Ownership history">
              {(detail.data?.assignments ?? []).length === 0 && (
                <p className="text-sm text-muted-foreground">Never assigned.</p>
              )}
              {(detail.data?.assignments ?? []).map((a) => (
                <div key={a.id} className="rounded-lg border p-2.5 text-sm">
                  <p>
                    <span className="font-medium capitalize">{a.kind.replace(/_/g, " ")}</span>:{" "}
                    {a.previous_owner_id
                      ? personName(people.get(a.previous_owner_id))
                      : "Unassigned"}{" "}
                    →{" "}
                    <span className="font-medium">
                      {personName(people.get(a.new_owner_id ?? ""))}
                    </span>
                  </p>
                  <p className="text-xs text-muted-foreground">
                    by {personName(people.get(a.assigned_by ?? ""))} · {fmtDate(a.created_at, true)}
                    {a.reason && ` · ${TRANSFER_REASONS.find((r) => r.value === a.reason)?.label}`}
                    {a.previous_team_id !== a.new_team_id &&
                      ` · team ${teams.get(a.previous_team_id ?? "")?.name ?? "—"} → ${teams.get(a.new_team_id ?? "")?.name ?? "—"}`}
                  </p>
                  {a.notes && <p className="mt-1 text-xs">{a.notes}</p>}
                </div>
              ))}
            </Section>
            <Section title="Transfer requests">
              {(detail.data?.transfers ?? []).length === 0 && (
                <p className="text-sm text-muted-foreground">None.</p>
              )}
              {(detail.data?.transfers ?? []).map((t) => (
                <div
                  key={t.id}
                  className="flex flex-col gap-2 rounded-lg border p-2.5 text-sm sm:flex-row sm:justify-between"
                >
                  <span>
                    To {personName(people.get(t.to_owner_id))}{" "}
                    {t.is_cross_team && <Badge variant="outline">Cross-team</Badge>}
                  </span>
                  <span className="text-xs capitalize text-muted-foreground">
                    {t.status} · <TimeAgo date={t.created_at} />
                  </span>
                </div>
              ))}
            </Section>
            <Section title="Status history">
              {(detail.data?.statusHistory ?? []).map((h) => (
                <div
                  key={h.id}
                  className="flex flex-col gap-1 py-1 text-sm sm:flex-row sm:justify-between"
                >
                  <span className="flex flex-wrap items-center gap-1.5">
                    {h.from_status ? (
                      <StatusBadge status={h.from_status} />
                    ) : (
                      <span className="text-muted-foreground">Created</span>
                    )}{" "}
                    → <StatusBadge status={h.to_status} />
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {personName(people.get(h.changed_by ?? ""))} · {fmtDate(h.created_at)}
                  </span>
                </div>
              ))}
            </Section>
          </TabsContent>
        </div>
      </Tabs>

      <LeadFormDialog open={dlg === "edit"} onOpenChange={(o) => !o && setDlg(null)} lead={lead} />
      <StatusDialog
        open={dlg === "status"}
        onOpenChange={(o) => !o && setDlg(null)}
        lead={lead}
        canReopen={isMgr}
      />
      <OwnershipDialog
        open={dlg === "assign"}
        onOpenChange={(o) => !o && setDlg(null)}
        lead={lead}
        mode="direct"
      />
      <OwnershipDialog
        open={dlg === "request"}
        onOpenChange={(o) => !o && setDlg(null)}
        lead={lead}
        mode="request"
      />
      <CollaboratorDialog
        open={dlg === "collab"}
        onOpenChange={(o) => !o && setDlg(null)}
        lead={lead}
        existing={(detail.data?.collaborators ?? []).map((c) => c.user_id)}
      />
      <ActivityDialog
        open={dlg === "activity"}
        onOpenChange={(o) => !o && setDlg(null)}
        lead={lead}
      />
      <TaskDialog
        open={dlg === "task"}
        onOpenChange={(o) => {
          if (!o) {
            setDlg(null);
            setEditTask(null);
          }
        }}
        task={editTask}
        leadId={lead.id}
        leadTeamId={lead.team_id}
      />
      <AlertDialog open={dlg === "delete"} onOpenChange={(o) => !o && setDlg(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete this lead?</AlertDialogTitle>
            <AlertDialogDescription>
              The lead is hidden from everyone and its open tasks are cancelled. History stays in
              the audit log.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={del}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
