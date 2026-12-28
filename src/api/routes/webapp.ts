/**
 * Lumo web app passthrough (experimental, webapp.enabled).
 *
 * Reverse proxy for the official Lumo web app, mounted as a catch-all AFTER
 * every lumo_box route. Anything reaching it belongs to the app: pages, assets,
 * and the app's own API calls (the browser's Proton session rides in cookies
 * and headers). U2L encryption runs client-side inside the page; the proxy
 * only moves bytes.
 *
 * The app is served from the root because its assets and redirects use
 * absolute paths. Upstream CSP headers are RETARGETED at our origin instead
 * of dropped (see rewriteCsp): proton.me sources become the box
 * origin so the policy survives; report-uri/report-to are stripped (they
 * would leak our origin's browsing data to Proton's collectors). SRI hashes
 * on the app's scripts stay valid since bodies pass through untouched.
 */

import type { Request, Response as ExpressResponse } from "express";
import { Router } from "express";
import { Readable } from "stream";
import { getWebappConfig } from "../../app/config.js";
import { requestOrigin, safeConfig } from "../error-handler.js";
import { captureChatBody } from "./wire-capture.js";
import { logger } from "../../app/logger.js";
import { insertAfterHead } from "../../webapp/head-inject.js";
import { BRIDGE_INJECT_PATH } from "../../webapp/bridge-constants.js";
import { BRIDGE_PREFIX } from "./lumo-bridge.js";
import { observeForkRedemption, observeAppSignOut } from "./webapp-signin.js";

/** Box-owned web prefixes. Single source for BOTH the routing table
 * and the access-gate predicates below: adding an owned route must touch
 * exactly here, or the gate silently bypasses or swallows it. */
const BRIDGE_WEB_PREFIX = `/${BRIDGE_PREFIX}`;
const SIGNIN_WEB_PREFIX = "/webapp-signin";

/** Paths owned by lumo_box; when the webapp is on, everything else is proxied. */
const BOX_PREFIXES = [
  "/v1",
  "/auth",
  "/account",
  "/config",
  "/health",
  "/metrics",
  "/logs",
  "/ui-login",
  "/ui-logout",
  SIGNIN_WEB_PREFIX,
  BRIDGE_WEB_PREFIX,
];

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** Response headers never forwarded to the browser. */
const STRIP_RESPONSE = new Set([
  ...HOP_BY_HOP,
  // undici streams the decoded body; lengths and encodings no longer match
  "content-length",
  "content-encoding",
]);

/**
 * CSP strategy: the upstream document ships a strict CSP. We KEEP the
 * policy and retarget it at our origin:
 * every upstream (proton.me) source becomes the request origin, so the
 * app keeps loading through the tunnel while the rest of the policy
 * (frame-ancestors, object-src, ...) survives byte-for-byte.
 *
 * report-uri / report-to are dropped: they point at Proton's collectors
 * and would leak the user's browsing from OUR origin.
 */
const CSP_FETCH_DIRECTIVES = new Set([
  "script-src",
  "script-src-elem",
  "script-src-attr",
  "style-src",
  "style-src-elem",
  "style-src-attr",
  "img-src",
  "font-src",
  "connect-src",
  "media-src",
  "worker-src",
  "child-src",
  "manifest-src",
  "frame-src",
  "default-src",
]);

export function rewriteCsp(csp: string, requestOrigin: string): string {
  return csp
    .split(";")
    .map((directive) => {
      const parts = directive.trim().split(/\s+/);
      const name = (parts[0] ?? "").toLowerCase();
      if (!name) return "";
      if (name === "report-uri" || name === "report-to") return "";
      if (name === "upgrade-insecure-requests") {
        // Tunnel may legitimately be plain-HTTP on a LAN; upstream sends
        // this with its HTTPS-only assumptions. Dropping keeps the rest.
        return "";
      }
      if (!CSP_FETCH_DIRECTIVES.has(name)) return directive.trim();
      const sources = parts.slice(1).map((source) =>
        // http(s)/ws(s) sources on proton.me domains serve through us now.
        /^[a-z][a-z0-9+.-]*:\/\/[^ ]*proton\.me/.test(source)
          ? requestOrigin
          : source,
      );
      if (!sources.includes("'self'") && !sources.includes(requestOrigin)) {
        sources.unshift(requestOrigin);
      }
      return [name, ...sources].join(" ");
    })
    .filter((d) => d.length > 0)
    .join("; ");
}

/**
 * Rewrite an upstream Set-Cookie so the browser accepts it for OUR origin.
 * Upstream pins Domain=.proton.me (browsers drop it for any other host) and
 * marks sessions Secure (lost over plain-HTTP LAN); the app session must
 * live on this origin for the proxied app to stay logged in.
 *
 * SameSite=None REQUIRES Secure (spec + Chrome/Firefox enforcement): since
 * we strip Secure for plain-HTTP serving, a None cookie is silently
 * discarded by the browser, logging the app out on the next API call.
 * Downgrade None to Lax in that case.
 */
export function sanitizeCookie(cookie: string): string {
  const parts = cookie.split(";");
  const kept = parts
    .map((attr) => {
      const [name, ...rest] = attr.split("=");
      const key = name.trim().toLowerCase();
      if (key === "samesite" && rest.join("=").toLowerCase() === "none") {
        // Preserve the original "; " slot spacing (split on ";" keeps the
        // leading space attached to the NEXT part).
        return (name.startsWith(" ") ? " " : "") + "SameSite=Lax";
      }
      return attr;
    })
    .filter((attr) => {
      const key = attr.split("=")[0]!.trim().toLowerCase();
      return key !== "domain" && key !== "secure";
    });
  return kept.join(";");
}

function hasPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix + "/");
}

/** Pure decision: does this path belong to the proxied web app? */
export function isWebappCandidatePath(
  path: string,
  webappEnabled: boolean,
): boolean {
  if (!webappEnabled) return false;
  return !BOX_PREFIXES.some((prefix) => hasPrefix(path, prefix));
}

/** Config-aware variant used by the middleware gates. */
export function isWebappRequestPath(path: string): boolean {
  return safeConfig(
    () => isWebappCandidatePath(path, getWebappConfig().enabled),
    false,
  );
}

/** Bridge endpoints get the same machine-or-unlock gate as proxied pages. */
export function isBridgeRequestPath(path: string): boolean {
  if (!safeConfig(() => getWebappConfig().enabled, false)) return false;
  return hasPrefix(path, BRIDGE_WEB_PREFIX);
}

/**
 * Box-owned routes that only exist to serve the proxied web app
 * (Proton fork sign-in). Same machine-or-unlock gate as the proxy.
 */
export function isWebappOwnedPath(path: string): boolean {
  return (
    safeConfig(() => getWebappConfig().enabled, false) &&
    hasPrefix(path, SIGNIN_WEB_PREFIX)
  );
}

/**
 * SSOT for "this request belongs to the proxied web app surface" — the
 * three path families (proxied pages, bridge, sign-in) that share the
 * machine-or-unlock gate. Every consumer (auth middleware, pre-auth body
 * gate, ready gate) routes through here so the set can never drift apart.
 */
export function isWebappSurfacePath(path: string): boolean {
  return (
    isWebappRequestPath(path) ||
    isBridgeRequestPath(path) ||
    isWebappOwnedPath(path)
  );
}

function forwardRequestHeaders(req: Request): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (name === "host" || name === "accept-encoding" || HOP_BY_HOP.has(name)) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const entry of value) headers.append(name, entry);
    } else if (typeof value === "string") {
      headers.set(name, value);
    }
  }
  return headers;
}

/** Keep 3xx to our own origin on our origin; leave cross-domain ones alone. */
function rewriteLocation(
  location: string,
  upstreamOrigin: string,
  reqOrigin: string,
): string {
  try {
    const parsed = new URL(location, upstreamOrigin);
    if (parsed.origin === upstreamOrigin) {
      const suffix = parsed.pathname + parsed.search + parsed.hash;
      return suffix || "/";
    }
    return parsed.toString();
  } catch {
    return location;
  }
}

/**
 * Strip integrity attributes from <script> tags in the served HTML.
 *
 * The runtime bundle's bytes change (patchRuntimeSri empties the sriHashes
 * table), so its static HTML integrity attribute would fail the same way
 * the dynamic one did (runtime rejected, blank page, no chunk loader).
 * SRI defends the bundle against a mutated ORIGIN; this proxy IS the origin
 * and mutates deliberately — script SRI cannot coexist with that, so it is
 * dropped for scripts. Non-script integrity (stylesheets, etc.) is kept.
 */
export function stripHtmlScriptIntegrity(html: string): string {
  return html.replace(/(<script\b[^>]*?)\s+integrity="[^"]*"([^>]*)/gi, "$1$2");
}

function injectInjectorScript(html: string, src: string): string {
  // BLOCKING on purpose: the URL-prototype clamp (url-clamp.ts) must be
  // installed before ANY app script runs, or the app rewrites its own
  // navigation hosts first and crashes (lumo.0.0.1 guest redirect).
  // `defer` lost that race against modulepreload/inline boot code once;
  // the script is tiny, the head position keeps the cost negligible.
  return insertAfterHead(html, `<script src="${src}"></script>`);
}

/** The app's fork redemption endpoint (consuming GET). */
const FORK_RE = /^\/api\/auth\/v4\/sessions\/forks\/([^/]+)$/;

/**
 * Same-origin compatibility gate for the proxied web app.
 *
 * Upstream (@proton/shared getApiSubdomainUrl, url.ts) picks its URL scheme
 * from the SERVING HOST: localhost, DoH domains and IP-lookalike hostnames
 * (ends in a digit or contains a colon) take the SAME-ORIGIN /api path
 * prefix — no host rewriting at all. Everything else assumes Proton's
 * subdomain deployment and swaps the first hostname label, producing
 * unresolvable hosts (myhost.example.org -> lumo.example.org) on foreign
 * domains.
 *
 * So instead of forcing one canonical host (a lumo.localhost redirect
 * breaks REMOTE access: browsers on other machines can resolve neither
 * *.localhost nor a rewritten label), we GATE:
 * navigations are only allowed on hosts whose shape upstream handles
 * same-origin — localhost, *.localhost, and IPs. Other hostnames
 * (port-forwarded LAN names, DynDNS) get a clear 400 page instead of a
 * silent broken app. Accessing via IP works from any machine; that is
 * the documented remote story.
 */
const ALLOWED_HOST_REGEX = /(^|\.)localhost$|\d$/;

/** Regex source of the same-origin-safe host rule — SINGLE SOURCE for both
 * the server-side host gate and the injected bundle guard (the patched
 * getAppHref must classify hosts exactly like isSameOriginSafeHost, or the
 * app would build URLs for hosts the gate refuses). */
export const SAME_ORIGIN_SAFE_HOST_SOURCE = ALLOWED_HOST_REGEX.source;

/** True when the app serves same-origin on this host (see gate above).
 * Pure: also used by the unit tests. */
export function isSameOriginSafeHost(host: string | undefined): boolean {
  if (!host) return false;
  const colon = host.indexOf(":");
  const hostname = colon === -1 ? host : host.slice(0, colon);
  return ALLOWED_HOST_REGEX.test(hostname);
}

/** Plain-text refusal for a navigation on a non-same-origin-safe host.
 * Pure: also used by the unit tests. */
export function webappHostRefusalPage(host: string): string {
  return (
    "This host cannot serve the Lumo web app: the app derives same-origin " +
    `URLs from the serving hostname, and "${host}" is not localhost or an ` +
    "IP address, so it would build unresolvable subdomain hosts. " +
    "Use the server's IP (e.g. http://192.168.x.x:PORT) or localhost."
  );
}

/**
 * Server-side patch of the served app bundle's getAppHref (compiled shape
 * from assets/static/5510.*.chunk.js):
 *
 *   {hostname:u,protocol:m,port:A}=c(o), p=u.lastIndexOf("."), f=u.indexOf("."),
 *   g=[[d, p!==f ? u.substr(f+1) : u].filter(r.A).join(".")+(A.length>0?`:${A}`:""), ...].filter(r.A).join("/")
 *
 * Upstream semantics: sibling-app host = <subdomain>.<secondLevelDomain(host)>.
 * On 127.0.0.1 that fabricates "lumo.0.0.1" — an invalid IPv4, so
 * navigating there fails ("not a valid URL"), and on a LAN IP every
 * sibling link is unresolvable. The client cannot fix this:
 * getAppHref builds plain strings (no URL object for the prototype clamp) and
 * navigates through Location, whose members are [LegacyUnforgeable].
 *
 * Patch: make the fabricated host OUR serving hostname instead. We inject a
 * shim that, for same-origin-safe hosts (localhost/IP — the hosts we serve),
 * replaces the label-rewrite result with location.hostname. Port handling and
 * everything else stays upstream. Foreign deployment hosts never hit the
 * shim condition, so Proton's own deployment is unaffected.
 *
 * The compiled text is the webpack module body of
 * packages/shared/lib/apps/helper.ts; the matcher anchors on
 * `lastIndexOf(".")`+`indexOf(".")`+`substr(`+`.join(".")` co-occurrence.
 * Minifier output varies between builds: either the location fields are
 * destructured (`{hostname:u,...}=c(o),p=u.lastIndexOf(".")`) or copied
 * into locals (`m=d.hostname,f=d.protocol,p=d.port,A=m.lastIndexOf(".")`).
 * If a bundle update drifts, the anchor misses and the chunk passes through
 * unpatched (fail-open: upstream behavior, logged once).
 */
const APP_HREF_HOST_ANCHOR_RE =
  /\{hostname:(\w+),protocol:(\w+),port:(\w+)\}=\w+\(\w+\),(\w+)=\1\.lastIndexOf\("\."\),(\w+)=\1\.indexOf\("\."\)/;

/** Later minifier form: the location fields are copied into locals first. */
const APP_HREF_HOST_MEMBER_ANCHOR_RE =
  /(\w+)=\w+\.hostname,(\w+)=\w+\.protocol,(\w+)=\w+\.port,(\w+)=\1\.lastIndexOf\("\."\),(\w+)=\1\.indexOf\("\."\)/;

/** Patch one JS chunk body. Returns the body unchanged when it does not
 * contain the compiled getAppHref (pure — unit-tested against the minified
 * minified shape). */

export function patchAppHrefHostRewrite(js: string): string {
  const destructured = APP_HREF_HOST_ANCHOR_RE.exec(js);
  const member = destructured ? null : APP_HREF_HOST_MEMBER_ANCHOR_RE.exec(js);
  const m = destructured ?? member;
  if (!m) return js;
  // Compiled element 1 of the g array (live shape, chunk 5510.*):
  //   [sub, p!==f?u.substr(f+1):u].filter(r.A).join(".")+(A.length>0?`...`:"")
  // DOMAIN PART                         ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
  // PORT PART                                                          ^^^^^^^^^^^^^^
  // The guarded span is exactly the DOMAIN PART (inner "[" through
  // join('")): a narrower span leaves the subdomain prepended
  // ("lumo.127.0.0.1"), a wider one (incl. the port suffix) unbalances the
  // brackets (SyntaxError). The ternary is balanced by construction around
  // a bracket-balanced match; the port suffix stays outside, so
  // non-default ports survive.
  const [, host, , , lastIdx, firstIdx] = m;
  // Match starts at the INNER "[": the char class excludes "[", so the
  // outer array's bracket cannot start the match.
  const partRe = new RegExp(
    `\\[[^,\\[\\]]+,${lastIdx}!==${firstIdx}\\?${host}\\.substr\\(${firstIdx}\\+1\\):${host}\\]\\.filter\\([^)]*\\)\\.join\\("[^"]*"\\)`,
  );
  const pm = partRe.exec(js.slice(m.index));
  if (!pm) return js;
  const part = pm[0];
  // The injected host classification mirrors isSameOriginSafeHost via
  // SAME_ORIGIN_SAFE_HOST_SOURCE — one rule, one maintenance point.
  const guarded = `(/${SAME_ORIGIN_SAFE_HOST_SOURCE}/.test(${host})?${host}:${part})`;
  const at = m.index + pm.index;
  return js.slice(0, at) + guarded + js.slice(at + part.length);
}

/**
 * Empty webpack's sriHashes DATA OBJECT in the served runtime
 * (u.sriHashes={18:"sha384-…",30:…}). The chunk loader reads
 * n.integrity=u.sriHashes[c]; an empty table yields undefined and the
 * integrity attribute is never set, so our intentionally patched
 * getAppHref chunk passes. Byte-minimal: only the object literal changes,
 * the loader code is untouched. Pair with stripping the runtime's
 * integrity attribute from the HTML (stripHtmlScriptIntegrity) because
 * the runtime's own bytes change here too.
 */
export function patchRuntimeSri(js: string): string {
  return js.replace(/sriHashes=\{[^}]*\}/, "sriHashes={}");
}

function proxyHandler(upstream: string) {
  return async (req: Request, res: ExpressResponse): Promise<void> => {
    if (
      !isSameOriginSafeHost(req.get("host")) &&
      req.method === "GET" &&
      (req.headers.accept ?? "").includes("text/html")
    ) {
      res
        .status(400)
        .type("text/plain")
        .send(webappHostRefusalPage(req.get("host") ?? "?"));
      return;
    }
    let target: URL;
    try {
      target = new URL(req.originalUrl, upstream);
    } catch {
      res.status(400).json({ error: "Invalid webapp proxy target" });
      return;
    }

    const hasBody = req.method !== "GET" && req.method !== "HEAD";
    const init: RequestInit & { duplex?: "half" } = {
      method: req.method,
      headers: forwardRequestHeaders(req),
      redirect: "manual",
    };
    if (hasBody) {
      const captured = await captureChatBody(req.method, target.pathname, req);
      if (captured) {
        init.body = new Uint8Array(captured);
      } else {
        init.body = Readable.toWeb(req) as ReadableStream;
        init.duplex = "half";
      }
    }

    let upstreamRes: Response;
    try {
      upstreamRes = await fetch(target, init);
    } catch (error) {
      // undici reuses keep-alive sockets; a socket the upstream just closed
      // makes parallel fetches fail with a bare TypeError. One retry for
      // idempotent methods papers over that race.
      const cause = (error as { cause?: unknown }).cause;
      logger.warn(
        {
          error: String(error),
          cause: String(cause),
          method: req.method,
          path: target.pathname,
        },
        "webapp proxy: upstream unreachable (retrying GET)",
      );
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.status(502).type("text/plain").send("Lumo web app unreachable");
        return;
      }
      try {
        await new Promise((r) => setTimeout(r, 250));
        upstreamRes = await fetch(target, init);
      } catch (retryError) {
        const retryCause = (retryError as { cause?: unknown }).cause;
        logger.warn(
          {
            error: String(retryError),
            cause: String(retryCause),
            target: target.origin,
          },
          "webapp proxy: upstream unreachable after retry",
        );
        res.status(502).type("text/plain").send("Lumo web app unreachable");
        return;
      }
    }

    // Mirror the app's own sign-out (DELETE /api/auth/v4/auth) server-side.
    if (upstreamRes.ok) {
      observeAppSignOut(target);
    }

    if (!upstreamRes.ok && upstreamRes.status !== 304) {
      logger.warn(
        {
          method: req.method,
          path: target.pathname,
          status: upstreamRes.status,
        },
        "webapp proxy: upstream non-2xx",
      );
      // Fork redemption failures are WHY a healed app falls back to the
      // guest shell; surface them at info with the status for diagnosis.
      if (FORK_RE.test(target.pathname)) {
        logger.warn(
          { status: upstreamRes.status },
          "webapp signin: app fork redemption failed — the app will stay/become guest",
        );
      }
    }

    res.status(upstreamRes.status);

    let csp: string | undefined;
    upstreamRes.headers.forEach((value, name) => {
      if (STRIP_RESPONSE.has(name) || name === "set-cookie") return;
      const lower = name.toLowerCase();
      if (lower === "content-security-policy") {
        // Retargeted rather than stripped: see rewriteCsp.
        csp = csp ? `${csp}; ${value}` : value;
        return;
      }
      if (lower === "content-security-policy-report-only") return;
      res.setHeader(name, value);
    });
    if (csp !== undefined) {
      try {
        res.setHeader(
          "Content-Security-Policy",
          rewriteCsp(csp, requestOrigin(req)),
        );
      } catch {
        // Malformed CSP fragments survive un-rewritten rather than being
        // dropped: some policy beats none.
        res.setHeader("Content-Security-Policy", csp);
      }
    }
    // Set-Cookie must survive as separate headers: it carries the app's
    // Proton session onto this origin. Sanitized, or the browser drops it.
    for (const cookie of upstreamRes.headers.getSetCookie()) {
      res.append("Set-Cookie", sanitizeCookie(cookie));
    }

    const location = upstreamRes.headers.get("location");
    if (upstreamRes.status >= 300 && upstreamRes.status < 400 && location) {
      try {
        const upstreamOrigin = new URL(upstream).origin;
        res.setHeader(
          "Location",
          rewriteLocation(location, upstreamOrigin, requestOrigin(req)),
        );
      } catch {
        res.setHeader("Location", location);
      }
    }

    if (!upstreamRes.body) {
      res.end();
      return;
    }

    // Sniff the app's fork redemption: the fork GET consumes the fork, so
    // this pass-through response is lumo_box's only look at the session.
    const contentType = upstreamRes.headers.get("content-type") ?? "";
    const forkMatch = FORK_RE.exec(target.pathname);
    if (forkMatch && upstreamRes.status >= 200 && upstreamRes.status < 300) {
      const body = await upstreamRes.text();
      try {
        observeForkRedemption(
          decodeURIComponent(forkMatch[1]!),
          JSON.parse(body) as Record<string, unknown>,
        );
      } catch (error) {
        logger.warn(
          { error: String(error) },
          "webapp proxy: fork sniff failed",
        );
      }
      res.setHeader("Content-Type", contentType);
      res.send(body);
      return;
    }
    // JS chunks + HTML: the host-rewrite feature, one switch (webapp.
    // hostRewrite). Both halves must toggle together — the JS patch changes
    // chunk bytes, which only loads when the SRI gates are neutralized
    // (stripHtmlScriptIntegrity for the static tags, patchRuntimeSri for
    // the dynamic chunk loader).
    const hostRewrite = getWebappConfig().hostRewrite !== false;
    if (contentType.includes("javascript") && hostRewrite) {
      // getAppHref (packages/shared/lib/apps/helper.ts) builds
      // `${protocol}//${subdomain}.${secondLevelDomain}:${port}/${path}`
      // as a plain string from window.location: on 127.0.0.1 that yields
      // lumo.0.0.1 (invalid IPv4 -> navigation fails).
      // The injector cannot intercept navigation (Location members are
      // [LegacyUnforgeable]), so this is the one place the fix can live:
      // patch the served JS so the string is never fabricated at all.
      const js = await upstreamRes.text();
      const patched = patchRuntimeSri(patchAppHrefHostRewrite(js));
      if (patched !== js) {
        logger.info(
          { bytes: js.length },
          "webapp proxy: patched getAppHref host rewrite",
        );
      }
      res.setHeader("Content-Type", contentType);
      res.send(patched);
      return;
    }
    if (contentType.includes("text/html")) {
      const raw = await upstreamRes.text();
      const html = stripHtmlScriptIntegrity(
        injectInjectorScript(raw, BRIDGE_INJECT_PATH),
      );
      res.setHeader("Content-Type", contentType);
      res.send(html);
      return;
    }

    const stream = Readable.fromWeb(
      upstreamRes.body as import("stream/web").ReadableStream,
    );
    // First-byte timing per proxied response: separates Proton-side
    // generation lulls from proxy stalls without logging any content.
    const startedAt = Date.now();
    let firstByteLogged = false;
    stream.on("data", () => {
      if (firstByteLogged) return;
      firstByteLogged = true;
      logger.debug(
        { path: target.pathname, ms: Date.now() - startedAt },
        "webapp proxy: first upstream byte",
      );
    });
    stream.on("error", (error) => {
      logger.warn({ error: String(error) }, "webapp proxy: stream failed");
      res.destroy();
    });
    stream.pipe(res);
  };
}

export function createWebappRouter(upstreamOverride?: string): Router {
  const router = Router();
  const upstream = upstreamOverride ?? getWebappConfig().upstream;

  // Account-switch reset endpoint (multi-account): the proxied app's
  // session rides HttpOnly cookies that browser JS cannot see or clear.
  // The listener in webapp/account-switch.ts navigates HERE first; this
  // handler wipes every cookie we can reach server-side and sends
  // Clear-Site-Data so the browser drops cache + storage + ALL cookies
  // for this origin (same mechanism as POST /auth/logout). Then the
  // browser lands on /webapp-signin/auto, which signs the tab in against
  // the NEW active server account.
  router.get("/webapp-signin/switch-reset", (_req, res) => {
    for (const cookie of _req.headers.cookie?.split(";") ?? []) {
      const name = cookie.split("=")[0]?.trim();
      if (!name) continue;
      res.append(
        "Set-Cookie",
        `${name}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
      );
      res.append(
        "Set-Cookie",
        `${name}=; Path=/; Domain=${_req.hostname}; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
      );
    }
    // Cache + cookies + storage: the app's own login state (llid, ps-*
    // slots) must not survive to hijack the next redemption — the exact
    // trap /auth/logout already guards against with this header.
    res.setHeader("Clear-Site-Data", '"cache", "cookies", "storage"');
    res.redirect(302, "/webapp-signin/auto");
  });

  router.use(proxyHandler(upstream));
  return router;
}
