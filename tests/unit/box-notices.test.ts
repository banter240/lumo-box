import { describe, it, expect } from "vitest";
import {
  buildOutputCapFooter,
  isBoxVoice,
  stripBoxVoice,
  MALFORMED_EXHAUSTED_FOOTER,
  MISROUTE_EXHAUSTED_FOOTER,
} from "../../src/lumo-client/box-notices.js";

describe("box-notices", () => {
  it("strips trailing exhausted-bounce footers from an assistant reply", () => {
    expect(stripBoxVoice(`Partial answer${MALFORMED_EXHAUSTED_FOOTER}`)).toBe(
      "Partial answer",
    );
    expect(stripBoxVoice(`Body text${MISROUTE_EXHAUSTED_FOOTER}`)).toBe(
      "Body text",
    );
  });

  it("strips trailing output-cap footers", () => {
    const footer = buildOutputCapFooter(undefined);
    expect(stripBoxVoice(`Some text${footer}`)).toBe("Some text");
  });

  it("drops whole-content box voices (legacy terse notes, footers alone)", () => {
    expect(
      stripBoxVoice(
        "[System] A tool call block contained invalid JSON and was not executed. Re-issue the call with syntactically valid JSON.",
      ),
    ).toBe("");
    expect(stripBoxVoice(MALFORMED_EXHAUSTED_FOOTER)).toBe("");
  });

  it("leaves ordinary prose that merely mentions [System] untouched", () => {
    const text = "The log line said [System] ready and then continued.";
    expect(stripBoxVoice(text)).toBe(text);
    const quoted =
      'He said "[System] The tool call above still contained invalid JSON" was wrong.';
    expect(stripBoxVoice(quoted)).toBe(quoted);
  });

  it("isBoxVoice matches box-generated voices by shape", () => {
    expect(isBoxVoice("[System] anything")).toBe(true);
    expect(isBoxVoice("[Lumo-Box] The tool loop was stopped")).toBe(true);
    expect(isBoxVoice("Note: your last message announced a tool action")).toBe(
      true,
    );
    expect(isBoxVoice("Let me check the health endpoint.")).toBe(false);
    expect(isBoxVoice("")).toBe(false);
  });
});
