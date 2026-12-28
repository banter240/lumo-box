import { z } from "zod";
import merge from "lodash/merge.js";
import mergeWith from "lodash/mergeWith.js";

/**
 * Merge config layers, but REPLACE arrays wholesale instead of merging them by
 * index. Index-wise array merge means a user override like
 * `allowedModels: ["lumo-max"]` would leave the other defaults in place; config
 * arrays should fully replace the default.
 */
function mergeConfigLayers(...sources: unknown[]): Record<string, unknown> {
  return mergeWith({}, ...sources, (_objValue: unknown, srcValue: unknown) =>
    Array.isArray(srcValue) ? srcValue : undefined,
  );
}
import bytes from "bytes";
import { fatalExit, loadConfigYaml, loadDefaultsYaml } from "./config-file.js";
import { pruneUnknownConfig } from "./config-editor.js";
import { sanitizeUserConfigForDeployment } from "./deployment-locks.js";
import {
  isDefaultTierAllowed,
  LUMO_MODEL_TIERS,
} from "../lumo-client/model-tier.js";
import { AUTH, ENUMS, UPDATES } from "./const.js";

const configDefaults = loadDefaultsYaml();

// Config loading
export type ConfigMode = "server" | "cli";

// Shared keys that can be overridden per mode
const SHARED_KEYS = [
  "log",
  "conversations",
  "commands",
  "pacing",
  "compaction",
  "terse",
  "privacy",
] as const;

// Sections whose defaults live under `server:` in the YAML but validate at the
// shared level (CLI inherits them). Lift in BOTH merge stages.
const LIFTED_SECTIONS = ["pacing", "compaction", "terse", "privacy"] as const;

const liftServerSections = (merged: Record<string, unknown>): void => {
  const serverSection = merged.server as Record<string, unknown> | undefined;
  for (const key of LIFTED_SECTIONS) {
    merged[key] = mergeConfigLayers(
      (serverSection?.[key] as Record<string, unknown> | undefined) ?? {},
      (merged[key] as Record<string, unknown> | undefined) ?? {},
    );
  }
};

/** Pre-rename migration: overrides under the legacy webapp.connectors path
 * lift into the top-level connectors section (users keep their config.yaml). */
const liftConnectorsSection = (merged: Record<string, unknown>): void => {
  const webapp = merged.webapp as Record<string, unknown> | undefined;
  const legacy = webapp?.connectors as Record<string, unknown> | undefined;
  if (legacy) {
    merged.connectors = mergeConfigLayers(
      legacy,
      (merged.connectors as Record<string, unknown> | undefined) ?? {},
    );
    delete (webapp as Record<string, unknown>).connectors;
  }
};

/** Migrate legacy tool-policy spellings ("auto"→"auto_approve",
 * "deny"→"disable") in the merged connectors section to the desktop
 * vocabulary (ToolPolicy in connector_state.rs). Idempotent. */
const migrateConnectorsPolicies = (merged: Record<string, unknown>): void => {
  const connectors = merged.connectors as Record<string, unknown> | undefined;
  if (!connectors) return;
  for (const key of ["filesystem", "bash"] as const) {
    const section = connectors[key] as Record<string, unknown> | undefined;
    if (!section) continue;
    for (const field of ["read", "write", "policy"] as const) {
      const value = section[field];
      if (typeof value === "string") {
        const migrated = migrateLegacyPolicy(value);
        if (migrated !== value) {
          section[field] = migrated;
        }
      }
    }
  }
};

// Schemas (validation only, no defaults)

const logConfigSchema = z.object({
  level: z.enum(ENUMS.LOG_LEVELS),
  target: z.enum(ENUMS.LOG_TARGETS),
  filePath: z.string(),
  messageContent: z.boolean(),
  versionPrefix: z.boolean(),
  dumpApiPath: z.string(),
  streamDebug: z.boolean(),
});

const conversationsConfigSchema = z.object({
  deriveIdFromUser: z.boolean(),
  databasePath: z.string(),
  useFallbackStore: z.boolean(),
  enableSync: z.boolean(),
  projectName: z.string().min(1),
});

// Replace pattern entry schema
const replacePatternSchema = z.object({
  pattern: z.string(),
  replacement: z.string().optional(),
});

// Server-specific custom tools config
const customToolsModuleSchema = z.object({
  enabled: z.boolean(),
  prompt: z.string().optional(),
});

// Per-mode instruction worlds: flat customTools.modules is the legacy world;
// native requests read native.instructions.modules instead, so protocol text
// never leaks between the modes.
const customToolsInstructionsSchema = z.object({
  modules: z.record(z.string(), customToolsModuleSchema).optional(),
});

const customToolsConfigSchema = z.object({
  enabled: z.boolean(),
  prefix: z.string(),
  // legacy: tools are announced as prompt text and parsed back out of the
  // reply. native: tools ride the request `tools` array as
  // full function tools and the model answers with structured tool_calls
  // (upstream clientTools support, WebClients chat-completions.ts).
  mode: z.enum(ENUMS.CUSTOM_TOOL_MODES).default("native"),
  modules: z.record(z.string(), customToolsModuleSchema).optional(),
  // Inject the code-mode discovery hint when the request carries a
  // code-mode executor tool (OpenCode). Costs ~60 tokens only for those
  // requests; false disables the hint entirely.
  codeModeHint: z.boolean().optional().default(true),
  // Schema-channel sibling of codeModeHint: appends the enumeration
  // contract to the execute tool's description (goldstandard channel),
  // instead of relying on instructions alone.
  codeModeExecutorDescription: z.boolean().optional().default(true),
  legacy: z
    .object({ instructions: customToolsInstructionsSchema.optional() })
    .optional(),
  native: z
    .object({
      instructions: customToolsInstructionsSchema.optional(),
      // Pin 'use the native function-calling mechanism, never JSON text' into
      // every native request. Desktop parity: the desktop app sends the
      // system prompt unmodified, so set false to measure parity (A/B).
      toolPin: z.boolean().optional().default(true),
    })
    .optional(),
  // Desktop surface translation (native mode only): advertise client tools
  // under the Lumo Desktop connector names, descriptions and schemas,
  // translate calls and replayed history back to the client's names and
  // argument keys, and synthesize the desktop's unified search tool when its
  // targets are present — all under this switch. Off (default) and the
  // outbound advertisement speaks the client's own names and schemas
  // (inbound reflex-name resolution is unaffected). See
  // src/api/tools/desktop-tool-alias.ts.
  desktop: z
    .object({
      aliases: z.enum(ENUMS.ON_OFF).optional().default("off"),
    })
    .optional()
    .default({ aliases: "off" }),
  recovery: z.object({
    bounceDanglingColon: z.boolean(),
    bounceNarration: z.boolean(),
    bounceBlankReply: z.boolean(),
    danglingColonMaxLength: z.number().int().positive(),
    danglingColonLastLineMaxLength: z.number().int().positive(),
    holdWindowChars: z.number().int().nonnegative(),
    // Identical tool call rounds (name+structurally-equal args) at the tail of
    // the history before the stuck-loop warning rides the non-persisted
    // instruction channel; 0 disables. Results carry the verdict: a warning
    // only fires when the repeated rounds' results are actionable (definitive
    // empty-success, hard failure, or uniform success) — inconclusive results
    // ("still running") are exempt by classification, not by tool-name regex.
    repeatWarnThreshold: z.number().int().nonnegative().default(3),
    // Consecutive tool rounds without a text turn before the round fuse
    // warns, then wraps up without tools, then refuses. 0 disables the cap.
    toolRoundLimit: z.number().int().nonnegative().default(40),
  }),
  routing: z.object({
    nativeTools: z.enum(ENUMS.NATIVE_TOOLS),
  }),
});

// Metrics config
const metricsConfigSchema = z.object({
  enabled: z.boolean(),
  collectDefaultMetrics: z.boolean(),
  prefix: z.string(),
});

// TLS termination (see src/api/tls-cert.ts): on = https on the box's own
// port, making the proxied web app usable from remote devices (WebCrypto
// secure-context requirement).
const tlsConfigSchema = z.object({
  // Legacy boolean from before the auto/on/off enum; coerced, not rejected.
  enabled: z
    .union([z.enum(ENUMS.TLS_MODES), z.boolean()])
    .transform((v) => (typeof v === "boolean" ? (v ? "on" : "off") : v)),
  /** Operator-provided PEM cert; empty = generate a self-signed one. */
  certFile: z.string(),
  /** Operator-provided PEM key; empty = generate alongside the cert. */
  keyFile: z.string(),
});

// Which Lumo client we claim to be in lumo.client_type (upstream
// types-api.ts LumoClientType). The desktop shell runs the webapp with the
// desktop bridge present, so the upstream builder reports 'lumo_desktop';
// a plain browser reports 'frontend'. Both share the web-lumo wire
// (headers unchanged); this only flips the identity field in the body.
const clientTypeSchema = z.enum(ENUMS.CLIENT_TYPES).default("lumo_desktop");
export type ConfigClientType = z.infer<typeof clientTypeSchema>;

// Validates size strings using the bytes library (same parser Express uses)
const byteSizeSchema = z.union([
  z
    .string()
    .refine(
      (val) => bytes.parse(val) !== null,
      'Invalid size format (e.g., "360kb", "1mb")',
    ),
  z.number().positive(),
]);

// Injection location enum
const injectIntoSchema = z.enum(ENUMS.INJECT_INTO);

// Instructions schemas
const cliInstructionsConfigSchema = z.object({
  injectInto: injectIntoSchema,
  template: z.string(),
  forLocalActions: z.string(),
  forToolBounce: z.string(),
});
const serverInstructionsConfigSchema = z.object({
  injectInto: injectIntoSchema,
  template: z.string(),
  forTools: z.string(),
  fallback: z.string(),
  forToolBounce: z.string(),
  forAnnounceBounce: z.string(),
  forJsonFormat: z.string(),
  forToolRequired: z.string(),
  forToolNamed: z.string(),
  forToolsCompact: z.string(),
  replacePatterns: z.array(replacePatternSchema),
});

// CLI local actions config
const localActionsConfigSchema = z.object({
  enabled: z.boolean(),
  fileReads: z.object({
    enabled: z.boolean(),
    maxFileSize: byteSizeSchema,
  }),
  executors: z.record(z.string(), z.array(z.string())),
});

export const authMethodSchema = z.enum(ENUMS.AUTH_METHODS);

const multiAccountObjectSchema = z.object({
  // false = legacy single-vault behavior; every multi-account code path
  // is guarded on this flag.
  enabled: z.boolean().default(false),
  // Hard cap INCLUDING the active account; sign-in is refused beyond it.
  // 0 = unlimited (internal convenience; config copy documents >=1).
  maxAccounts: z.number().int().min(0).default(3),
  // Auto-activate the next stored account when upstream says quota exhausted.
  // Off by default: a surprise account switch mid-conversation changes the
  // user's Lumo identity — opting in is the safer default.
  failoverOnQuota: z.boolean().default(false),
  // Legacy global strategy key (old configs: `strategy: balanced`).
  // Folded into per-bucket `strategies` by the schema transform below;
  // never present on the parsed config.
  strategy: z.enum(ENUMS.ROUTING_STRATEGIES).optional(),
  // Per-bucket strategy (model pools lite/max): "sequential" walks the
  // roster (home failback once the primary recovers); "balanced" drains
  // all accounts together (turn-end leader switch). Only active under
  // routing: "bucket" — routing "account" collapses to sequential.
  // strategies.lite / strategies.max only matter under bucket routing;
  // account routing is sequential everywhere (see bucketStrategy).
  strategies: z
    .object({
      lite: z.enum(ENUMS.ROUTING_STRATEGIES).default("sequential"),
      max: z.enum(ENUMS.ROUTING_STRATEGIES).default("sequential"),
    })
    .default({ lite: "sequential", max: "sequential" }),
  // Minimum remaining-quota lead (messages) that lets a non-active
  // account take over under "balanced". A switch costs a session reboot,
  // so micro-flapping is priced out.
  balanceThreshold: z.number().int().min(1).max(1000).default(50),
  // Hard break (messages): a remaining-quota lead at/above this overrides
  // BOTH the queue-idle gate and the anti-ping-pong hold under balanced.
  // Without it a continuously busy queue (never idle between turns) can
  // starve every drain while one account camps on the lead.
  balanceBreakThreshold: z.number().int().min(1).max(10_000).default(100),
  // Background token refresh for ALL stored accounts (rotating refresh
  // tokens die otherwise).
  refreshInactive: z.boolean().default(true),
  // Resume-lock hysteresis per bucket: quota trickles back one message at
  // a time (each message has its own 24h window). When a bucket sinks to
  // its floor, the box locks it until remaining recovers to the given
  // percent of the bucket's official total — otherwise the first few
  // recovered units would be burned instantly and the bucket re-depletes,
  // stealing quota the user reserves for other clients.
  // Percent of officialTotal per bucket: lite / max / images. 1-100.
  resumeLitePercent: z.number().int().min(1).max(100).default(40),
  resumeMaxPercent: z.number().int().min(1).max(100).default(40),
  resumeImagesPercent: z.number().int().min(1).max(100).default(10),
  // How a request's account is chosen. "account" (default): one active
  // account serves every tier — walls, rebalance and recovery swap the
  // whole account (the original multi-account behavior); sequential
  // everywhere, regardless of strategies. "bucket": per-tier routing —
  // the lite and max quota pools each keep their own serving account and
  // their own strategy (strategies.lite / strategies.max). Conversations
  // stay pinned to one account per pool until that pool truly walls
  // (Proton never sees one chat continued from two accounts).
  routing: z.enum(ENUMS.ROUTING_MODES).default("account"),
  // Probe rotation after every stored account hit its quota wall: the box
  // walks the roster on human-like cadence (roughly a minute apart, jittered)
  // and returns to normal once an account serves again. A full rotation
  // without recovery locks probing for reprobe.idleMinutesMin..Max so the
  // box never looks like a bot hammering an exhausted bucket.
  reprobe: z
    .object({
      // Milliseconds between two probe attempts while actively hunting for
      // recovered quota (the per-account spacing derives from this).
      intervalMs: z.number().int().min(15_000).max(600_000).default(60_000),
      // After a FULL rotation found nothing: cool down before the next hunt.
      // The actual delay is randomized between min and max (human pacing).
      idleMinutesMin: z.number().min(1).max(60).default(5),
      idleMinutesMax: z.number().min(1).max(120).default(15),
      // Periodic free quota refresh (GET ai/v1/limits) for the whole roster
      // while nobody hunts. Doubles as the trickle sensor: a rising
      // remaining marks the bucket "refreshing" and failover leaves it
      // alone while alternatives exist — without a poll, recovery is
      // only visible when the box itself burns a turn. 0 = off.
      idlePollMinutes: z.number().min(0).max(720).default(10),
    })
    .default({
      intervalMs: 60_000,
      idleMinutesMin: 5,
      idleMinutesMax: 15,
      idlePollMinutes: 10,
    }),
});

/** Parsed multi-account config: the object schema output without the
 * legacy `strategy` key (the transform folds it into `strategies`). */
export type MultiAccountConfig = Omit<
  z.infer<typeof multiAccountObjectSchema>,
  "strategy"
>;
export type BucketStrategy = "sequential" | "balanced";

export const multiAccountConfigSchema = multiAccountObjectSchema.transform(
  // Legacy normalization, ONE place. An old config's global `strategy`
  // becomes the per-bucket value for both pools — only under bucket
  // routing: account routing is sequential everywhere (bucketStrategy),
  // so an old `strategy: balanced` next to `routing: account` must NOT
  // resurrect as balanced when the user later flips to bucket routing.
  (cfg) => {
    const { strategy, ...rest } = cfg;
    if (!strategy || cfg.routing === "account") return rest;
    return { ...rest, strategies: { lite: strategy, max: strategy } };
  },
);

/** Strategy for one message bucket — the ONE read point. routing
 * "account" collapses every bucket to the classic single pointer, so it
 * is sequential by definition; routing "bucket" reads the per-bucket
 * value (default sequential for hand-built config objects). */
export function bucketStrategy(
  config: {
    routing?: "account" | "bucket";
    strategies?: Partial<Record<"lite" | "max", BucketStrategy>>;
  },
  bucket: "lite" | "max",
): BucketStrategy {
  if (config.routing === "account") return "sequential";
  return config.strategies?.[bucket] ?? "sequential";
}

const authConfigSchema = z.object({
  method: authMethodSchema,
  vault: z.object({
    path: z.string(),
    keychain: z.object({
      service: z.string(),
      account: z.string(),
    }),
    keyFilePath: z.string(),
  }),
  autoRefresh: z.object({
    enabled: z.boolean(),
    intervalHours: z
      .number()
      .min(AUTH.REFRESH_INTERVAL_HOURS_MIN)
      .max(AUTH.REFRESH_INTERVAL_HOURS_MAX),
    onError: z.boolean(),
  }),
  multiAccount: multiAccountConfigSchema.default({
    enabled: false,
    maxAccounts: 3,
    failoverOnQuota: false,
    strategies: { lite: "sequential", max: "sequential" },
    balanceThreshold: 50,
    balanceBreakThreshold: 100,
    refreshInactive: true,
    resumeLitePercent: 40,
    resumeMaxPercent: 40,
    resumeImagesPercent: 10,
    routing: "account",
    reprobe: {
      intervalMs: 60_000,
      idleMinutesMin: 5,
      idleMinutesMax: 15,
      idlePollMinutes: 10,
    },
  }),
});

const commandsConfigSchema = z.object({
  enabled: z.boolean(),
  wakeword: z.string(),
});

// Lumo web app passthrough (experimental). See src/api/routes/webapp.ts.
/**
 * Tool policy vocabulary, matching the desktop's ToolPolicy
 * (src-tauri/tools/connector_state.rs, serde snake_case).
 */
export const toolPolicySchema = z.enum(ENUMS.TOOL_POLICIES);
export type ToolPolicy = z.infer<typeof toolPolicySchema>;

/** Legacy spellings ("auto", "deny") are migrated during config load so
 * older config.yaml files keep validating. */
const LEGACY_POLICY_MAP = { auto: "auto_approve", deny: "disable" } as const;
export function migrateLegacyPolicy(value: unknown): unknown {
  if (typeof value === "string" && value in LEGACY_POLICY_MAP) {
    const mapped = LEGACY_POLICY_MAP[value as keyof typeof LEGACY_POLICY_MAP];
    return mapped;
  }
  return value;
}

const webappConfigSchema = z.object({
  enabled: z.boolean(),
  // Discovery-only: logs the STRUCTURE of proxied chat requests (keys,
  // tool names, role counts) to a JSONL file — never message content.
  wireCapture: z.boolean().optional(),
  // Host-only in practice: changing it would tunnel the browser's Proton
  // session to a third party. Listed in HOST_ONLY_PATHS.
  upstream: z.string().url(),
  // Patch served JS so getAppHref builds same-origin URLs instead of
  // fabricated subdomain hosts (lumo.0.0.1 etc.), plus the paired SRI
  // neutralization so patched chunks load. Kill switch for the rare case
  // an upstream bundle update drifts from the pinned patch shapes
  // (fail-open: no shape match = no patch, behavior = upstream).
  // Defaults to true in config.defaults.yaml; optional here only so
  // pre-existing config.yaml files keep parsing.
  hostRewrite: z.boolean().optional(),
  schedules: z.object({
    enabled: z.boolean(),
    maxConcurrency: z.number().int().positive(),
  }),
});
export type WebappConfig = z.infer<typeof webappConfigSchema>;

/** Connector backends shared by the web app bridge AND the CLI tool loop:
 * one security surface (roots, policies, approvals) for every host that
 * executes tools on this machine. */
export const connectorsConfigSchema = z.object({
  filesystem: z.object({
    enabled: z.boolean(),
    roots: z.array(z.string()),
    read: toolPolicySchema,
    write: toolPolicySchema,
  }),
  bash: z.object({
    enabled: z.boolean(),
    policy: toolPolicySchema,
  }),
  approvals: z.object({
    timeoutSec: z.number().int().positive(),
  }),
});
export type ConnectorsConfig = z.infer<typeof connectorsConfigSchema>;

/** Server-side Lumo skills: pull the signed-in user's skill bundles from
 * Proton and expose them as server-executed API tools. Transport follows the
 * native client-tools path (real function schemas in, structured tool_calls
 * out) — nothing is injected into message history. Execution goes through
 * the SkillCache + bash connector approval gate. */
export const skillsConfigSchema = z.object({
  /** Sync skill bundles + offer the skill tool family on the OpenAI routes. */
  enabled: z.boolean(),
  /** Skill sync poll interval in seconds. */
  syncIntervalSec: z.number().int().positive(),
});
export type SkillsConfig = z.infer<typeof skillsConfigSchema>;

export const getSkillsConfig = (): SkillsConfig => getConfig().skills;

// Outgoing-request pacing: minimum interval + human-like jitter so agent
// tool loops don't hammer Proton back-to-back. Shared between server and CLI.
const pacingConfigSchema = z
  .object({
    enabled: z.boolean(),
    // How simultaneous callers are spaced: "staggered" queues them one
    // minInterval apart (agent 3 of 3 waits 2 extra intervals); "parallel"
    // anchors a batch of near-simultaneous arrivals at one slot and lets
    // each pay only its own human pause, offset by a small epsilon so
    // dispatches never collide on the same millisecond.
    concurrency: z.enum(ENUMS.CONCURRENCY),
    minIntervalMs: z.number().int().min(0),
    // Hard floor from "reply/tool result arrived" to the next dispatch (ms),
    // measured from now — applies even when the dispatch-to-dispatch
    // interval is already satisfied by a long thinking phase. 0 = off.
    minReplyDelayMs: z.number().int().min(0).optional(),
    /** Minimum gap between the user's own messages (prompt, queued
     * message), ms. User turns pay only this gap plus jitter. */
    userTurnGapMs: z.number().int().min(0).optional(),
    minJitterMs: z.number().int().min(0),
    maxJitterMs: z.number().int().min(0),
    // Exponent shaping the jitter draw: >1 = mostly short, rare long waits
    jitterSkew: z.number().min(0.1).max(10),
    // Probability of a rare "got distracted" long pause
    longPauseChance: z.number().min(0).max(1),
    longPauseMinMs: z.number().int().min(0),
    longPauseMaxMs: z.number().int().min(0),
    readingPause: z.object({
      enabled: z.boolean(),
      charsPerSec: z.number().positive(),
      maxMs: z.number().int().min(0),
    }),
    typingPause: z.object({
      enabled: z.boolean(),
      charsPerSec: z.number().positive(),
      maxMs: z.number().int().min(0),
    }),
    processingPause: z.object({
      enabled: z.boolean(),
      minMs: z.number().int().min(0),
      maxMs: z.number().int().min(0),
    }),
    // Cross-identity hop delay: the FIRST dispatch on an identity that
    // has never served (cold lane) waits this long when ANOTHER identity
    // fired recently — a human switching browser profiles needs minutes
    // of seconds, not milliseconds. Covers every hop origin (wall
    // migration, balanced drain, failback, manual switch) at one place.
    identitySwitch: z.object({
      enabled: z.boolean(),
      minMs: z.number().int().min(0),
      maxMs: z.number().int().min(0),
    }),
    burst: z.object({
      enabled: z.boolean(),
      gapMs: z.number().int().min(0),
      activeIntervalMs: z.number().int().min(0),
      resumeDelayMs: z.number().int().min(0),
    }),
    /** Post-throttle lane cooldown (ms). 0 = detection only. */
    throttleCooldownMs: z.number().int().min(0).optional(),
    retry: z.object({
      maxAttempts: z.number().int().min(0).max(10),
      initialDelayMs: z.number().int().min(0),
      maxDelayMs: z.number().int().min(0),
      jitterFraction: z.number().min(0).max(1),
    }),
    noise: z.object({
      speedJitterFraction: z.number().min(0).max(1),
      skipReadingChance: z.number().min(0).max(1),
      skipTypingChance: z.number().min(0).max(1),
      sigma: z.number().min(0).max(1),
      intervalJitterFraction: z.number().min(0).max(1),
    }),
  })
  .refine((cfg) => cfg.maxJitterMs >= cfg.minJitterMs, {
    message:
      "pacing.maxJitterMs must be greater than or equal to pacing.minJitterMs",
    path: ["maxJitterMs"],
  })
  .refine((cfg) => cfg.longPauseMaxMs >= cfg.longPauseMinMs, {
    message:
      "pacing.longPauseMaxMs must be greater than or equal to pacing.longPauseMinMs",
    path: ["longPauseMaxMs"],
  })
  .refine((cfg) => cfg.processingPause.maxMs >= cfg.processingPause.minMs, {
    message:
      "pacing.processingPause.maxMs must be greater than or equal to pacing.processingPause.minMs",
    path: ["processingPause.maxMs"],
  });

// Turn compaction, shared between server and CLI.
const compactionConfigSchema = z.object({
  enabled: z.boolean(),
  keepRecentTurns: z.number().int().min(1).max(200),
  minToolResultChars: z.number().int().min(0),
  // Advanced compaction: run the summary-based reduction at the hard budget
  // wall and right after every client-side compaction.
  advanced: z.object({
    enabled: z.boolean(),
    // Folding a client checkpoint is judgment work on dense text: the summary
    // model and its reasoning mode are configurable, defaulting to the strong
    // tier with thinking on.
    summarizerModel: z.enum(LUMO_MODEL_TIERS),
    summarizerReasoning: z.enum(ENUMS.REASONING),
  }),
});

// Terse mode, shared between server and CLI: a short standing
// instruction that keeps replies concise to save tokens.
const terseConfigSchema = z.object({
  enabled: z.boolean(),
  // no-system = apply only when the client sends NO system prompt (fallback
  //   path: voice assistants, curl/scripts, our own CLI) — clients with
  //   their own verbosity rules are left alone.
  // always = append even under client system prompts (may conflict).
  // agentic = only when the client brings its own tools[] (agents like
  //   OpenCode/Lumo Code); human-facing clients (voice, chat integrations,
  //   scripts) never see it — their reply IS the product.
  appliesTo: z.enum(ENUMS.TERSE_APPLIES_TO),
  prompt: z.string(),
});

// Privacy guard (outbound masking, crates/lumo-privacy): shared between
// server and CLI.
const privacyConfigSchema = z.object({
  enabled: z.boolean(),
  entities: z.array(z.string().min(1)),
  deny: z.array(z.string().min(1)),
  allow: z.array(z.string().min(1)),
});

const updatesConfigSchema = z.object({
  enabled: z.boolean(),
  channel: z.enum(ENUMS.UPDATE_CHANNELS),
  repository: z.string().min(1),
  checkIntervalHours: z
    .number()
    .min(UPDATES.CHECK_INTERVAL_HOURS_MIN)
    .max(UPDATES.CHECK_INTERVAL_HOURS_MAX),
  autoApply: z.boolean(),
  dockerSocket: z.string(),
  /** Optional GitHub PAT. Raises the API rate limit for release checks. */
  githubToken: z.string().optional(),
});

const sharedMergedFields = {
  auth: authConfigSchema,
  log: logConfigSchema,
  conversations: conversationsConfigSchema,
  commands: commandsConfigSchema,
  updates: updatesConfigSchema,
  pacing: pacingConfigSchema,
  compaction: compactionConfigSchema,
  terse: terseConfigSchema,
  privacy: privacyConfigSchema,
  webapp: webappConfigSchema,
  connectors: connectorsConfigSchema,
  skills: skillsConfigSchema,
  enableWebSearch: z.boolean(),
  enableImageTools: z.boolean(),
  // Max images per agent tool loop before tools are withdrawn; 0 = unlimited.
  imageToolsLoopCap: z.number().int().min(0).default(3),
  // "reference": file-path markdown, bytes reload from disk on replay.
  // "data-url": inline base64 markdown, for clients that render from text.
  imagesDelivery: z.enum(["reference", "data-url"]).default("reference"),
};

const serverMergedConfigSchema = z
  .object({
    ...sharedMergedFields,
    // Speech-to-text engine (/v1/audio/transcriptions); the CLI has no audio route.
    enableSpeechToText: z.boolean().default(true),
    customTools: customToolsConfigSchema,
    clientType: clientTypeSchema,
    instructions: serverInstructionsConfigSchema,
    metrics: metricsConfigSchema,
    bodyLimit: byteSizeSchema,
    host: z.string().min(1),
    /** TLS termination on the box itself, so the proxied web app is a
     * SECURE CONTEXT on every device (WebCrypto needs https or localhost;
     * plain http on a LAN IP shows the app's "Unsupported browser" wall).
     * Self-signed cert autogenerated on first start unless certFile/keyFile
     * point at operator-provided ones. */
    tls: tlsConfigSchema,
    /** Trust X-Forwarded-For for rate-limit identity. Off = the
     * socket address defines the client; on = the operator runs the box
     * behind THEIR OWN reverse proxy that appends the real client. */
    behindProxy: z.boolean(),
    port: z.number().int().positive(),
    /** Opens the plain-HTTP API listener below (server.apiPort). */
    apiHttp: z.object({ enabled: z.boolean() }),
    /** Second, plain-HTTP listener when TLS is on (see server.ts);
     * 0 disables. Serves API clients that reject the self-signed cert. */
    apiPort: z.number().int().min(0).max(65535),
    /** Max completions in flight across all request lanes (1 = fully serial). */
    queueConcurrency: z.number().int().min(1).max(16),
    apiKey: z.string().min(1, "server.apiKey is required"),
    apiModelName: z.string().min(1),
    defaultModelTier: z.enum(LUMO_MODEL_TIERS),
    allowedModels: z.array(z.string().min(1)).min(1),
    extraModels: z.array(
      z.object({
        id: z.string().min(1),
        model: z.enum(["lumo", ...LUMO_MODEL_TIERS]),
        reasoning: z.enum(ENUMS.REASONING).optional(),
      }),
    ),
    reasoning: z.object({
      default: z.enum(ENUMS.REASONING),
      surfaceThinking: z.boolean(),
      autoVariants: z.boolean(),
    }),
  })
  .refine(
    (cfg) => isDefaultTierAllowed(cfg.defaultModelTier, cfg.allowedModels),
    {
      message: 'defaultModelTier must be in allowedModels or "auto"',
      path: ["defaultModelTier"],
    },
  )
  .refine(
    (cfg) => !(cfg.auth.multiAccount.enabled && cfg.conversations.enableSync),
    {
      message:
        "conversations.enableSync must be false while auth.multiAccount.enabled is on: " +
        "sync binds conversation state (IndexedDB named after the account, " +
        "project spaces, remote conversation ids) to ONE Proton account. " +
        "Running both makes Lumo-Box push account A's chats into account B — " +
        "cross-account contamination Proton can flag as abuse.",
      path: ["auth", "multiAccount", "enabled"],
    },
  );

// Single-account mode (multiAccount.enabled=false): bucket routing is
// meaningless — one account has no pools to keep apart — so a stale
// routing value must not block saving a single-account config. Runtime
// consumers treat routing as inert whenever multiAccount is disabled.
const cliMergedConfigSchema = z
  .object({
    ...sharedMergedFields,
    localActions: localActionsConfigSchema,
    instructions: cliInstructionsConfigSchema,
  })
  .refine(
    (cfg) => !(cfg.auth.multiAccount?.enabled && cfg.conversations.enableSync),
    {
      message:
        "conversations.enableSync must be false while auth.multiAccount.enabled is on " +
        "(sync state binds to one Proton account; see server config)",
      path: ["auth", "multiAccount", "enabled"],
    },
  );

// Routing is inert when multiAccount is disabled (single-account mode):
// see the server schema note. No cross-field refusal on the stale value.
type ServerMergedConfig = z.infer<typeof serverMergedConfigSchema>;
type CliMergedConfig = z.infer<typeof cliMergedConfigSchema>;
type MergedConfig = ServerMergedConfig | CliMergedConfig;

// Config Loading

// Cache user config (loaded once)
let userConfigCache: Record<string, unknown> | null = null;
let usingConfigDefaults = false;

function loadUserYaml(): Record<string, unknown> {
  if (userConfigCache !== null) return userConfigCache;

  userConfigCache = sanitizeUserConfigForDeployment(loadConfigYaml());
  if (Object.keys(userConfigCache).length === 0) usingConfigDefaults = true;
  return userConfigCache;
}

export function isUsingConfigDefaults(): boolean {
  return usingConfigDefaults;
}

/**
 * The shared merge pipeline: defaults + mode defaults + user config +
 * user mode overrides, then section lifting/migration, the shared-key
 * override pass, and server/cli section removal. `mode` selects which
 * mode-specific layers apply; the caller validates the result with the
 * mode's schema.
 */
function mergeAndLift(
  mode: ConfigMode,
  userConfig: Record<string, unknown>,
): Record<string, unknown> {
  const defaultModeConfig = (
    mode === "server" ? configDefaults.server : configDefaults.cli
  ) as Record<string, unknown>;
  const userModeConfig = (
    mode === "server" ? userConfig.server : userConfig.cli
  ) as Record<string, unknown> | undefined;

  const merged = mergeConfigLayers(
    configDefaults,
    defaultModeConfig,
    userConfig,
    userModeConfig,
  );

  liftServerSections(merged);
  liftConnectorsSection(merged);
  migrateConnectorsPolicies(merged);

  for (const key of SHARED_KEYS) {
    if (userModeConfig?.[key]) {
      merged[key] = mergeConfigLayers(merged[key], userModeConfig[key]);
    }
  }

  delete merged.server;
  delete merged.cli;
  return merged;
}

function loadMergedConfig(mode: ConfigMode): MergedConfig {
  try {
    const userConfig = loadUserYaml();
    const merged = mergeAndLift(mode, userConfig);

    // Env overrides for per-instance values so one config.yaml can serve
    // several instances.
    const envHost = process.env.BOX_HOST?.trim();
    if (envHost) {
      merged.host = envHost;
    }
    const envPort = Number(process.env.BOX_PORT);
    if (Number.isInteger(envPort) && envPort > 0) {
      merged.port = envPort;
    }
    const envKeyFile = process.env.BOX_VAULT_KEY_FILE;
    if (envKeyFile) {
      const auth = merged.auth as
        { vault?: { keyFilePath?: string } } | undefined;
      if (auth && typeof auth === "object" && auth.vault) {
        auth.vault.keyFilePath = envKeyFile;
      }
    }

    return (
      mode === "server" ? serverMergedConfigSchema : cliMergedConfigSchema
    ).parse(merged);
  } catch (error) {
    catchZodErrors(error);
    throw error;
  }
}

/** Validate a user config.yaml object as the server would. Throws ZodError. */
export function parseServerUserConfig(
  userConfig: Record<string, unknown>,
): void {
  const merged = mergeAndLift("server", userConfig);
  serverMergedConfigSchema.parse(merged);
}

// State

let config: MergedConfig | null = null;
let configMode: ConfigMode | null = null;

function catchZodErrors(error: unknown, path = "") {
  if (error instanceof z.ZodError) {
    const errors = error.issues
      .map(
        (e) => `  - ${path ? path + "." : ""}${e.path.join(".")}: ${e.message}`,
      )
      .join("\n");
    fatalExit(`Configuration validation for config.yaml failed:\n${errors}`);
  }
}

/** Boot-time report: user-config keys that are no longer part of
 * config.defaults.yaml (retired options). No file is modified — the
 * schema already ignores them; this only makes it visible in the log.
 * Legacy lifted sections are not reported (their values still apply). */
export function obsoleteUserConfigKeys(): string[] {
  const user = loadConfigYaml();
  return pruneUnknownConfig(user, configDefaults).removed;
}

export function initConfig(mode: ConfigMode): void {
  configMode = mode;
  config = loadMergedConfig(mode);
  // Note: replacePatterns regex validation happens in src/api/instructions/
  // at module load time, when logger is available
}

/** Re-read config.yaml into the live process (Save). Listen port still needs Restart. */
export function reloadConfig(): void {
  if (!configMode)
    throw new Error("Config not initialized. Call initConfig() first.");
  userConfigCache = null;
  usingConfigDefaults = false;
  config = loadMergedConfig(configMode);
}

export function getConfigMode(): ConfigMode | null {
  return configMode;
}

function getConfig(): MergedConfig {
  if (!config)
    throw new Error("Config not initialized. Call initConfig() first.");
  return config;
}

// Getters

export const getLogConfig = () => getConfig().log;
export const getConversationsConfig = () => getConfig().conversations;
export const getCommandsConfig = () => getConfig().commands;
export const getUpdatesConfig = () => getConfig().updates;
export const getEnableWebSearch = () => getConfig().enableWebSearch;
export const getEnableImageTools = () => getConfig().enableImageTools;
export const getEnableSpeechToText = () => getServerConfig().enableSpeechToText;
export const getImageToolsLoopCap = () => getConfig().imageToolsLoopCap;
export const getImagesDelivery = (): "reference" | "data-url" =>
  getConfig().imagesDelivery ?? "reference";
export type UpdatesConfig = z.infer<typeof updatesConfigSchema>;
export type PacingConfig = z.infer<typeof pacingConfigSchema>;
export type CompactionConfig = z.infer<typeof compactionConfigSchema>;
export const getPacingConfig = (): PacingConfig => getConfig().pacing;
export const getCompactionConfig = (): CompactionConfig =>
  getConfig().compaction;
export type TerseConfig = z.infer<typeof terseConfigSchema>;
export const getTerseConfig = (): TerseConfig => getConfig().terse;
export type PrivacyConfig = z.infer<typeof privacyConfigSchema>;
export const getPrivacyConfig = (): PrivacyConfig => getConfig().privacy;

// Server-specific getters
export function getServerConfig(): ServerMergedConfig {
  if (configMode !== "server" || !config)
    throw new Error("Server configuration required. Run in server mode.");
  return config as ServerMergedConfig;
}

/** Server config when in server mode; undefined otherwise (CLI).
 * Lets shared client code read server-only sections without crashing
 * outside the server; callers degrade to sensible defaults. */
export function tryGetServerConfig(): ServerMergedConfig | undefined {
  return configMode === "server" && config
    ? (config as ServerMergedConfig)
    : undefined;
}

export function getCustomToolsConfig() {
  const cfg = getServerConfig();
  return cfg.customTools;
}

/** lumo.client_type we claim on chat completions (upstream LumoClientType).
 * Default 'lumo_desktop' (desktop identity); 'frontend' restores the
 * plain-browser identity. Outside the server, the CLI never touches it —
 * the client falls back to the upstream default. Callers cast to the
 * upstream enum at the wire boundary. */
export function getClientType(): ConfigClientType {
  return tryGetServerConfig()?.clientType ?? "lumo_desktop";
}

export function getServerInstructionsConfig() {
  const cfg = getServerConfig();
  return cfg.instructions;
}

export function getMetricsConfig() {
  const cfg = getServerConfig();
  return cfg.metrics;
}

export function getReasoningConfig() {
  const cfg = getServerConfig();
  return cfg.reasoning;
}

export function getWebappConfig(): z.infer<typeof webappConfigSchema> {
  return getConfig().webapp;
}

/** The one connector config: top-level `connectors:` (shared by server and
 * CLI). loadMergedConfig lifts legacy `webapp.connectors` overrides into it. */
export function getConnectorsConfig(): ConnectorsConfig {
  return getConfig().connectors;
}

// CLI-specific getters
export function getCliConfig(): CliMergedConfig {
  if (configMode !== "cli" || !config)
    throw new Error("CLI configuration required. Run in CLI mode.");
  return config as CliMergedConfig;
}

export function getLocalActionsConfig() {
  const cfg = getCliConfig();
  return cfg.localActions;
}

export function getCliInstructionsConfig() {
  const cfg = getCliConfig();
  return cfg.instructions;
}

// Generic instructions getter (works for both modes)
export function getInstructionsConfig() {
  return getConfig().instructions;
}

// Legacy/Eager Configs

// Legacy export (for scripts before initConfig, e.g. auth)
export const authConfig = ((): z.infer<typeof authConfigSchema> => {
  try {
    const userConfig = loadUserYaml();
    const merged = merge({}, configDefaults.auth, userConfig.auth);
    return authConfigSchema.parse(merged);
  } catch (error) {
    catchZodErrors(error, "auth");
    throw error;
  }
})();

// Mock config (eagerly loaded, needed before initConfig to decide auth vs mock)
const mockConfigSchema = z.object({
  enabled: z.boolean(),
  scenario: z.enum(ENUMS.MOCK_SCENARIOS),
});

export const mockConfig = ((): z.infer<typeof mockConfigSchema> => {
  const userConfig = loadUserYaml();
  const defaults = (configDefaults as any).test?.mock ?? {};
  const user = (userConfig as any).test?.mock ?? {};
  const merged = merge({}, defaults, user);
  return mockConfigSchema.parse(merged);
})();

// Types (only export those used externally)

export const getMultiAccountConfig = (): MultiAccountConfig =>
  getConfig().auth.multiAccount;

export type MockConfig = z.infer<typeof mockConfigSchema>;
export type LogConfig = z.infer<typeof logConfigSchema>;
export type ConversationsConfig = z.infer<typeof conversationsConfigSchema>;
