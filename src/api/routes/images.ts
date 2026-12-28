/**
 * OpenAI-compatible /v1/images endpoints. Generation and editing run the
 * native generate_image / edit_image tools over a synthetic single-turn
 * chat; b64_json is extracted from the streamed markdown, not the persisted
 * reply. Same policy as parseImageUrl: base64 data URLs only.
 */

import { Router, type Request, type Response } from "express";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getEnableImageTools } from "../../app/config.js";
import { getMetrics } from "../../app/metrics.js";
import { logger } from "../../app/logger.js";
import type { EndpointDependencies } from "../types.js";
import type { Turn } from "../../lumo-client/types.js";
import { Role } from "../../lumo-client/types.js";
import {
  extractGeneratedImages,
  parseImageUrl,
  lumoImageMarker,
  isServedImageFile,
  imageMimeForFile,
  imagesDir,
} from "../../proton/image-encryption.js";
import { nowEpoch } from "./shared.js";
import {
  isQueueFullError,
  sendInvalidRequestWithStatus,
} from "../error-handler.js";
import { errorMessage } from "../../app/errors.js";

interface GenerationsRequestBody {
  prompt?: string;
  n?: number;
}

interface EditsRequestBody {
  prompt?: string;
  image?: string;
}

/** One native image-tool completion; returns the raw base64 images. */
async function runImageTool(
  deps: EndpointDependencies,
  turn: Turn,
  toolSet: "generate" | "edit",
): Promise<{ images: string[] } | { error: string; status?: number }> {
  if (!deps.lumoClient) return { error: "Lumo client unavailable" };
  try {
    // The persisted reply keeps only markers; the bytes arrive as
    // generated-image markdown in onChunk.
    let streamed = "";
    const result = await deps.queue.add(() =>
      deps.lumoClient!.chatWithHistory(
        [turn],
        (chunk) => {
          streamed += chunk;
        },
        {
          useNativeTools: true,
          imageToolsOverride:
            toolSet === "generate" ? ["generate_image"] : ["edit_image"],
        },
      ),
    );
    const { images } = extractGeneratedImages(streamed);
    if (images.length === 0) {
      return { error: "Lumo returned no image data" };
    }
    getMetrics()?.lumoCompletionsTotal.inc({
      tier: "auto",
      reasoning: "false",
    });
    return { images: images.map((im) => im.data) };
  } catch (error) {
    const message = errorMessage(error);
    logger.warn({ error: message }, "Image tool completion failed");
    return {
      error: message,
      // Queue saturation is overload, not an upstream failure.
      ...(isQueueFullError(error) ? { status: 503 } : {}),
    };
  }
}

export function createImagesRouter(deps: EndpointDependencies): Router {
  const router = Router();

  /** Shared pre-flight of both image routes: the enablement gate (403)
   * and the prompt requirement (400). The body cast stays route-local. */
  const gateImageRequest = (
    req: Request,
    res: Response,
  ): { prompt: string } | undefined => {
    if (!getEnableImageTools()) {
      sendInvalidRequestWithStatus(
        res,
        403,
        "Image tools are disabled (enableImageTools)",
      );
      return undefined;
    }
    const body = (req.body ?? {}) as { prompt?: unknown };
    if (typeof body.prompt !== "string" || body.prompt.trim() === "") {
      sendInvalidRequestWithStatus(res, 400, "prompt is required", "prompt");
      return undefined;
    }
    return { prompt: body.prompt };
  };

  router.post("/v1/images/generations", async (req: Request, res: Response) => {
    const gated = gateImageRequest(req, res);
    if (!gated) return;
    const body = (req.body ?? {}) as GenerationsRequestBody;
    const n = body.n ?? 1;
    if (!Number.isInteger(n) || n < 1 || n > 10) {
      sendInvalidRequestWithStatus(
        res,
        400,
        "n must be an integer between 1 and 10",
        "n",
      );
      return;
    }

    const data: Array<{
      url: string;
      b64_json: string;
      revised_prompt?: string;
    }> = [];
    for (let i = 0; i < n; i++) {
      const outcome = await runImageTool(
        deps,
        { role: Role.User, content: body.prompt },
        "generate",
      );
      if ("error" in outcome) {
        res.status(outcome.status ?? 502).json({
          error: {
            message: outcome.error,
            type: "api_error",
            param: null,
            code: null,
          },
        });
        return;
      }
      for (const b64 of outcome.images) {
        data.push({ url: "", b64_json: b64, revised_prompt: body.prompt });
      }
    }
    res.json({ created: nowEpoch(), data });
  });

  router.post("/v1/images/edits", async (req: Request, res: Response) => {
    const gated = gateImageRequest(req, res);
    if (!gated) return;
    const body = (req.body ?? {}) as EditsRequestBody;
    const parsed = parseImageUrl(body.image);
    if (!parsed.ok) {
      sendInvalidRequestWithStatus(
        res,
        400,
        `image: ${parsed.reason}`,
        "image",
      );
      return;
    }
    // Same shape the message converter builds: marker names the image for
    // edit_image, bytes travel in turn.images.
    const turn: Turn = {
      role: Role.User,
      content: lumoImageMarker(parsed.image.image_id, "user"),
      images: [parsed.image],
    };
    const outcome = await runImageTool(deps, turn, "edit");
    if ("error" in outcome) {
      res.status(502).json({
        error: {
          message: outcome.error,
          type: "api_error",
          param: null,
          code: null,
        },
      });
      return;
    }
    res.json({
      created: nowEpoch(),
      data: outcome.images.map((b64) => ({ url: "", b64_json: b64 })),
    });
  });

  // Clickable delivery for generated images: the reply's markdown link points
  // here (see LumoClientOptions.imageBaseUrl), so opening it shows the picture
  // instead of a file:// path only the box's own machine can resolve. Only
  // names inside the images dir are served, by exact file name.
  router.get("/images/:file", (req: Request, res: Response) => {
    const file = String(req.params.file ?? "");
    if (!isServedImageFile(file)) {
      res.status(404).type("text/plain").send("Not found");
      return;
    }
    const path = join(imagesDir(), file);
    try {
      const bytes = readFileSync(path);
      res.setHeader("Content-Type", imageMimeForFile(file));
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.end(bytes);
    } catch {
      res.status(404).type("text/plain").send("Not found");
    }
  });

  return router;
}
