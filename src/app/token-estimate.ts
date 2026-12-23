/**
 * Fallback prompt-size estimate: used only when a usage chunk carries no
 * prompt_tokens, and for /v1/responses when the provider sent none.
 * Derived from the UTF-8 byte length of the serialized request body.
 */

import { TOKEN_ESTIMATE } from "./const.js";
import { IMAGE_TOKEN_ESTIMATE } from "@lumo/llm/compaction/constants.js";
import { SERVER_SYSTEM_PROMPT_TOKEN_ESTIMATE } from "@lumo/llm/requestContextUsage.js";

export function estimatePromptTokens(utf8Bytes: number): number {
  return (
    Math.ceil(utf8Bytes / TOKEN_ESTIMATE.BYTES_PER_TOKEN) +
    SERVER_SYSTEM_PROMPT_TOKEN_ESTIMATE
  );
}

/** Upstream parity (llm/requestContextUsage.ts estimateRequestContextUsage):
 * image payloads count as a flat per-image estimate, not by base64 length. */
export function estimateImageTokens(images: number): number {
  return images * IMAGE_TOKEN_ESTIMATE;
}
