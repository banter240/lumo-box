/**
 * Client-side host of the shared lumo_box sidebar (nav-shell.ts) inside
 * the proxied Lumo app: drops in the same host div the lumo_box pages
 * embed, so the bar is byte-identical on both sides. Only the layout
 * shift differs (margins here, padding on the lumo_box pages).
 *
 * The mount script itself is DELIVERED DIFFERENTLY here: the proxied app
 * serves a strict CSP (retargeted at our origin, audit F6) whose
 * script-src allows only 'self' — no inline scripts. An inline
 * <script>text</script> element is therefore silently blocked and the
 * host div stays empty (the "empty grey bar" bug). Instead the rail
 * loads the SAME mount JS as an external script from the box's own
 * /lumo-bridge/nav.js route: same origin, so the identical policy entry
 * that admits the injector bundle (script-src 'self') admits the mount.
 *
 * navMountSrc() is the pure, testable half of that delivery: it builds
 * the cache-busted URL for the external mount (the server stamps the
 * build commit over window.__boxBuild at bundle time, see
 * scripts/build-webapp.mjs).
 */

import { renderWebappNavHost } from "./nav-shell.js";
import { BRIDGE_NAV_PATH } from "./bridge-constants.js";

declare global {
  interface Window {
    /** Build commit stamp baked in at bundle time; cache-busts the
     * external nav mount across rebuilds. */
    __boxBuild?: string;
  }
}

/** Build commit, resolved by esbuild `define` at bundle time (see
 * scripts/build-webapp.mjs). Outside a bundle (unit tests, tsx dev
 * runs) it falls back to "dev" — the mount route is no-store anyway. */
export const BOX_BUILD: string =
  typeof __BOX_BUILD__ !== "undefined" ? __BOX_BUILD__ : "dev";

declare const __BOX_BUILD__: string | undefined;

/** URL of the external mount script, cache-busted by build commit. */
export function navMountSrc(build: string | undefined): string {
  return `${BRIDGE_NAV_PATH}?v=${build ?? "0"}`;
}

(function () {
  "use strict";
  // Import-safe outside browsers (unit tests import this module for
  // navMountSrc); in the page the rail only ever runs top-level.
  if (typeof window === "undefined") return;
  if (window.top !== window) return;

  // Layout shift for THIS host; the bar itself is styled inside its shadow.
  const APP_LAYOUT_CSS = `
    body { margin-left: 52px; transition: margin-left .16s ease; }
    body.box-nav-expanded { margin-left: 200px; }
    @media (max-width: 640px) { #box-nav-host { display: none; } body { margin-left: 0; } }
  `;

  const style = document.createElement("style");
  style.textContent = APP_LAYOUT_CSS;

  const host = document.createElement("div");
  host.innerHTML = renderWebappNavHost();

  // External, never inline: inline scripts never run under the proxied
  // app's CSP. The route is no-store; the ?v= additionally defeats shared
  // caches that ignore no-store, and changes across rebuilds.
  const mount = document.createElement("script");
  mount.src = navMountSrc(BOX_BUILD);

  const add = () => {
    document.head.append(style);
    // Host first: the external mount looks up #box-nav-host on execution,
    // and it cannot execute before this append (loading starts here).
    document.body.append(host.firstElementChild!, mount);
  };
  if (document.body) add();
  else document.addEventListener("DOMContentLoaded", add, { once: true });
})();
