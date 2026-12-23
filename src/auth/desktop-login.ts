import { createDecipheriv, randomBytes } from "crypto";
import { APP_VERSION_HEADER } from "@lumo/config.js";
import { logger } from "../app/logger.js";
import { AUTH } from "../app/const.js";
import {
  finalizeAuthTokens,
  persistExtractedTokens,
} from "./accounts/store.js";
import { createProtonApi } from "./api-factory.js";
import { fetchKeys } from "./fetch-keys.js";
import { hasProtonSyncKeys } from "./sync-capability.js";
import type { StoredTokens } from "./types.js";
import { FORK_CHILD_CLIENT_ID } from "../proton/webapp-fork.js";
import {
  desktopAppVersionHeader,
  platformClientId,
} from "../lumo-client/wire-constants.js";

const TTL_MS = 10 * 60 * 1000;

/** Desktop parity (browser_login.rs validate_reserve): userCode is
 * exactly 8 chars UPPERCASE Crockford Base32 (digits or A-Z minus I/L/O/U).
 * The API's own userCodeRegex rejects anything else, so a mismatching
 * response means endpoint drift — fail loudly instead of building a login
 * URL nobody can complete. */
const USER_CODE_RE = /^[0-9A-HJ-KM-NP-TV-Z]{8}$/;

const ENDPOINTS = [
  { api: "https://mail.proton.me/api", app: "proton-lumo" },
  { api: "https://lumo.proton.me/api", app: "lumo" },
] as const;

type Endpoint = (typeof ENDPOINTS)[number];

type Pending = {
  id: string;
  key: Buffer;
  endpoint: Endpoint;
  startedAt: number;
};

const pending = new Map<string, Pending>();

// Slot id + was-new flag of the most recent forkTokens() save
// (multi-account only). Handoff channel into checkDesktopLogin: both run
// in the same process, strictly in save-then-consume order (status poll →
// ready response), and consumeLastSavedAccountId resets it so a stale
// value never leaks into a later, unrelated sign-in. `wasNew` decides the
// post-sign-in behavior: a NEW account saved while others existed is an
// "add" (stays passive — the active one keeps serving); otherwise the
// sign-in is the primary act and the saved slot boots.
let lastSavedAccountId: string | undefined;
let lastSavedWasNew: boolean | undefined;

function consumeLastSavedAccountId(): { id?: string; wasNew?: boolean } {
  const id = lastSavedAccountId;
  const wasNew = lastSavedWasNew;
  lastSavedAccountId = undefined;
  lastSavedWasNew = undefined;
  return { id, wasNew };
}

export type DesktopLoginStart = {
  id: string;
  url: string;
};

async function protonGet(
  api: string,
  path: string,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`${api}${path}`, {
    headers: {
      Accept: "application/json",
      // Desktop parity (browser_login.rs:201-203): the sign-in reserve is
      // made as the PLATFORM desktop client (<platform>-lumo@<version>),
      // not the web-lumo browser identity the vendored mirror defaults to.
      "x-pm-appversion": desktopAppVersionHeader(),
    },
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`Proton returned non-JSON (${res.status})`);
  }
  return { status: res.status, json };
}

export function desktopLoginUrl(
  userCode: string,
  key: Buffer,
  app: string,
  redirectUrl?: string,
): string {
  const fragment = `0:${userCode}:${key.toString("base64")}:${platformClientId()}`;
  const u = new URL("https://account.proton.me/desktop/login");
  u.searchParams.set("app", app);
  u.searchParams.set("pv", "3");
  // The callback account sends the browser to after sign-in. Without it
  // account lands on its own generic page and the session never reaches
  // the caller (the web app needs the trampoline URL).
  if (redirectUrl) u.searchParams.set("redirectUrl", redirectUrl);
  u.hash = `payload=${encodeURIComponent(fragment)}`;
  return u.toString();
}

/** `apiBase` must be a full Proton API base (origin + /api). */
export async function reserveFork(
  apiBase: string,
): Promise<{ selector: string; userCode: string }> {
  const { status, json } = await protonGet(apiBase, "/auth/v4/sessions/forks");
  const selector = typeof json.Selector === "string" ? json.Selector : "";
  const userCode = typeof json.UserCode === "string" ? json.UserCode : "";
  if (status < 200 || status > 299 || !selector || !userCode) {
    throw new Error(`Proton login init ${status}`);
  }
  // Desktop parity: userCode is 8 chars Crockford Base32. A mismatching
  // response means the endpoint shape drifted — fail loudly (the login
  // URL built from a bad code can never be completed by the user).
  if (!USER_CODE_RE.test(userCode)) {
    throw new Error(`Proton login init returned a malformed userCode`);
  }
  return { selector, userCode };
}

export function mailboxPasswordFromProtonBlob(
  key: Buffer,
  b64: string,
): string {
  const raw = Buffer.from(b64, "base64");
  if (raw.length < 28) throw new Error("Proton login blob too short");
  const nonce = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const data = raw.subarray(12, raw.length - 16);
  const dec = createDecipheriv("aes-256-gcm", key, nonce);
  dec.setAAD(Buffer.from("fork"));
  dec.setAuthTag(tag);
  const json = JSON.parse(
    Buffer.concat([dec.update(data), dec.final()]).toString("utf8"),
  ) as { keyPassword?: string };
  if (!json.keyPassword)
    throw new Error("Proton login blob has no mailbox password");
  return json.keyPassword;
}

function dropExpired(): void {
  const now = Date.now();
  for (const [id, item] of pending) {
    if (now - item.startedAt > TTL_MS) pending.delete(id);
  }
}

export async function beginDesktopLogin(): Promise<DesktopLoginStart> {
  dropExpired();
  let last: unknown;
  for (const endpoint of ENDPOINTS) {
    try {
      const { selector, userCode } = await reserveFork(endpoint.api);
      const key = randomBytes(32);
      pending.set(selector, {
        id: selector,
        key,
        endpoint,
        startedAt: Date.now(),
      });
      logger.info({ app: endpoint.app }, "Proton desktop login started");
      return {
        id: selector,
        url: desktopLoginUrl(userCode, key, endpoint.app),
      };
    } catch (error) {
      last = error;
    }
  }
  throw last instanceof Error
    ? last
    : new Error("Could not start Proton sign-in");
}

/**
 * Persist StoredTokens from an already-fetched fork response. Callers own
 * the GET: the fork endpoint is consuming, so exactly one GET may ever
 * happen per fork.
 */
export async function forkTokens(
  json: Record<string, unknown>,
  key: Buffer,
): Promise<StoredTokens> {
  const uid = typeof json.UID === "string" ? json.UID : "";
  const accessToken =
    typeof json.AccessToken === "string" ? json.AccessToken : "";
  const refreshToken =
    typeof json.RefreshToken === "string" ? json.RefreshToken : "";
  const blob = typeof json.Payload === "string" ? json.Payload : "";
  if (!uid || !accessToken || !refreshToken || !blob) {
    throw new Error("Proton fork response incomplete");
  }

  const keyPassword = mailboxPasswordFromProtonBlob(key, blob);

  const fetched = await fetchKeys(createProtonApi({ uid, accessToken }));
  const tokens: StoredTokens = {
    method: "login",
    uid,
    protonUserId: fetched.userId,
    accessToken,
    refreshToken,
    keyPassword,
    expiresAt: new Date(
      Date.now() + AUTH.DEFAULT_ACCESS_TOKEN_TTL_SEC * 1000,
    ).toISOString(),
    extractedAt: new Date().toISOString(),
    userKeys: fetched.userKeys,
    masterKeys: fetched.masterKeys,
  };
  // Shared finalization (local-key fallback gated on real Proton sync
  // keys — the expiry is already stamped above, so finalizeAuthTokens
  // only needs to consider the keys).
  await finalizeAuthTokens(tokens, tokens.keyPassword, {
    requireProtonSyncKeys: true,
  });

  // Shared save+log tail (both modes route through the AccountStore:
  // single-account mode is the multi-account machinery with
  // maxAccounts=1; the token lives in a slot with a manifest entry,
  // and the legacy vault file is a read-once migration input only).
  const result = await persistExtractedTokens(tokens);
  if (!("id" in result)) {
    throw new Error("persistExtractedTokens did not return an account id");
  }
  const { id, isNew } = result;
  // Remember which slot this sign-in landed in: the caller re-boots the
  // session onAuthenticated, and WITHOUT the id the boot falls back to
  // manifest.activeId — activating the OLD account instead of the one
  // the user just typed credentials for (fresh-credential logins
  // would silently resurrect a retired account otherwise).
  lastSavedAccountId = id;
  lastSavedWasNew = isNew;
  logger.info(
    { accountId: id, isNew, sync: hasProtonSyncKeys(tokens) },
    "Proton desktop login saved",
  );
  return tokens;
}

export async function checkDesktopLogin(id: string): Promise<
  | { ready: false; expired?: boolean }
  | {
      ready: true;
      sync: boolean;
      method: "login";
      accountId?: string;
      /** True when the save CREATED the slot (an add): the caller keeps
       * the previously active account and only seeds the new one's
       * quota. False/undefined = first login or re-login → boot it. */
      wasNew?: boolean;
    }
> {
  dropExpired();
  const item = pending.get(id);
  if (!item) return { ready: false, expired: true };

  // Single GET: once the fork is filled this consumes it.
  const { status, json } = await protonGet(
    item.endpoint.api,
    `/auth/v4/sessions/forks/${encodeURIComponent(item.id)}`,
  );
  if (status === 422) return { ready: false };
  if (status < 200 || status > 299) {
    throw new Error(`Proton sign-in not complete (${status})`);
  }

  const tokens = await forkTokens(json, item.key);
  pending.delete(id);
  // Handoff into the sign-in route: the id tells onAuthenticated WHICH
  // slot to boot; `wasNew` marks an ADD (active account stays put) vs
  // a first login or re-login (boots the saved slot).
  const { id: accountId, wasNew } = consumeLastSavedAccountId();
  return {
    ready: true,
    sync: hasProtonSyncKeys(tokens),
    method: "login",
    accountId,
    wasNew,
  };
}

export function cancelDesktopLogin(id?: string): void {
  if (id) pending.delete(id);
  else pending.clear();
}

export class DesktopLoginNeededError extends Error {
  readonly code = "DESKTOP_LOGIN_NEEDED";
  constructor() {
    super("Proton blocked password login. Use Proton sign-in.");
    this.name = "DesktopLoginNeededError";
  }
}

export function isDesktopLoginNeededError(error: unknown): boolean {
  return error instanceof DesktopLoginNeededError;
}
