import { readFile, writeFile } from "node:fs/promises";

const output = new URL("../../src/integrations/supabase/mailbox-rpc.generated.ts", import.meta.url);
const names = [
  "comm_inbox_page_sorted",
  "comm_inbox_unread_counts",
  "comm_mailbox_employee_access",
  "comm_set_default_email_sender",
  "comm_set_mailbox_employee_access",
];

export async function verifyMailboxTypes(db, regenerate) {
  const { rows } = await db.query(
    `
    SELECT p.proname AS name, format_type(p.prorettype,NULL) AS return_type,
      a.name AS arg_name, format_type(a.type,NULL) AS arg_type,
      COALESCE(p.proargmodes[a.position], 'i') AS mode,
      a.position > p.pronargs - p.pronargdefaults AS optional
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    LEFT JOIN LATERAL unnest(COALESCE(p.proallargtypes,p.proargtypes::oid[]),p.proargnames)
      WITH ORDINALITY AS a(type,name,position) ON true
    WHERE n.nspname='public' AND p.proname=ANY($1::text[])
    ORDER BY p.proname,a.position`,
    [names],
  );
  const types = new Map([
    ["uuid", "string"],
    ["text", "string"],
    ["bigint", "number"],
    ["jsonb", "Json"],
    ["void", "null"],
  ]);
  const ts = (type) => {
    if (!types.has(type)) throw new Error(`Unhandled PostgreSQL type: ${type}`);
    return types.get(type);
  };
  const lines = [
    "// Generated from the disposable PostgreSQL migration fixture.",
    "// Regenerate with bun run test:db --write-mailbox-types.",
    'import type { Json } from "./types";',
    "",
    "export type MailboxDatabaseRPCs = {",
  ];
  for (const name of names) {
    const fn = rows.filter((row) => row.name === name);
    if (!fn.length) throw new Error(`Missing database function: ${name}`);
    const args = fn.filter((row) => row.arg_name && row.mode === "i");
    const returns = fn.filter((row) => row.mode === "t");
    lines.push(`  ${name}: [`);
    if (!args.length) lines.push("    undefined,");
    else {
      lines.push("    {");
      for (const arg of args)
        lines.push(`      ${arg.arg_name}${arg.optional ? "?" : ""}: ${ts(arg.arg_type)} | null;`);
      lines.push("    },");
    }
    if (!returns.length) lines.push(`    ${ts(fn[0].return_type)},`);
    else {
      lines.push("    {");
      for (const column of returns) lines.push(`      ${column.arg_name}: ${ts(column.arg_type)};`);
      lines.push("    }[],");
    }
    lines.push("  ];");
  }
  lines.push("};", "");
  const contents = lines.join("\n");
  if (regenerate) await writeFile(output, contents);
  else if ((await readFile(output, "utf8")) !== contents)
    throw new Error("Mailbox RPC definitions changed. Regenerate the fixture types.");
}
