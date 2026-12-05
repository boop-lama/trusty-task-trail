import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { CommunicationSettings } from "@/components/comm/settings";

const { connect, review, me } = vi.hoisted(() => ({
  connect: vi.fn(),
  review: {
    accounts: [
      {
        id: "e0000000-0000-4000-8000-000000000001",
        address: "projects@example.invalid",
        status: "disconnected",
        private: true,
        formerEmployee: "Previous owner",
      },
    ],
    forwardOnly: false,
  },
  me: { id: "developer", isOwner: true },
}));

vi.mock("@tanstack/react-start", () => ({ useServerFn: (fn: unknown) => fn }));
vi.mock("@/hooks/use-me", () => ({ useMe: () => me }));
vi.mock("@/lib/communications.functions", () => ({
  communicationsReadiness: async () => ({
    health: { accounts: { officeWhatsApp: 0 }, scheduler: null },
    missing: [],
    signupIssues: [],
  }),
  connectMailbox: connect,
  connectWhatsApp: vi.fn(),
  refreshCommunications: vi.fn(),
  requestWhatsAppHistory: vi.fn(),
  updateMailboxSignature: vi.fn(),
  whatsappSignupConfig: async () => ({ ready: false }),
}));
vi.mock("@/lib/comm/data", () => ({
  workspaceAccessOptions: { queryKey: ["access"], queryFn: async () => ({ email: "full" }) },
  commAccountsOptions: { queryKey: ["accounts"], queryFn: async () => [] },
}));
vi.mock("@/lib/comm/managed", () => ({
  workspaceRpc: async () => ({ data: [], error: null }),
}));
vi.mock("@/components/comm/settings-extra", () => ({
  NotificationPrefsCard: () => null,
  TemplatesCard: () => null,
}));
vi.mock("@/components/comm/workspace-management", () => ({ WorkspaceManagement: () => null }));
vi.mock("@/components/comm/readiness", () => ({ CommunicationsReadiness: () => null }));

function renderSettings() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <CommunicationSettings />
    </QueryClientProvider>,
  );
}

async function attemptConnection() {
  fireEvent.mouseDown(await screen.findByRole("tab", { name: "Email accounts" }), { button: 0 });
  fireEvent.click(await screen.findByRole("button", { name: "Add mailbox" }));
  const form = within(await screen.findByTestId("mailbox-form"));
  fireEvent.change(form.getByLabelText("Work email"), {
    target: { value: "projects@example.invalid" },
  });
  fireEvent.change(form.getByLabelText("Mailbox password"), {
    target: { value: "fixture-only" },
  });
  fireEvent.click(form.getByRole("button", { name: "Connect mailbox" }));
  return within(await screen.findByRole("alertdialog", { name: "Convert to Company Mailbox?" }));
}

beforeEach(() => {
  me.isOwner = true;
  connect.mockReset();
  connect.mockResolvedValueOnce({ ok: false, review });
});

it("shows the legacy registration and records no conversion if the Developer cancels", async () => {
  renderSettings();
  const dialog = await attemptConnection();
  expect(dialog.getByText("projects@example.invalid")).toBeInTheDocument();
  expect(dialog.getByText(/disconnected · Previous owner/)).toBeInTheDocument();
  fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(connect).toHaveBeenCalledTimes(1);
  expect(connect.mock.calls[0]?.[0].data).not.toHaveProperty("confirmedMailboxIds");
});

it("submits the reviewed registration only after the Developer confirms", async () => {
  connect.mockResolvedValueOnce({ ok: true, id: review.accounts[0]?.id });
  renderSettings();
  const dialog = await attemptConnection();
  fireEvent.click(dialog.getByRole("button", { name: "Convert to Company Mailbox" }));
  expect(connect).toHaveBeenCalledTimes(2);
  expect(connect.mock.calls[1]?.[0].data.confirmedMailboxIds).toEqual([review.accounts[0]?.id]);
});

it("does not offer company mailbox settings to non-Developers", async () => {
  me.isOwner = false;
  renderSettings();
  await screen.findByText("My office WhatsApp");
  expect(screen.queryByRole("tab", { name: "Email accounts" })).not.toBeInTheDocument();
});
