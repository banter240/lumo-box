import { describe, it, expect, afterEach } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadDefaultsYaml } from "../../src/app/config-file.js";
import {
  cleanConfigFile,
  cleanConfigText,
} from "../../src/app/config-clean.js";

afterEach(() => {
  delete process.env.BOX_DEPLOYMENT;
});

const defaults = loadDefaultsYaml();

describe("config clean", () => {
  it("drops unknown keys, keeps known values and comments", () => {
    const result = cleanConfigText(
      "# note\nlog:\n  level: debug\n  bogus: 1\nserver:\n  nope: true\n",
      defaults,
    );
    expect(result.removed).toEqual(["log.bogus", "server.nope"]);
    expect(result.invalid).toEqual([]);
    expect(result.changed).toBe(true);
    expect(result.text).toContain("# note");
    expect(result.text).toContain("level: debug");
    expect(result.text).not.toContain("bogus");
    expect(result.text).not.toContain("server:");
  });

  it("drops a leaf whose value fails the schema", () => {
    const result = cleanConfigText(
      "log:\n  level: 42\nserver:\n  apiModelName: mine\n",
      defaults,
    );
    expect(result.invalid).toEqual(["log.level"]);
    expect(result.text).not.toContain("level: 42");
    expect(result.text).toContain("apiModelName: mine");
  });

  it("drops values inside open-record maps that fail their shape", () => {
    const result = cleanConfigText(
      'server:\n  customTools:\n    modules:\n      mine:\n        enabled: "yes"\n      ok:\n        enabled: true\n',
      defaults,
    );
    expect(result.invalid).toEqual(["server.customTools.modules.mine"]);
    expect(result.text).toContain("ok:");
    expect(result.text).not.toContain("mine:");
  });

  it("lifts legacy sections instead of dropping them", () => {
    const result = cleanConfigText(
      "server:\n  pacing:\n    enabled: false\n  apiModelName: mine\n",
      defaults,
    );
    expect(result.removed).toEqual([]);
    expect(result.text).toContain("pacing:");
    expect(result.text).toContain("enabled: false");
  });

  it("drops unlocked keys of a hidden deployment section", () => {
    process.env.BOX_DEPLOYMENT = "ha-addon";
    const result = cleanConfigText(
      "webapp:\n  enabled: true\n  foo: 1\nupdates:\n  channel: dev\nlog:\n  level: debug\n",
      defaults,
    );
    expect(result.removed).toEqual(["webapp.foo", "updates.channel"]);
    expect(result.text).toContain("webapp:\n  enabled: true");
    expect(result.text).not.toContain("foo");
    expect(result.text).not.toContain("updates");
  });

  it("throws when the remaining config is still inconsistent", () => {
    expect(() =>
      cleanConfigText(
        "server:\n  defaultModelTier: lumo-max\n  allowedModels:\n    - lumo\n",
        defaults,
      ),
    ).toThrow(/still inconsistent/);
  });

  it("writes the cleaned file once and keeps the previous one as .bak", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-clean-"));
    try {
      const file = join(dir, "config.yaml");
      writeFileSync(file, "log:\n  level: debug\n  bogus: 1\n");
      const result = cleanConfigFile(file, defaults);
      expect(result?.changed).toBe(true);
      expect(result?.backup).toBe(true);
      expect(readFileSync(file, "utf8")).not.toContain("bogus");
      expect(existsSync(`${file}.bak`)).toBe(true);
      const again = cleanConfigFile(file, defaults);
      expect(again?.changed).toBe(false);
      expect(again?.backup).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a missing file alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "config-clean-"));
    try {
      expect(cleanConfigFile(join(dir, "config.yaml"), defaults)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
