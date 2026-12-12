/**
 * Defaults sanity: config.defaults.yaml must not only parse (covered by
 * config-validation) but ship values we would actually run. Catches
 * accidental edits that are schema-valid but operationally wrong.
 */

import { describe, it, expect } from "vitest";
import { loadDefaultsYaml } from "../../src/app/config-file.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = Record<string, any>;
const at = (obj: Any, path: string): unknown =>
  path.split(".").reduce<unknown>((acc, k) => {
    if (acc === null || typeof acc !== "object") return undefined;
    return (acc as Any)[k];
  }, obj);

const defaults = loadDefaultsYaml();

describe("shipped defaults sanity", () => {
  it("pacing is on with human-scale intervals", () => {
    expect(at(defaults, "server.pacing.enabled")).toBe(true);
    const min = at(defaults, "server.pacing.minIntervalMs");
    expect(typeof min).toBe("number");
    expect(min as number).toBeGreaterThanOrEqual(500);
    expect(at(defaults, "server.pacing.concurrency")).toBe("staggered");
  });

  it("security-critical connectors stay off by default", () => {
    expect(at(defaults, "connectors.filesystem.enabled")).toBe(false);
    expect(at(defaults, "connectors.bash.enabled")).toBe(false);
    expect(at(defaults, "connectors.browser.enabled")).toBe(false);
    // Writes are the dangerous half; ask/deny even when enabled manually
    // with roots present is the expectation the docs state.
    expect(at(defaults, "connectors.filesystem.write")).not.toBe("auto");
    expect(at(defaults, "connectors.bash.policy")).not.toBe("auto");
  });

  it("server binds localhost only by default", () => {
    expect(at(defaults, "server.host")).toBe("127.0.0.1");
  });

  it("auth does not ship a default secret material", () => {
    const key = at(defaults, "server.apiKey");
    // The example key ships as placeholder; it must LOOK like one.
    expect(typeof key).toBe("string");
    expect(String(key)).toMatch(/secret|placeholder|your|change/i);
  });

  it("approvals time out long enough for a human to react", () => {
    const sec = at(defaults, "connectors.approvals.timeoutSec") as number;
    expect(sec).toBeGreaterThanOrEqual(60);
  });
});
