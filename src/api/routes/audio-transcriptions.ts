/**
 * OpenAI-compatible POST /v1/audio/transcriptions — Lumo as the speech-to-text
 * engine (Home Assistant Assist, LiteLLM, Open WebUI).
 *
 * Accepts multipart/form-data (OpenAI client contract: `file`, optional
 * `model`, `language`, `response_format`) or a raw audio body with a
 * `Content-Type: audio/wav`. Audio is decoded to 16 kHz mono PCM16 and
 * transcribed over Proton's realtime endpoint.
 */

import { Router, type Request, type Response } from "express";
import { getEnableSpeechToText } from "../../app/config.js";
import { logger } from "../../app/logger.js";
import { errorMessage } from "../../app/errors.js";
import type { EndpointDependencies } from "../types.js";
import {
  AudioDecodeError,
  decodeAudio,
  parseMultipart,
  type MultipartPart,
} from "../audio.js";
import { transcribeRealtime } from "../../lumo-client/realtime-transcription.js";
import {
  sendInvalidRequestWithStatus,
  sendServerError,
} from "../error-handler.js";
import { attachDisconnectAbort } from "./shared.js";
import {
  DICTATION_LANGUAGE_AUTO,
  getDefaultDictationLanguage,
} from "@lumo/util/dictationLanguages.js";

/** STT upload cap, independent of server.bodyLimit (which sizes JSON bodies). */
const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

/**
 * Map a client language tag to a code the transcription model accepts
 * ("de-DE" -> "de", "zh-HK" -> "yue"). Reuses the upstream locale resolver so
 * the supported set stays in step with what the model offers.
 * Unknown tags fall back to auto-detection.
 */
export function normalizeLanguage(language?: string): string | undefined {
  const tag = language?.trim();
  if (!tag || tag.toLowerCase() === DICTATION_LANGUAGE_AUTO) return undefined;
  const resolved = getDefaultDictationLanguage(tag);
  return resolved === DICTATION_LANGUAGE_AUTO ? undefined : resolved;
}

class PayloadTooLargeError extends Error {}

function readRawBody(req: Request): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      total += chunk.length;
      if (total > MAX_AUDIO_BYTES) {
        done = true;
        // Stop consuming but keep the connection alive for the 413 response.
        req.pause();
        req.removeAllListeners("data");
        req.removeAllListeners("end");
        reject(
          new PayloadTooLargeError(
            `Audio file exceeds ${MAX_AUDIO_BYTES / (1024 * 1024)} MB`,
          ),
        );
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", (error) => {
      if (done) return;
      done = true;
      reject(error);
    });
  });
}

interface Extraction {
  audio: Buffer;
  language?: string;
  responseFormat: string;
  allowRawPcm: boolean;
}

function extractUpload(contentType: string, body: Buffer): Extraction {
  const lower = contentType.toLowerCase();
  if (lower.startsWith("multipart/form-data")) {
    const parts = parseMultipart(body, contentType);
    const filePart =
      parts.find((p) => p.name === "file") ?? parts.find((p) => p.filename);
    if (!filePart || filePart.data.length === 0) {
      throw new AudioDecodeError("Multipart request has no 'file' part");
    }
    const field = (name: string): string | undefined => {
      const part: MultipartPart | undefined = parts.find(
        (p) => p.name === name,
      );
      return part ? part.data.toString("utf8").trim() : undefined;
    };
    return {
      audio: filePart.data,
      language: field("language") || undefined,
      responseFormat: field("response_format") || "json",
      allowRawPcm: false,
    };
  }
  // Raw body: bare PCM16 (audio/pcm) or a container such as WAV.
  return {
    audio: body,
    responseFormat: "json",
    allowRawPcm: !lower.includes("wav"),
  };
}

export function createAudioTranscriptionsRouter(
  deps: EndpointDependencies,
): Router {
  const router = Router();

  router.post(
    "/v1/audio/transcriptions",
    async (req: Request, res: Response) => {
      if (!getEnableSpeechToText()) {
        sendInvalidRequestWithStatus(
          res,
          403,
          "Speech-to-text is disabled (enableSpeechToText)",
        );
        return;
      }
      const provider = deps.authManager?.getProvider();
      if (!provider || !provider.isValid()) {
        sendServerError(res, "No valid Proton session; sign in at /auth", 503);
        return;
      }

      let body: Buffer;
      try {
        body = await readRawBody(req);
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          sendInvalidRequestWithStatus(res, 413, error.message, "file");
          return;
        }
        throw error;
      }

      let extraction: Extraction;
      let pcm16: Buffer;
      try {
        extraction = extractUpload(req.get("content-type") ?? "", body);
        pcm16 = decodeAudio(extraction.audio, {
          allowRawPcm: extraction.allowRawPcm,
        }).pcm16;
      } catch (error) {
        if (error instanceof AudioDecodeError) {
          sendInvalidRequestWithStatus(res, 400, error.message, "file");
          return;
        }
        throw error;
      }

      const signal = attachDisconnectAbort(req, res);
      try {
        const { text } = await transcribeRealtime({
          uid: provider.getUid(),
          accessToken: provider.getAccessToken(),
          pcm16,
          language: normalizeLanguage(extraction.language),
          signal,
        });

        if (extraction.responseFormat === "text") {
          res.type("text/plain").send(text);
          return;
        }
        if (extraction.responseFormat === "verbose_json") {
          res.json({ task: "transcribe", language: extraction.language, text });
          return;
        }
        res.json({ text });
      } catch (error) {
        const message = errorMessage(error);
        logger.warn({ error: message }, "Speech-to-text failed");
        sendServerError(res, `Transcription failed: ${message}`, 502);
      }
    },
  );

  return router;
}
