/**
 * Functional web-tool collision gate.
 *
 * dropCollidingClientTools handles NAME collisions (host generate_image vs
 * native generate_image). hasHostWebTools detects FUNCTIONAL duplicates:
 * a client that ships its own web fetch/search (OpenCode: `webfetch`,
 * `websearch`) must not ALSO see Lumo's native web_search/web_extract —
 * overlapping tools invite misrouted calls.
 *
 * The wire gate lives in client.ts (offerWebTools &&= !hasHostWebTools).
 */

import { describe, it, expect } from "vitest";
import {
  hasHostWebTools,
  selectNativeTools,
} from "../../src/lumo-client/native-tools.js";

const fn = (name: string) => ({ function: { name } });

describe("hasHostWebTools", () => {
  it("detects OpenCode webfetch/websearch", () => {
    expect(hasHostWebTools([fn("webfetch"), fn("bash")])).toBe(true);
    expect(hasHostWebTools([fn("read"), fn("websearch")])).toBe(true);
  });

  it("detects the desktop connector shape and wire aliases", () => {
    expect(hasHostWebTools([fn("browser__fetch")])).toBe(true);
    expect(hasHostWebTools([fn("web__fetch")])).toBe(true);
  });

  it("ignores non-web host tools and empty lists", () => {
    expect(hasHostWebTools(undefined)).toBe(false);
    expect(hasHostWebTools([])).toBe(false);
    expect(hasHostWebTools([fn("bash"), fn("read"), fn("edit")])).toBe(false);
    // Near-misses must NOT match (prefix creep).
    expect(hasHostWebTools([fn("websocket_status")])).toBe(false);
  });
});

describe("web gate integration shape (selectNativeTools still composes)", () => {
  it("keeps weather/stock/crypto separate from the web pair", () => {
    const tools = selectNativeTools({
      includeInternal: true,
      webSearch: true,
    });
    expect(tools).toContain("web_search");
    expect(tools).toContain("weather");
    // The caller (client.ts) drops ONLY web_search/web_extract via the
    // offerWebTools flag; weather/stock/cryptocurrency have no host
    // equivalents and ride along regardless.
  });
});
