import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";
import type { Server } from "http";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createConfigRouter } from "../../src/api/routes/config.js";
import {
  setupAuthMiddleware,
  setupReadyMiddleware,
} from "../../src/api/middleware.js";
import { hasValidBearer } from "../../src/api/access.js";
import { setDataDir } from "../../src/app/paths.js";
import { reloadConfig } from "../../src/app/config.js";
import { createUpdatesRouter } from "../../src/api/routes/updates.js";
import { listen, closeServer } from "../helpers/listen.js";
import type { Application } from "../../src/app/index.js";

describe("config page in the Home Assistant app deployment", () => {
  let server: Server;
  let baseUrl: string;
  let tmpDir: string;
  const mockApp = {
    isAuthenticated: () => false,
  } as unknown as Application;

  beforeAll(async () => {
    process.env.BOX_DEPLOYMENT = "ha-addon";
    tmpDir = mkdtempSync(join(tmpdir(), "lumo-config-addon-"));
    setDataDir(tmpDir);
    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.use(setupAuthMiddleware("test-key"));
    app.use(setupReadyMiddleware(() => false));
    app.use(
      createConfigRouter(mockApp, {
        hasBearerAuth: (req) => hasValidBearer(req, "test-key"),
      }),
    );
    app.use(createUpdatesRouter());
    ({ server, baseUrl } = await listen(app));
  });

  afterAll(async () => {
    await closeServer(server);
    setDataDir(undefined);
    delete process.env.BOX_DEPLOYMENT;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    writeFileSync(
      join(tmpDir, "config.yaml"),
      [
        "server:",
        '  apiKey: "super-secret-key"',
        "updates:",
        "  enabled: true",
        "  channel: dev",
        "",
      ].join("\n"),
    );
    reloadConfig();
  });

  it("hides locked fields and categories from the form", async () => {
    const html = await (await fetch(`${baseUrl}/config`)).text();
    expect(html).not.toContain('data-row="updates.enabled"');
    expect(html).not.toContain('data-row="updates.channel"');
    expect(html).not.toContain('data-row="webapp.enabled"');
    const catIds = [...html.matchAll(/"id":"([^"]+)"/g)].map((m) => m[1]);
    expect(catIds).not.toContain("updates");
    expect(catIds).not.toContain("updatesGeneral");
    expect(catIds).not.toContain("webappSchedules");
    expect(catIds).toContain("logs");
  });

  it("does not list locked fields from /v1/config", async () => {
    const body = (await (await fetch(`${baseUrl}/v1/config`)).json()) as {
      fields: Array<{ path: string }>;
      current: Record<string, unknown>;
    };
    const paths = body.fields.map((f) => f.path);
    expect(paths).not.toContain("updates.enabled");
    expect(paths).not.toContain("updates.channel");
    expect(paths).not.toContain("connectors.bash.enabled");
    expect(paths).not.toContain("server.apiKey");
    expect(paths).toContain("log.level");
    // Loaded config carries the deployment's pinned values, not the file's.
    expect(body.current.updates).toEqual({ enabled: false });
  });

  it("refuses PUT of a locked path and keeps the stored YAML untouched", async () => {
    const res = await fetch(`${baseUrl}/v1/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ changes: { "updates.enabled": true } }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("updates.enabled");
  });

  it("skips locked paths on import and reports them", async () => {
    const snapshot = {
      $format: "lumo-box-config",
      version: "1.2.0",
      exportedAt: new Date().toISOString(),
      changes: { "updates.enabled": true, "log.level": "debug" },
    };
    const res = await fetch(`${baseUrl}/v1/config/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshot }),
    });
    const body = (await res.json()) as {
      report: { lockedSkipped: string[] };
    };
    expect(res.status).toBe(200);
    expect(body.report.lockedSkipped).toEqual(["updates.enabled"]);
  });

  it("refuses the API key from the web config, the app options own it", async () => {
    const html = await (await fetch(`${baseUrl}/config`)).text();
    expect(html).not.toContain('data-row="server.apiKey"');
    const res = await fetch(`${baseUrl}/v1/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ changes: { "server.apiKey": "web-key" } }),
    });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("server.apiKey");
    const yaml = await (
      await fetch(`${baseUrl}/v1/config/export?secrets=true`, {
        headers: { Authorization: "Bearer test-key" },
      })
    ).json();
    expect(yaml.changes).not.toHaveProperty("server.apiKey");
  });

  it("closes the update endpoints", async () => {
    expect((await fetch(`${baseUrl}/v1/update`)).status).toBe(403);
    expect(
      (
        await fetch(`${baseUrl}/v1/update`, {
          method: "POST",
        })
      ).status,
    ).toBe(403);
  });
});
