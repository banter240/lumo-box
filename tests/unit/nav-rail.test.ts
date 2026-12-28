/**
 * Pins the DELIVERY of the docked sidebar inside the proxied web app.
 *
 * The proxied app serves a strict CSP — script-src 'self' + one upstream
 * hash, NO 'unsafe-inline' — which the proxy deliberately KEEPS (rewriteCsp
 * in webapp.ts). An inline <script> mount would therefore be silently
 * blocked, the shadow root never attached to #box-nav-host, and only the
 * :host background visible.
 */
import { describe, it, expect } from "vitest";

import express from "express";
import { listen } from "../helpers/listen.js";
import { createLumoBridgeRouter } from "../../src/api/routes/lumo-bridge.js";
import {
  BRIDGE_PREFIX,
  BRIDGE_NAV_PATH,
  BRIDGE_NAV_ROUTE,
} from "../../src/webapp/bridge-constants.js";
import { navMountSrc } from "../../src/webapp/nav-rail.js";
import { navMountJs } from "../../src/webapp/nav-shell.js";

const NAV_MOUNT_JS = navMountJs();

describe("nav mount delivery", () => {
  it("nav-rail references only the external mount — never an inline text blob", async () => {
    const { readFile } = await import("node:fs/promises");
    const src = await readFile("src/webapp/nav-rail.ts", "utf8");
    expect(src).not.toContain("NAV_MOUNT_JS");
    expect(src).not.toContain("mount.textContent");
    // The only <script> the rail may create is the external one (src=).
    expect(src).not.toMatch(/script>\s*\$\{/);
    expect(navMountSrc("abc123")).toBe(`${BRIDGE_NAV_PATH}?v=abc123`);
    expect(navMountSrc(undefined)).toBe(`${BRIDGE_NAV_PATH}?v=0`);
  });

  it("serves the SAME mount JS as the box pages embed, with no-store", async () => {
    const app = express();
    app.use(express.json());
    app.use(`/${BRIDGE_PREFIX}`, createLumoBridgeRouter());
    const { server, baseUrl } = await listen(app);
    try {
      const res = await fetch(`${baseUrl}${BRIDGE_NAV_PATH}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain(
        "application/javascript",
      );
      // Byte-identical to what /auth, /config, /logs embed inline (their
      // pages ship no CSP, so inline works THERE; the webapp needs this).
      expect(await res.text()).toBe(NAV_MOUNT_JS);
      // no-store: a rebuilt box must never serve a stale mount.
      expect(res.headers.get("cache-control")).toBe("no-store");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("omits the Lumo webapp entry and its empty category while the web app is disabled", () => {
    const on = navMountJs([], true);
    expect(on).toContain('data-id=\\"lumo\\"');
    expect(on).toContain('data-group=\\"proton\\"');
    const off = navMountJs([], false);
    expect(off).not.toContain('data-id=\\"lumo\\"');
    expect(off).not.toContain('data-group=\\"proton\\"');
  });

  it("the mount is self-contained: it finds #box-nav-host, nothing else", () => {
    // Guard against the mount silently growing a dependency on the
    // injector's globals — it runs as its OWN external script, possibly
    // BEFORE the injector's later statements finish initializing.
    expect(NAV_MOUNT_JS).toContain("getElementById('box-nav-host')");
    expect(NAV_MOUNT_JS).toContain("attachShadow");
  });

  it("the route lives under the bridge prefix, so the webapp catch-all can never swallow it", () => {
    // webapp.ts's BOX_PREFIXES exempts `/<BRIDGE_PREFIX>` from the proxy;
    // a sibling route MUST stay inside that family.
    expect(BRIDGE_NAV_PATH.startsWith(`/${BRIDGE_PREFIX}/`)).toBe(true);
    expect(BRIDGE_NAV_ROUTE).toBe("/nav.js");
  });
});
