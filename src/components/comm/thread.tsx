import type { AccessLevel, ConversationMetadata } from "@/lib/comm/managed";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Forward,
  Info,
  Loader2,
  MailOpen,
  MoreVertical,
  Reply,
  ReplyAll,
  Save,
} from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useMe } from "@/hooks/use-me";
import { usePeopleMap, personName } from "@/hooks/use-directory";
import { cn } from "@/lib/utils";
import { errMsg } from "@/lib/crm";
import { ASSET_MIMES, uploadAsset } from "@/lib/feature-data";
import {
  contactLabel,
  messagesOptions,
  type CommAccount,
  type CommAttachment,
  type CommMessage,
  type Conversation,
} from "@/lib/comm/data";
import {
  emailReplyNotice,
  forwardSubject,
  isDeliveryReport,
  replyRecipients,
  replySubject,
} from "@/lib/comm/rules";
import { ErrorState, Loading, fmtDate } from "@/components/crm/common";
import { AttachmentChip, ChannelIcon, DeliveryStatus } from "./parts";
import { Composer, type ComposerPreset } from "./composer";

export function Thread({
  conversation,
  account,
  onBack,
  onInfo,
  metadata,
  emailAccess,
  archived = false,
  onLeave,
}: {
  conversation: Conversation;
  account: CommAccount | undefined;
  onBack?: () => void;
  onInfo?: () => void;
  metadata: ConversationMetadata | undefined;
  emailAccess: AccessLevel | undefined;
  archived?: boolean;
  onLeave?: () => void;
}) {
  const me = useMe();
  const people = usePeopleMap();
  const qc = useQueryClient();
  const q = useInfiniteQuery(messagesOptions(conversation.id));
  const scroller = useRef<HTMLDivElement>(null);
  const [preset, setPreset] = useState<ComposerPreset | null>(null);
  const messages = (q.data?.pages.flatMap((page) => page.rows) ?? []).reverse();
  const scrollRestore = useRef<number | null>(null);
  const count = messages.length;

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (scrollRestore.current !== null) {
      el.scrollTop = el.scrollHeight - scrollRestore.current;
      scrollRestore.current = null;
    } else if (count > 0) {
      el.scrollTop = el.scrollHeight;
    }
  }, [conversation.id, count]);

  async function loadOlder() {
    const el = scroller.current;
    if (!el) return;
    scrollRestore.current = el.scrollHeight - el.scrollTop;
    const result = await q.fetchNextPage();
    if (result.isError) scrollRestore.current = null;
  }

  useEffect(() => {
    void supabase.rpc("comm_mark_read", { _conversation: conversation.id }).then(({ error }) => {
      if (!error) {
        void qc.invalidateQueries({ queryKey: ["comm", "conversations"] });
        void qc.invalidateQueries({ queryKey: ["comm", "unread-counts"] });
      }
    });
  }, [conversation.id, conversation.last_inbound_at, qc]);

  const identity = metadata?.account;
  const accountStatus = identity?.status ?? account?.status;
  const isEmail = conversation.channel === "email";
  const isReportThread =
    isEmail &&
    (isDeliveryReport({
      from_address: conversation.contact_address,
      subject: conversation.subject,
    }) ||
      (messages.length > 0 &&
        !q.hasNextPage &&
        messages.every((message) => message.direction === "inbound" && isDeliveryReport(message))));
  const canReply = metadata?.canReply === true && accountStatus === "connected" && !isReportThread;

  async function act(kind: "unread" | "archive" | "restore") {
    const { error } =
      kind === "unread"
        ? await supabase.rpc("comm_mark_unread", { _conversation: conversation.id })
        : await supabase.rpc("comm_set_archived", {
            _conversation: conversation.id,
            _archived: kind === "archive",
          });
    if (error) return void toast.error(errMsg(error));
    await qc.invalidateQueries({ queryKey: ["comm", "conversations"] });
    toast.success(
      kind === "unread"
        ? "Marked as unread"
        : kind === "archive"
          ? "Conversation archived"
          : "Moved back to the inbox",
    );
    if (kind !== "restore") onLeave?.();
  }
  const emailPreset = (m: CommMessage, how: "reply" | "all" | "forward"): ComposerPreset => {
    if (how === "forward")
      return {
        subject: forwardSubject(m.subject ?? conversation.subject),
        to: "",
        cc: "",
        forward: true,
        body: `\n\n---------- Forwarded message ----------\nFrom: ${m.from_address ?? ""}\nDate: ${fmtDate(m.provider_timestamp ?? m.created_at, true)}\nSubject: ${m.subject ?? ""}\nTo: ${m.to_addresses.join(", ")}\n\n${m.body}`,
      };
    const r = replyRecipients(
      m.direction === "inbound" && !m.from_address
        ? { ...m, from_address: conversation.contact_address }
        : m,
      identity?.address ?? account?.address ?? "",
      how === "all",
    );
    if (!r.to.length) r.to.push(conversation.contact_address);
    return {
      subject: replySubject(m.subject ?? conversation.subject),
      to: r.to.join(", "),
      cc: r.cc.join(", "),
      body: "",
      forward: false,
    };
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col" data-testid="comm-thread">
      <div className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2 border-b bg-card px-3 py-2">
        {onBack ? (
          <Button
            variant="ghost"
            size="icon"
            onClick={onBack}
            aria-label="Back to conversations"
            className="lg:hidden"
          >
            <ArrowLeft />
          </Button>
        ) : (
          <span />
        )}
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2">
            <ChannelIcon channel={conversation.channel} className="size-4 shrink-0" />
            <h2 className="truncate font-semibold">
              {metadata?.companyName ?? contactLabel(conversation)}
            </h2>
            {metadata?.emailScope === "private" && (
              <Badge variant="outline" className="shrink-0">
                Private history
              </Badge>
            )}
          </div>
          <p className="truncate text-xs text-muted-foreground">
            {metadata?.companyName && conversation.contact_name
              ? `${conversation.contact_name} · `
              : ""}
            {conversation.channel === "whatsapp"
              ? `+${conversation.contact_address}`
              : conversation.contact_address}
            {conversation.subject && conversation.channel === "email"
              ? ` · ${conversation.subject}`
              : ""}
            {identity
              ? ` · via ${identity.name} · ${identity.address}${identity.employee ? ` · ${identity.employee}` : ""}`
              : account
                ? ` · via ${account.address}`
                : ""}
          </p>
        </div>
        <div className="flex items-center gap-1">
          {onInfo && (
            <Button
              variant="outline"
              size="sm"
              onClick={onInfo}
              aria-label="Conversation details"
              className="shrink-0"
            >
              <Info /> <span className="hidden sm:inline">Details</span>
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label="Conversation actions">
                <MoreVertical />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              {conversation.last_inbound_at && (
                <DropdownMenuItem onSelect={() => void act("unread")}>
                  <MailOpen /> Mark as unread
                </DropdownMenuItem>
              )}
              {archived ? (
                <DropdownMenuItem onSelect={() => void act("restore")}>
                  <ArchiveRestore /> Move to inbox
                </DropdownMenuItem>
              ) : (
                <DropdownMenuItem onSelect={() => void act("archive")}>
                  <Archive /> Archive
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <div
        ref={scroller}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto bg-muted/30 p-3 sm:p-4"
        data-testid="comm-messages"
      >
        {q.isLoading && <Loading />}
        {q.error && <ErrorState error={q.error} />}
        {q.hasNextPage && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={q.isFetchingNextPage}
            onClick={() => void loadOlder()}
          >
            Load older messages
          </Button>
        )}
        {q.isSuccess && messages.length === 0 && (
          <p className="py-10 text-center text-sm text-muted-foreground">
            No messages yet. Write the first one below.
          </p>
        )}
        {messages.map((m) => (
          <MessageBubble
            key={m.id}
            m={m}
            conversation={conversation}
            senderName={
              m.sender_display_name ??
              (m.sender_id
                ? personName(people.get(m.sender_id))
                : m.direction === "outbound"
                  ? (identity?.employee ?? null)
                  : null)
            }
            onEmailAction={
              isEmail && canReply && !(m.direction === "inbound" && isDeliveryReport(m))
                ? (how) => setPreset(emailPreset(m, how))
                : undefined
            }
          />
        ))}
      </div>
      <Composer
        conversation={conversation}
        canReply={canReply}
        unavailableMessage={
          metadata?.emailScope === "private"
            ? emailReplyNotice(metadata.emailScope, emailAccess, accountStatus)
            : isReportThread
              ? "This is an automated delivery report. Open the original client conversation to follow up."
              : isEmail
                ? emailReplyNotice(metadata?.emailScope, emailAccess, accountStatus)
                : undefined
        }
        preset={preset}
        onPresetConsumed={() => setPreset(null)}
      />
    </div>
  );
}

function MessageBubble({
  m,
  conversation,
  senderName,
  onEmailAction,
}: {
  m: CommMessage;
  conversation: Conversation;
  senderName: string | null;
  onEmailAction?: ((how: "reply" | "all" | "forward") => void) | undefined;
}) {
  const out = m.direction === "outbound";
  const isEmail = conversation.channel === "email";
  return (
    <div className={cn("flex", out ? "justify-end" : "justify-start")} data-testid="comm-message">
      <div
        className={cn(
          "min-w-0 max-w-[92%] space-y-1.5 rounded-lg border px-3 py-2 text-sm shadow-xs sm:max-w-[75%]",
          out ? "border-primary/20 bg-primary/10" : "bg-card",
          isEmail && "sm:max-w-[85%]",
        )}
      >
        {isEmail && (
          <div className="space-y-0.5 border-b pb-1.5 text-xs text-muted-foreground">
            {m.subject && <div className="font-semibold text-foreground">{m.subject}</div>}
            {m.from_address && <div className="break-words">From: {m.from_address}</div>}
            <div className="break-words">To: {m.to_addresses.join(", ")}</div>
            {m.cc_addresses.length > 0 && (
              <div className="break-words">Cc: {m.cc_addresses.join(", ")}</div>
            )}
            {m.bcc_addresses.length > 0 && (
              <div className="break-words">Bcc: {m.bcc_addresses.join(", ")}</div>
            )}
          </div>
        )}
        {isEmail && !out && isDeliveryReport(m) && (
          <Badge variant="outline">Automated delivery report</Badge>
        )}
        {m.kind === "template" && (
          <Badge variant="secondary" className="text-[10px]">
            Template · {m.template_name}
          </Badge>
        )}
        {m.body && <p className="whitespace-pre-wrap break-words">{m.body}</p>}
        {m.comm_attachments.length > 0 && (
          <div className="grid gap-1.5">
            {m.comm_attachments.map((a) => (
              <AttachmentChip
                key={a.id}
                a={a}
                actions={
                  conversation.lead_id ? <SaveToLead a={a} leadId={conversation.lead_id} /> : null
                }
              />
            ))}
          </div>
        )}
        <div className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-[11px] text-muted-foreground">
          {out && senderName && <span>{senderName}</span>}
          <span>{fmtDate(m.provider_timestamp ?? m.created_at, true)}</span>
          {out && <DeliveryStatus status={m.status} error={m.error} />}
          {onEmailAction && (
            <>
              <button
                type="button"
                onClick={() => onEmailAction("reply")}
                className="inline-flex items-center gap-1 hover:text-foreground"
              >
                <Reply className="size-3.5" /> Reply
              </button>
              <button
                type="button"
                onClick={() => onEmailAction("all")}
                className="inline-flex items-center gap-1 hover:text-foreground"
              >
                <ReplyAll className="size-3.5" /> Reply all
              </button>
              <button
                type="button"
                onClick={() => onEmailAction("forward")}
                className="inline-flex items-center gap-1 hover:text-foreground"
              >
                <Forward className="size-3.5" /> Forward
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function SaveToLead({ a, leadId }: { a: CommAttachment; leadId: string }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  if (
    a.status !== "stored" ||
    a.bucket !== "comm-attachments" ||
    !ASSET_MIMES.includes(a.mime_type)
  )
    return null;
  if (a.saved_asset_id) return <span className="text-[11px] text-muted-foreground">Saved</span>;
  async function save() {
    setBusy(true);
    try {
      const { data, error } = await supabase.storage
        .from("comm-attachments")
        .download(a.storage_path!);
      if (error) throw error;
      const file = new File([data], a.file_name, { type: a.mime_type });
      const category = a.mime_type.startsWith("image/") ? "picture" : "file";
      const assetId = await uploadAsset(file, leadId, "incoming", category);
      const { error: e2 } = await supabase.rpc("comm_mark_attachment_saved", {
        _attachment: a.id,
        _asset: assetId,
      });
      if (e2) throw e2;
      await qc.invalidateQueries({ queryKey: ["comm"] });
      await qc.invalidateQueries({ queryKey: ["lead-assets"] });
      toast.success(`Saved to the lead's ${category === "picture" ? "pictures" : "files"}`);
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      className="h-7 px-2 text-xs"
      onClick={save}
      disabled={busy}
    >
      {busy ? <Loader2 className="animate-spin" /> : <Save />} Save to lead
    </Button>
  );
}
