/**
 * Origin the reply's generated-image link is built from: the browser-facing
 * host, including the reverse-proxy headers the HA ingress front sends.
 */

import { describe, it, expect } from "vitest";
import {
  buildRequestContext,
  imageBaseUrlFor,
} from "../../src/api/routes/shared.js";
import { RequestQueue } from "../../src/api/queue.js";

describe("imageBaseUrlFor", () => {
  it("uses the request host and http when nothing is forwarded", () => {
    expect(imageBaseUrlFor({ headers: { host: "box.local:3003" } })).toBe(
      "http://box.local:3003",
    );
  });

  it("prefers the forwarded host, proto and prefix (reverse proxy)", () => {
    expect(
      imageBaseUrlFor({
        headers: {
          host: "127.0.0.1:3004",
          "x-forwarded-host": "homeassistant.local:8123",
          "x-forwarded-proto": "https",
          "x-forwarded-prefix": "/api/hassio_ingress/abc/",
        },
      }),
    ).toBe("https://homeassistant.local:8123/api/hassio_ingress/abc");
  });

  it("keeps only the first value of a comma-separated header", () => {
    expect(
      imageBaseUrlFor({
        headers: { "x-forwarded-host": "a.example, b.example", host: "x" },
      }),
    ).toBe("http://a.example");
  });

  it("returns an empty string without any host", () => {
    expect(imageBaseUrlFor({ headers: {} })).toBe("");
  });
});

describe("buildRequestContext imageBaseUrl", () => {
  const deps = { queue: new RequestQueue(1) } as never;

  it("accepts a plain origin (and a path prefix)", () => {
    expect(
      buildRequestContext(deps, undefined, undefined, "https://ha.local:8123/api/hassio_ingress/x")
        .imageBaseUrl,
    ).toBe("https://ha.local:8123/api/hassio_ingress/x");
  });

  it("drops an origin that could break the markdown link", () => {
    expect(
      buildRequestContext(deps, undefined, undefined, "http://x/) injection")
        .imageBaseUrl,
    ).toBeUndefined();
    expect(
      buildRequestContext(deps, undefined, undefined, "javascript:alert(1)")
        .imageBaseUrl,
    ).toBeUndefined();
  });

  it("omits the base URL when none was given", () => {
    expect(buildRequestContext(deps, undefined).imageBaseUrl).toBeUndefined();
  });
});
