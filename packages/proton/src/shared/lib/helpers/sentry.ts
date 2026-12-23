/**
 * Node shim for @proton/shared/lib/helpers/sentry.
 *
 * Upstream initialises @sentry/browser and reports through it; the box has no
 * Sentry SDK and runs headless, so error reporting degrades to the console.
 */
export const traceError = (error: unknown, context?: Record<string, unknown>): void => {
    console.error(error, context);
};
