import { createFileRoute } from "@tanstack/react-router";
import { Inbox, INBOX_QUEUES, type InboxSearch } from "@/components/comm/inbox";

const meta = (title: string, description: string) => [
  { title },
  { name: "description", content: description },
  { property: "og:title", content: title },
  { property: "og:description", content: description },
  { property: "og:type", content: "website" },
  { name: "twitter:card", content: "summary" },
];

export const Route = createFileRoute("/_authenticated/_app/communications/")({
  validateSearch: (s: Record<string, unknown>): InboxSearch => {
    const out: InboxSearch = {};
    if (typeof s["c"] === "string" && /^[0-9a-f-]{36}$/i.test(s["c"])) out.c = s["c"];
    if (s["channel"] === "whatsapp" || s["channel"] === "email") out.channel = s["channel"];
    if (typeof s["q"] === "string" && s["q"]) out.q = s["q"].slice(0, 100);
    if (s["unread"] === true || s["unread"] === "true") out.unread = true;
    if (s["box"] === "sent" || s["box"] === "drafts" || s["box"] === "archived") out.box = s["box"];
    if (typeof s["account"] === "string" && /^[0-9a-f-]{36}$/i.test(s["account"]))
      out.account = s["account"];
    const queue = INBOX_QUEUES.find((value) => value === s["queue"]);
    if (queue) out.queue = queue;
    if (s["sort"] === "priority" || s["sort"] === "newest" || s["sort"] === "oldest")
      out.sort = s["sort"];
    if (s["mine"] === true || s["mine"] === "true") out.mine = true;
    return out;
  },
  head: () => ({
    meta: meta(
      "Communications · SIMEX CRM",
      "WhatsApp and email conversations with clients, linked to SIMEX CRM leads.",
    ),
  }),
  component: CommunicationsPage,
});

function CommunicationsPage() {
  const search = Route.useSearch();
  return <Inbox search={search} />;
}
