/**
 * /v1/auth/* API routes: account roster (multi-account), logout, token
 * refresh, auth status. Sits behind the API-key middleware; the /auth
 * twins (open web UI) live in auth.ts.
 */

import { Router, Request, Response } from "express";
import { EndpointDependencies } from "../types.js";
import { peekAutoSyncService } from "../../conversations/index.js";
import { logger } from "../../app/logger.js";
import { sendAuthRequired } from "../error-handler.js";
import {
  aliveAccounts,
  type AccountMeta,
} from "../../auth/accounts/index.js";
import { errorMessage } from "../../app/errors.js";
import type { AuthRouterHooks } from "./auth.js";

export interface AuthV1RouterDeps {
  deps: EndpointDependencies;
  hooks: AuthRouterHooks;
  gatedOnMultiAccount: (
    handler: (req: Request, res: Response) => Promise<void>,
  ) => (req: Request, res: Response) => Promise<void>;
  listKnownAccounts: (hooks: AuthRouterHooks) => Promise<AccountMeta[]>;
  currentActiveId: (hooks: AuthRouterHooks) => Promise<string | null>;
}

export function createAuthV1Router({
  deps,
  hooks,
  gatedOnMultiAccount,
  listKnownAccounts,
  currentActiveId,
}: AuthV1RouterDeps): Router {
  const router = Router();

  router.get(
    "/v1/auth/accounts",
    gatedOnMultiAccount(async (_req, res) => {
      try {
        // Dead tombstones are kept in the roster for /auth (with
        // Relogin) but never exposed to API consumers as usable accounts.
        const accounts = aliveAccounts(await listKnownAccounts(hooks));
        const activeId = await currentActiveId(hooks);
        // Live quota per account rides along (null when no tracker yet).
        const quota: Record<
          string,
          ReturnType<NonNullable<AuthRouterHooks["accountQuota"]>>
        > = {};
        if (hooks.accountQuota) {
          for (const a of accounts) {
            quota[a.id] = hooks.accountQuota(a.id);
          }
        }
        res.json({
          accounts,
          activeId,
          quota: Object.keys(quota).length ? quota : undefined,
        });
      } catch (error) {
        logger.error({ error }, "GET /v1/auth/accounts failed");
        res.status(500).json({
          error: {
            message: errorMessage(error, "Listing failed"),
            type: "server_error",
          },
        });
      }
    }),
  );

  // POST /v1/auth/logout: revoke the session, delete tokens, exit the process.
  router.post("/v1/auth/logout", async (req: Request, res: Response) => {
    try {
      if (!deps.authManager || !deps.vaultPath) {
        res.status(500).json({
          error: {
            message: "Auth manager not available",
            type: "server_error",
          },
        });
        return;
      }

      // Stop auto-sync if running
      const autoSync = peekAutoSyncService();
      autoSync?.stop();

      await deps.authManager.logout();

      logger.info("Logout via API successful");

      // Exit only after the response is fully sent
      res.on("finish", () => {
        logger.info("Shutting down after logout...");
        process.exit(0);
      });

      res.json({
        success: true,
        message:
          "Logged out successfully. Session revoked and tokens deleted. Server shutting down...",
      });
    } catch (error) {
      logger.error({ error }, "Logout API failed");
      res.status(500).json({
        error: {
          message: errorMessage(error, "Logout failed"),
          type: "server_error",
        },
      });
    }
  });

  // POST /v1/auth/refresh: manually trigger a token refresh.
  router.post("/v1/auth/refresh", async (req: Request, res: Response) => {
    try {
      if (!deps.authManager) {
        res.status(500).json({
          error: {
            message: "Auth manager not available",
            type: "server_error",
          },
        });
        return;
      }

      await deps.authManager.refreshNow();

      logger.info("Token refresh via API successful");

      res.json({
        success: true,
        message: "Tokens refreshed successfully.",
      });
    } catch (error) {
      logger.error({ error }, "Token refresh API failed");
      if (!deps.authManager) {
        sendAuthRequired(req, res);
        return;
      }
      res.status(500).json({
        error: {
          message: errorMessage(error, "Refresh failed"),
          type: "server_error",
        },
      });
    }
  });

  // GET /v1/auth/status: current authentication status.
  router.get("/v1/auth/status", (req: Request, res: Response) => {
    if (!deps.authManager) {
      res.status(500).json({
        error: {
          message: "Auth manager not available",
          type: "server_error",
        },
      });
      return;
    }

    const provider = deps.authManager.getProvider();
    const status = provider.getStatus();

    res.json({
      method: status.method,
      valid: status.valid,
      source: status.source,
      details: status.details,
      warnings: status.warnings,
    });
  });

  return router;
}
