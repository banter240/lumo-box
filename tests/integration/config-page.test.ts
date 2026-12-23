import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  beforeEach,
  afterEach,
} from "vitest";
import express from "express";
import type { Server } from "http";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createConfigRouter } from "../../src/api/routes/config.js";
import {
  setupAuthMiddleware,
  setupReadyMiddleware,
} from "../../src/api/middleware.js";
import { createUiSession, hasValidBearer } from "../../src/api/access.js";
import { setDataDir } from "../../src/app/paths.js";
import { getUpdatesConfig } from "../../src/app/config.js";
import { listen, closeServer } from "../helpers/listen.js";
import type { Application } from "../../src/app/index.js";
import { connect } from "net";

describe("config page", () => {
  let server: Server;
  let baseUrl: string;
  let tmpDir: string;
  let saved = false;
  let mockApp: Application;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "lumo-config-ui-"));
    setDataDir(tmpDir);
    mockApp = {
      isAuthenticated: () => false,
    } as unknown as Application;
    const app = express();
    app.use(express.json());
    app.use(setupAuthMiddleware("test-key"));
    app.use(setupReadyMiddleware(() => false));
    app.use(
      createConfigRouter(mockApp, {
        hasBearerAuth: (req) => hasValidBearer(req, "test-key"),
        onSaved: () => {
          saved = true;
        },
      }),
    );
    ({ server, baseUrl } = await listen(app));
  });

  afterAll(async () => {
    await closeServer(server);
    setDataDir(undefined);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    saved = false;
    writeFileSync(
      join(tmpDir, "config.yaml"),
      [
        "server:",
        '  apiKey: "super-secret-key"',
        "  enableWebSearch: false",
        "",
      ].join("\n"),
    );
  });

  afterEach(() => {
    saved = false;
  });

  it("serves the form without an API key", async () => {
    const res = await fetch(`${baseUrl}/config`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/html/);
    const html = await res.text();
    expect(html).toContain("leave blank to keep");
    expect(html).toContain("Prompts");
    expect(html).toContain("data-help");
    expect(html).toContain("extraBlock");
    expect(html).toContain("field.examples");
    expect(html).toContain("data-copy");
    expect(html).toContain("waitUntilUp");
    expect(html).toContain("location.reload()");
    expect(html).toContain("lumo-box-theme");
    expect(html).toContain("btn-default");
    expect(html).toContain("data-undo");
    expect(html).toContain("field.kind !== 'secret'");
    expect(html).toContain("data-cat");
    expect(html).toContain('href="/auth"');
    expect(html).toContain("github.com/banter240/lumo-box");
    expect(html).toContain("updateChip");
    expect(html).toContain("/v1/update");
    expect(html).toContain("lumo-box-config-saved");
    expect(html).toContain(
      "Reset all visible fields to defaults? This does not save",
    );
    expect(html).not.toContain("super-secret-key");
  });

  it("secret export requires bearer re-auth when not local", async () => {
    // fetch() (node >=18.19) discards a spoofed Host header, so raw
    // sockets carry the request — that is the only way to make the
    // server see a non-loopback Host from a loopback socket.
    const port = Number(new URL(baseUrl).port);
    const rawGet = (headers: string[][]) =>
      new Promise<string>((resolve, reject) => {
        const sock = connect(port, "127.0.0.1");
        sock.on("error", reject);
        let buf = "";
        sock.on("data", (chunk) => (buf += chunk.toString()));
        sock.on("end", () => resolve(buf));
        sock.on("connect", () => {
          const lines = headers.map(([k, v]) => `${k}: ${v}`).join("\r\n");
          sock.write(
            `GET /v1/config/export?secrets=true HTTP/1.1\r\nHost: box.lan:${port}\r\n${lines}\r\nConnection: close\r\n\r\n`,
          );
        });
      });

    const session = `lumo_box_ui=${createUiSession()}`;
    const body = await rawGet([["Cookie", session]]);
    expect(body).toContain("403");
    expect(body).not.toContain("super-secret-key");

    const wrongKey = await rawGet([
      ["Cookie", session],
      ["Authorization", "Bearer not-the-key"],
    ]);
    expect(wrongKey).toContain("403");

    const ok = await rawGet([
      ["Cookie", session],
      ["Authorization", "Bearer test-key"],
    ]);
    expect(ok).toContain("200");
    expect(ok).toContain("super-secret-key");

    const plain = await fetch(`${baseUrl}/v1/config/export?secrets=false`, {
      headers: { Cookie: session },
    });
    expect(plain.status).toBe(200);
    expect(JSON.stringify(await plain.json())).not.toContain(
      "super-secret-key",
    );
  });

  it("never returns the API key", async () => {
    const res = await fetch(`${baseUrl}/v1/config`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const dumped = JSON.stringify(body);
    expect(dumped).not.toContain("super-secret-key");
    const key = body.fields.find(
      (f: { path: string }) => f.path === "server.apiKey",
    );
    expect(key.kind).toBe("secret");
    expect(key.value).toBeNull();
    expect(body.current.server.apiKey).toBeNull();
  });

  it("refuses web edits of host-only settings (update source, executables, paths)", async () => {
    for (const changes of [
      { "updates.repository": "attacker/evil" },
      { "updates.dockerSocket": "/tmp/other.sock" },
      { "log.filePath": "/etc/cron.d/x" },
      { "log.target": "file" },
      { "log.streamDebug": true },
      { "log.messageContent": true },
      { "cli.log.target": "file" },
      { "server.host": "0.0.0.0" },
    ]) {
      const res = await fetch(`${baseUrl}/v1/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ changes }),
      });
      expect(res.status, Object.keys(changes)[0]).toBe(403);
    }
    const yaml = readFileSync(join(tmpDir, "config.yaml"), "utf8");
    expect(yaml).not.toContain("attacker/evil");
    expect(yaml).not.toContain("/bin/sh");

    const fields = (await (await fetch(`${baseUrl}/v1/config`)).json())
      .fields as Array<{ path: string; hostOnly?: boolean }>;
    expect(fields.find((f) => f.path === "updates.repository")?.hostOnly).toBe(
      true,
    );
    expect(
      fields.find((f) => f.path === "updates.channel")?.hostOnly,
    ).toBeUndefined();
  });

  it("import skips host-only settings", async () => {
    const snapshot = {
      $format: "lumo-box-config",
      version: "0.7.0",
      exportedAt: new Date().toISOString(),
      changes: {
        "updates.repository": "attacker/evil",
        "updates.channel": "dev",
      },
    };
    const res = await fetch(`${baseUrl}/v1/config/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ snapshot }),
    });
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.report.hostOnlySkipped).toContain("updates.repository");
    expect(readFileSync(join(tmpDir, "config.yaml"), "utf8")).toContain(
      "channel: dev",
    );
    expect(readFileSync(join(tmpDir, "config.yaml"), "utf8")).not.toContain(
      "attacker/evil",
    );
  });

  it("saves a toggle and keeps the existing API key", async () => {
    // Setting a value EQUAL to the default is a no-op (no override written),
    // so the test must toggle to the NON-default side to observe the save.
    const res = await fetch(`${baseUrl}/v1/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        changes: { "server.enableWebSearch": false, "server.apiKey": "" },
      }),
    });
    expect(res.status).toBe(200);
    const yaml = readFileSync(join(tmpDir, "config.yaml"), "utf8");
    expect(yaml).toContain("enableWebSearch: false");
    expect(yaml).toContain("super-secret-key");
  });

  it("hot-reloads updates.channel on save without restart", async () => {
    const res = await fetch(`${baseUrl}/v1/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ changes: { "updates.channel": "dev" } }),
    });
    expect(res.status).toBe(200);
    expect(getUpdatesConfig().channel).toBe("dev");
  });

  it("resets every override except the API key", async () => {
    writeFileSync(
      join(tmpDir, "config.yaml"),
      [
        "server:",
        '  apiKey: "super-secret-key"',
        "  port: 9999",
        "  enableWebSearch: true",
        "conversations:",
        "  enableSync: true",
        "",
      ].join("\n"),
    );

    const res = await fetch(`${baseUrl}/v1/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ resetAll: true }),
    });
    expect(res.status).toBe(200);
    const yaml = readFileSync(join(tmpDir, "config.yaml"), "utf8");
    expect(yaml).toContain("super-secret-key");
    expect(yaml).not.toContain("9999");
    expect(yaml).not.toContain("enableWebSearch");
    expect(yaml).not.toContain("enableSync");
  });
});
