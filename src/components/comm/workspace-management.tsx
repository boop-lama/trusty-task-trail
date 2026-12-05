import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { ErrorState, Loading } from "@/components/crm/common";
import { errMsg } from "@/lib/crm";
import { reusableRepliesOptions } from "@/lib/comm/data";
import {
  workspaceRpc,
  type AccessLevel,
  type CommChannel,
  type EmployeeAccess,
  type TargetKind,
  type TargetPreferences,
} from "@/lib/comm/managed";

const levelLabel: Record<AccessLevel, string> = {
  none: "No Access",
  view: "View Only",
  full: "Full Communication",
};
const channels: CommChannel[] = ["email"];

async function employeeAccess() {
  const { data, error } = await workspaceRpc(supabase, "comm_employee_access", undefined);
  if (error) throw error;
  return data ?? [];
}

const employeesKey = ["comm", "employee-access"] as const;

export function WorkspaceManagement({ showLegacyAccess = true }: { showLegacyAccess?: boolean }) {
  const employees = useQuery({
    queryKey: employeesKey,
    queryFn: employeeAccess,
    enabled: showLegacyAccess,
  });
  const [kind, setKind] = useState<TargetKind>("conversation");
  const [search, setSearch] = useState("");
  const [target, setTarget] = useState("");
  const results = useQuery({
    queryKey: ["comm", "developer-targets", kind, search],
    queryFn: async () => {
      const term = search.trim().replace(/[%_\\]/g, "");
      if (kind === "lead") {
        let query = supabase
          .from("leads")
          .select("id, name")
          .is("deleted_at", null)
          .order("updated_at", { ascending: false })
          .limit(30);
        if (term) query = query.ilike("name", `%${term}%`);
        const { data, error } = await query;
        if (error) throw error;
        return (data ?? []).map(({ id, name }) => ({ id, label: name }));
      }
      let query = supabase
        .from("comm_conversations")
        .select("id, contact_address, contact_name, subject, comm_accounts!inner(owner_id)")
        .is("comm_accounts.owner_id", null)
        .order("last_message_at", { ascending: false, nullsFirst: false })
        .limit(30);
      if (term) query = query.ilike("contact_address", `%${term}%`);
      const { data, error } = await query;
      if (error) throw error;
      return (data ?? []).map((c) => ({
        id: c.id,
        label: [c.contact_name ?? c.contact_address, c.subject].filter(Boolean).join(" · "),
      }));
    },
  });
  return (
    <>
      {showLegacyAccess && (
        <Card>
          <CardHeader>
            <CardTitle>Employee access</CardTitle>
            <CardDescription>
              Control access to the corporate mailbox. Employees manage their own office WhatsApp
              connections.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {employees.isPending && <Loading />}
            {employees.error && <ErrorState error={employees.error} />}
            {employees.data?.length === 0 && (
              <p className="text-sm text-muted-foreground">No active employees found.</p>
            )}
            <div className="divide-y">
              {employees.data?.map((employee) => (
                <EmployeeChannels key={employee.employeeId} employee={employee} />
              ))}
            </div>
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader>
          <CardTitle>Assignments and restrictions</CardTitle>
          <CardDescription>
            Assign responsibility and control who can access shared client conversations.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Select
            value={kind}
            onValueChange={(value) => {
              setKind(value as TargetKind);
              setTarget("");
              setSearch("");
            }}
          >
            <SelectTrigger className="w-full" aria-label="Assignment target type">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="conversation">Conversation or email thread</SelectItem>
              <SelectItem value="lead">Lead</SelectItem>
            </SelectContent>
          </Select>
          <Input
            aria-label="Search for a target"
            placeholder={
              kind === "lead" ? "Search lead name" : "Search email address or phone number"
            }
            value={search}
            onChange={(event) => {
              setSearch(event.target.value);
              setTarget("");
            }}
          />
          {results.error && <ErrorState error={results.error} />}
          <Select value={target} onValueChange={setTarget}>
            <SelectTrigger className="w-full" aria-label="Assignment target">
              <SelectValue placeholder="Choose a target" />
            </SelectTrigger>
            <SelectContent>
              {results.data?.map((item) => (
                <SelectItem key={item.id} value={item.id}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {target && <TargetControls kind={kind} target={target} />}
        </CardContent>
      </Card>
      <ReplyLibrary />
      <ResponseActivity />
    </>
  );
}

function EmployeeChannels({ employee }: { employee: EmployeeAccess }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  async function update(channel: CommChannel, value: AccessLevel) {
    setBusy(true);
    try {
      const { error } = await workspaceRpc(supabase, "comm_set_employee_access", {
        _employee: employee.employeeId,
        _channel: channel,
        _level: value,
      });
      if (error) throw error;
      await qc.invalidateQueries({ queryKey: ["comm"] });
      toast.success("Communication access updated");
    } catch (error) {
      toast.error(errMsg(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="grid gap-2 py-3 sm:grid-cols-[minmax(0,1fr)_auto_auto]">
      <div className="self-center text-sm font-medium">{employee.name}</div>
      {channels.map((channel) => (
        <div className="grid gap-1" key={channel}>
          <span className="text-xs text-muted-foreground">
            {channel === "email" ? "Email" : "WhatsApp"}
          </span>
          <Select
            value={employee[channel]}
            disabled={busy}
            onValueChange={(value) => void update(channel, value as AccessLevel)}
          >
            <SelectTrigger className="w-full" aria-label={`${employee.name} ${channel} access`}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(levelLabel).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      ))}
    </div>
  );
}

export function TargetControls({ kind, target }: { kind: TargetKind; target: string }) {
  const employees = useQuery({ queryKey: employeesKey, queryFn: employeeAccess });
  const rules = useQuery({
    queryKey: ["comm", "target-rules", kind, target],
    queryFn: async () => {
      const { data, error } = await workspaceRpc(supabase, "comm_target_preferences", {
        _kind: kind,
        _target: target,
      });
      if (error) throw error;
      return data;
    },
  });
  if (rules.error || employees.error) return <ErrorState error={rules.error ?? employees.error} />;
  if (rules.isPending || employees.isPending) return <Loading />;
  return (
    rules.data && (
      <TargetForm
        key={`${kind}:${target}:${JSON.stringify(rules.data)}`}
        kind={kind}
        target={target}
        initial={rules.data}
        employees={employees.data ?? []}
      />
    )
  );
}

function TargetForm({
  kind,
  target,
  initial,
  employees,
}: {
  kind: TargetKind;
  target: string;
  initial: TargetPreferences;
  employees: EmployeeAccess[];
}) {
  const qc = useQueryClient();
  const [rule, setRule] = useState(initial);
  const [saving, setSaving] = useState(false);
  function toggle(field: "allowed" | "assignees", id: string, checked: boolean) {
    setRule((current) => ({
      ...current,
      [field]: checked ? [...current[field], id] : current[field].filter((item) => item !== id),
    }));
  }
  async function save() {
    setSaving(true);
    const active = new Set(employees.map(({ employeeId }) => employeeId));
    try {
      const { error } = await workspaceRpc(supabase, "comm_edit_target", {
        _kind: kind,
        _target: target,
        _assignees: rule.assignees.filter((id) => active.has(id)),
        _allowed: rule.allowed.filter((id) => active.has(id)),
        _restricted: rule.restricted,
      });
      if (error) throw error;
      await qc.invalidateQueries({ queryKey: ["comm"] });
      toast.success("Assignment and restrictions saved");
    } catch (error) {
      toast.error(errMsg(error));
    } finally {
      setSaving(false);
    }
  }
  return (
    <div className="space-y-3 rounded-md border p-3 text-sm">
      <Label className="flex items-start gap-2">
        <Checkbox
          checked={rule.restricted}
          onCheckedChange={(checked) =>
            setRule((current) => ({ ...current, restricted: checked === true }))
          }
        />
        Limit access to selected employees
      </Label>
      <div className="max-h-64 space-y-2 overflow-y-auto">
        {employees.map(({ employeeId, name }) => (
          <div
            key={employeeId}
            className="grid gap-2 border-b py-2 sm:grid-cols-[minmax(0,1fr)_auto_auto]"
          >
            <span className="truncate">{name}</span>
            <Label className="flex gap-1.5">
              <Checkbox
                checked={rule.assignees.includes(employeeId)}
                aria-label={`Assign ${name}`}
                onCheckedChange={(checked) => toggle("assignees", employeeId, checked === true)}
              />
              Assign
            </Label>
            {rule.restricted && (
              <Label className="flex gap-1.5">
                <Checkbox
                  checked={rule.allowed.includes(employeeId)}
                  aria-label={`Allow ${name}`}
                  onCheckedChange={(checked) => toggle("allowed", employeeId, checked === true)}
                />
                Allow access
              </Label>
            )}
          </div>
        ))}
      </div>
      <Button size="sm" disabled={saving} onClick={() => void save()}>
        Save controls
      </Button>
    </div>
  );
}

function ReplyLibrary() {
  const qc = useQueryClient();
  const replies = useQuery(reusableRepliesOptions);
  const [id, setId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  function clear() {
    setId(null);
    setTitle("");
    setBody("");
  }
  async function save(remove = false) {
    setBusy(true);
    try {
      const { error } = await workspaceRpc(supabase, "comm_edit_reply", {
        _id: id,
        _title: title,
        _body: body,
        _delete: remove,
      });
      if (error) throw error;
      clear();
      await qc.invalidateQueries({ queryKey: reusableRepliesOptions.queryKey });
      toast.success(remove ? "Reusable reply removed" : "Reusable reply saved");
    } catch (error) {
      toast.error(errMsg(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>Reusable replies</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {replies.error && <ErrorState error={replies.error} />}
        {replies.data?.map((item) => (
          <Button
            key={item.id}
            size="sm"
            variant="outline"
            className="mr-2"
            onClick={() => {
              setId(item.id);
              setTitle(item.title);
              setBody(item.body);
            }}
          >
            {item.title}
          </Button>
        ))}
        <Input
          aria-label="Reusable reply title"
          placeholder="Reply title"
          maxLength={100}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <Textarea
          aria-label="Reusable reply text"
          placeholder="Reply text"
          maxLength={8000}
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
        <div className="flex gap-2">
          <Button
            size="sm"
            disabled={busy || !title.trim() || !body.trim()}
            onClick={() => void save()}
          >
            Save reply
          </Button>
          {id && (
            <>
              <Button size="sm" variant="outline" onClick={clear}>
                New reply
              </Button>
              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void save(true)}>
                Remove reply
              </Button>
            </>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

function ResponseActivity() {
  const stats = useQuery({
    queryKey: ["comm", "response-performance"],
    queryFn: async () => {
      const { data, error } = await workspaceRpc(supabase, "comm_response_performance", undefined);
      if (error) throw error;
      return data ?? [];
    },
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Response activity</CardTitle>
        <CardDescription>Company accounts over the past 14 days.</CardDescription>
      </CardHeader>
      <CardContent className="overflow-x-auto">
        {stats.error && <ErrorState error={stats.error} />}
        {stats.isPending && <Loading />}
        {stats.data?.length === 0 && (
          <p className="text-sm text-muted-foreground">No outgoing activity recorded.</p>
        )}
        {!!stats.data?.length && (
          <table className="w-full text-left text-sm">
            <thead>
              <tr>
                <th>Employee</th>
                <th>Accepted</th>
                <th>Failed</th>
                <th>Avg. first reply</th>
              </tr>
            </thead>
            <tbody>
              {stats.data.map((item) => (
                <tr className="border-t" key={item.employeeId}>
                  <td className="py-2">{item.name}</td>
                  <td>{item.sent}</td>
                  <td>{item.failed}</td>
                  <td>
                    {item.avgSeconds == null
                      ? "—"
                      : `${Math.max(1, Math.round(item.avgSeconds / 60))} min`}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </CardContent>
    </Card>
  );
}
