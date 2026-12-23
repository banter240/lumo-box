/**
 * Outbound privacy guard (Stage 1: patterns). Wraps the synced Rust crate
 * crates/lumo-privacy through its napi seam in the native addon.
 *
 * Everything sent to Lumo is masked on the outbound copy only (placeholders
 * like `<EMAIL_ADDRESS_1>`); the same value gets the same placeholder within
 * a conversation (its vault). Placeholders in the reply (text, reasoning,
 * tool-call arguments) are swapped back, so tools and the user see the real
 * values. Persisted history never carries placeholders: masking runs on the
 * request copy inside runCompletion, after compaction/injection and before
 * encryption.
 */
import { BoundedMap } from "../app/bounded-map.js";
import { getPrivacyConfig, type PrivacyConfig } from "../app/config.js";
import { loadNativeAddon } from "../app/native-addon.js";
import type { FunctionTool } from "../proton/chat-completions-body.js";
import { Role, type Turn } from "./types.js";

interface NativeGuard {
  mask(text: string): string;
  maskJson(text: string): string;
  maskValue(value: unknown, keys?: boolean): unknown;
  unmask(text: string, json?: boolean): string;
}

interface NativeGuardCtor {
  new (config?: Partial<PrivacyConfig>): NativeGuard;
}

interface NativeStream {
  push(chunk: string): string;
  flush(): string;
}

interface NativeStreamCtor {
  new (guard: NativeGuard): NativeStream;
}

interface PrivacyAddon {
  PrivacyGuard: NativeGuardCtor;
  PrivacyStream: NativeStreamCtor;
}

let addon: PrivacyAddon | undefined;

function nativeAddon(): PrivacyAddon {
  if (addon) return addon;
  const raw = loadNativeAddon();
  const PrivacyGuard = raw.PrivacyGuard;
  const PrivacyStream = raw.PrivacyStream;
  if (typeof PrivacyGuard !== "function" || typeof PrivacyStream !== "function") {
    throw new Error(
      "Native addon lacks the privacy guard exports — rebuild the addon: npm run build:addon",
    );
  }
  addon = {
    PrivacyGuard: PrivacyGuard as NativeGuardCtor,
    PrivacyStream: PrivacyStream as NativeStreamCtor,
  };
  return addon;
}

/** One guard per conversation, bounded like the other per-conversation
 * bookkeeping maps. A request without a conversation id gets its own
 * ephemeral guard (still restores its own placeholders). */
const MAX_CONVERSATION_GUARDS = 2_000;
/** Config fingerprint → guard, so a config change replaces stale guards. */
const conversationGuards = new BoundedMap<string, { guard: NativeGuard; key: string }>(
  MAX_CONVERSATION_GUARDS,
);

function configFingerprint(cfg: PrivacyConfig): string {
  return JSON.stringify([cfg.entities, cfg.deny, cfg.allow]);
}

function makeGuard(cfg: PrivacyConfig): NativeGuard {
  const { PrivacyGuard } = nativeAddon();
  return new PrivacyGuard({
    entities: cfg.entities,
    deny: cfg.deny,
    allow: cfg.allow,
  });
}

/** The guard for one request: shared by conversation id so placeholders stay
 * stable across turns, ephemeral otherwise. */
export function privacyGuardFor(conversationId?: string): NativeGuard {
  const cfg = getPrivacyConfig();
  const key = configFingerprint(cfg);
  if (!conversationId) return makeGuard(cfg);
  const cached = conversationGuards.get(conversationId);
  if (cached && cached.key === key) return cached.guard;
  const guard = makeGuard(cfg);
  conversationGuards.set(conversationId, { guard, key });
  return guard;
}

export function __resetPrivacyGuardsForTest(): void {
  conversationGuards.clear();
  addon = undefined;
}

/** Mask the outbound copy of the turns. Tool-call frames are masked as JSON
 * (escapes must not hide a value), plain turn content as text. Input turns are
 * never mutated: the caller's history stays raw. */
export function maskTurns(guard: NativeGuard, turns: Turn[]): Turn[] {
  return turns.map((turn) => {
    if (typeof turn.content !== "string" || turn.content.length === 0) {
      return turn;
    }
    const content =
      turn.role === Role.ToolCall
        ? guard.maskJson(turn.content)
        : guard.mask(turn.content);
    return content === turn.content ? turn : { ...turn, content };
  });
}

/** Mask what the tools say about themselves: descriptions and parameter
 * schemas. Tool names stay — the model calls tools by them. */
export function maskClientTools(
  guard: NativeGuard,
  tools: FunctionTool[] | undefined,
): FunctionTool[] | undefined {
  if (!tools) return tools;
  return tools.map((tool) => ({
    ...tool,
    function: {
      ...tool.function,
      description: guard.mask(tool.function.description),
      ...(tool.function.parameters
        ? {
            parameters: guard.maskValue(
              tool.function.parameters,
              false,
            ) as Record<string, unknown>,
          }
        : {}),
    },
  }));
}

export interface PrivacyRestorer {
  /** Push one streamed chunk; returns the part that is ready (placeholder at
   * the end of a chunk is held until the rest arrives). */
  push(target: "message" | "reasoning", chunk: string): string;
  /** End of stream: flush the held tail for a target. */
  flush(target: "message" | "reasoning"): string;
  /** Restore placeholders inside a JSON frame (tool-call arguments). */
  unmaskJson(text: string): string;
  /** Restore placeholders in plain text. */
  unmaskText(text: string): string;
}

export function createPrivacyRestorer(guard: NativeGuard): PrivacyRestorer {
  const { PrivacyStream } = nativeAddon();
  const streams = {
    message: new PrivacyStream(guard),
    reasoning: new PrivacyStream(guard),
  };
  return {
    push: (target, chunk) => streams[target].push(chunk),
    flush: (target) => streams[target].flush(),
    unmaskJson: (text) => guard.unmask(text, true),
    unmaskText: (text) => guard.unmask(text, false),
  };
}

/** Guard for a completion, or undefined when privacy is off. Throws when the
 * guard cannot be built (fail closed: nothing is sent unmasked). */
export function privacyGuardForRequest(
  conversationId?: string,
): NativeGuard | undefined {
  if (!getPrivacyConfig().enabled) return undefined;
  return privacyGuardFor(conversationId);
}
