import { createDecipheriv, randomBytes } from "crypto";
import { APP_VERSION_HEADER } from "@lumo/config.js";
import { logger } from "../app/logger.js";
import { AUTH } from "../app/const.js";
import { getMultiAccountConfig } from "../app/config.js";
import { configuredVault } from "./vault/index.js";
import { AccountStore } from "./accounts/index.js";
import { createProtonApi } from "./api-factory.js";
import { fetchKeys } from "./fetch-keys.js";
import { hasProtonSyncKeys } from "./sync-capability.js";
import type { StoredTokens } from "./types.js";
import { FORK_CHILD_CLIENT_ID } from "../proton/webapp-fork.js";

const TTL_MS = 10 * 60 * 1000;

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

// Slot id of the most recent forkTokens() save (multi-account only).
// Handoff channel into checkDesktopLogin: both run in the same process,
// strictly in save-then-consume order (status poll → ready response), and
// consumeLastSavedAccountId resets it so a stale value never leaks into a
// later, unrelated sign-in.
let lastSavedAccountId: string | undefined;

function consumeLastSavedAccountId(): string | undefined {
  const id = lastSavedAccountId;
  lastSavedAccountId = undefined;
  return id;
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
      "x-pm-appversion": APP_VERSION_HEADER,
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
  const fragment = `0:${userCode}:${key.toString("base64")}:${FORK_CHILD_CLIENT_ID}`;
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
  if (!hasProtonSyncKeys(tokens) && tokens.keyPassword) {
    const { generateLocalKeys } = await import("./key-generator.js");
    const generated = await generateLocalKeys(tokens.keyPassword);
    tokens.userKeys = generated.userKeys;
    tokens.masterKeys = generated.masterKeys;
  }

  const multiAccount = getMultiAccountConfig();
  // BOTH branches run through the AccountStore now: single-account mode is
  // the multi-account machinery with maxAccounts=1 in spirit — the token
  // lives in a slot with a manifest entry, the legacy vault file stays a
  // pure migration input (read once, moved into the slot, never written).
  // A stray legacy file from an older install is adopted below instead
  // of orphaning the login.
  const store = new AccountStore(
    multiAccount.enabled ? multiAccount.maxAccounts : 1,
  );
  const { id } = await store.saveAccount(tokens);
  // Remember which slot this sign-in landed in: the caller re-boots the
  // session onAuthenticated, and WITHOUT the id the boot falls back to
  // manifest.activeId — activating the OLD account instead of the one
  // the user just typed credentials for (seen live on slot 3021).
  lastSavedAccountId = id;
  logger.info(
    { accountId: id, sync: hasProtonSyncKeys(tokens) },
    "Proton desktop login saved",
  );
  return tokens;
}

export async function checkDesktopLogin(
  id: string,
): Promise<
  | { ready: false; expired?: boolean }
  | { ready: true; sync: boolean; method: "login"; accountId?: string }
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
  // Consumed by takeLastSavedAccountId(): the route tells onAuthenticated
  // WHICH slot to boot, so a fresh login activates the account that was
  // just signed in, not whatever the manifest happens to point at.
  const accountId = consumeLastSavedAccountId();
  return {
    ready: true,
    sync: hasProtonSyncKeys(tokens),
    method: "login",
    accountId,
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
