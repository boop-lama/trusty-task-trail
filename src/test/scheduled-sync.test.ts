// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  recovery: vi.fn(),
  syncMailbox: vi.fn(),
  accounts: [{ id: "company" }],
}));

vi.mock("@/integrations/supabase/client.server", () => ({
  supabaseAdmin: {
    rpc: mocks.rpc,
    from() {
      const query = {
        select: () => query,
        eq: () => query,
        filter: () => query,
        is: () => query,
        or: () => query,
        order: () => query,
        limit: () => query,
        abortSignal: async () => ({ data: mocks.accounts, error: null }),
      };
      return query;
    },
  },
}));
vi.mock("@/lib/comm/email.server", () => ({ syncMailbox: mocks.syncMailbox }));
vi.mock("@/lib/comm/processing.server", () => ({ runRecovery: mocks.recovery }));

import { runScheduledSync } from "@/lib/comm/workspace-sync.server";

const secret = "fixture-only-long-secret-0123456789";
const request = (authorization?: string) =>
  new Request(
    "http://127.0.0.1/api/internal/communications/sync",
    authorization ? { headers: { authorization } } : undefined,
  );

beforeEach(() => {
  vi.resetAllMocks();
  mocks.accounts = [{ id: "company" }];
  vi.stubEnv("CRON_SECRET", secret);
  mocks.recovery.mockResolvedValue({ events: 0, media: 0, failures: 0 });
  mocks.syncMailbox.mockResolvedValue({ imported: 1, partial: false, skipped: false });
});

afterEach(() => vi.unstubAllEnvs());

it("rejects an unauthorized request before any database work", async () => {
  const response = await runScheduledSync(request());
  expect(response.status).toBe(401);
  expect(mocks.rpc).not.toHaveBeenCalled();
});

it("skips a concurrent invocation without running providers or writing a heartbeat", async () => {
  mocks.rpc.mockResolvedValueOnce({ data: null, error: null });
  const response = await runScheduledSync(request(`Bearer ${secret}`));
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({ heartbeatRecorded: false, skipped: "busy" });
  expect(mocks.rpc).toHaveBeenCalledOnce();
  expect(mocks.recovery).not.toHaveBeenCalled();
  expect(mocks.syncMailbox).not.toHaveBeenCalled();
});

it("completes the claim with a durable heartbeat", async () => {
  mocks.rpc.mockResolvedValueOnce({ data: "lease", error: null });
  mocks.rpc.mockResolvedValueOnce({ data: true, error: null });
  const response = await runScheduledSync(request(`Bearer ${secret}`));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ imported: 1, heartbeatRecorded: true });
  expect(mocks.rpc).toHaveBeenLastCalledWith("comm_finish_scheduled_sync", {
    _token: "lease",
    _failures: 0,
  });
});

it("records mailbox failures and releases the lease", async () => {
  mocks.rpc.mockResolvedValueOnce({ data: "lease", error: null });
  mocks.rpc.mockResolvedValueOnce({ data: true, error: null });
  mocks.syncMailbox.mockRejectedValueOnce(new Error("fixture IMAP failure"));
  const response = await runScheduledSync(request(`Bearer ${secret}`));
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ failures: 1, heartbeatRecorded: true });
  expect(mocks.rpc).toHaveBeenLastCalledWith("comm_finish_scheduled_sync", {
    _token: "lease",
    _failures: 1,
  });
});

it("reports unavailable migration RPCs without calling providers", async () => {
  mocks.rpc.mockResolvedValueOnce({ data: null, error: { code: "PGRST202" } });
  const response = await runScheduledSync(request(`Bearer ${secret}`));
  expect(response.status).toBe(503);
  expect(mocks.syncMailbox).not.toHaveBeenCalled();
});

it("starts other mailboxes without waiting for the first mailbox and isolates a failure", async () => {
  mocks.accounts = [{ id: "slow" }, { id: "finance" }, { id: "support" }];
  mocks.rpc.mockResolvedValueOnce({ data: "lease", error: null });
  mocks.rpc.mockResolvedValueOnce({ data: true, error: null });
  let failSlow: (error: Error) => void = () => {};
  mocks.syncMailbox.mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        failSlow = reject;
      }),
  );
  const response = runScheduledSync(request(`Bearer ${secret}`));
  await vi.waitFor(() => expect(mocks.syncMailbox).toHaveBeenCalledTimes(3));
  expect(mocks.syncMailbox).toHaveBeenCalledWith("finance", expect.any(Number));
  failSlow(new Error("Fixture IMAP deadline exceeded"));
  expect(await (await response).json()).toMatchObject({
    imported: 2,
    failures: 1,
    heartbeatRecorded: true,
  });
});
