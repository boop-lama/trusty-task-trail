import type { MailboxDatabaseRPCs } from "@/integrations/supabase/mailbox-rpc.generated";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/integrations/supabase/types";

export type ClaimedWebhook = {
  id: string;
  delivery_id: string;
  event: string;
  payload: Json;
  attempts: number;
  organization_id: string | null;
  claim_token: string;
};
export type InboxCursor = { priority: number; sort: string; id: string };
export type InboxPage = {
  rows: {
    conversation: Database["public"]["Tables"]["comm_conversations"]["Row"];
    assigned: boolean;
    unread: boolean;
    archived: boolean;
    companyName?: string | null;
    accountName?: string | null;
    draft: boolean;
  }[];
  next: InboxCursor | null;
};
export type WorkspaceHealth = {
  scheduler: { finishedAt: string; failures: number } | null;
  flags: { legacy: number; due: number; terminal: number; oldest: string | null };
  accounts: { officeWhatsApp: number; companyEmail: number };
};
export type HistoryCandidate = {
  conversation_id: string;
  lead_id: string | null;
  channel: CommChannel;
  last_message_at: string | null;
  contact_suffix: string | null;
};

export type AccessLevel = "none" | "view" | "full";
export type CommChannel = "email" | "whatsapp";
export type TargetKind = "lead" | "conversation";
export type ChannelAccess = Record<CommChannel, AccessLevel>;
export type WorkspaceAccess = ChannelAccess & {
  mailboxes?: Record<string, AccessLevel>;
  defaultMailboxId?: string | null;
};
export type EmployeeAccess = ChannelAccess & { employeeId: string; name: string };
export type TargetPreferences = { assignees: string[]; allowed: string[]; restricted: boolean };
export type EmailScope = "company" | "private" | "archived";
export type ConversationMetadata = {
  assigned: boolean;
  hasAssignment: boolean;
  followUp: string | null;
  canReply: boolean;
  needsReply: boolean;
  inbox: boolean;
  account: ConversationAccount;
  companyName?: string | null;
  emailScope?: EmailScope | null;
  canCreateFollowUp?: boolean;
};
export type InboxMetadata = Record<string, ConversationMetadata>;
export type LeadContact = { channel: CommChannel; address: string };
export type ConversationAccount = {
  name: string;
  address: string;
  employee: string | null;
  status: string;
};
export type MailboxRegistration = {
  id: string;
  address: string;
  status: string;
  private: boolean;
  formerEmployee: string | null;
};
export type MailboxReview = { accounts: MailboxRegistration[]; forwardOnly: boolean };
export type EmployeeWhatsAppStatus = { employeeId: string; name: string; status: string };
export type ReusableReply = { id: string; title: string; body: string };
export type ResponsePerformance = {
  employeeId: string;
  name: string;
  sent: number;
  failed: number;
  avgSeconds: number | null;
};

// These RPCs are defined in the reviewed workspace SQL. Regenerate Supabase types after migration.
type WorkspaceRPCs = Omit<MailboxDatabaseRPCs, "comm_inbox_page_sorted"> & {
  comm_workspace_access: [undefined, WorkspaceAccess];
  comm_employee_access: [undefined, EmployeeAccess[]];
  comm_set_employee_access: [
    { _employee: string; _channel: CommChannel; _level: AccessLevel },
    null,
  ];
  comm_target_preferences: [{ _kind: TargetKind; _target: string }, TargetPreferences];
  comm_edit_target: [
    {
      _kind: TargetKind;
      _target: string;
      _assignees: string[];
      _allowed: string[];
      _restricted: boolean;
    },
    null,
  ];
  comm_inbox_metadata: [{ _ids: string[] }, InboxMetadata];
  comm_inbox_page_sorted: [MailboxDatabaseRPCs["comm_inbox_page_sorted"][0], InboxPage];
  comm_lead_contacts: [{ _lead: string }, LeadContact[]];
  comm_save_lead_contacts: [{ _lead: string; _entries: LeadContact[] }, null];
  comm_employee_whatsapp_status: [undefined, EmployeeWhatsAppStatus[]];
  comm_replies: [undefined, ReusableReply[]];
  comm_edit_reply: [{ _id: string | null; _title: string; _body: string; _delete: boolean }, null];
  comm_response_performance: [undefined, ResponsePerformance[]];
  comm_record_account_status: [
    {
      _account: string;
      _delivery: string;
      _idx: number;
      _pid: string;
      _status: string;
      _ts: string | null;
      _errors: Json;
      _recipient: string | null;
    },
    null,
  ];
  comm_inbox_page: [
    {
      _folder: string;
      _queue: string;
      _channel: string | null;
      _account: string | null;
      _search: string;
      _cursor: InboxCursor | null;
    },
    InboxPage,
  ];
  comm_claim_webhooks: [
    { _limit: number; _ids: string[] | null; _exclude: string[] },
    ClaimedWebhook[],
  ];
  comm_finish_webhook: [
    {
      _id: string;
      _claim: string;
      _organization: string | null;
      _error: string | null;
      _retry_at: string | null;
    },
    boolean,
  ];
  comm_begin_scheduled_sync: [undefined, string];
  comm_finish_scheduled_sync: [{ _token: string; _failures: number }, boolean];
  comm_workspace_health: [undefined, WorkspaceHealth];
  comm_review_history: [undefined, HistoryCandidate[]];
  comm_link_reviewed_history: [{ _conversation: string; _lead: string }, null];
  save_org_configuration: [
    { _name: string; _settings: Json; _allow_admin_developer: boolean | null },
    null,
  ];
  comm_review_company_mailbox: [{ _address: string }, MailboxReview];
  comm_connect_company_mailbox: [
    {
      _actor: string;
      _display_name: string;
      _address: string;
      _settings: Json;
      _ciphertext: string;
      _confirmed?: string[];
      _cursor?: Json;
    },
    string,
  ];
  comm_switch_account: [
    {
      _actor: string;
      _channel: CommChannel;
      _display_name: string;
      _address: string;
      _settings: Json;
      _ciphertext?: string;
    },
    string,
  ];
};

export function workspaceRpc<Name extends keyof WorkspaceRPCs>(
  client: SupabaseClient<Database>,
  name: Name,
  args: WorkspaceRPCs[Name][0],
) {
  type Response = {
    data: WorkspaceRPCs[Name][1] | null;
    error: { code?: string; message: string } | null;
  };
  const rpc = client.rpc as unknown as (
    this: SupabaseClient<Database>,
    name: Name,
    args: WorkspaceRPCs[Name][0],
  ) => PromiseLike<Response>;
  return rpc.call(client, name, args);
}

export const missingWorkspace = (error: { code?: string } | null) =>
  error?.code === "PGRST202" || error?.code === "42883";
