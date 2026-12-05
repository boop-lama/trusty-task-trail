/** Mailbox connection, sync and sending for hosting (IMAP/SMTP) accounts. Server only. */
import PostalMime from "postal-mime";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import type { Database, Json } from "@/integrations/supabase/types";
import { decryptMailboxSecret } from "./crypto.server";
import { mailboxBinding, validateMailboxHosts } from "./mailbox-config.server";
import { ImapClient, imapDate, pickSentFolder } from "./imap.server";
import { buildMime } from "./mime-build";
import {
  DELIVERY_REPORT_KIND,
  isDeliveryReport,
  MAX_ATTACHMENT_BYTES,
  MAX_EMAIL_FETCH_BYTES,
  normalizeMessageId,
  splitReferences,
} from "./rules";
import { smtpSend } from "./smtp.server";

export type MailSettings = {
  imap_host: string;
  imap_port: number;
  smtp_host: string;
  smtp_port: number;
  username: string;
  signature?: string;
  sender_name?: string;
  sent_folder?: string | null;
};

export function mailSettings(raw: unknown): MailSettings {
  const s = (raw ?? {}) as Record<string, unknown>;
  return {
    imap_host: String(s["imap_host"] ?? ""),
    imap_port: Number(s["imap_port"] ?? 993),
    smtp_host: String(s["smtp_host"] ?? ""),
    smtp_port: Number(s["smtp_port"] ?? 465),
    username: String(s["username"] ?? ""),
    signature: typeof s["signature"] === "string" ? s["signature"] : "",
    sender_name: typeof s["sender_name"] === "string" ? s["sender_name"] : "",
    sent_folder: typeof s["sent_folder"] === "string" ? s["sent_folder"] : null,
  };
}

export async function openMailbox(s: MailSettings, password: string, deadline?: number) {
  validateMailboxHosts(s.imap_host, s.imap_port, s.smtp_host, s.smtp_port);
  const imap = await ImapClient.connect(s.imap_host, s.imap_port, deadline);
  try {
    await imap.login(s.username, password);
  } catch (e) {
    imap.destroy();
    throw e;
  }
  return imap;
}

async function accountWithPassword(accountId: string) {
  const { data: a, error } = await supabaseAdmin
    .from("comm_accounts")
    .select("*")
    .eq("id", accountId)
    .single();
  if (error || !a || a.channel !== "email" || a.status !== "connected" || a.owner_id) {
    throw new Error("Mailbox not available");
  }
  const { data: sec } = await supabaseAdmin
    .from("comm_account_secrets")
    .select("ciphertext")
    .eq("account_id", accountId)
    .maybeSingle();
  if (!sec)
    throw new Error(
      "This mailbox needs its password again. Reconnect it in Communication settings.",
    );
  const settings = mailSettings(a.settings);
  validateMailboxHosts(
    settings.imap_host,
    settings.imap_port,
    settings.smtp_host,
    settings.smtp_port,
  );
  const binding = mailboxBinding(a.organization_id, a.owner_id, a.address, settings);
  return { account: a, password: await decryptMailboxSecret(sec.ciphertext, binding) };
}

function htmlToText(html: string) {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|tr|li|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function safeName(name: string) {
  return name.replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "attachment";
}

type Cursor = Record<string, { v: number; last: number }>;
type MailboxSyncAccount = Database["public"]["Tables"]["comm_accounts"]["Row"] & {
  company_email_forward_only: boolean;
  email_sync_generation: string;
};

function cutoffForFolder(box: Awaited<ReturnType<ImapClient["select"]>>) {
  if (
    !Number.isSafeInteger(box.uidValidity) ||
    box.uidValidity <= 0 ||
    !Number.isSafeInteger(box.uidNext) ||
    box.uidNext <= 0
  ) {
    throw new Error("The mail server did not provide a reliable folder cutoff.");
  }
  return { v: box.uidValidity, last: box.uidNext - 1 };
}

export async function mailboxCutoff(imap: ImapClient): Promise<Cursor> {
  const sent = pickSentFolder(await imap.listFolders());
  const cursor: Cursor = Object.create(null);
  for (const folder of new Set(["INBOX", ...(sent ? [sent] : [])])) {
    cursor[folder] = cutoffForFolder(await imap.select(folder));
  }
  return cursor;
}

async function importOne(
  account: MailboxSyncAccount,
  raw: Buffer,
  folder: "inbox" | "sent",
  fallbackId: string,
  notify: boolean,
  tooLarge: boolean,
) {
  const parsed = await PostalMime.parse(raw);
  const messageId = normalizeMessageId(parsed.messageId) ?? `<${fallbackId}@simex-crm.sync>`;
  const { data: existing } = await supabaseAdmin
    .from("comm_messages")
    .select("id")
    .eq("account_id", account.id)
    .eq("provider_message_id", messageId)
    .maybeSingle();
  if (existing) return false;
  const me = account.address.trim().toLowerCase();
  const fromAddr = parsed.from?.address?.toLowerCase() ?? "";
  const to = (parsed.to ?? []).map((t) => t.address?.toLowerCase()).filter((x): x is string => !!x);
  const cc = (parsed.cc ?? []).map((t) => t.address?.toLowerCase()).filter((x): x is string => !!x);
  const outbound = folder === "sent" || fromAddr === me;
  const contentType = parsed.headers.find(({ key }) => key === "content-type")?.value ?? "";
  const deliveryReport =
    !outbound &&
    ((/^multipart\/report\b/i.test(contentType) &&
      /;\s*report-type\s*=\s*"?delivery-status(?:"|\s|;|$)/i.test(contentType)) ||
      isDeliveryReport({ from_address: fromAddr, subject: parsed.subject ?? null }));
  const contact = outbound ? (to.find((t) => t !== me) ?? cc[0] ?? to[0]) : fromAddr;
  if (!contact) return false;
  const attachments: Record<string, unknown>[] = [];
  for (const att of parsed.attachments ?? []) {
    const content =
      typeof att.content === "string"
        ? new TextEncoder().encode(att.content)
        : new Uint8Array(att.content);
    const name = att.filename ?? "attachment";
    if (content.byteLength > MAX_ATTACHMENT_BYTES) {
      attachments.push({
        file_name: name,
        mime_type: att.mimeType,
        size_bytes: content.byteLength,
        status: "skipped",
        last_error: "Larger than 20 MB",
      });
      continue;
    }
    const path = `mail/${account.organization_id}/${account.id}/${crypto.randomUUID()}/${safeName(name)}`;
    const up = await supabaseAdmin.storage
      .from("comm-attachments")
      .upload(path, content, { contentType: att.mimeType, upsert: false });
    attachments.push(
      up.error
        ? {
            file_name: name,
            mime_type: att.mimeType,
            size_bytes: content.byteLength,
            status: "failed",
            last_error: up.error.message,
          }
        : {
            file_name: name,
            mime_type: att.mimeType,
            size_bytes: content.byteLength,
            storage_path: path,
            status: "stored",
          },
    );
  }
  const text = parsed.text?.trim() || (parsed.html ? htmlToText(parsed.html) : "");
  const body = tooLarge
    ? `${text}\n\n(This email is larger than 8 MB; only its headers were imported. Open webmail for the full message.)`.trim()
    : text;
  const { data, error } = await supabaseAdmin.rpc("comm_ingest", {
    _account: account.id,
    _m: {
      direction: outbound ? "outbound" : "inbound",
      provider_message_id: messageId,
      sync_generation: account.email_sync_generation,
      contact_address: contact,
      contact_name: outbound
        ? (parsed.to?.find((t) => t.address?.toLowerCase() === contact)?.name ?? null)
        : (parsed.from?.name ?? null),
      from_address: fromAddr,
      to,
      cc,
      subject: parsed.subject ?? "",
      body,
      kind: deliveryReport ? DELIVERY_REPORT_KIND : "email",
      in_reply_to: normalizeMessageId(parsed.inReplyTo),
      references: splitReferences(parsed.references),
      provider_timestamp: parsed.date ? new Date(parsed.date).toISOString() : null,
      attachments,
      notify,
      status: "sent",
    } as unknown as Json,
  });
  const created = (data as { created?: boolean } | null)?.created === true;
  if (error || !created) {
    const paths = attachments.flatMap((a) =>
      typeof a["storage_path"] === "string" ? [a["storage_path"]] : [],
    );
    if (paths.length && (!error || error.code === "55000"))
      await supabaseAdmin.storage.from("comm-attachments").remove(paths);
  }
  if (error) throw new Error(`Saving an email failed: ${error.message}`);
  return created;
}

/** Imports new mail since the stored cursor. First sync brings in the last 30 days (newest 40 per folder). */
export async function syncMailbox(accountId: string, deadline = Date.now() + 25000) {
  const lockCutoff = new Date(Date.now() - 5 * 60000).toISOString();
  const { data: locked, error: lockError } = await supabaseAdmin
    .from("comm_accounts")
    .update({ sync_status: "syncing" })
    .eq("id", accountId)
    .eq("channel", "email")
    .is("owner_id", null)
    .filter("employee_managed", "eq", false)
    .eq("status", "connected")
    .or(`sync_status.is.null,sync_status.neq.syncing,updated_at.lt.${lockCutoff}`)
    .select("*");
  if (lockError) throw new Error("The mailbox sync could not acquire a database lock.");
  if (!locked?.length) return { imported: 0, skipped: true, partial: false };
  const claimed = locked[0] as MailboxSyncAccount;
  function updateClaim(values: Database["public"]["Tables"]["comm_accounts"]["Update"]) {
    return supabaseAdmin
      .from("comm_accounts")
      .update(values)
      .eq("id", accountId)
      .eq("status", "connected")
      .filter("email_sync_generation", "eq", claimed.email_sync_generation);
  }
  let imported = 0;
  let partial = false;
  try {
    const { account, password } = await accountWithPassword(accountId);
    if ((account as MailboxSyncAccount).email_sync_generation !== claimed.email_sync_generation)
      return { imported: 0, skipped: true, partial: false };
    const s = mailSettings(claimed.settings);
    const cursor: Cursor = Object.assign(Object.create(null), claimed.sync_cursor);
    const imap = await openMailbox(s, password, deadline);
    try {
      let sent = s.sent_folder;
      if (!sent) {
        sent = pickSentFolder(await imap.listFolders());
        if (sent) await updateClaim({ settings: { ...s, sent_folder: sent } });
      }
      const folders: [string, "inbox" | "sent"][] = [
        ["INBOX", "inbox"],
        ...(sent ? [[sent, "sent"] as [string, "sent"]] : []),
      ];
      for (const [name, kind] of folders) {
        if (Date.now() > deadline) {
          partial = true;
          break;
        }
        const box = await imap.select(name);
        const prev = cursor[name];
        const fresh = !prev || prev.v !== box.uidValidity;
        if (fresh && claimed.company_email_forward_only) {
          // A renamed or rebuilt folder must never fall back to crawling private history.
          cursor[name] = cutoffForFolder(box);
          const { error } = await updateClaim({ sync_cursor: cursor });
          if (error) throw new Error("The mailbox sync checkpoint could not be saved.");
          continue;
        }
        const uids = fresh
          ? (await imap.search(`SINCE ${imapDate(new Date(Date.now() - 30 * 86400000))}`)).slice(
              -40,
            )
          : (await imap.search(`UID ${prev.last + 1}:*`)).filter((u) => u > prev.last).slice(0, 40);
        const sizes = await imap.sizes(uids);
        partial ||= uids.length === 40;
        let last = fresh ? 0 : prev.last;
        let messageFailure: { error: unknown } | undefined;
        try {
          for (const uid of uids) {
            if (Date.now() > deadline) {
              partial = true;
              break;
            }
            const big = (sizes.get(uid) ?? 0) > MAX_EMAIL_FETCH_BYTES;
            const raw = await imap.fetchRaw(uid, big);
            if (!raw)
              throw new Error("A mailbox item could not be fetched; the next sync will retry it.");
            if (
              await importOne(
                claimed,
                raw,
                kind,
                `${name}-${box.uidValidity}-${uid}`,
                !fresh && kind === "inbox",
                big,
              )
            )
              imported++;
            last = Math.max(last, uid);
          }
        } catch (error) {
          messageFailure = { error };
        }
        // Retain successfully handled UIDs even if a later message fails or the socket times out.
        if (fresh && uids.length === 0) last = Math.max(0, box.uidNext - 1);
        if ((!fresh && last > prev.last) || (fresh && (last > 0 || !uids.length))) {
          cursor[name] = { v: box.uidValidity, last };
          const { error } = await updateClaim({ sync_cursor: cursor });
          if (error) throw new Error("The mailbox sync checkpoint could not be saved.");
        }
        if (messageFailure) throw messageFailure.error;
      }
    } finally {
      await imap.logout();
    }
    const { error: completeError } = await updateClaim({
      sync_status: "idle",
      last_synced_at: new Date().toISOString(),
      last_error: null,
    });
    if (completeError) throw new Error("The mailbox sync result could not be saved.");
    return { imported, skipped: false, partial };
  } catch (e) {
    const msg = (e as Error).message.slice(0, 300);
    await updateClaim({ sync_status: "error", last_error: msg });
    throw new Error(msg);
  }
}

/** Sends a prepared email by SMTP, then files a copy in the Sent folder. */
export async function sendPreparedEmail(
  messageId: string,
  domainHint: string,
  canStillSend: () => Promise<boolean>,
) {
  const { data: msg, error } = await supabaseAdmin
    .from("comm_messages")
    .select("*, comm_attachments(bucket, storage_path, file_name, mime_type)")
    .eq("id", messageId)
    .single();
  if (error || !msg) throw new Error("Prepared email missing");
  const fail = async (m: string) => {
    await supabaseAdmin.rpc("comm_mark_outbound", {
      _message: messageId,
      _provider_id: null as unknown as string,
      _ok: false,
      _error: { message: m },
    });
    return { ok: false as const, error: m };
  };
  try {
    const { account, password } = await accountWithPassword(msg.account_id);
    const s = mailSettings(account.settings);
    const { data: conv } = await supabaseAdmin
      .from("comm_conversations")
      .select("thread_key, id")
      .eq("id", msg.conversation_id)
      .single();
    const { count } = await supabaseAdmin
      .from("comm_messages")
      .select("id", { count: "exact", head: true })
      .eq("conversation_id", msg.conversation_id)
      .neq("id", messageId);
    const address = account.address.trim();
    const domain = address.split("@")[1] ?? domainHint;
    const id =
      count === 0 && conv?.thread_key.startsWith("<")
        ? conv.thread_key
        : `<${crypto.randomUUID()}@${domain}>`;
    const files = [];
    for (const a of msg.comm_attachments ?? []) {
      if (!a.storage_path) continue;
      const { data, error: dl } = await supabaseAdmin.storage
        .from(a.bucket)
        .download(a.storage_path);
      if (dl || !data) return fail(`Attachment ${a.file_name} could not be read`);
      if (data.size > MAX_ATTACHMENT_BYTES) return fail("Attachments must be 20 MB or smaller");
      files.push({
        filename: a.file_name,
        mimeType: a.mime_type,
        content: new Uint8Array(await data.arrayBuffer()),
      });
    }
    const text = s.signature ? `${msg.body}\n\n-- \n${s.signature}` : msg.body;
    const mime = buildMime(
      {
        from: { name: s.sender_name || account.display_name, address },
        to: msg.to_addresses,
        cc: msg.cc_addresses,
        subject: msg.subject ?? "(no subject)",
        text,
        messageId: id,
        inReplyTo: msg.in_reply_to,
        references: msg.email_references,
        attachments: files,
      },
      crypto.randomUUID(),
    );
    if (!(await canStillSend())) return fail("The mailbox is disconnected or your access changed.");
    const { data: current } = await supabaseAdmin
      .from("comm_accounts")
      .select("id")
      .eq("id", account.id)
      .eq("status", "connected")
      .filter("email_sync_generation", "eq", (account as MailboxSyncAccount).email_sync_generation)
      .maybeSingle();
    if (!current) return fail("The mailbox changed. Reload the conversation before sending.");
    await smtpSend(
      {
        host: s.smtp_host,
        port: s.smtp_port,
        secure: s.smtp_port === 465,
        user: s.username,
        pass: password,
      },
      {
        from: address,
        to: [...msg.to_addresses, ...msg.cc_addresses, ...msg.bcc_addresses],
      },
      mime,
    );
    const { error: markError } = await supabaseAdmin.rpc("comm_mark_outbound", {
      _message: messageId,
      _provider_id: id,
      _ok: true,
      _error: null as unknown as Json,
    });
    if (markError) {
      console.error("Could not record SMTP acceptance", messageId, markError.code);
      return {
        ok: false as const,
        error:
          "The mail server accepted the message, but the CRM could not save its status. Check the conversation before resending.",
      };
    }
    const { error: statusError } = await supabaseAdmin
      .from("comm_messages")
      .update({
        status: "sent",
        status_times: { accepted: new Date().toISOString(), sent: new Date().toISOString() },
      })
      .eq("id", messageId);
    if (statusError) console.error("Could not update SMTP send state", messageId, statusError.code);
    if (s.sent_folder) {
      try {
        const imap = await openMailbox(s, password);
        try {
          await imap.append(s.sent_folder, Buffer.from(mime, "utf8"));
        } finally {
          await imap.logout();
        }
      } catch (e) {
        console.error("Saving to Sent failed", (e as Error).message);
      }
    }
    return { ok: true as const };
  } catch (e) {
    return fail((e as Error).message);
  }
}
