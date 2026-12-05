import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { ErrorState, Loading } from "@/components/crm/common";
import { supabase } from "@/integrations/supabase/client";
import { communicationsReadiness } from "@/lib/communications.functions";
import { workspaceRpc, type HistoryCandidate } from "@/lib/comm/managed";
import { isSchedulerHeartbeatStale } from "@/lib/comm/rules";

export function CommunicationsReadiness() {
  const qc = useQueryClient();
  const fetchHealth = useServerFn(communicationsReadiness);
  const health = useQuery({
    queryKey: ["comm", "workspace-health"],
    queryFn: () => fetchHealth(),
    staleTime: 30_000,
  });
  const [review, setReview] = useState(false);
  const [selected, setSelected] = useState<HistoryCandidate | null>(null);
  const [busy, setBusy] = useState(false);
  const [manualLead, setManualLead] = useState("");
  const candidates = useQuery({
    queryKey: ["comm", "history-review"],
    enabled: review,
    queryFn: async () => {
      const { data, error } = await workspaceRpc(supabase, "comm_review_history", undefined);
      if (error) throw error;
      return data ?? [];
    },
  });
  const enteredLead =
    manualLead.trim().match(/(?:^|\/leads\/)([0-9a-f-]{36})(?:[?#].*)?$/i)?.[1] ?? "";
  const leadIds = [
    ...new Set([
      ...(candidates.data ?? []).flatMap((row) => (row.lead_id ? [row.lead_id] : [])),
      ...(enteredLead ? [enteredLead] : []),
    ]),
  ].sort();
  const names = useQuery({
    queryKey: ["comm", "history-leads", leadIds],
    enabled: review && leadIds.length > 0,
    queryFn: async () => {
      const { data, error } = await supabase.from("leads").select("id, name").in("id", leadIds);
      if (error) throw error;
      return Object.fromEntries((data ?? []).map((row) => [row.id, row.name]));
    },
  });
  async function confirmLink() {
    const leadId = selected?.lead_id ?? enteredLead;
    if (!selected || !leadId || !names.data?.[leadId]) return;
    setBusy(true);
    try {
      const { error } = await workspaceRpc(supabase, "comm_link_reviewed_history", {
        _conversation: selected.conversation_id,
        _lead: leadId,
      });
      if (error) throw error;
      setSelected(null);
      setManualLead("");
      toast.success("Historical conversation linked");
      await qc.invalidateQueries({ queryKey: ["comm"] });
    } catch {
      toast.error("The history could not be linked. Refresh the review and try again.");
    } finally {
      setBusy(false);
    }
  }
  const status = health.data?.health;
  const missing = health.data?.missing ?? [];
  const signupIssues = health.data?.signupIssues ?? [];
  const webhook = health.data?.webhook;
  const signup = health.data?.signup;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Integration readiness</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {health.isPending && <Loading />}
        {health.error && <ErrorState error={health.error} />}
        {status && (
          <>
            <p>
              {status.accounts.officeWhatsApp} office WhatsApp accounts connected.{" "}
              {status.accounts.companyEmail
                ? "Company mailbox connected."
                : "Company mailbox not connected."}
            </p>
            <p role="status">
              {status.scheduler
                ? `Last scheduler run ${new Date(status.scheduler.finishedAt).toLocaleString()}. ${status.scheduler.failures} failures.`
                : "No scheduler run recorded. Check the scheduled request and its authorization header."}
            </p>
            {status.scheduler && isSchedulerHeartbeatStale(status.scheduler.finishedAt) && (
              <p className="text-destructive">
                Scheduler heartbeat is overdue. Check the scheduled request and Vercel function
                logs.
              </p>
            )}
            <p>
              {status.flags.due} Meta events due, {status.flags.terminal} need investigation, and{" "}
              {status.flags.legacy} legacy events held for review.
            </p>
            {status.flags.oldest && (
              <p>Oldest outstanding event {new Date(status.flags.oldest).toLocaleString()}.</p>
            )}
            <div className="space-y-1 border-t pt-2">
              <p className="font-medium">Meta Embedded Signup</p>
              {signupIssues.length ? (
                <p className="break-words text-destructive">
                  Check server settings {signupIssues.join(", ")}.
                </p>
              ) : (
                <p>
                  Server configuration present. Confirm the Login for Business configuration and app
                  review in Meta.
                </p>
              )}
              {signup && (
                <p className="break-words text-muted-foreground">
                  App {signup.appId} · Configuration {signup.configId} · Graph API {signup.version}
                </p>
              )}
              {webhook?.state === "verified" && (
                <p>
                  Meta verified the configured webhook callback.{" "}
                  {webhook.missing.length > 0 && (
                    <span className="text-destructive">
                      Subscribe to {webhook.missing.join(", ")} in Meta.
                    </span>
                  )}
                </p>
              )}
              {webhook?.state === "callback" && (
                <p className="text-destructive">
                  The active WhatsApp webhook in Meta does not match this deployment’s configured
                  callback.
                </p>
              )}
              {webhook?.state === "unverified" && (
                <p className="text-destructive">
                  Meta app API access could not be verified.{" "}
                  {webhook.diagnostic.kind === "http"
                    ? `HTTP ${webhook.diagnostic.status}${webhook.diagnostic.code === undefined ? "" : ` · Graph code ${webhook.diagnostic.code}`}${webhook.diagnostic.subcode === undefined ? "" : ` · subcode ${webhook.diagnostic.subcode}`}.`
                    : webhook.diagnostic.kind === "timeout"
                      ? "The request timed out."
                      : webhook.diagnostic.kind === "network"
                        ? "The server could not reach Meta."
                        : "Meta returned an unexpected response."}{" "}
                  Check the app credentials, Graph API version and Meta Dashboard.
                </p>
              )}
            </div>
            {!!missing.length && (
              <p className="break-words text-destructive">
                Check server settings {missing.join(", ")}.
              </p>
            )}
          </>
        )}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={health.isFetching}
          onClick={() => void health.refetch()}
        >
          Recheck integrations
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            setReview(!review);
            setSelected(null);
          }}
        >
          {review ? "Hide historical matches" : "Review historical matches"}
        </Button>
        {review && candidates.isPending && <Loading />}
        {review && (candidates.error || names.error) && (
          <ErrorState error={candidates.error ?? names.error} />
        )}
        {review && candidates.isSuccess && !candidates.data.length && (
          <p>No company history is eligible for linking.</p>
        )}
        {review &&
          candidates.data?.map((row) => (
            <div key={row.conversation_id} className="space-y-1 border-t pt-2">
              <p>
                {row.channel === "email" ? "Email" : "WhatsApp"} ·{" "}
                {row.lead_id
                  ? (names.data?.[row.lead_id] ?? "Loading lead…")
                  : `Office history ending in ${row.contact_suffix ?? "—"}`}
                {row.last_message_at
                  ? ` · ${new Date(row.last_message_at).toLocaleDateString()}`
                  : ""}
              </p>
              {selected?.conversation_id === row.conversation_id ? (
                <div className="flex flex-wrap items-center gap-2">
                  {!row.lead_id && (
                    <>
                      <Input
                        aria-label="Lead URL or ID"
                        value={manualLead}
                        onChange={(event) => setManualLead(event.target.value)}
                        placeholder="Paste the verified lead URL or ID"
                      />
                      {enteredLead && (
                        <span>{names.data?.[enteredLead] ?? "Checking lead access…"}</span>
                      )}
                    </>
                  )}
                  <span>
                    Confirm the client identity before sharing this business history with users
                    authorized for the lead.
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    disabled={busy || !names.data?.[row.lead_id ?? enteredLead]}
                    onClick={() => void confirmLink()}
                  >
                    Confirm link
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setSelected(null)}
                  >
                    Cancel
                  </Button>
                </div>
              ) : (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => {
                    setManualLead("");
                    setSelected(row);
                  }}
                >
                  Review link
                </Button>
              )}
            </div>
          ))}
      </CardContent>
    </Card>
  );
}
