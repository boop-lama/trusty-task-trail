import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import {
  Inbox as InboxIcon,
  Loader2,
  PenSquare,
  RefreshCw,
  Search,
  Settings2,
  PanelLeft,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
import { refreshCommunications } from "@/lib/communications.functions";
import {
  commAccountsOptions,
  contactLabel,
  conversationDetailOptions,
  conversationsOptions,
  unreadCountsOptions,
  workspaceAccessOptions,
} from "@/lib/comm/data";
import { type Folder, mailboxSyncLabel } from "@/lib/comm/rules";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { ErrorState, Loading, TimeAgo } from "@/components/crm/common";
import { ChannelIcon } from "./parts";
import { Thread } from "./thread";
import { InfoPanel } from "./info-panel";
import { NewConversationDialog } from "./new-conversation";

export const INBOX_QUEUES = [
  "all",
  "mine",
  "unassigned",
  "unread",
  "needs-reply",
  "follow-ups",
] as const;
type InboxQueue = (typeof INBOX_QUEUES)[number];
const QUEUE_LABELS: Record<InboxQueue, string> = {
  all: "All Conversations",
  mine: "My Assignments",
  unassigned: "Unassigned",
  unread: "Unread",
  "needs-reply": "Needs Reply",
  "follow-ups": "Follow-ups",
};

export type InboxSearch = {
  queue?: InboxQueue | undefined;
  account?: string | undefined;
  c?: string | undefined;
  channel?: "all" | "whatsapp" | "email" | undefined;
  q?: string | undefined;
  sort?: "priority" | "newest" | "oldest" | undefined;
  unread?: boolean | undefined;
  mine?: boolean | undefined;
  box?: "sent" | "drafts" | "archived" | undefined;
};

const FOLDERS: { value: Folder; label: string }[] = [
  { value: "inbox", label: "Inbox" },
  { value: "sent", label: "Sent" },
  { value: "drafts", label: "Drafts" },
  { value: "archived", label: "Archived" },
];

export function Inbox({ search }: { search: InboxSearch }) {
  const qc = useQueryClient();
  const navigate = useNavigate({ from: "/communications/" });
  const access = useQuery(workspaceAccessOptions);
  const hasAccess =
    !!access.data && (access.data.email !== "none" || access.data.whatsapp !== "none");
  const canStart = access.data?.email === "full" || access.data?.whatsapp === "full";
  const accounts = useQuery({ ...commAccountsOptions, enabled: hasAccess });
  const unread = useQuery({ ...unreadCountsOptions, enabled: hasAccess });
  const detail = useQuery({
    ...conversationDetailOptions(search.c),
    enabled: !!search.c && hasAccess,
  });
  const queue = search.queue ?? (search.mine ? "mine" : search.unread ? "unread" : "all");
  const folder: Folder = search.box ?? "inbox";
  const convs = useInfiniteQuery({
    ...conversationsOptions({
      folder,
      queue,
      channel: search.channel === "all" ? null : (search.channel ?? null),
      account: search.account ?? null,
      search: search.q ?? "",
      sort: search.sort ?? "priority",
    }),
    enabled: hasAccess,
  });
  const refresh = useServerFn(refreshCommunications);
  const [syncing, setSyncing] = useState(false);
  const [infoOpen, setInfoOpen] = useState(false);
  const [foldersOpen, setFoldersOpen] = useState(false);
  const [foldersCollapsed, setFoldersCollapsed] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [q, setQ] = useState(search.q ?? "");

  const setSearch = (patch: Partial<InboxSearch>) =>
    navigate({ to: ".", search: (prev: InboxSearch) => ({ ...prev, ...patch }), replace: true });

  async function sync() {
    setSyncing(true);
    try {
      const result = await refresh({
        data: { mail: true, ...(search.account && { accountId: search.account }) },
      });
      await Promise.all(
        ["conversations", "unread-counts", "accounts", "selected", "messages", "lead-timeline"].map(
          (scope) => qc.invalidateQueries({ queryKey: ["comm", scope] }),
        ),
      );
      if (result.errors.length) toast.error(result.errors.join("\n"));
      else if (result.state === "current") toast.success(mailboxSyncLabel(result));
      else toast.info(mailboxSyncLabel(result));
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "Communications could not be refreshed.",
      );
    } finally {
      setSyncing(false);
    }
  }
  useEffect(() => {
    const t = setTimeout(() => {
      if ((search.q ?? "") !== q) setSearch({ q: q || undefined });
    }, 250);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const accountsById = useMemo(
    () => new Map((accounts.data ?? []).map((a) => [a.id, a])),
    [accounts.data],
  );
  const list = convs.data?.pages.flatMap((page) => page.rows) ?? [];
  const selected = detail.isSuccess ? detail.data?.conversation : undefined;
  const isArchivedSel = detail.data?.archived ?? false;
  const noAccounts =
    accounts.data && accounts.data.filter((a) => a.status !== "disconnected").length === 0;

  if (access.isPending) return <Loading />;
  if (access.error) return <ErrorState error={access.error} />;
  if (!hasAccess)
    return (
      <div className="grid h-full place-items-center p-8 text-center text-sm text-muted-foreground">
        {!access.data
          ? "Company communications require the workspace database update."
          : "Ask the Developer for WhatsApp or email access."}
      </div>
    );

  const activeAccounts = (accounts.data ?? []).filter((a) => a.status === "connected");
  const totalUnread = unread.data?.reduce((sum, account) => sum + account.unread_count, 0);
  const folderNav = (
    <div className="min-w-0 space-y-4 p-3">
      <nav aria-label="Folders and queues" className="grid gap-0.5">
        <p className="px-2 py-1 text-xs font-medium text-muted-foreground">Folders</p>
        {FOLDERS.map((f) => (
          <Button
            key={f.value}
            variant={folder === f.value && queue === "all" ? "secondary" : "ghost"}
            className="justify-start"
            size="sm"
            aria-current={folder === f.value && queue === "all" ? "page" : undefined}
            onClick={() => {
              setFoldersOpen(false);
              void setSearch({
                box: f.value === "inbox" ? undefined : f.value,
                queue: undefined,
                mine: undefined,
                unread: undefined,
                c: undefined,
              });
            }}
          >
            {f.value === "inbox" ? "All inboxes" : f.label}
            {f.value === "inbox" && !!totalUnread && (
              <span className="ml-auto tabular-nums">{totalUnread}</span>
            )}
          </Button>
        ))}
        <p className="px-2 pt-3 text-xs font-medium text-muted-foreground">Queues</p>
        {INBOX_QUEUES.filter((value) => value !== "all").map((value) => (
          <Button
            key={value}
            variant={queue === value ? "secondary" : "ghost"}
            className="justify-start"
            size="sm"
            onClick={() => {
              setFoldersOpen(false);
              void setSearch({
                queue: value,
                box: undefined,
                mine: undefined,
                unread: undefined,
                c: undefined,
              });
            }}
          >
            {QUEUE_LABELS[value]}
          </Button>
        ))}
      </nav>
      <nav aria-label="Mailboxes" className="grid min-w-0 gap-0.5">
        <p className="px-2 py-1 text-xs font-medium text-muted-foreground">Accounts</p>
        {activeAccounts.map((a) => (
          <Button
            variant={search.account === a.id ? "secondary" : "ghost"}
            size="sm"
            key={a.id}
            className="min-w-0 justify-start"
            title={a.address}
            onClick={() => {
              setFoldersOpen(false);
              void setSearch({
                account: search.account === a.id ? undefined : a.id,
                channel: undefined,
                c: undefined,
              });
            }}
          >
            <ChannelIcon channel={a.channel} />
            <span className="truncate">
              {a.channel === "whatsapp" ? "My office WhatsApp" : a.display_name}
            </span>
            {!!unread.data?.find((u) => u.account_id === a.id)?.unread_count && (
              <span className="ml-auto shrink-0 tabular-nums">
                {unread.data.find((u) => u.account_id === a.id)?.unread_count}
              </span>
            )}
          </Button>
        ))}
      </nav>
    </div>
  );
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      <div className="flex shrink-0 min-w-0 items-center gap-1 border-b bg-card px-2 py-2 sm:gap-2 sm:px-4">
        <Button
          variant="ghost"
          size="icon"
          aria-label="Folders and accounts"
          title="Folders and accounts"
          className="shrink-0 lg:hidden"
          onClick={() => setFoldersOpen(true)}
        >
          <PanelLeft />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Toggle folders"
          title="Toggle folders"
          className="hidden shrink-0 lg:inline-flex"
          onClick={() => setFoldersCollapsed((value) => !value)}
        >
          <PanelLeft />
        </Button>
        <h1 className="sr-only mr-auto min-w-0 truncate text-base font-semibold min-[390px]:not-sr-only">
          Communications
        </h1>
        <Select
          value={search.account ?? "all"}
          onValueChange={(account) =>
            void setSearch({ account: account === "all" ? undefined : account, c: undefined })
          }
        >
          <SelectTrigger
            aria-label="Sender account"
            className="mr-auto w-full min-w-0 max-w-44 min-[390px]:hidden md:mr-0 md:flex"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All accounts</SelectItem>
            {activeAccounts.map((a) => (
              <SelectItem key={a.id} value={a.id}>
                {a.display_name} · {a.address}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button
          variant="outline"
          size="icon"
          onClick={() => void sync()}
          disabled={syncing}
          aria-label="Check for new messages"
          title="Check for new messages"
          className="shrink-0"
        >
          {syncing ? <Loader2 className="animate-spin" /> : <RefreshCw />}
        </Button>
        <Button variant="outline" size="icon" asChild className="shrink-0">
          <Link to="/communications/settings" aria-label="Communication settings" title="Settings">
            <Settings2 />
          </Link>
        </Button>
        <Button
          disabled={!canStart}
          size="sm"
          aria-label="New message"
          title="New message"
          className="shrink-0"
          onClick={() => setNewOpen(true)}
        >
          <PenSquare /> <span className="hidden sm:inline">Compose</span>
        </Button>
      </div>
      {noAccounts && (
        <div className="shrink-0 border-b bg-accent/40 px-4 py-2 text-sm sm:px-6">
          No communication accounts are connected yet.{" "}
          <Link to="/communications/settings" className="font-medium underline">
            Open settings
          </Link>{" "}
          to connect WhatsApp or your mailbox.
        </div>
      )}
      <div
        className={cn(
          "grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)]",
          foldersCollapsed
            ? "lg:grid-cols-[minmax(16rem,22rem)_minmax(0,1fr)]"
            : "lg:grid-cols-[minmax(10rem,13rem)_minmax(15rem,21rem)_minmax(0,1fr)]",
        )}
      >
        {!foldersCollapsed && (
          <aside className="hidden min-h-0 min-w-0 overflow-y-auto border-r bg-card lg:block">
            {folderNav}
          </aside>
        )}
        <aside
          className={cn("flex min-h-0 flex-col border-r bg-card", selected && "hidden lg:flex")}
          data-testid="comm-list"
        >
          <div className="space-y-2 border-b p-3">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                aria-label="Search conversations"
                placeholder="Search name, number, email…"
                value={q}
                onChange={(e) => setQ(e.target.value)}
                className="pl-8"
              />
            </div>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              value={search.channel ?? "all"}
              onValueChange={(v) =>
                v && setSearch({ channel: v === "all" ? undefined : (v as InboxSearch["channel"]) })
              }
              className="grid w-full grid-cols-3"
            >
              <ToggleGroupItem value="all">All</ToggleGroupItem>
              <ToggleGroupItem value="whatsapp">WhatsApp</ToggleGroupItem>
              <ToggleGroupItem value="email">Email</ToggleGroupItem>
            </ToggleGroup>
            <div className="grid grid-cols-2 gap-2">
              <Select
                value={queue}
                onValueChange={(value) =>
                  setSearch({ queue: value as InboxQueue, mine: undefined, unread: undefined })
                }
              >
                <SelectTrigger aria-label="Conversation queue" className="w-full min-w-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INBOX_QUEUES.map((value) => (
                    <SelectItem key={value} value={value}>
                      {QUEUE_LABELS[value]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Select
                value={search.sort ?? "priority"}
                onValueChange={(value) => {
                  if (value === "priority" || value === "newest" || value === "oldest")
                    void setSearch({ sort: value });
                }}
              >
                <SelectTrigger aria-label="Sort conversations" className="w-full min-w-0">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="priority">Priority</SelectItem>
                  <SelectItem value="newest">Newest first</SelectItem>
                  <SelectItem value="oldest">Oldest first</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {convs.isLoading && <Loading />}
            {convs.error && (
              <div className="p-3">
                <ErrorState error={convs.error} />
              </div>
            )}
            {list.length === 0 && !convs.isLoading && (
              <div className="flex flex-col items-center gap-2 p-8 text-center text-sm text-muted-foreground">
                <InboxIcon className="size-8" />
                {folder === "drafts"
                  ? "No drafts. Unsent replies are saved here automatically."
                  : folder === "archived"
                    ? "Nothing archived. Archived conversations return to the inbox when the customer writes again."
                    : folder === "sent"
                      ? "No sent conversations match these filters."
                      : search.q || queue !== "all"
                        ? "No conversations match these filters."
                        : "No conversations yet. Incoming WhatsApp messages and synced email will appear here."}
              </div>
            )}
            <ul>
              {list.map(
                ({ conversation: c, unread, draft, assigned, companyName, accountName }) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      onClick={() => setSearch({ c: c.id })}
                      className={cn(
                        "grid w-full grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 border-b px-3 py-3 text-left transition-colors hover:bg-muted/60",
                        c.id === search.c && "bg-accent/60",
                      )}
                      aria-current={c.id === search.c ? "true" : undefined}
                    >
                      <ChannelIcon channel={c.channel} className="mt-0.5 size-4" />
                      <span className="min-w-0">
                        <span
                          className={cn(
                            "block truncate text-sm",
                            unread ? "font-semibold" : "font-medium",
                          )}
                        >
                          {companyName || contactLabel(c)}
                        </span>
                        {companyName && (
                          <span className="block truncate text-xs text-muted-foreground">
                            {contactLabel(c)}
                          </span>
                        )}
                        {c.channel === "email" && c.subject && (
                          <span className="block truncate text-xs">{c.subject}</span>
                        )}
                        <span className="block truncate text-xs text-muted-foreground">
                          {c.last_direction === "outbound" ? "You: " : ""}
                          {c.last_message_preview ?? "No messages yet"}
                        </span>
                        <span className="mt-1 flex flex-wrap gap-1">
                          {accountName && (
                            <span className="max-w-full truncate text-[10px] text-muted-foreground">
                              {accountName}
                            </span>
                          )}
                          {c.lead_id && (
                            <span className="rounded bg-primary/10 px-1.5 text-[10px] font-medium text-primary">
                              Lead
                            </span>
                          )}
                          {!c.lead_id && c.lead_match === "multiple" && (
                            <span className="rounded bg-warning/15 px-1.5 text-[10px] font-medium text-warning">
                              Choose lead
                            </span>
                          )}
                          {draft && (
                            <span className="rounded bg-warning/15 px-1.5 text-[10px] font-medium text-warning">
                              Draft
                            </span>
                          )}
                          {assigned && (
                            <span className="rounded bg-muted px-1.5 text-[10px] font-medium">
                              Assigned to you
                            </span>
                          )}
                        </span>
                      </span>
                      <span className="flex flex-col items-end gap-1 text-[11px] text-muted-foreground">
                        <TimeAgo date={c.last_message_at} />
                        {unread && (
                          <span className="size-2.5 rounded-full bg-primary" aria-label="Unread" />
                        )}
                      </span>
                    </button>
                  </li>
                ),
              )}
            </ul>
            {convs.hasNextPage && (
              <div className="p-3 text-center">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={convs.isFetchingNextPage}
                  onClick={() => void convs.fetchNextPage()}
                >
                  {convs.isFetchingNextPage ? "Loading…" : "Load more"}
                </Button>
              </div>
            )}
          </div>
        </aside>
        <section className={cn("min-h-0 min-w-0", !selected && "hidden lg:block")}>
          {selected ? (
            <Thread
              key={selected.id}
              conversation={selected}
              account={accountsById.get(selected.account_id)}
              onBack={() => setSearch({ c: undefined })}
              metadata={detail.data?.metadata}
              emailAccess={access.data?.mailboxes?.[selected.account_id] ?? access.data?.email}
              archived={isArchivedSel}
              onLeave={() => setSearch({ c: undefined })}
              onInfo={() => setInfoOpen(true)}
            />
          ) : search.c && detail.isPending ? (
            <Loading />
          ) : search.c && detail.error ? (
            <ErrorState error={detail.error} />
          ) : search.c && detail.isSuccess ? (
            <div className="grid h-full place-items-center p-8 text-center text-sm text-muted-foreground">
              This conversation doesn't exist or you no longer have access to it.
            </div>
          ) : (
            <div className="grid h-full place-items-center p-8 text-center text-sm text-muted-foreground">
              Choose a conversation to read and reply.
            </div>
          )}
        </section>
      </div>
      <Sheet open={foldersOpen} onOpenChange={setFoldersOpen}>
        <SheetContent side="left" className="max-w-[min(18rem,90vw)] overflow-y-auto p-0">
          <SheetTitle className="px-4 pt-4">Folders and accounts</SheetTitle>
          {folderNav}
        </SheetContent>
      </Sheet>
      <Sheet open={infoOpen && !!selected} onOpenChange={setInfoOpen}>
        <SheetContent side="right" className="w-full max-w-sm overflow-y-auto p-0">
          <SheetTitle className="px-4 pt-4">Conversation details</SheetTitle>
          {selected && (
            <InfoPanel
              key={selected.id}
              conversation={selected}
              account={accountsById.get(selected.account_id)}
              metadata={detail.data?.metadata}
            />
          )}
        </SheetContent>
      </Sheet>
      <NewConversationDialog open={newOpen} onOpenChange={setNewOpen} />
    </div>
  );
}
