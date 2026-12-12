/**
 * Same-origin clamp for the proxied Lumo webapp — URL-object layer only.
 *
 * Why this exists (headless delta, no upstream counterpart — upstream never
 * runs on foreign hosts): the SPA derives "sibling" URLs from the serving
 * host by swapping the first hostname label. On Proton's deployment
 * (app.lumo.proton.me -> lumo-api.proton.me) that is correct; on any other
 * host the URL-OBJECT helpers (packages/shared/lib/helpers/url.ts:
 * getApiSubdomainUrl, getAppUrlRelativeToOrigin) fabricate dead hosts by
 * assigning `url.hostname = "<subdomain>.<tail>"`:
 *   127.0.0.1 -> lumo.0.0.1   (invalid IPv4: navigation fails)
 *   192.168.178.69 -> lumo.168.178.69
 *
 * Scope — exactly one attack surface, everything else is handled elsewhere:
 *   - STRING-built sibling URLs (getAppHref, apps/helper.ts): patched at the
 *     SOURCE by the proxy (webapp.ts patchAppHrefHostRewrite). Client-side
 *     interception is impossible: Location members are [LegacyUnforgeable]
 *     and navigation sinks cannot be wrapped (strict-mode assignment throws
 *     and would kill the whole injector init).
 *   - The HOST GATE (webapp.ts isSameOriginSafeHost): navigations are only
 *     allowed on hosts this clamp can make safe (localhost, *.localhost, IPs).
 *   - This file: only the URL.prototype hostname/host setters, so
 *     same-origin-looking URL objects built by the app never carry a
 *     fabricated host — they keep ours (ports/path/query preserved).
 *
 * The predicate is deliberately narrow (isFirstLabelRewrite): third-party
 * hosts are never rewritten. Idempotent via a branded descriptor.
 *
 * Installed from lumo-inject.ts BEFORE the app bundle executes (blocking
 * script right after <head>). Pure predicates exported for tests.
 */

/** Tail of a host after its first DNS label; undefined for single-label. */
export function firstLabelTail(host: string): string | undefined {
  const i = host.indexOf(".");
  return i === -1 ? undefined : host.slice(i + 1);
}

/**
 * True when `candidate` is a host the upstream URL-object helpers would
 * fabricate from `ourHost`: they swap or stack labels while keeping either
 * OUR tail or the .localhost tail. Shapes covered:
 *   lumo.0.0.1        from 127.0.0.1
 *   account.localhost from 127.0.0.1 or any host (SSO account redirect)
 *   lumo.lumo.localhost chaining when already served on lumo.localhost
 * Rule: candidate != ourHost, its tail is our tail OR "localhost", and the
 * remainder is 1-2 simple labels. Legit third-party hosts never share our
 * tail and never end in .localhost (that TLD only resolves on the local
 * machine — by definition nobody real uses it in a browser assignment).
 */
export function isFirstLabelRewrite(
  candidate: string,
  ourHost: string,
): boolean {
  if (candidate === ourHost) return false;
  const tail = firstLabelTail(ourHost);
  const endsWithLocalhost = /(^|\.)localhost$/.test(candidate);
  if (!tail && !endsWithLocalhost) return false;
  const acceptable =
    tail !== undefined && candidate.endsWith("." + tail) ? "." + tail : null;
  if (!acceptable && !endsWithLocalhost) return false;
  const head = acceptable
    ? candidate.slice(0, candidate.length - acceptable.length)
    : candidate.slice(0, candidate.length - ".localhost".length);
  // Against our real tail (IP/foreign domain): exactly one new label (the
  // swap) — a.b.<our-tail> is never a helper fabrication. Against a
  // .localhost tail (serving on *.localhost or SSO fabrications), stacking
  // happens (lumo.lumo.localhost), so up to two labels are accepted there.
  const dots = head.match(/\./g)?.length ?? 0;
  const tailIsLocalhost = acceptable === ".localhost" || endsWithLocalhost;
  if (dots > (tailIsLocalhost ? 1 : 0)) return false;
  return head.length > 0 && !head.startsWith(".") && !head.endsWith(".");
}

/** Strip :port (safe here: our predicate needs dotted hosts only). */
export const withoutPort = (host: string): string => {
  const i = host.lastIndexOf(":");
  return i === -1 ? host : host.slice(0, i);
};

type WindowWithClamp = typeof globalThis & { __boxUrlClamp?: boolean };

/** Install the prototype clamp. Idempotent; browser top windows only.
 * No-op on single-label hosts (upstream path-prefix mode is same-origin
 * there already — zero behavioral delta). */
export function installUrlClamp(win: WindowWithClamp = window): void {
  if (win.__boxUrlClamp) return;
  win.__boxUrlClamp = true;
  const ourHost = win.location.hostname;
  if (!firstLabelTail(ourHost)) return;

  type WrappedDesc = PropertyDescriptor & { __boxClamped?: boolean };
  for (const prop of ["hostname", "host"] as const) {
    const current = Object.getOwnPropertyDescriptor(win.URL.prototype, prop) as
      WrappedDesc | undefined;
    if (current?.__boxClamped) continue; // already installed
    const desc = current as PropertyDescriptor & {
      get(): string;
      set(v: string): void;
    };
    if (!desc || typeof desc.set !== "function") continue;
    const wrapped: WrappedDesc = {
      ...desc,
      set(value: string) {
        const assigned = withoutPort(String(value));
        if (isFirstLabelRewrite(assigned, ourHost)) {
          // Keep the app same-origin: our hostname, their port/path/query.
          // `host` assignments may carry an explicit port — preserve it.
          desc.set.call(
            this,
            prop === "host" ? value.replace(assigned, ourHost) : ourHost,
          );
          return;
        }
        desc.set.call(this, value);
      },
    };
    wrapped.__boxClamped = true;
    Object.defineProperty(win.URL.prototype, prop, wrapped);
  }
  // Deliberately NOTHING ELSE: no navigation wrapping (Location members are
  // [LegacyUnforgeable] — assignment throws and would kill the injector
  // init), no string clamping (server-side bundle patch owns that layer).
  // One file, one surface.
}

// Self-install in browser contexts (the injector bundle imports this top
// level, before the app bundle runs). Test environments import the pure
// functions only and never trigger this branch (no real window top).
if (typeof window !== "undefined" && window.top === window) {
  installUrlClamp(window as WindowWithClamp);
}
