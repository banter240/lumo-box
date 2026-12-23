import { describe, it, expect } from "vitest";
import { estimatePromptTokens } from "../../src/app/token-estimate.js";
import { TOKEN_ESTIMATE } from "../../src/app/const.js";
import { SERVER_SYSTEM_PROMPT_TOKEN_ESTIMATE } from "@lumo/llm/requestContextUsage.js";

describe("estimatePromptTokens", () => {
  it("divides UTF-8 bytes by the fitted bytes-per-token and adds the server prompt floor", () => {
    expect(TOKEN_ESTIMATE.BYTES_PER_TOKEN).toBeCloseTo(4.68, 2);
    expect(estimatePromptTokens(46_840)).toBe(
      Math.ceil(46_840 / TOKEN_ESTIMATE.BYTES_PER_TOKEN) +
        SERVER_SYSTEM_PROMPT_TOKEN_ESTIMATE,
    );
  });

  it("rounds partial tokens up", () => {
    expect(estimatePromptTokens(1)).toBe(
      1 + SERVER_SYSTEM_PROMPT_TOKEN_ESTIMATE,
    );
  });

  it("never returns less than the server prompt floor", () => {
    expect(estimatePromptTokens(0)).toBe(SERVER_SYSTEM_PROMPT_TOKEN_ESTIMATE);
  });
});
