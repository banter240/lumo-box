import { describe, it, expect, afterEach } from "vitest";
import {
  broadcastEntry,
  recentEntries,
  setLogEntryVersion,
} from "../../src/app/log-broadcast.js";
import { VERSION } from "../../src/app/version.js";

describe("log entry version", () => {
  afterEach(() => setLogEntryVersion(undefined));

  it("stamps the version on live-log entries when set", () => {
    setLogEntryVersion(VERSION);
    broadcastEntry("info", ["hello"]);
    const entries = recentEntries();
    const last = entries[entries.length - 1];
    expect(last.msg).toBe("hello");
    expect(last.version).toBe(VERSION);
  });

  it("omits the version when the prefix feature is off", () => {
    setLogEntryVersion(undefined);
    broadcastEntry("info", ["no version"]);
    const entries = recentEntries();
    const last = entries[entries.length - 1];
    expect(last.msg).toBe("no version");
    expect(last.version).toBeUndefined();
  });
});
