# Speech-to-text

lumo-box can act as the **speech-to-text engine** of a Home Assistant voice
assistant (or any OpenAI-compatible client): audio in, text out, using the same
realtime transcription model the Lumo web app's dictation button uses.

```yaml
server:
  enableSpeechToText: true # default
```

## Endpoint

`POST /v1/audio/transcriptions` — the OpenAI Audio Transcriptions contract.

| Field             | Where                    | Notes                                                                                   |
| ----------------- | ------------------------ | --------------------------------------------------------------------------------------- |
| `file`            | multipart                | PCM16 WAV (any common sample rate — 44.1/48 kHz is resampled)                           |
| `language`        | multipart | ISO tag (`de`, `de-DE`, `zh-HK`); mapped to the model's codes, unknown tags auto-detect |
| `response_format` | multipart                | `json` (default, `{ "text": "…" }`), `text`, `verbose_json`                             |
| `model`           | multipart                | accepted and ignored (all speech runs on the same transcription model)                  |

A raw request body works too: `Content-Type: audio/wav` with a WAV file, or
`audio/pcm` with bare 16 kHz mono PCM16LE.

```bash
curl -s http://localhost:3003/v1/audio/transcriptions \
  -H "Authorization: Bearer $API_KEY" \
  -F file=@utterance.wav -F language=de
# {"text":"Schalte das Licht im Wohnzimmer ein."}
```

Audio must be 16-bit PCM; other encodings are rejected with 400. Up to 25 MB.

## How it works

The audio is decoded to 16 kHz mono PCM16LE and streamed to Proton's realtime
transcription WebSocket (`wss://lumo-api.proton.me/api/ai/v1/realtime`) with
the box's Proton session (`Bearer` token + `x-pm-uid`). The session payload
is U2L-encrypted with a per-request key, exactly like the chat path and the
web app's dictation.

Wire constants and the audio resampler are synced from Proton WebClients
(`core/realtime-audio.ts`, `util/dictationLanguages.ts`); the WebSocket
session lives in `src/lumo-client/realtime-transcription.ts` and mirrors the
web app's `useDictation.ts` (a React microphone hook that cannot be vendored
as-is).

One request = one utterance = one WebSocket session. Long utterances are
committed in ~1 s intervals so the backend starts its turn before the end.

## Home Assistant

In **Settings → Devices & services → Add integration → LiteLLM** point the
base URL at `http://<home-assistant-host>:3004` and add a **Speech-to-text**
subentry (model `lumo`). Pick that engine in **Settings → Voice assistants**
under your assistant's speech-to-text setting. The conversation agent can be
the same LiteLLM integration or Extended OpenAI Conversation — see
[home-assistant-app.md](home-assistant-app.md).

## Limitations

- No streaming/partial transcripts: the route answers once the utterance is
  fully transcribed (the OpenAI contract HA's STT pipeline uses).
- Text-to-speech is not part of this; use Home Assistant's built-in TTS.
- Requires a valid Proton session; without one the route answers 503.
