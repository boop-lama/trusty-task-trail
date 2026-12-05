import { timingSafeEqual } from "node:crypto";
import { supabaseAdmin } from "@/integrations/supabase/client.server";
import { syncMailbox } from "./email.server";
import { workspaceRpc } from "./managed";
import { runRecovery } from "./processing.server";

export function isScheduledSyncAuthorized(value: string | null, secret: string | undefined) {
  if (!secret || secret.length < 32 || !value) return false;
  const supplied = Buffer.from(value);
  const expected = Buffer.from(`Bearer ${secret}`);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export async function runScheduledSync(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  if (
    !isScheduledSyncAuthorized(request.headers.get("authorization"), process.env["CRON_SECRET"])
  ) {
    return new Response("Unauthorized", { status: 401, headers });
  }
  let token: string | null;
  try {
    const lease = await workspaceRpc(supabaseAdmin, "comm_begin_scheduled_sync", undefined);
    if (lease.error) throw lease.error;
    token = lease.data;
  } catch {
    return Response.json(
      { heartbeatRecorded: false, error: "Scheduler lease unavailable" },
      {
        status: 503,
        headers,
      },
    );
  }
  if (!token) {
    return Response.json({ heartbeatRecorded: false, skipped: "busy" }, { status: 409, headers });
  }

  const deadline = Date.now() + 25000;
  const mailboxAttemptMs = 7_000;
  let failures = 0;
  let recovered = 0;
  let media = 0;
  const recovery = runRecovery({ events: 8, media: 3, deadline: Date.now() + 6500 })
    .then((result) => {
      recovered = result.events;
      media = result.media;
      failures += result.failures;
    })
    .catch(() => {
      failures++;
    });
  let imported = 0;
  let partialMailboxes = 0;
  let busyMailboxes = 0;
  try {
    const { data: accounts, error } = await supabaseAdmin
      .from("comm_accounts")
      .select("id")
      .eq("channel", "email")
      .is("owner_id", null)
      .filter("employee_managed", "eq", false)
      .eq("status", "connected")
      .or(
        `sync_status.is.null,sync_status.neq.syncing,updated_at.lt.${new Date(Date.now() - 300_000).toISOString()}`,
      )
      .order("last_mailbox_attempt_at", { ascending: true, nullsFirst: true })
      .order("id")
      .limit(12)
      .abortSignal(AbortSignal.timeout(5000));
    if (error) throw error;
    for (let offset = 0; offset < (accounts?.length ?? 0); offset += 4) {
      if (Date.now() >= deadline) break;
      const batchDeadline = Math.min(deadline, Date.now() + mailboxAttemptMs);
      await Promise.all(
        (accounts ?? []).slice(offset, offset + 4).map(async (account) => {
          try {
            const result = await syncMailbox(account.id, batchDeadline);
            imported += result.imported;
            if (result.partial) partialMailboxes++;
            if (result.skipped) busyMailboxes++;
          } catch {
            failures++;
          }
        }),
      );
    }
  } catch {
    failures++;
  }
  await recovery;
  let heartbeatRecorded = false;
  try {
    const heartbeat = await workspaceRpc(supabaseAdmin, "comm_finish_scheduled_sync", {
      _token: token,
      _failures: failures,
    });
    heartbeatRecorded = !heartbeat.error && heartbeat.data === true;
  } catch {
    // Still return structured diagnostics if the database cannot save the heartbeat.
  }
  if (!heartbeatRecorded) failures++;
  if (failures)
    console.warn("Communications scheduler completed with failures", {
      failures,
      heartbeatRecorded,
    });
  return Response.json(
    { imported, recovered, media, partialMailboxes, busyMailboxes, failures, heartbeatRecorded },
    { status: failures ? 503 : 200, headers },
  );
}
