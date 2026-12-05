import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { verifyMailboxTypes } from "./communications-mailbox-types.mjs";

const db = new PGlite();
const fixture = (file) => new URL(file, import.meta.url);
const migration = (file) => new URL(`../../supabase/migrations/${file}`, import.meta.url);
const files = [
  fixture("communications-workspace-foundation.sql"),
  migration("20261201071851_2129de70-9aab-4486-a80f-16eedd5a9252.sql"),
  migration("20261201081445_c688098f-213f-4ffc-895c-4883617e58da.sql"),
  migration("20261203052610_communications_workspace.sql"),
  migration("20261203061700_communications_stabilization.sql"),
  migration("20261203102734_company_mailbox_conversion.sql"),
  migration("20261203105350_company_conversation_permissions.sql"),
  fixture("communications-workspace-roles.sql"),
  fixture("communications-stabilization.sql"),
  fixture("company-mailbox-conversion.sql"),
  fixture("company-conversation-permissions.sql"),
  migration("20261205112106_communications_scheduler_lease.sql"),
  fixture("communications-scheduler-lease.sql"),
  migration("20261205120143_communications_company_mailboxes.sql"),
  fixture("communications-company-mailboxes.sql"),
];

try {
  for (const file of files) {
    await db.exec(await readFile(file, "utf8"));
    console.log(`Verified ${file.pathname.split("/").at(-1)}`);
  }
  await verifyMailboxTypes(db, process.argv.includes("--write-mailbox-types"));
} finally {
  await db.close();
}
