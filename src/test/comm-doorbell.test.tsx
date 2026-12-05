import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invalidate: vi.fn(),
  reset: vi.fn(),
  off: vi.fn(),
  subscribe: vi.fn(),
  on: vi.fn(),
}));

vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original()),
  useQueryClient: () => ({ invalidateQueries: mocks.invalidate, resetQueries: mocks.reset }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    realtime: { setAuth: vi.fn() },
    channel: () => {
      const channel = { on: mocks.on, subscribe: mocks.subscribe };
      mocks.on.mockReturnValue(channel);
      mocks.subscribe.mockReturnValue(channel);
      return channel;
    },
    removeChannel: mocks.off,
  },
}));

import { useCommDoorbell } from "@/lib/comm/data";

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("catches up without Realtime and refreshes permission-scoped drafts and notifications", () => {
  const hook = renderHook(() => useCommDoorbell("org"));
  vi.advanceTimersByTime(60_300);
  expect(mocks.invalidate).toHaveBeenCalledTimes(2);
  expect(mocks.invalidate).toHaveBeenCalledWith({ queryKey: ["notifications"] });
  const filter = mocks.invalidate.mock.calls.find(([arg]) => arg.queryKey[0] === "comm")?.[0];
  expect(filter.predicate({ queryKey: ["comm", "conversations"] })).toBe(true);
  expect(filter.predicate({ queryKey: ["comm", "draft"] })).toBe(true);
  expect(filter.predicate({ queryKey: ["comm", "prefs"] })).toBe(false);
  hook.unmount();
  vi.advanceTimersByTime(120_000);
  expect(mocks.invalidate).toHaveBeenCalledTimes(2);
});

it("refreshes immediately after a private Realtime subscription joins", () => {
  const hook = renderHook(() => useCommDoorbell("org"));
  mocks.subscribe.mock.calls[0]?.[0]("SUBSCRIBED");
  vi.advanceTimersByTime(300);
  expect(mocks.invalidate).toHaveBeenCalledTimes(2);
  hook.unmount();
});

it("clears cached communication results when mailbox access changes", () => {
  const hook = renderHook(() => useCommDoorbell("org"));
  const handler = mocks.on.mock.calls.find(
    ([, filter]) => filter.event === "mailbox_access_changed",
  )?.[2];
  expect(handler).toBeTypeOf("function");
  handler();
  expect(mocks.reset).toHaveBeenCalledWith({ queryKey: ["comm"] });
  expect(mocks.reset).toHaveBeenCalledWith({ queryKey: ["notifications"] });
  hook.unmount();
});
