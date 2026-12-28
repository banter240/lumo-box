/**
 * Minimal shim for lib/lumo-api-client/index.ts
 *
 * The upstream barrel file imports many modules we don't have (core/client, core/network, etc).
 * This shim re-exports only what's needed by utils.ts and other local consumers.
 *
 * Source: https://github.com/ProtonMail/WebClients/blob/main/applications/lumo/src/app/lib/lumo-api-client/index.ts
 */

// Re-export types from the src-anchor types.ts (core/types no longer carries them)
export { type RequestId, Role, type Turn } from "../../types";
export { isTurn } from "./types.js";

// Deep-import funnels: src/ consumers must go through this barrel instead of
// reaching into lib/lumo-api-client/core/* (coupling point: 1 not 7), so an
// upstream layout change inside the vendored package is a one-file fix.
export { DEFAULT_LUMO_PUB_KEY, encryptTurns } from "./core/encryption.js";
export {
  generateRequestId,
  generateRequestKey,
  RequestEncryptionParams,
} from "./core/encryptionParams.js";
export type { LumoApiGenerationRequest, ToolName } from "../../types-api.js";
export type { GenerationResponseMessage } from "../../types-api.js";
export type { AesGcmCryptoKey } from "../../crypto/types.js";
export { postProcessTitle } from "./utils.js";
export {
  downsampleTo16kHzPCM16,
  int16ArrayToBase64,
} from "./core/realtime-audio.js";
