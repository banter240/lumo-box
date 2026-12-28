/**
 * Field-visibility dependencies for /config (serializable for the browser).
 *
 * Extracted from config-editor-copy.ts to keep that file focused on the
 * human copy: each entry maps a child YAML path to its parent path plus
 * the parent values that make the child visible. Pure declarative data.
 */

/** Child path → parent + values that make the child visible. Serializable for the browser. */
export interface FieldDependency {
  parent: string;
  showValues?: unknown[];
  /** Also show when the parent is a number greater than this bound. */
  gt?: number;
}

export const FIELD_DEPENDENCIES: Record<string, FieldDependency> = {
  // Multi-account: the knobs only make sense with the feature on —
  // collapsed away in the (default) single-account world.
  "auth.multiAccount.maxAccounts": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.failoverOnQuota": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.routing": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  // Only bucket routing reads the per-bucket strategies; under account
  // routing everything is sequential by definition, so the fields would
  // be dead knobs.
  "auth.multiAccount.strategies.lite": {
    parent: "auth.multiAccount.routing",
    showValues: ["bucket"],
  },
  "auth.multiAccount.strategies.max": {
    parent: "auth.multiAccount.routing",
    showValues: ["bucket"],
  },
  "auth.multiAccount.balanceThreshold": {
    parent: "auth.multiAccount.routing",
    showValues: ["bucket"],
  },
  "auth.multiAccount.balanceBreakThreshold": {
    parent: "auth.multiAccount.routing",
    showValues: ["bucket"],
  },
  "auth.multiAccount.refreshInactive": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.resumeLitePercent": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.resumeMaxPercent": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.resumeImagesPercent": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.reprobe.intervalMs": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.reprobe.idleMinutesMin": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.reprobe.idleMinutesMax": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },
  "auth.multiAccount.reprobe.idlePollMinutes": {
    parent: "auth.multiAccount.enabled",
    showValues: [true],
  },

  "conversations.enableSync": {
    parent: "auth.method",
    showValues: ["login"],
  },
  "conversations.projectName": {
    parent: "conversations.enableSync",
    showValues: [true],
  },
  "server.apiHttp.enabled": {
    parent: "server.tls.enabled",
    showValues: ["auto", "on"],
  },
  "server.apiPort": {
    parent: "server.apiHttp.enabled",
    showValues: [true],
  },
  // Cert files are read only when TLS is actually on; "auto" counts —
  // the typical Docker host is non-loopback, where auto serves https.
  "server.tls.certFile": {
    parent: "server.tls.enabled",
    showValues: ["auto", "on"],
  },
  "server.tls.keyFile": {
    parent: "server.tls.enabled",
    showValues: ["auto", "on"],
  },
  "server.customTools.prefix": {
    parent: "server.customTools.enabled",
    showValues: [true],
  },
  // Tool-transport worlds: the mode toggle gates each world's fields.
  // Legacy settings appear only in legacy mode, native only in native mode.
  // injectInto is legacy-only: native always injects as a system message
  // (resolveInjectInto in request-prep.ts) — hiding the toggle avoids
  // suggesting a knob that does nothing in the default (native) world.
  "server.instructions.injectInto": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.modules.homeAssistant.enabled": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.modules.homeAssistant.prompt": {
    parent: "server.customTools.modules.homeAssistant.enabled",
    showValues: [true],
  },
  "server.customTools.recovery.bounceDanglingColon": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.recovery.bounceNarration": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.recovery.bounceBlankReply": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.recovery.danglingColonMaxLength": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.recovery.danglingColonLastLineMaxLength": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.recovery.holdWindowChars": {
    parent: "server.customTools.mode",
    showValues: ["legacy"],
  },
  "server.customTools.recovery.toolRoundLimit": {
    parent: "server.customTools.mode",
    showValues: ["native"],
  },
  "server.customTools.desktop.aliases": {
    parent: "server.customTools.mode",
    showValues: ["native"],
  },
  "server.customTools.native.toolPin": {
    parent: "server.customTools.mode",
    showValues: ["native"],
  },
  "server.customTools.native.instructions.modules.homeAssistant.enabled": {
    parent: "server.customTools.mode",
    showValues: ["native"],
  },
  "server.customTools.native.instructions.modules.homeAssistant.prompt": {
    parent:
      "server.customTools.native.instructions.modules.homeAssistant.enabled",
    showValues: [true],
  },

  "connectors.filesystem.roots": {
    parent: "connectors.filesystem.enabled",
    showValues: [true],
  },
  "connectors.filesystem.read": {
    parent: "connectors.filesystem.enabled",
    showValues: [true],
  },
  "connectors.filesystem.write": {
    parent: "connectors.filesystem.enabled",
    showValues: [true],
  },

  "connectors.bash.policy": {
    parent: "connectors.bash.enabled",
    showValues: [true],
  },
  // No single-parent gate fits: approvals also fire for the CLI tool loop
  // and skill scripts, not just the web app (registry.ts consumers).
  // "connectors.approvals.timeoutSec": { parent: "webapp.enabled", showValues: [true] },
  "skills.syncIntervalSec": {
    parent: "skills.enabled",
    showValues: [true],
  },
  "webapp.schedules.enabled": {
    parent: "webapp.enabled",
    showValues: [true],
  },
  "webapp.upstream": { parent: "webapp.enabled", showValues: [true] },
  "webapp.hostRewrite": { parent: "webapp.enabled", showValues: [true] },
  "webapp.schedules.maxConcurrency": {
    parent: "webapp.schedules.enabled",
    showValues: [true],
  },
  "server.compaction.keepRecentTurns": {
    parent: "server.compaction.enabled",
    showValues: [true],
  },
  "server.compaction.minToolResultChars": {
    parent: "server.compaction.enabled",
    showValues: [true],
  },
  "server.compaction.advanced.enabled": {
    parent: "server.compaction.enabled",
    showValues: [true],
  },
  "server.compaction.advanced.summarizerModel": {
    parent: "server.compaction.advanced.enabled",
    showValues: [true],
  },
  "server.compaction.advanced.summarizerReasoning": {
    parent: "server.compaction.advanced.enabled",
    showValues: [true],
  },
  "server.metrics.collectDefaultMetrics": {
    parent: "server.metrics.enabled",
    showValues: [true],
  },
  "server.metrics.prefix": {
    parent: "server.metrics.enabled",
    showValues: [true],
  },
  "commands.wakeword": { parent: "commands.enabled", showValues: [true] },
  "test.mock.scenario": { parent: "test.mock.enabled", showValues: [true] },
  "auth.autoRefresh.intervalHours": {
    parent: "auth.autoRefresh.enabled",
    showValues: [true],
  },
  "auth.autoRefresh.onError": {
    parent: "auth.autoRefresh.enabled",
    showValues: [true],
  },
  "server.pacing.minIntervalMs": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.minReplyDelayMs": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.userTurnGapMs": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.concurrency": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.minJitterMs": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.maxJitterMs": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.jitterSkew": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.longPauseChance": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.longPauseMinMs": {
    parent: "server.pacing.longPauseChance",
    gt: 0,
  },
  "server.pacing.longPauseMaxMs": {
    parent: "server.pacing.longPauseChance",
    gt: 0,
  },
  "server.pacing.readingPause.enabled": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.readingPause.charsPerSec": {
    parent: "server.pacing.readingPause.enabled",
    showValues: [true],
  },
  "server.pacing.readingPause.maxMs": {
    parent: "server.pacing.readingPause.enabled",
    showValues: [true],
  },
  "server.pacing.typingPause.enabled": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.typingPause.charsPerSec": {
    parent: "server.pacing.typingPause.enabled",
    showValues: [true],
  },
  "server.pacing.typingPause.maxMs": {
    parent: "server.pacing.typingPause.enabled",
    showValues: [true],
  },
  "server.pacing.processingPause.enabled": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.processingPause.minMs": {
    parent: "server.pacing.processingPause.enabled",
    showValues: [true],
  },
  "server.pacing.processingPause.maxMs": {
    parent: "server.pacing.processingPause.enabled",
    showValues: [true],
  },
  "server.pacing.identitySwitch.enabled": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.identitySwitch.minMs": {
    parent: "server.pacing.identitySwitch.enabled",
    showValues: [true],
  },
  "server.pacing.identitySwitch.maxMs": {
    parent: "server.pacing.identitySwitch.enabled",
    showValues: [true],
  },
  "server.pacing.burst.enabled": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.burst.gapMs": {
    parent: "server.pacing.burst.enabled",
    showValues: [true],
  },
  "server.pacing.burst.activeIntervalMs": {
    parent: "server.pacing.burst.enabled",
    showValues: [true],
  },
  "server.pacing.burst.resumeDelayMs": {
    parent: "server.pacing.burst.enabled",
    showValues: [true],
  },
  // Retry backoff and the post-throttle cooldown run regardless of
  // pacing.enabled (computeRetryDelay / throttleFloor have no enabled check).
  "server.pacing.noise.sigma": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.noise.intervalJitterFraction": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.pacing.noise.skipReadingChance": {
    parent: "server.pacing.readingPause.enabled",
    showValues: [true],
  },
  "server.pacing.noise.skipTypingChance": {
    parent: "server.pacing.typingPause.enabled",
    showValues: [true],
  },
  "server.pacing.noise.speedJitterFraction": {
    parent: "server.pacing.enabled",
    showValues: [true],
  },
  "server.terse.appliesTo": {
    parent: "server.terse.enabled",
    showValues: [true],
  },
  "server.terse.prompt": {
    parent: "server.terse.enabled",
    showValues: [true],
  },
  "server.imageToolsLoopCap": {
    parent: "server.enableImageTools",
    showValues: [true],
  },
  "server.imagesDelivery": {
    parent: "server.enableImageTools",
    showValues: [true],
  },
  // No cli.imageToolsLoopCap exists — the CLI has no runaway-loop guard
  // knob; the server cap covers stateless lanes.
  "cli.localActions.executors.bash": {
    parent: "cli.localActions.enabled",
    showValues: [true],
  },
  "cli.localActions.executors.python": {
    parent: "cli.localActions.enabled",
    showValues: [true],
  },
  "cli.localActions.executors.sh": {
    parent: "cli.localActions.enabled",
    showValues: [true],
  },
  // filePath only on the file-target branch (logger.ts getTransport).
  "log.filePath": { parent: "log.target", showValues: ["file"] },
  "cli.log.filePath": { parent: "cli.log.target", showValues: ["file"] },
  // databasePath feeds the primary store only; with the fallback store on
  // (default) the polyfill never loads (conversations/init.ts).
  "conversations.databasePath": {
    parent: "conversations.useFallbackStore",
    showValues: [false],
  },
  "cli.localActions.fileReads.enabled": {
    parent: "cli.localActions.enabled",
    showValues: [true],
  },
  "cli.localActions.fileReads.maxFileSize": {
    parent: "cli.localActions.fileReads.enabled",
    showValues: [true],
  },
  "updates.channel": { parent: "updates.enabled", showValues: [true] },
  "updates.repository": { parent: "updates.enabled", showValues: [true] },
  "updates.checkIntervalHours": {
    parent: "updates.enabled",
    showValues: [true],
  },
  "updates.autoApply": { parent: "updates.enabled", showValues: [true] },
  "updates.dockerSocket": { parent: "updates.enabled", showValues: [true] },
  "updates.githubToken": { parent: "updates.enabled", showValues: [true] },
  "server.privacy.entities": {
    parent: "server.privacy.enabled",
    showValues: [true],
  },
  "server.privacy.deny": {
    parent: "server.privacy.enabled",
    showValues: [true],
  },
  "server.privacy.allow": {
    parent: "server.privacy.enabled",
    showValues: [true],
  },
};
