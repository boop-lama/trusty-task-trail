import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useServerFn } from "@tanstack/react-start";
import { toast } from "sonner";
import { Loader2 } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { errMsg } from "@/lib/crm";
import { startConversation } from "@/lib/communications.functions";
import { commAccountsOptions, workspaceAccessOptions } from "@/lib/comm/data";

export function NewConversationDialog({
  open,
  onOpenChange,
  preset,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  preset?:
    | { channel?: "whatsapp" | "email"; contact?: string; name?: string; leadId?: string | null }
    | undefined;
}) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const start = useServerFn(startConversation);
  const { data: accounts = [] } = useQuery(commAccountsOptions);
  const { data: access } = useQuery(workspaceAccessOptions);
  const usable = accounts.filter(
    (a) =>
      a.status === "connected" &&
      (a.channel === "whatsapp" ? !!a.owner_id : !a.owner_id) &&
      (a.channel === "email" && access?.mailboxes
        ? access.mailboxes[a.id]
        : access?.[a.channel]) === "full",
  );
  const [accountId, setAccountId] = useState("");
  const [contact, setContact] = useState("");
  const [name, setName] = useState("");
  const [subject, setSubject] = useState("");
  const [busy, setBusy] = useState(false);
  const account = usable.find((a) => a.id === accountId);

  useEffect(() => {
    if (!open) return;
    const eligible = preset?.channel ? usable.filter((a) => a.channel === preset.channel) : usable;
    const pick = eligible.find((a) => a.id === access?.defaultMailboxId) ?? eligible[0];
    setAccountId(pick?.id ?? "");
    setContact(preset?.contact ?? "");
    setName(preset?.name ?? "");
    setSubject("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    open,
    preset?.channel,
    preset?.contact,
    access?.defaultMailboxId,
    access?.mailboxes,
    accounts.length,
    access?.email,
    access?.whatsapp,
  ]);

  async function submit() {
    if (!account) return void toast.error("Choose an account");
    setBusy(true);
    try {
      const r = await start({
        data: {
          accountId: account.id,
          contact: contact.trim(),
          name: name.trim(),
          leadId: preset?.leadId ?? null,
          ...(account.channel === "email" ? { subject: subject.trim() } : {}),
        },
      });
      if (!r.ok) throw new Error(r.error);
      if (!r.id) throw new Error("The conversation could not be opened");
      await qc.invalidateQueries({ queryKey: ["comm"] });
      onOpenChange(false);
      navigate({ to: "/communications", search: { c: r.id as string } });
    } catch (e) {
      toast.error(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>New message</DialogTitle>
          <DialogDescription>
            {account?.channel === "whatsapp"
              ? "WhatsApp only allows an approved template as the first message to a customer."
              : "Start an email thread from the company mailbox."}
          </DialogDescription>
        </DialogHeader>
        {usable.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Ask the Developer to connect a company account and grant Full Communication.
          </p>
        ) : (
          <div className="grid gap-3">
            <div className="grid gap-1.5">
              <Label htmlFor="nc-account">Send from</Label>
              <Select value={accountId} onValueChange={setAccountId}>
                <SelectTrigger id="nc-account">
                  <SelectValue placeholder="Choose an account" />
                </SelectTrigger>
                <SelectContent>
                  {usable.map((a) => (
                    <SelectItem key={a.id} value={a.id}>
                      {a.channel === "whatsapp"
                        ? `WhatsApp · ${a.display_name}`
                        : `Email · ${a.address}`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="nc-contact">
                {account?.channel === "email" ? "Email address" : "WhatsApp number"}
              </Label>
              <Input
                id="nc-contact"
                value={contact}
                onChange={(e) => setContact(e.target.value)}
                placeholder={account?.channel === "email" ? "client@example.com" : "+8801XXXXXXXXX"}
                inputMode={account?.channel === "email" ? "email" : "tel"}
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="nc-name">Contact name (optional)</Label>
              <Input id="nc-name" value={name} onChange={(e) => setName(e.target.value)} />
            </div>
            {account?.channel === "email" && (
              <div className="grid gap-1.5">
                <Label htmlFor="nc-subject">Subject</Label>
                <Input
                  id="nc-subject"
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                />
              </div>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={busy || !account || contact.trim().length < 3}>
            {busy && <Loader2 className="animate-spin" />} Continue
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
