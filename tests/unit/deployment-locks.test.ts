import { describe, it, expect, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  walkConfigFields,
  resetAllEdits,
} from "../../src/app/config-editor.js";
import { CONFIG_CATEGORIES } from "../../src/app/config-editor-copy.js";
import { loadDefaultsYaml } from "../../src/app/config-file.js";
import {
  activeDeploymentLocks,
  filterHiddenCategories,
  isLockedPath,
  isLockedSection,
  sanitizeUserConfigForDeployment,
  withoutLockedChanges,
} from "../../src/app/deployment-locks.js";
import { PINNED } from "../../ha-addon/lumo-box/config-gen.mjs";
import { expandLocks, loadLocks } from "../../ha-addon/lumo-box/locks.mjs";
import {
  renderNavHost,
  renderWebappNavHost,
} from "../../src/webapp/nav-shell.js";

const ROOT = resolve(__dirname, "../..");
const all = JSON.parse(
  readFileSync(
    resolve(ROOT, "ha-addon/lumo-box/deployment-locks.json"),
    "utf8",
  ),
) as {
  flags: Record<string, { hide?: string[]; lock?: Record<string, unknown> }>;
  deployments: Record<string, string[]>;
};

afterEach(() => {
  delete process.env.BOX_DEPLOYMENT;
});

describe("deployment-locks.json invariants", () => {
  const defaults = loadDefaultsYaml();
  const leafPaths = new Set(
    walkConfigFields(defaults, {}).map((field) => field.path),
  );

  it("every lock and managed path is a leaf of config.defaults.yaml", () => {
    for (const [flagName, flag] of Object.entries(all.flags)) {
      for (const path of Object.keys(flag.lock ?? {})) {
        expect(leafPaths.has(path), `${flagName}: ${path}`).toBe(true);
      }
      for (const path of (flag as { managed?: string[] }).managed ?? []) {
        expect(leafPaths.has(path), `${flagName} managed: ${path}`).toBe(true);
      }
    }
  });

  it("every hidden section is a top-level config key", () => {
    for (const [flagName, flag] of Object.entries(all.flags)) {
      for (const section of flag.hide ?? []) {
        expect(defaults, `${flagName}: ${section}`).toHaveProperty(section);
      }
    }
  });

  it("every hidden section pins a path under itself", () => {
    for (const [flagName, flag] of Object.entries(all.flags)) {
      for (const section of flag.hide ?? []) {
        const locked = Object.keys(flag.lock ?? {}).some(
          (path) => path === section || path.startsWith(`${section}.`),
        );
        expect(locked, `${flagName}: ${section} has no lock`).toBe(true);
      }
    }
  });

  it("deployments only name existing flags", () => {
    for (const [name, flags] of Object.entries(all.deployments)) {
      expect(flags.length, `${name} lists no flags`).toBeGreaterThan(0);
      for (const flagName of flags) {
        expect(all.flags, `${name}: ${flagName}`).toHaveProperty(flagName);
      }
    }
  });

  it("no two flags lock the same path to different values", () => {
    const seen = new Map<string, { flag: string; value: string }>();
    for (const [flagName, flag] of Object.entries(all.flags)) {
      for (const [path, value] of Object.entries(flag.lock ?? {})) {
        const key = JSON.stringify(value);
        const prior = seen.get(path);
        if (prior) {
          expect(prior.value, `${path}: ${prior.flag} vs ${flagName}`).toBe(
            key,
          );
        } else {
          seen.set(path, { flag: flagName, value: key });
        }
      }
    }
  });

  it("matches the app glue's PINNED map for the ha-addon deployment", () => {
    expect(PINNED).toEqual(expandLocks(loadLocks("ha-addon")));
  });
});

describe("deployment lock application", () => {
  it("leaves config untouched without a selector", () => {
    const user = { updates: { enabled: true }, log: { level: "debug" } };
    expect(sanitizeUserConfigForDeployment(user)).toBe(user);
    expect(isLockedPath("updates.enabled")).toBe(false);
    expect(activeDeploymentLocks()).toEqual({
      hiddenSections: [],
      locks: {},
      managed: [],
    });
  });

  it("applies a deployment's flags together", () => {
    process.env.BOX_DEPLOYMENT = "ha-addon";
    const user = {
      updates: { enabled: true, channel: "dev" },
      webapp: { enabled: true },
      connectors: { bash: { enabled: true, policy: "auto_approve" } },
      server: { apiKey: "k", port: 9999, tls: { enabled: "off" } },
    };
    const sanitized = sanitizeUserConfigForDeployment(user);
    // Stale user values are dropped; only the locked leaves come back.
    expect(sanitized.updates).toEqual({ enabled: false });
    expect(sanitized.webapp).toEqual({ enabled: false });
    expect(sanitized.connectors).toEqual({
      bash: { enabled: false },
      filesystem: { enabled: false },
    });
    expect(sanitized.server).toMatchObject({
      apiKey: "k",
      port: 3003,
      tls: { enabled: "on" },
      apiHttp: { enabled: true },
      apiPort: 3004,
    });
    expect(user.updates).toBeDefined();
  });

  it("composes flags by name and in a comma list", () => {
    process.env.BOX_DEPLOYMENT = "no-updates";
    expect(isLockedPath("updates.enabled")).toBe(true);
    expect(isLockedPath("webapp.enabled")).toBe(false);
    expect(isLockedPath("server.tls.enabled")).toBe(false);

    process.env.BOX_DEPLOYMENT = "no-webapp, ha-network";
    expect(isLockedPath("webapp.enabled")).toBe(true);
    expect(isLockedPath("server.apiPort")).toBe(true);
    expect(isLockedPath("updates.enabled")).toBe(false);
  });

  it("refuses changes and resets of locked paths", () => {
    process.env.BOX_DEPLOYMENT = "ha-addon";
    expect(isLockedPath("updates.enabled")).toBe(true);
    expect(isLockedPath("updates.channel")).toBe(true);
    expect(isLockedPath("log.level")).toBe(false);
    // The app config page owns the API key in an app install.
    expect(isLockedPath("server.apiKey")).toBe(true);
    const { changes, skipped } = withoutLockedChanges({
      "log.level": "debug",
      "updates.enabled": true,
    });
    expect(changes).toEqual({ "log.level": "debug" });
    expect(skipped).toEqual(["updates.enabled"]);
  });

  it("hides categories of hidden sections, including children", () => {
    process.env.BOX_DEPLOYMENT = "ha-addon";
    const visible = filterHiddenCategories(CONFIG_CATEGORIES).map((c) => c.id);
    expect(visible).not.toContain("updates");
    expect(visible).not.toContain("updatesGeneral");
    expect(visible).not.toContain("webapp");
    expect(visible).not.toContain("webappSchedules");
    expect(visible).not.toContain("connectorsBash");
    expect(visible).toContain("serverGeneral");
    expect(visible).toContain("logs");
  });

  it("drops the update action from the navigation", () => {
    expect(renderNavHost("config", undefined, false)).toContain(
      'data-actions="theme updates restart shutdown lock"',
    );
    expect(renderWebappNavHost()).toContain(
      'data-actions="theme updates restart shutdown"',
    );
    process.env.BOX_DEPLOYMENT = "ha-addon";
    const disabled = isLockedSection("updates") ? (["updates"] as const) : [];
    expect(renderNavHost("config", undefined, false, [...disabled])).toContain(
      'data-actions="theme restart shutdown lock"',
    );
    expect(renderWebappNavHost([...disabled])).toContain(
      'data-actions="theme restart shutdown"',
    );
  });

  it("resetAll keeps locked paths out of the reset list", () => {
    process.env.BOX_DEPLOYMENT = "ha-addon";
    const edits = resetAllEdits(loadDefaultsYaml());
    const locked = Object.keys(activeDeploymentLocks().locks);
    for (const path of locked) {
      expect(edits.resets).not.toContain(path);
    }
    expect(edits.resets).toContain("log.level");
  });
});
