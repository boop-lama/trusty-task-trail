import { createHmac } from "node:crypto";
import { z } from "zod";
import { waRequest } from "./whatsapp.server";
import { type EmployeeMeta } from "./meta-whatsapp.server";
import { type WhatsAppSignupConfig, type WhatsAppSignupInput } from "./whatsapp-signup";

const id = z.string().regex(/^\d{1,32}$/);
const numberFields = "id,display_phone_number,verified_name,platform_type,status,is_on_biz_app";
const messagesPermission = "whatsapp_business_messaging";
const managementPermission = "whatsapp_business_management";

const settings = {
  META_WHATSAPP_APP_ID: /^\d{1,32}$/,
  META_WHATSAPP_SIGNUP_CONFIG_ID: /^\d{1,32}$/,
  META_WHATSAPP_API_VERSION: /^v\d+\.0$/,
  META_WHATSAPP_APP_SECRET: /^\S+$/,
  META_WHATSAPP_VERIFY_TOKEN: /^\S+$/,
  COMM_MAILBOX_ENCRYPTION_KEY: /^[\w-]{43}$/,
  META_WHATSAPP_WEBHOOK_URL: /^https:\/\/[^\s]+$/,
};

const env = (name: keyof typeof settings) => process.env[name]?.trim() ?? "";

function validWebhookUrl(value: string) {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname === "/api/public/whatsapp/webhook"
    );
  } catch {
    return false;
  }
}

export function signupConfigurationIssues() {
  return Object.entries(settings).flatMap(([key, pattern]) => {
    const value = env(key as keyof typeof settings);
    if (!value) return [key];
    if (!pattern.test(value) || (key === "META_WHATSAPP_WEBHOOK_URL" && !validWebhookUrl(value)))
      return [`${key} (invalid format)`];
    return [];
  });
}

export function publicSignupConfig(): WhatsAppSignupConfig | null {
  if (signupConfigurationIssues().length) return null;
  return {
    appId: env("META_WHATSAPP_APP_ID"),
    configId: env("META_WHATSAPP_SIGNUP_CONFIG_ID"),
    version: env("META_WHATSAPP_API_VERSION"),
  };
}

function appToken(app: WhatsAppSignupConfig) {
  return `${app.appId}|${env("META_WHATSAPP_APP_SECRET")}`;
}

type GraphDiagnostic =
  | { kind: "http"; status: number; code?: number; subcode?: number }
  | { kind: "timeout" | "network" | "response" };

const graphErrorBody = z.object({
  error: z.object({
    code: z.number().int().optional(),
    error_subcode: z.number().int().optional(),
  }),
});

async function graph(
  app: WhatsAppSignupConfig,
  path: string,
  params: Record<string, string>,
  token?: string,
  diagnose?: (issue: GraphDiagnostic) => void,
) {
  const url = new URL(`https://graph.facebook.com/${app.version}/${path}`);
  url.search = new URLSearchParams(params).toString();
  try {
    const result = await fetch(url, {
      cache: "no-store",
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
    const body: unknown = await result.json().catch(() => null);
    if (result.ok) return body;
    const failure = graphErrorBody.safeParse(body);
    diagnose?.({
      kind: "http",
      status: result.status,
      ...(failure.data?.error.code !== undefined && { code: failure.data.error.code }),
      ...(failure.data?.error.error_subcode !== undefined && {
        subcode: failure.data.error.error_subcode,
      }),
    });
  } catch (error) {
    // Transport errors can contain the exchange URL and must never be forwarded.
    diagnose?.({
      kind: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "network",
    });
  }
  return null;
}

const appSubscriptions = z.object({
  data: z.array(z.unknown()),
});

const appSubscription = z.object({
  object: z.string(),
  active: z.boolean().optional(),
  callback_url: z.string(),
  fields: z.array(z.union([z.string(), z.object({ name: z.string() })])),
});

export async function metaWebhookHealth(app: WhatsAppSignupConfig) {
  let diagnostic: GraphDiagnostic | undefined;
  const result = appSubscriptions.safeParse(
    await graph(app, `${app.appId}/subscriptions`, {}, appToken(app), (issue) => {
      diagnostic = issue;
    }),
  );
  if (!result.success)
    return {
      state: "unverified" as const,
      missing: [],
      diagnostic: diagnostic ?? { kind: "response" as const },
    };
  const subscription = result.data.data
    .map((row) => appSubscription.safeParse(row))
    .find(
      (row) =>
        row.success &&
        row.data.object === "whatsapp_business_account" &&
        row.data.active === true &&
        row.data.callback_url === env("META_WHATSAPP_WEBHOOK_URL"),
    )?.data;
  if (!subscription) return { state: "callback" as const, missing: [] };
  const available = new Set(
    subscription.fields.map((field) => (typeof field === "string" ? field : field.name)),
  );
  const missing = [
    "messages",
    "account_update",
    "smb_message_echoes",
    "smb_app_state_sync",
    "history",
  ].filter((field) => !available.has(field));
  return { state: "verified" as const, missing };
}

const debugData = z.object({
  data: z.object({
    app_id: id,
    is_valid: z.literal(true),
    expires_at: z.number().int().nonnegative().optional(),
    data_access_expires_at: z.number().int().nonnegative().optional(),
    scopes: z.array(z.string()),
    granular_scopes: z.array(z.object({ scope: z.string(), target_ids: z.array(id).optional() })),
  }),
});

const numberInfo = z.object({
  id,
  display_phone_number: z.string(),
  verified_name: z.string().optional(),
  platform_type: z.string().optional(),
  status: z.string().optional(),
  is_on_biz_app: z.boolean().optional(),
});

async function phoneInfo(account: EmployeeMeta) {
  const reply = await waRequest(`/phone_number?fields=${numberFields}`, {}, account);
  const parsed = numberInfo.safeParse(reply.body);
  if (!reply.ok || !parsed.success || parsed.data.id !== account.phone) {
    throw new WhatsAppSignupError("Meta could not verify the selected office number.");
  }
  return parsed.data;
}

export class WhatsAppSignupError extends Error {}

export async function authorizeWhatsAppSignup(
  input: WhatsAppSignupInput,
  app: WhatsAppSignupConfig,
) {
  const exchange = z.object({ access_token: z.string().min(1).max(8192).regex(/^\S+$/) }).safeParse(
    await graph(app, "oauth/access_token", {
      client_id: app.appId,
      client_secret: env("META_WHATSAPP_APP_SECRET"),
      code: input.code,
    }),
  );
  if (!exchange.success) {
    throw new WhatsAppSignupError(
      "Meta could not exchange this authorization. Reopen Connect WhatsApp and finish in one attempt.",
    );
  }
  const token = exchange.data.access_token;
  const debug = debugData.safeParse(
    await graph(app, "debug_token", { input_token: token }, appToken(app)),
  );
  if (
    !debug.success ||
    debug.data.data.app_id !== app.appId ||
    ![managementPermission, messagesPermission].every((scope) =>
      debug.data.data.scopes.includes(scope),
    )
  ) {
    throw new WhatsAppSignupError(
      "Meta did not grant the SIMEX app permission to manage and message from this account. Reconnect and grant both WhatsApp permissions.",
    );
  }
  const details = debug.data.data;
  const expiries = [details.expires_at, details.data_access_expires_at].filter(
    (value): value is number => !!value,
  );
  const expiry = expiries.length ? Math.min(...expiries) : null;
  if (expiry !== null && expiry <= Date.now() / 1000) {
    throw new WhatsAppSignupError("Meta authorization expired. Reconnect the office number.");
  }
  const targets = (scope: string) =>
    details.granular_scopes
      .filter((grant) => grant.scope === scope)
      .flatMap((grant) => grant.target_ids ?? []);
  const messaging = new Set(targets(messagesPermission));
  const allowed = [...new Set(targets(managementPermission))].filter((waba) => messaging.has(waba));
  const candidates = input.wabas.length
    ? allowed.filter((waba) => input.wabas.includes(waba))
    : allowed;
  if (candidates.length !== 1) {
    throw new WhatsAppSignupError(
      "Meta did not verify one authorized WhatsApp Business account. Reconnect and select one office account.",
    );
  }
  const waba = candidates[0]!;
  // All IDs are provider-verified before they are used in a credential binding or a write.
  const reply = await waRequest(
    "/phone_numbers?fields=id&limit=100",
    {},
    {
      waba,
      phone: input.phone ?? waba,
      token,
      embedded: true,
    },
  );
  const numbers = z
    .object({
      data: z.array(z.object({ id })),
      paging: z.object({ next: z.string().optional() }).optional(),
    })
    .safeParse(reply.body);
  const selectedPhone =
    input.phone ??
    (numbers.success && numbers.data.data.length === 1 && !numbers.data.paging?.next
      ? numbers.data.data[0]?.id
      : undefined);
  if (
    !reply.ok ||
    !numbers.success ||
    !selectedPhone ||
    !numbers.data.data.some((number) => number.id === selectedPhone)
  ) {
    throw new WhatsAppSignupError(
      "Meta could not verify a single selected office number on that account. Reconnect and choose the office number.",
    );
  }
  const account: EmployeeMeta = { phone: selectedPhone, waba, token, embedded: true };
  const phone = await phoneInfo(account);
  const address = phone.display_phone_number.replace(/\D/g, "");
  if (!/^[1-9]\d{6,14}$/.test(address)) {
    throw new WhatsAppSignupError("Meta did not return an international office phone number.");
  }
  const coexistence = phone.is_on_biz_app === true;
  if (input.coexistence === true && !coexistence) {
    throw new WhatsAppSignupError("Meta has not confirmed Business Coexistence for this number.");
  }
  const expiresAt = expiry !== null ? new Date(expiry * 1000).toISOString() : null;
  return { account, phone, address, coexistence, expiresAt };
}

export async function finishWhatsAppProviderSetup(
  signup: Awaited<ReturnType<typeof authorizeWhatsAppSignup>>,
  app: WhatsAppSignupConfig,
) {
  const health = await metaWebhookHealth(app);
  const required = signup.coexistence
    ? health.missing
    : health.missing.filter((field) => field === "messages" || field === "account_update");
  if (health.state !== "verified" || required.length) {
    throw new WhatsAppSignupError(
      "The SIMEX Meta webhook is not ready for this connection. Ask a Developer to check Integration readiness.",
    );
  }

  const { account, phone } = signup;
  if (phone.platform_type !== "CLOUD_API" || phone.status !== "CONNECTED") {
    if (
      signup.coexistence ||
      phone.platform_type === "ON_PREMISE" ||
      !["PENDING", "UNREGISTERED", "DISCONNECTED"].includes(phone.status ?? "")
    ) {
      throw new WhatsAppSignupError(
        "Meta has not made this number ready for Cloud API. Check its status in WhatsApp Manager or choose a supported office number.",
      );
    }
    // Stable server-only PIN per app and phone. Retrying registration uses the same PIN.
    const pin = (
      createHmac("sha256", Buffer.from(env("COMM_MAILBOX_ENCRYPTION_KEY"), "base64url"))
        .update(`simex-crm:wa-cloud-registration-pin:v1:${app.appId}:${account.phone}`)
        .digest()
        .readUInt32BE() % 1_000_000
    )
      .toString()
      .padStart(6, "0");
    const registration = await waRequest(
      "/register",
      jsonPost({ messaging_product: "whatsapp", pin }),
      account,
    );
    if (!registration.ok || (registration.body as { success?: boolean } | null)?.success !== true) {
      throw new WhatsAppSignupError(
        "Meta did not register the office number. Check verification or the existing two-step PIN in WhatsApp Manager, then reconnect.",
      );
    }
    const registered = await phoneInfo(account);
    if (registered.platform_type !== "CLOUD_API" || registered.status !== "CONNECTED") {
      throw new WhatsAppSignupError(
        "Meta is still enabling this office number. Wait briefly, then reconnect.",
      );
    }
  }

  // Reuse a verified subscription when the employee is reconnecting.
  if (!(await subscribed(account, app.appId))) {
    const subscription = await waRequest("/subscribed_apps", { method: "POST" }, account);
    if (
      !subscription.ok ||
      (subscription.body as { success?: boolean } | null)?.success !== true ||
      !(await subscribed(account, app.appId))
    ) {
      throw new WhatsAppSignupError(
        "Meta could not confirm the SIMEX app subscription for this business account.",
      );
    }
  }
}

function jsonPost(body: Record<string, string>): RequestInit {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

async function subscribed(account: EmployeeMeta, appId: string) {
  const result = await waRequest("/subscribed_apps", {}, account);
  const list = z
    .object({
      data: z.array(
        z.object({ whatsapp_business_api_data: z.object({ id }).optional(), id: id.optional() }),
      ),
    })
    .safeParse(result.body);
  return (
    result.ok &&
    list.success &&
    list.data.data.some((row) => (row.whatsapp_business_api_data?.id ?? row.id) === appId)
  );
}

export async function requestCoexistenceSync(
  account: EmployeeMeta,
  type: "smb_app_state_sync" | "history",
) {
  const result = await waRequest(
    "/smb_app_data",
    jsonPost({ messaging_product: "whatsapp", sync_type: type }),
    account,
  );
  const parsed = z.object({ request_id: z.string().min(1).max(200) }).safeParse(result.body);
  if (!result.ok || !parsed.success) return null;
  return parsed.data.request_id;
}
