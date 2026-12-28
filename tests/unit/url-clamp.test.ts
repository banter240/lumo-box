/**
 * url-clamp: same-origin preservation for the proxied web app.
 *
 * Pins the narrow predicate (what counts as an upstream first-label
 * rewrite) and the setter clamp (rewrite gets our host, everything else
 * untouched). Failure this guards against: the URL-object helpers turn
 * 127.0.0.1 -> lumo.0.0.1, which is not a valid URL.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  firstLabelTail,
  isFirstLabelRewrite,
  installUrlClamp,
} from "../../src/webapp/url-clamp.js";

describe("firstLabelTail", () => {
  it("returns everything after the first dot", () => {
    expect(firstLabelTail("192.168.178.69")).toBe("168.178.69");
    expect(firstLabelTail("myhost.example.org")).toBe("example.org");
  });

  it("returns undefined for single-label hosts", () => {
    expect(firstLabelTail("localhost")).toBeUndefined();
  });
});

describe("isFirstLabelRewrite", () => {
  const host = "192.168.178.69";

  it("recognizes the exact upstream rewrite shapes", () => {
    expect(isFirstLabelRewrite("lumo.168.178.69", host)).toBe(true);
    expect(isFirstLabelRewrite("account.168.178.69", host)).toBe(true);
    expect(isFirstLabelRewrite("mybox.168.178.69", host)).toBe(true);
  });

  it("recognizes localhost-tail fabrications (SSO/account redirects)", () => {
    // Built from ANY serving host via getAppUrlRelativeToOrigin(account):
    expect(isFirstLabelRewrite("account.localhost", host)).toBe(true);
    expect(isFirstLabelRewrite("lumo.localhost", host)).toBe(true);
    // Chain case: serving on lumo.localhost, stacked rewrite:
    expect(isFirstLabelRewrite("lumo.lumo.localhost", "lumo.localhost")).toBe(
      true,
    );
    expect(
      isFirstLabelRewrite("lumo.account.localhost", "lumo.localhost"),
    ).toBe(true);
  });

  it("rejects non-rewrites", () => {
    expect(isFirstLabelRewrite(host, host)).toBe(false); // same host
    expect(isFirstLabelRewrite("lumo.other.org", host)).toBe(false);
    expect(isFirstLabelRewrite("a.b.168.178.69", host)).toBe(false); // 2 labels
    expect(isFirstLabelRewrite(".168.178.69", host)).toBe(false); // empty label
    expect(isFirstLabelRewrite("localhost", "localhost")).toBe(false);
  });
});

describe("installUrlClamp (Node URL prototype)", () => {
  type ClampWin = typeof globalThis & { __boxUrlClamp?: boolean };
  const mkWin = (): ClampWin =>
    ({
      __boxUrlClamp: undefined,
      location: new URL("http://127.0.0.1:18080/u/6/"),
      URL,
    }) as unknown as ClampWin;

  // The clamp patches URL.prototype (shared per process). Restore the
  // pristine setters after the suite so other tests are unaffected.
  let originalHostname: PropertyDescriptor | undefined;
  let originalHost: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalHostname = Object.getOwnPropertyDescriptor(
      URL.prototype,
      "hostname",
    );
    originalHost = Object.getOwnPropertyDescriptor(URL.prototype, "host");
  });

  afterEach(() => {
    if (originalHostname) {
      Object.defineProperty(URL.prototype, "hostname", originalHostname);
    }
    if (originalHost) {
      Object.defineProperty(URL.prototype, "host", originalHost);
    }
  });

  it("clamps the guest-route rewrite back to our host", () => {
    const win = mkWin();
    installUrlClamp(win);
    // getAppUrlRelativeToOrigin on the guest route: constructs
    // URL('http://127.0.0.1:18080/guest') then assigns hostname =
    // 'lumo.0.0.1'. The clamp must hold our host, port and path intact.
    const u = new URL("http://127.0.0.1:18080/guest");
    u.hostname = "lumo.0.0.1";
    expect(u.hostname).toBe("127.0.0.1");
    expect(u.host).toBe("127.0.0.1:18080");
    expect(u.pathname).toBe("/guest");
    // Valid URL, no Location.replace throw:
    expect(u.href).toBe("http://127.0.0.1:18080/guest");
  });

  it("keeps an explicitly assigned port from a rewrite-shaped host", () => {
    const win = mkWin();
    installUrlClamp(win);
    const u = new URL("http://127.0.0.1:18080/");
    u.host = "lumo.0.0.1:9999";
    expect(u.host).toBe("127.0.0.1:9999");
  });

  it("leaves unrelated assignments untouched", () => {
    const win = mkWin();
    installUrlClamp(win);
    const u = new URL("http://127.0.0.1:18080/");
    u.hostname = "proton.me";
    expect(u.hostname).toBe("proton.me");
  });

  it("clamps localhost fabrications (lumo.localhost, account.localhost)", () => {
    const win = {
      __boxUrlClamp: undefined,
      location: new URL("http://localhost:18080/"),
      URL,
    } as unknown as ClampWin;
    installUrlClamp(win);
    const u = new URL("http://localhost:18080/guest");
    u.hostname = "lumo.localhost";
    expect(u.hostname).toBe("localhost");
    expect(u.port).toBe("18080");
    expect(u.pathname).toBe("/guest");
    const v = new URL("http://localhost:18080/");
    v.hostname = "anything.example";
    expect(v.hostname).toBe("anything.example");
  });

  it("is idempotent", () => {
    const win = mkWin();
    installUrlClamp(win);
    const desc1 = Object.getOwnPropertyDescriptor(URL.prototype, "hostname");
    installUrlClamp(win);
    const desc2 = Object.getOwnPropertyDescriptor(URL.prototype, "hostname");
    expect(desc2).toStrictEqual(desc1);
    // And the clamp still works exactly once (no double-wrapping).
    const u = new URL("http://127.0.0.1:18080/");
    u.hostname = "lumo.0.0.1";
    expect(u.hostname).toBe("127.0.0.1");
  });
});
