import { Router, Request, Response } from "express";
import { getReasoningConfig, getServerConfig } from "../../app/config.js";
import {
  advertisedModelIds,
  effectiveExtras,
} from "../../lumo-client/model-tier.js";
import { MODELS } from "../../app/const.js";
import { contextWindowFor, refreshModelWindows } from "../model-windows.js";
import { getRequestBudget } from "../../lumo-client/request-budget.js";

function modelCard(id: string) {
  // Advertise the BUDGETED window, not the raw one (webapp compaction
  // parity): OpenCode sizes its own compaction against this figure and
  // historically compacted far too late when we advertised the raw 262144
  // (the "58% at 150k" mystery — Proton's real window is ~131k). The
  // webapp compacts at inputBudget = (window - reserve)/calibration, so
  // advertising that number makes OpenCode trigger its compaction at the
  // same point the webapp would, and the two compaction systems stop
  // fighting each other. If OpenCode is configured with an explicit
  // window, its own setting wins anyway.
  const rawWindow = contextWindowFor(id, MODELS.CONTEXT_WINDOW);
  const budget = getRequestBudget({ window: rawWindow });
  return {
    id,
    object: "model" as const,
    created: MODELS.CREATED_EPOCH,
    owned_by: "proton",
    // inputBudget ≈ (raw - 10% reserve) / 1.15 — the point the webapp
    // would compact at, minus a small margin for interop (OpenCode keeps
    // its own reserve on top).
    context_window: Math.max(1_000, budget.inputBudget - 1_000),
    // The RAW window under the key OpenAI-style clients (and Lumo Code's
    // parse_models) actually read. Without it the CLI falls back to its
    // DEFAULT_WINDOW (128k) and triggers compaction at 85% of that — far
    // below the real 262k window, which is what drives the compaction
    // ping-pong loop.
    max_context_length: rawWindow,
    max_tokens: MODELS.MAX_OUTPUT_TOKENS,
    // Same capability block Proton's own models endpoint carries
    // (lumo-api-client LumoApiModel). Lumo Code gates its image tools on
    // capabilities.vision and treats a missing field as "ask the API".
    capabilities: {
      completion_chat: true,
      function_calling: true,
      vision: true,
    },
  };
}

export function createModelsRouter(): Router {
  const router = Router();
  const serverConfig = getServerConfig();
  const advertised = advertisedModelIds(
    serverConfig.allowedModels,
    effectiveExtras(
      serverConfig.allowedModels,
      serverConfig.extraModels,
      getReasoningConfig().autoVariants,
    ),
  );

  router.get("/v1/models", async (_req: Request, res: Response) => {
    // Opportunistic refresh: one fetch per process/interval, then cached.
    // Unavailable (mock, pre-login) leaves the fallback constants in place.
    await refreshModelWindows();
    res.json({
      object: "list",
      data: advertised.map(modelCard),
    });
  });

  router.get("/v1/models/:id", (req: Request, res: Response) => {
    const id = decodeURIComponent(
      Array.isArray(req.params.id) ? req.params.id[0] : req.params.id,
    );
    const allowed = advertised;
    const match = allowed.find((m) => m === id || m === id.split("/").pop());
    if (!match) {
      res.status(404).json({
        error: {
          message: `The model '${id}' does not exist`,
          type: "invalid_request_error",
          code: "model_not_found",
        },
      });
      return;
    }
    res.json(modelCard(match));
  });

  return router;
}
