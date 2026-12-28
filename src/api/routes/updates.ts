/**
 * GET  /v1/update  — GitHub check (cached)
 * POST /v1/update  — pull GHCR and recreate this container (?force=1 skips the version check)
 */

import { Router, Request, Response } from "express";
import { logger } from "../../app/logger.js";
import { clientIp, createAttemptGate } from "../attempt-limit.js";
import { AUTH } from "../../app/const.js";
import {
  applyUpdate,
  checkForUpdate,
  getCachedUpdateStatus,
} from "../../app/updates.js";
import { errorMessage } from "../../app/errors.js";
import { isLockedPath } from "../../app/deployment-locks.js";

const allowApply = createAttemptGate(AUTH.UPDATE_APPLY_MAX_ATTEMPTS);

export function createUpdatesRouter(): Router {
  const router = Router();

  router.use("/v1/update", (_req: Request, res: Response, next: () => void) => {
    if (isLockedPath("updates.enabled")) {
      res.status(403).json({
        error: "Updates are managed by this deployment.",
      });
      return;
    }
    next();
  });

  router.get("/v1/update", async (req: Request, res: Response) => {
    try {
      const refresh = req.query.refresh === "1" || req.query.refresh === "true";
      const cached = getCachedUpdateStatus();
      const status =
        refresh || !cached.checkedAt ? await checkForUpdate() : cached;
      res.json(status);
    } catch (error) {
      logger.warn({ error }, "GET /v1/update failed");
      res.status(500).json({
        error: errorMessage(error, "Update check failed"),
      });
    }
  });

  router.post("/v1/update", async (req: Request, res: Response) => {
    if (!allowApply.allow(clientIp(req))) {
      res
        .status(429)
        .json({ error: "Too many update attempts. Wait a few minutes." });
      return;
    }
    try {
      const force = req.query.force === "1" || req.query.force === "true";
      const result = await applyUpdate(undefined, force);
      res.status(result.ok ? 200 : 409).json(result);
    } catch (error) {
      logger.error({ error }, "POST /v1/update failed");
      res.status(502).json({
        error: errorMessage(error, "Update apply failed"),
      });
    }
  });

  return router;
}
