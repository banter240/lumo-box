/**
 * Integration tests for /health and /v1/models endpoints
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createTestServer, type TestServer } from "../helpers/test-server.js";

let ts: TestServer;

beforeAll(async () => {
  ts = await createTestServer("success");
});

afterAll(async () => {
  await ts.close();
});

describe("GET /health", () => {
  it("returns ok status with queue info", async () => {
    const res = await fetch(`${ts.baseUrl}/health`);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.status).toBe("ok");
    expect(body.version).toEqual(expect.any(String));
    expect(body.queue).toEqual({ size: 0, pending: 0 });
    expect(body.auth).toEqual({ available: false });
    expect(body.update).toMatchObject({
      available: expect.any(Boolean),
      current: expect.any(String),
    });
  });

  // Audit F7 pin: box-owned pages must refuse framing and plugin embedding.
  it("sets X-Frame-Options DENY and a frame-ancestors CSP", async () => {
    const res = await fetch(`${ts.baseUrl}/health`);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("content-security-policy")).toBe(
      "frame-ancestors 'none'; object-src 'none'",
    );
  });
});

describe("GET /v1/models", () => {
  it("returns the list of allowed model tiers", async () => {
    const res = await fetch(`${ts.baseUrl}/v1/models`);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.object).toBe("list");
    expect(body.data.length).toBeGreaterThanOrEqual(1);
    expect(body.data[0].object).toBe("model");
    expect(body.data[0].owned_by).toBe("proton");
  });

  it("advertises the tier models from config.allowedModels", async () => {
    const res = await fetch(`${ts.baseUrl}/v1/models`);
    const body = await res.json();
    const ids = body.data.map((m: { id: string }) => m.id);
    // Built-ins from config.defaults.yaml come first (in order).
    expect(ids.slice(0, 4)).toEqual([
      "lumo",
      "lumo-lite",
      "lumo-max",
      "apertus-15",
    ]);
    // Every allowed model gets a -thinking variant, either auto-generated
    // (reasoning.autoVariants) or from local extraModels — order varies.
    for (const id of [
      "lumo-thinking",
      "lumo-lite-thinking",
      "lumo-max-thinking",
      "apertus-15-thinking",
    ]) {
      expect(ids).toContain(id);
    }
  });
});

describe("GET /v1/models/:id", () => {
  it("returns a single advertised model", async () => {
    const res = await fetch(`${ts.baseUrl}/v1/models/lumo-max`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.id).toBe("lumo-max");
    expect(body.owned_by).toBe("proton");
  });

  it("returns 404 for an unknown model", async () => {
    const res = await fetch(`${ts.baseUrl}/v1/models/gpt-4`);
    expect(res.status).toBe(404);
  });
});
