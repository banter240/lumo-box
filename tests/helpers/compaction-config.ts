/**
 * Default compaction config for unit tests that mock the config module:
 * legacy windows plus advanced compaction on the default summarizer.
 * Overrides merge shallowly; `advanced` merges its own fields.
 */
export const compactionConfig = (
  overrides: {
    enabled?: boolean;
    keepRecentTurns?: number;
    minToolResultChars?: number;
    advanced?: { enabled?: boolean };
  } = {},
) => ({
  enabled: true,
  keepRecentTurns: 3,
  minToolResultChars: 1000,
  ...overrides,
  advanced: {
    enabled: true,
    summarizerModel: "lumo-max" as const,
    summarizerReasoning: "high" as const,
    ...overrides.advanced,
  },
});
