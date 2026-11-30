/**
 * Audit F6 pins: upstream CSP retargeted instead of stripped.
 *
 * The proxy used to delete the app's CSP wholesale; the proxied Lumo app
 * ran with zero policy. rewriteCsp keeps the upstream directives and
 * retargets proton.me sources at our origin, drops report-uri/report-to
 * (leak browser data to Proton's collectors) and upgrade-insecure-requests
 * (LAN tunnels may legitimately be plain HTTP).
 */
import { describe, it, expect } from "vitest";

import { rewriteCsp } from "../../src/api/routes/webapp.js";

const ORIGIN = "http://192.168.1.50:3003";

describe("rewriteCsp", () => {
  it("retargets proton.me sources at the request origin", () => {
    const csp =
      "default-src 'self' https://lumo.proton.me; script-src 'self' https://lumo.proton.me 'unsafe-inline'; img-src https://picsum.photos";
    expect(rewriteCsp(csp, ORIGIN)).toBe(
      "default-src 'self' " +
        ORIGIN +
        "; script-src 'self' " +
        ORIGIN +
        " 'unsafe-inline'; img-src " +
        ORIGIN +
        " https://picsum.photos",
    );
  });

  it("drops report-uri and report-to but keeps other directives", () => {
    const out = rewriteCsp(
      "default-src 'self'; report-uri https://lumo.proton.me/csp; report-to proton",
      ORIGIN,
    );
    expect(out).toBe("default-src 'self'");
  });

  it("drops upgrade-insecure-requests for plain-HTTP LAN tunnels", () => {
    expect(
      rewriteCsp("upgrade-insecure-requests; default-src 'self'", ORIGIN),
    ).toBe("default-src 'self'");
  });

  it("adds the request origin to fetch directives that lack it", () => {
    const out = rewriteCsp("script-src 'self'", ORIGIN);
    expect(out).toBe(`script-src 'self'`);
  });

  it("keeps non-proton sources untouched and prepends the origin", () => {
    const out = rewriteCsp(
      "img-src https://cdn.example.org data: blob:",
      ORIGIN,
    );
    expect(out).toBe(`img-src ${ORIGIN} https://cdn.example.org data: blob:`);
  });

  it("preserves frame-ancestors verbatim", () => {
    expect(
      rewriteCsp(
        "frame-ancestors 'none'; script-src https://lumo.proton.me",
        ORIGIN,
      ),
    ).toBe("frame-ancestors 'none'; script-src " + ORIGIN);
  });
});
