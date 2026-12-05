// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectMailbox } from "@/lib/communications.functions";
import { decryptMailboxSecret } from "@/lib/comm/crypto.server";
import { mailboxBinding } from "@/lib/comm/mailbox-config.server";

const fixture = vi.hoisted(() => ({
  smtpVerify: vi.fn(),
  openMailbox: vi.fn(),
  cutoff: vi.fn(),
  sync: vi.fn(),
  adminRpc: vi.fn(),
  reviewed: true,
  organization: "a0000000-0000-4000-8000-000000000001",
  actor: "a0000000-0000-4000-8000-000000000002",
  account: "a0000000-0000-4000-8000-000000000003",
}));

vi.mock("@tanstack/react-start", () => ({
  createServerFn: () => {
    const chain = {
      middleware: () => chain,
      validator: () => chain,
      handler: (handler: unknown) => handler,
    };
    return chain;
  },
}));
vi.mock("@/integrations/supabase/auth-middleware", () => ({
  requireSupabaseAuth: {},
}));
vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: { rpc: fixture.adminRpc },
}));
vi.mock("@/lib/comm/smtp.server", () => ({ smtpVerify: fixture.smtpVerify }));
vi.mock("@/lib/comm/email.server", () => ({
  openMailbox: fixture.openMailbox,
  mailboxCutoff: fixture.cutoff,
  syncMailbox: fixture.sync,
}));

const data = {
  address: "projects@example.invalid",
  senderName: "",
  testOnly: false,
  displayName: "Company",
  username: "projects@example.invalid",
  password: "fixture-only-secret",
  imapHost: "imap.gmail.com",
  imapPort: 993,
  smtpHost: "smtp.gmail.com",
  smtpPort: 465,
  signature: "",
};
const settings = {
  imap_host: data.imapHost,
  imap_port: data.imapPort,
  smtp_host: data.smtpHost,
  smtp_port: data.smtpPort,
  username: data.username,
  signature: data.signature,
  sender_name: data.senderName,
};
const cursor = { INBOX: { v: 10, last: 12 } };

function connect(confirmedMailboxIds?: string[]) {
  const handler = connectMailbox as unknown as (input: object) => Promise<unknown>;
  return handler({
    data: { ...data, confirmedMailboxIds },
    context: {
      userId: fixture.actor,
      supabase: {
        from(table: string) {
          const query = {
            select: () => query,
            eq: () => query,
            maybeSingle: async () => ({
              data:
                table === "profiles"
                  ? { organization_id: fixture.organization, status: "active" }
                  : { role: "developer" },
            }),
          };
          return query;
        },
        rpc: async (name: string) =>
          name === "comm_workspace_access"
            ? { data: { email: "full" }, error: null }
            : {
                data: {
                  accounts: fixture.reviewed ? [{ id: fixture.account, private: true }] : [],
                  forwardOnly: false,
                },
                error: null,
              },
      },
    },
  });
}

beforeEach(() => {
  vi.stubEnv("COMM_MAILBOX_ENCRYPTION_KEY", Buffer.alloc(32, 42).toString("base64url"));
  fixture.reviewed = true;
  fixture.smtpVerify.mockReset().mockResolvedValue(undefined);
  fixture.openMailbox.mockReset().mockResolvedValue({ logout: async () => {} });
  fixture.cutoff.mockReset().mockResolvedValue(cursor);
  fixture.adminRpc.mockReset().mockResolvedValue({ data: fixture.account, error: null });
  fixture.sync.mockReset().mockResolvedValue({ imported: 0 });
});

afterEach(() => vi.unstubAllEnvs());

it("resolves a conflict without sending credentials to providers or changing registrations", async () => {
  await expect(connect()).resolves.toMatchObject({
    ok: false,
    review: { accounts: [{ private: true }] },
  });
  expect(fixture.smtpVerify).not.toHaveBeenCalled();
  expect(fixture.openMailbox).not.toHaveBeenCalled();
  expect(fixture.adminRpc).not.toHaveBeenCalled();
});

it("leaves the existing account and secrets untouched when provider verification fails", async () => {
  fixture.smtpVerify.mockRejectedValueOnce(new Error("Provider rejected the test password"));
  await expect(connect([fixture.account])).resolves.toEqual({
    ok: false,
    error: "Provider rejected the test password",
  });
  expect(fixture.adminRpc).not.toHaveBeenCalled();
  expect(fixture.sync).not.toHaveBeenCalled();
});

it("uses a verified cutoff and fresh company-bound encrypted credential on confirmed conversion", async () => {
  await expect(connect([fixture.account])).resolves.toMatchObject({
    ok: true,
    id: fixture.account,
  });
  expect(fixture.openMailbox).toHaveBeenCalledWith(settings, data.password);
  expect(fixture.smtpVerify).toHaveBeenCalledOnce();
  const [rpc, args] = fixture.adminRpc.mock.calls[0]!;
  expect(rpc).toEqual("comm_connect_company_mailbox");
  expect(args).toMatchObject({
    _confirmed: [fixture.account],
    _cursor: cursor,
    _settings: settings,
  });
  expect(args._ciphertext).toMatch(/^v3:/);
  const company = mailboxBinding(fixture.organization, null, data.address, settings);
  const employee = mailboxBinding(fixture.organization, fixture.actor, data.address, settings);
  await expect(decryptMailboxSecret(args._ciphertext, company)).resolves.toBe(data.password);
  await expect(decryptMailboxSecret(args._ciphertext, employee)).rejects.toThrow();
  expect(fixture.sync).toHaveBeenCalledWith(fixture.account, expect.any(Number));
});

it("connects a new company address using its normal initial sync", async () => {
  fixture.reviewed = false;
  await expect(connect()).resolves.toMatchObject({ ok: true });
  expect(fixture.cutoff).not.toHaveBeenCalled();
  expect(fixture.adminRpc.mock.calls[0]?.[1]).not.toHaveProperty("_confirmed");
  expect(fixture.adminRpc.mock.calls[0]?.[1]).not.toHaveProperty("_cursor");
});
