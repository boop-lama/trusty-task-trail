// Generated from the disposable PostgreSQL migration fixture.
// Regenerate with bun run test:db --write-mailbox-types.
import type { Json } from "./types";

export type MailboxDatabaseRPCs = {
  comm_inbox_page_sorted: [
    {
      _folder: string | null;
      _queue: string | null;
      _channel: string | null;
      _account: string | null;
      _search: string | null;
      _sort: string | null;
      _cursor?: Json | null;
    },
    Json,
  ];
  comm_inbox_unread_counts: [
    undefined,
    {
      account_id: string;
      unread_count: number;
    }[],
  ];
  comm_mailbox_employee_access: [
    {
      _account: string | null;
    },
    {
      employee_id: string;
      name: string;
      access_level: string;
    }[],
  ];
  comm_set_default_email_sender: [
    {
      _account: string | null;
    },
    null,
  ];
  comm_set_mailbox_employee_access: [
    {
      _account: string | null;
      _employee: string | null;
      _level: string | null;
    },
    null,
  ];
};
