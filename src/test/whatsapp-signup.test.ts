// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorizeWhatsAppSignup,
  finishWhatsAppProviderSetup,
  metaWebhookHealth,
  publicSignupConfig,
  requestCoexistenceSync,
  signupConfigurationIssues,
} from "@/lib/comm/whatsapp-signup.server";
import { readWhatsAppSignupEvent, whatsappSignupInput } from "@/lib/comm/whatsapp-signup";

const webhook = "https://crm.example.test/api/public/whatsapp/webhook";
const fields = [
  "messages",
  "account_update",
  "smb_message_echoes",
  "smb_app_state_sync",
  "history",
];
const management = "whatsapp_business_management";
const messaging = "whatsapp_business_messaging";
const input = { code: "fixture-code", phone: "345", wabas: ["123"] };
const config = { appId: "8000", configId: "8001", version: "v26.0" };

beforeEach(() => {
  vi.stubEnv("META_WHATSAPP_WEBHOOK_URL", webhook);
  vi.stubEnv("META_WHATSAPP_APP_ID", config.appId);
  vi.stubEnv("META_WHATSAPP_SIGNUP_CONFIG_ID", config.configId);
  vi.stubEnv("META_WHATSAPP_API_VERSION", config.version);
  vi.stubEnv("META_WHATSAPP_APP_SECRET", "fixture-secret");
  vi.stubEnv("META_WHATSAPP_VERIFY_TOKEN", "fixture-verify");
  vi.stubEnv("COMM_MAILBOX_ENCRYPTION_KEY", "a".repeat(43));
  // Employee operations always target Meta even if the legacy adapter is configured elsewhere.
  vi.stubEnv("WHATSAPP_PROVIDER", "lovable");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function mockMeta(
  options: {
    app?: string;
    callback?: string;
    managementIds?: string[];
    messagingIds?: string[];
    permissions?: string[];
    phoneIds?: string[];
    expiry?: number;
    coexistence?: boolean;
    register?: boolean;
    acceptSubscription?: boolean;
    exposeSubscription?: boolean;
    failExchange?: boolean;
  } = {},
) {
  let registered = !options.register;
  let subscribed = options.exposeSubscription ?? false;
  const writes: { path: string; body: unknown }[] = [];
  const request = vi.fn(async (raw: URL | string, init: RequestInit) => {
    const url = new URL(raw);
    const path = url.pathname.replace(/^\/v26\.0\//, "");
    expect(url.origin).toBe("https://graph.facebook.com");
    const auth = new Headers(init.headers).get("authorization");
    if (path === "oauth/access_token") {
      expect(url.searchParams.get("code")).toBe(input.code);
      return options.failExchange
        ? Response.json({ error: { message: "sensitive fixture-code" } }, { status: 400 })
        : Response.json({ access_token: "account-token-fixture" });
    }
    if (path === "debug_token" || path === "8000/subscriptions") {
      expect(auth).toBe("Bearer 8000|fixture-secret");
      if (path.endsWith("subscriptions")) {
        return Response.json({
          data: [
            {
              object: "whatsapp_business_account",
              active: true,
              callback_url: options.callback ?? webhook,
              fields: fields.map((name) => ({ name })),
            },
          ],
        });
      }
      return Response.json({
        data: {
          is_valid: true,
          app_id: options.app ?? "8000",
          expires_at: options.expiry ?? 0,
          scopes: options.permissions ?? [management, messaging],
          granular_scopes: [
            { scope: management, target_ids: options.managementIds ?? ["123"] },
            { scope: messaging, target_ids: options.messagingIds ?? ["123"] },
          ],
        },
      });
    }
    expect(auth).toBe("Bearer account-token-fixture");
    expect(url.searchParams.get("appsecret_proof")).toMatch(/^[a-f0-9]{64}$/);
    if (init.method === "POST")
      writes.push({ path, body: init.body ? JSON.parse(String(init.body)) : null });
    if (path.endsWith("phone_numbers"))
      return Response.json({ data: (options.phoneIds ?? ["345"]).map((id) => ({ id })) });
    if (path === "345")
      return Response.json({
        id: "345",
        display_phone_number: "+880 1700 000034",
        verified_name: "SIMEX",
        status: registered ? "CONNECTED" : "PENDING",
        platform_type: registered ? "CLOUD_API" : "NOT_APPLICABLE",
        is_on_biz_app: options.coexistence ?? false,
      });
    if (path === "345/register") {
      registered = true;
      return Response.json({ success: true });
    }
    if (path === "345/smb_app_data") return Response.json({ request_id: "meta-sync-fixture" });
    if (path === "123/subscribed_apps") {
      if (init.method === "POST") {
        subscribed = options.acceptSubscription !== false;
        return Response.json({ success: true });
      }
      return Response.json({
        data: subscribed ? [{ whatsapp_business_api_data: { id: "8000" } }] : [],
      });
    }
    throw new Error("Unexpected Graph request");
  });
  vi.stubGlobal("fetch", request);
  return { request, writes };
}

describe("official Meta Embedded Signup", () => {
  it("returns only public settings and reports a missing or invalid deployment callback", () => {
    expect(publicSignupConfig()).toEqual(config);
    vi.stubEnv("META_WHATSAPP_WEBHOOK_URL", "https://crm.example.test/not-the-webhook");
    expect(publicSignupConfig()).toBeNull();
    expect(signupConfigurationIssues()).toContain("META_WHATSAPP_WEBHOOK_URL (invalid format)");
  });

  it("registers a verified standard phone before confirming the WABA subscription", async () => {
    const { writes } = mockMeta({ register: true });
    const verified = await authorizeWhatsAppSignup(input, config);
    expect(verified.address).toBe("8801700000034");
    await finishWhatsAppProviderSetup(verified, config);
    expect(writes).toEqual([
      {
        path: "345/register",
        body: { messaging_product: "whatsapp", pin: expect.stringMatching(/^\d{6}$/) },
      },
      { path: "123/subscribed_apps", body: null },
    ]);
  });

  it("reuses a confirmed app subscription without registering a Coexistence number", async () => {
    const { writes } = mockMeta({ coexistence: true, exposeSubscription: true });
    const verified = await authorizeWhatsAppSignup({ ...input, coexistence: true }, config);
    expect(verified.coexistence).toBe(true);
    await finishWhatsAppProviderSetup(verified, config);
    expect(writes).toEqual([]);
    await expect(requestCoexistenceSync(verified.account, "history")).resolves.toBe(
      "meta-sync-fixture",
    );
  });

  it.each([
    [{ app: "999" }, "permission"],
    [{ permissions: [management] }, "permission"],
    [{ messagingIds: ["999"] }, "authorized"],
    [{ phoneIds: ["999"] }, "selected office number"],
    [{ expiry: 1000000000 }, "expired"],
    [{ failExchange: true }, "Reopen Connect WhatsApp"],
  ])("rejects incomplete or unauthorized provider responses", async (options, message) => {
    const { writes } = mockMeta(options);
    await expect(authorizeWhatsAppSignup(input, config)).rejects.toThrow(message);
    expect(writes).toHaveLength(0);
  });

  it("does not trust Coexistence or an ambiguous phone claimed by the browser", async () => {
    mockMeta({ phoneIds: ["345", "346"] });
    await expect(authorizeWhatsAppSignup({ ...input, coexistence: true }, config)).rejects.toThrow(
      "Coexistence",
    );
    await expect(authorizeWhatsAppSignup({ code: input.code, wabas: [] }, config)).rejects.toThrow(
      "selected office number",
    );
  });

  it("rejects a mismatched webhook without making provider writes", async () => {
    const { writes } = mockMeta({
      callback: "https://elsewhere.example.test/api/public/whatsapp/webhook",
    });
    const verified = await authorizeWhatsAppSignup(input, config);
    await expect(metaWebhookHealth(config)).resolves.toEqual({ state: "callback", missing: [] });
    await expect(finishWhatsAppProviderSetup(verified, config)).rejects.toThrow(
      "webhook is not ready",
    );
    expect(writes).toHaveLength(0);
  });

  it("reports only numeric Graph error details and omits provider payloads", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json(
          {
            error: { code: 190, error_subcode: 463, message: "fixture-secret-must-not-be-shown" },
          },
          { status: 400 },
        ),
      ),
    );
    expect(await metaWebhookHealth(config)).toEqual({
      state: "unverified",
      missing: [],
      diagnostic: { kind: "http", status: 400, code: 190, subcode: 463 },
    });
  });

  it("does not let an unrelated app subscription invalidate the WhatsApp one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json({
          data: [
            { object: "page" },
            {
              object: "whatsapp_business_account",
              active: true,
              callback_url: "https://crm.example.test/api/public/whatsapp/webhook",
              fields: [
                "messages",
                "account_update",
                "smb_message_echoes",
                "smb_app_state_sync",
                "history",
              ],
            },
          ],
        }),
      ),
    );
    expect(await metaWebhookHealth(config)).toEqual({ state: "verified", missing: [] });
  });

  it("requires a subscription lookup after Meta accepts the write", async () => {
    mockMeta({ acceptSubscription: false });
    const verified = await authorizeWhatsAppSignup(input, config);
    await expect(finishWhatsAppProviderSetup(verified, config)).rejects.toThrow(
      "could not confirm",
    );
  });

  it("validates v5 session hints and ignores deceptive message origins", () => {
    const event = {
      type: "WA_EMBEDDED_SIGNUP",
      event: "FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING",
      data: { phone_number_id: "345", messaging_account_ids: ["123"], is_on_biz_app: true },
    };
    expect(readWhatsAppSignupEvent("https://www.facebook.com.evil.test", event)).toBeNull();
    expect(readWhatsAppSignupEvent("https://www.facebook.com", JSON.stringify(event))).toEqual({
      event: "finish",
      phone: "345",
      wabas: ["123"],
      coexistence: true,
    });
    expect(
      readWhatsAppSignupEvent("https://www.facebook.com", {
        ...event,
        data: { phone_number_id: "345/register" },
      }),
    ).toBeNull();
    expect(
      whatsappSignupInput.safeParse({ token: "manual-provider-token", phone: "345", waba: "123" })
        .success,
    ).toBe(false);
  });
});
