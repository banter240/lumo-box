import type {
  ErrorRequestHandler,
  Request as ExpressRequest,
  Response,
} from "express";
import { logger } from "../app/logger.js";

// ============================================
// OpenAI-compatible error response helpers
// ============================================

interface OpenAIErrorBody {
  error: {
    message: string;
    type: "invalid_request_error" | "server_error";
    param: string | null;
    code: string | null;
  };
}

export function sendInvalidRequest(
  res: Response,
  message: string,
  param: string | null = null,
  code: string | null = "invalid_request",
): Response<OpenAIErrorBody> {
  return res.status(400).json({
    error: {
      message,
      type: "invalid_request_error",
      param,
      code,
    },
  });
}

/** sendInvalidRequest with an explicit status and code:null (image-route
 * 403 enablement gate; same body family as the 400 helper). */
export function sendInvalidRequestWithStatus(
  res: Response,
  status: number,
  message: string,
  param: string | null = null,
): Response<OpenAIErrorBody> {
  return res.status(status).json({
    error: {
      message,
      type: "invalid_request_error",
      param,
      code: null,
    },
  });
}

export function sendServerError(
  res: Response,
  message = "The server encountered an error while processing your request.",
): Response<OpenAIErrorBody> {
  return res.status(500).json({
    error: {
      message,
      type: "server_error",
      param: null,
      code: null,
    },
  });
}

// ============================================
// Express error handler middleware
// ============================================

function isPayloadTooLarge(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const candidate = err as {
    status?: number;
    statusCode?: number;
    type?: string;
  };
  return (
    candidate.status === 413 ||
    candidate.statusCode === 413 ||
    candidate.type === "entity.too.large"
  );
}

function isInvalidJsonBody(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const candidate = err as { status?: number; type?: string; body?: unknown };
  return (
    candidate.status === 400 &&
    candidate.type === "entity.parse.failed" &&
    candidate.body !== undefined
  );
}

export type AuthRequestLike = Pick<ExpressRequest, "protocol" | "get">;

/** SSOT origin derivation (`proto://host`): auth-error messages, webapp
 * CSP/Location rewrites, and ready-gate hints must agree on it. */
export function requestOrigin(
  req: Pick<ExpressRequest, "protocol" | "get">,
): string {
  return `${req.protocol || "http"}://${req.get?.("host") ?? ""}`;
}

/** Webapp config getters throw while config.yaml is unreadable/mid-edit;
 * routes must keep serving with the fallback instead of crashing. */
export function safeConfig<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** Relative /auth hint when no Host header is available. */
export function authUrl(req: Pick<ExpressRequest, "protocol" | "get">): string {
  return req.get?.("host") ? `${requestOrigin(req)}/auth` : "/auth";
}

export function sendAuthRequired(
  req: AuthRequestLike,
  res: Response,
): Response<OpenAIErrorBody> {
  const authUrlForReq = authUrl(req);
  return res.status(401).json({
    error: {
      message: `Authentication expired or invalid. Open ${authUrlForReq} in your browser and log in to Proton again.`,
      type: "invalid_request_error",
      param: null,
      code: "auth_required",
    },
  });
}

export function isAuthError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const candidate = err as { status?: number; Code?: number };
  return candidate.status === 401 || candidate.Code === 401;
}

/** Queue saturation (audit F10): the server is overloaded, not broken. */
export function isQueueFullError(
  err: unknown,
): err is Error & { message: string } {
  return err instanceof Error && err.name === "QueueFullError";
}

export function sendQueueFull(res: Response, message: string): Response {
  res.setHeader("Retry-After", "5");
  return res.status(503).json({
    error: {
      message,
      type: "server_error",
      param: null,
      code: "queue_full",
    },
  });
}

export const setupApiErrorHandler = (): ErrorRequestHandler => {
  return (err, req, res, next) => {
    if (isAuthError(err)) {
      logger.warn({ err }, "Auth error in request - session may be invalid");
      return sendAuthRequired(req, res);
    }

    if (isPayloadTooLarge(err)) {
      logger.warn({ err }, "Request body exceeds parser limit");
      return res.status(413).json({
        error: {
          message:
            "Request body too large for this server. Reduce payload size or increase server.bodyLimit",
          type: "invalid_request_error",
          param: null,
          code: "request_too_large",
        },
      });
    }

    if (isInvalidJsonBody(err)) {
      logger.warn({ err }, "Malformed JSON request body");
      return res.status(400).json({
        error: {
          message: "Malformed JSON in request body.",
          type: "invalid_request_error",
          param: null,
          code: "invalid_json",
        },
      });
    }

    return next(err);
  };
};

/**
 * Unified catch-block responder for the API routes (ours, not upstream):
 * classifies the error once and sends the matching OpenAI-style response.
 * Route catch blocks must not hand-roll the cascade — the error classes
 * keep accreting (auth, queue saturation, payload size, ...), so the
 * mapping lives next to the helpers it reuses. Streaming responses pass
 * `emitter` instead: headers are already sent, so the error goes to the
 * stream, not a status code.
 */
export function respondToRouteError(
  res: Response,
  error: unknown,
  context?: {
    req?: AuthRequestLike;
    emitter?: { emitError: (err: Error) => void } | null;
  },
): void {
  logger.error({ error }, "Route error");
  if (context?.emitter) {
    context.emitter.emitError(
      error instanceof Error ? error : new Error(String(error)),
    );
    return;
  }
  if (isAuthError(error)) {
    // No request in scope (background task): reuse sendAuthRequired with a
    // host-less stub so the message lives in exactly one place; it emits
    // the relative "/auth" hint for the same reason.
    const reqStub: AuthRequestLike = { protocol: "http", get: () => undefined };
    return void sendAuthRequired(context?.req ?? reqStub, res);
  }
  if (isQueueFullError(error)) return void sendQueueFull(res, error.message);
  sendServerError(res);
}
