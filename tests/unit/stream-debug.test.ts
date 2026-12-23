import { describe, it, expect } from "vitest";
import { suspectPhrase, scanForSuspect } from "../../src/app/stream-debug.js";

describe("stream-debug suspect phrase scan", () => {
  it("matches the client-visible abort phrase", () => {
    expect(
      suspectPhrase(
        "blah\nI ran into repeated errors while using my tools, so I had to stop. Please try rephrasing your question or try again in a moment.",
      ),
    ).toBe("ran into repeated errors");
  });

  it("matches the shorter fragments", () => {
    expect(suspectPhrase("Please try rephrasing your question")).toBe(
      "rephrasing your question",
    );
    expect(suspectPhrase("repeated errors while using my tools")).toBe(
      "repeated errors while using my tools",
    );
  });

  it("returns null for ordinary model text", () => {
    expect(suspectPhrase("Let me check the health endpoint.")).toBeNull();
    expect(suspectPhrase("")).toBeNull();
  });

  it("scanForSuspect never throws", () => {
    expect(() => scanForSuspect("x", "t")).not.toThrow();
    expect(() => scanForSuspect("ran into repeated errors", "t")).not.toThrow();
  });
});
