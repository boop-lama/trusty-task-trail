import { infiniteQueryOptions, queryOptions, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { supabase } from "@/integrations/supabase/client";
import { isArchived } from "./rules";
import type { Tables } from "@/lib/crm";
import { missingWorkspace, workspaceRpc, type InboxCursor } from "./managed";

export type CommAccount = Tables<"comm_accounts">;
export type Conversation = Tables<"comm_conversations">;
export type CommMessage = Tables<"comm_messages"> & {
  sender_display_name?: string | null;
  comm_attachments: Tables<"comm_attachments">[];
};
export type CommAttachment = Tables<"comm_attachments">;
export type Channel = "whatsapp" | "email";

async function listCommAccounts() {
  const { data, error } = await supabase
    .from("comm_accounts")
    .select("*")
    .order("channel")
    .order("created_at");
  if (error) throw error;
  return data ?? [];
}

export const commAccountsOptions = queryOptions({
  queryKey: ["comm", "accounts"],
  queryFn: listCommAccounts,
});

export const unreadCountsOptions = queryOptions({
  queryKey: ["comm", "unread-counts"],
  queryFn: async () => {
    const { data, error } = await workspaceRpc(supabase, "comm_inbox_unread_counts", undefined);
    if (missingWorkspace(error)) return [];
    if (error) throw error;
    return data ?? [];
  },
});

export const conversationsOptions = (filters: {
  folder: string;
  queue: string;
  channel: string | null;
  account: string | null;
  search: string;
  sort?: "priority" | "newest" | "oldest";
}) =>
  infiniteQueryOptions({
    queryKey: ["comm", "conversations", filters],
    initialPageParam: null as InboxCursor | null,
    queryFn: async ({ pageParam }) => {
      const args = {
        _folder: filters.folder,
        _queue: filters.queue,
        _channel: filters.channel,
        _account: filters.account,
        _search: filters.search,
        _cursor: pageParam,
      };
      const { data, error } =
        filters.sort && filters.sort !== "priority"
          ? await workspaceRpc(supabase, "comm_inbox_page_sorted", { ...args, _sort: filters.sort })
          : await workspaceRpc(supabase, "comm_inbox_page", args);
      if (error || !data) throw error ?? new Error("Communications inbox could not be loaded.");
      return data;
    },
    getNextPageParam: (page) => page.next ?? undefined,
  });

export type CommDraft = Tables<"comm_drafts">;
export const draftOptions = (conversationId: string) =>
  queryOptions({
    queryKey: ["comm", "draft", conversationId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("comm_drafts")
        .select("*")
        .eq("conversation_id", conversationId)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
    staleTime: Infinity,
  });

export type CommNote = Tables<"comm_notes">;
export const notesOptions = (conversationId: string) =>
  queryOptions({
    queryKey: ["comm", "notes", conversationId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("comm_notes")
        .select("*")
        .eq("conversation_id", conversationId)
        .order("created_at", { ascending: true })
        .limit(200);
      if (error) throw error;
      return data ?? [];
    },
  });

export type CommPreferences = Pick<
  Tables<"comm_preferences">,
  "notify_whatsapp" | "notify_email" | "notify_assigned"
>;
export const commPrefsOptions = queryOptions({
  queryKey: ["comm", "prefs"],
  queryFn: async (): Promise<CommPreferences> => {
    const { data, error } = await supabase
      .from("comm_preferences")
      .select("notify_whatsapp, notify_email, notify_assigned")
      .maybeSingle();
    if (error) throw error;
    return data ?? { notify_whatsapp: true, notify_email: true, notify_assigned: true };
  },
});

type MessageCursor = Pick<CommMessage, "created_at" | "id">;
const messagePageSize = 50;
export const messagesOptions = (conversationId: string) =>
  infiniteQueryOptions({
    queryKey: ["comm", "messages", conversationId],
    initialPageParam: null as MessageCursor | null,
    queryFn: async ({ pageParam }) => {
      let query = supabase
        .from("comm_messages")
        .select("*, comm_attachments(*)")
        .eq("conversation_id", conversationId);
      if (pageParam) {
        query = query.or(
          `created_at.lt.${pageParam.created_at},and(created_at.eq.${pageParam.created_at},id.lt.${pageParam.id})`,
        );
      }
      const { data, error } = await query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .limit(messagePageSize + 1);
      if (error) throw error;
      const rows = (data ?? []).slice(0, messagePageSize) as CommMessage[];
      const tail = rows.at(-1);
      return {
        rows,
        next:
          (data?.length ?? 0) > messagePageSize && tail
            ? { id: tail.id, created_at: tail.created_at }
            : null,
      };
    },
    getNextPageParam: (page) => page.next ?? undefined,
  });

export const leadConversationsOptions = (leadId: string) =>
  queryOptions({
    queryKey: ["comm", "lead", leadId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("comm_conversations")
        .select("*")
        .eq("lead_id", leadId)
        .order("last_message_at", { ascending: false, nullsFirst: false });
      if (error) throw error;
      return data ?? [];
    },
  });

/** Communication events for a lead's activity timeline, read from the message records themselves. */
export const leadCommEventsOptions = (leadId: string) =>
  queryOptions({
    queryKey: ["comm", "lead-events", leadId],
    queryFn: async () => {
      const { data, error } = await supabase
        .from("comm_messages")
        .select(
          "id, direction, kind, subject, body, created_at, provider_timestamp, sender_id, status, conversation_id, comm_conversations!inner(lead_id, channel, contact_name, contact_address)",
        )
        .eq("comm_conversations.lead_id", leadId)
        .order("created_at", { ascending: false })
        .limit(50);
      if (error) throw error;
      return data ?? [];
    },
  });

export async function attachmentUrl(a: Pick<CommAttachment, "bucket" | "storage_path">) {
  if (!a.storage_path) throw new Error("This file is still being fetched");
  const { data, error } = await supabase.storage.from(a.bucket).download(a.storage_path);
  if (error) throw error;
  return URL.createObjectURL(data);
}

/** Joins the organization's data-free doorbell and refetches communication queries when it rings. */
export function useCommDoorbell(orgId: string | null | undefined) {
  const qc = useQueryClient();
  useEffect(() => {
    if (!orgId) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastRefresh = 0;
    const fallbackInterval = 60_000;
    const debounceDelay = 300;
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        lastRefresh = Date.now();
        void qc.invalidateQueries({ queryKey: ["notifications"] });
        void qc.invalidateQueries({
          queryKey: ["comm"],
          predicate: ({ queryKey }) =>
            !["replies", "prefs", "preferences", "workspace-health", "history-review"].includes(
              String(queryKey[1]),
            ),
        });
      }, debounceDelay);
    };
    const catchUp = () => {
      if (
        document.visibilityState === "visible" &&
        Date.now() - lastRefresh >= fallbackInterval - debounceDelay
      ) {
        refresh();
      }
    };
    // A read-only catch-up covers missed broadcasts and disconnected browsers.
    const fallback = setInterval(catchUp, fallbackInterval);
    document.addEventListener("visibilitychange", catchUp);
    void supabase.realtime.setAuth();
    const channel = supabase
      .channel(`comm:${orgId}`, { config: { private: true } })
      .on("broadcast", { event: "changed" }, refresh)
      .on("broadcast", { event: "mailbox_access_changed" }, () => {
        void qc.resetQueries({ queryKey: ["comm"] });
        void qc.resetQueries({ queryKey: ["notifications"] });
      })
      .subscribe((status) => {
        if (status === "SUBSCRIBED") refresh();
      });
    return () => {
      clearTimeout(timer);
      clearInterval(fallback);
      document.removeEventListener("visibilitychange", catchUp);
      void supabase.removeChannel(channel);
    };
  }, [orgId, qc]);
}

export function contactLabel(
  c: Pick<Conversation, "contact_name" | "contact_address" | "channel">,
) {
  if (c.contact_name) return c.contact_name;
  return c.channel === "whatsapp" ? `+${c.contact_address}` : c.contact_address;
}

export const workspaceAccessOptions = queryOptions({
  queryKey: ["comm", "workspace-access"],
  queryFn: async () => {
    const { data, error } = await workspaceRpc(supabase, "comm_workspace_access", undefined);
    if (missingWorkspace(error)) return null;
    if (error) throw error;
    return data;
  },
});

export const reusableRepliesOptions = queryOptions({
  queryKey: ["comm", "reusable-replies"],
  queryFn: async () => {
    const { data, error } = await workspaceRpc(supabase, "comm_replies", undefined);
    if (missingWorkspace(error)) return [];
    if (error) throw error;
    return data ?? [];
  },
});

export const conversationDetailOptions = (id: string | undefined) =>
  queryOptions({
    queryKey: ["comm", "selected", id],
    enabled: !!id,
    queryFn: async () => {
      if (!id) return null;
      const { data: conversation, error } = await supabase
        .from("comm_conversations")
        .select("*")
        .eq("id", id)
        .maybeSingle();
      if (error) throw error;
      if (!conversation) return null;
      const [{ data: metadata, error: metaError }, { data: read, error: readError }] =
        await Promise.all([
          workspaceRpc(supabase, "comm_inbox_metadata", { _ids: [id] }),
          supabase.from("comm_reads").select("archived_at").eq("conversation_id", id).maybeSingle(),
        ]);
      if (readError) throw readError;
      if (metaError && !missingWorkspace(metaError)) throw metaError;
      return {
        conversation,
        metadata: metadata?.[id],
        archived: isArchived(read?.archived_at, conversation.last_inbound_at),
      };
    },
  });
