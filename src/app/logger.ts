import pino from "pino";
import { hostname } from "os";
import type { LogConfig } from "./config.js";
import { resolveDataPath } from "./paths.js";
import { installConsoleShim } from "../shims/console.js";
import { redactLogArgs } from "./log-redact.js";
import {
  broadcastEntry,
  levelNumToName,
  setLogEntryVersion,
} from "./log-broadcast.js";
import { VERSION } from "./version.js";

const VERSION_PREFIX = "{if version}v{version} {end}";

/** Whether the version is shown (default on; off turns off the pretty prefix
 * and the version field in the record and live-log entries). */
function showsVersion(config: LogConfig): boolean {
  return config.versionPrefix !== false;
}

function getTransport(
  config: LogConfig,
): pino.TransportSingleOptions | pino.TransportMultiOptions {
  const prefix = showsVersion(config) ? VERSION_PREFIX : "";
  if (config.target === "file") {
    return {
      targets: [
        {
          target: "pino/file",
          level: config.level,
          options: {
            destination: resolveDataPath(config.filePath),
            mkdir: true,
          },
        },
        // Always show warnings and errors in terminal (stderr), without stacks
        {
          target: "pino-pretty",
          options: {
            colorize: true,
            ignore: "pid,hostname,version,time,stack,err,error",
            messageFormat:
              prefix +
              "{if msg}{msg}{end}{if error.message}{if msg}: {end}{error.message}{end}",
            destination: 2, // stderr
          },
          level: "warn",
        },
      ],
    };
  }

  // Default: stdout with pretty printing
  return {
    target: "pino-pretty",
    options: {
      colorize: true,
      translateTime: "HH:MM:ss",
      ignore: "pid,hostname,version",
      singleLine: true,
      messageFormat: prefix + "{if msg}{msg}{end}",
    },
  };
}

export function createLogger(config: LogConfig): pino.Logger {
  return pino({
    level: config.level,
    base: {
      pid: process.pid,
      hostname: hostname(),
      ...(showsVersion(config) ? { version: VERSION } : {}),
    },
    transport: getTransport(config),
    // The codebase uses `error` (not `err`) for error objects in log calls.
    // Pino only auto-serializes the `err` key, so we register the same
    // serializer for `error` to get proper message/stack extraction.
    serializers: { error: pino.stdSerializers.err },
    hooks: {
      logMethod(inputArgs, method) {
        const redacted = redactLogArgs(inputArgs as unknown[]) as Parameters<
          typeof method
        >;
        // Feed the live-log ring buffer (already-redacted entries only).
        broadcastEntry(
          levelNumToName(Number(this.level)),
          redacted as unknown[],
        );
        method.apply(this, redacted);
      },
    },
  });
}

// Must be initialized via initLogger() before use
let _logger: pino.Logger;

// Must be called early in entry point, before other modules use logger
export function initLogger(config: LogConfig): void {
  setLogEntryVersion(showsVersion(config) ? VERSION : undefined);
  _logger = createLogger(config);
  installConsoleShim(_logger);
}

export function getLogger(): pino.Logger {
  if (!_logger) {
    throw new Error("Logger not initialized. Call initLogger() first.");
  }
  return _logger;
}

// Will throw if accessed before initLogger()
export const logger = new Proxy({} as pino.Logger, {
  get(_target, prop) {
    return (getLogger() as unknown as Record<string | symbol, unknown>)[prop];
  },
});

export default logger;
