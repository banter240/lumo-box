# Images

Lumo can generate, edit and describe images. The native image tools are on by default (uses your Lumo image allowance; turn `server.enableImageTools` off for zero image spending):

```yaml
server:
  enableImageTools: true
  bodyLimit: "10mb" # images travel base64-encoded; follow-ups resend them
```

Only the image tools the latest user message calls for are offered:

- `generate_image` when it asks for a picture ("draw a cat", "generate an image of…", "create an app icon");
- `describe_image` when it attaches an image, plus `edit_image` only if it asks to change that picture ("change the shirt colour in this photo"). A screenshot attached for context is never edited;
- `edit_image` + `describe_image` when it directly answers an assistant message that showed an image and asks for a change ("make it blue").

None are offered on agent background requests (OpenCode title generation, compaction), on bounces, or on tool-loop steps after an image was generated, so agents don't get unrequested images. Each request that offers some logs `Offering image tools on this request` with the list.

## Inbound (vision)

OpenAI `image_url` / `input_image` parts with base64 `data:` URLs (jpeg, png, gif, webp) are forwarded as Lumo images. With encryption on (the default), image bytes are U2L-encrypted with the per-request key exactly like the web client; plaintext images are never sent.

`/v1/models` advertises `capabilities.vision: true` (the same block Proton's models endpoint carries: `completion_chat`, `function_calling`, `vision`), so clients that gate image tools on it (Lumo Code) keep them enabled.

Remote http(s) URLs are not fetched (no SSRF from the proxy). Like the web client, only the 10 most recent images of a conversation are sent. Images are not persisted or synced.

The default `server.bodyLimit` of `10mb` covers typical screenshots; raise it for batches of large photos.

## Outbound (generated images)

Generated images are decrypted in the proxy with the per-request key. With the default `server.imagesDelivery: reference` the reply carries a short reference (`![lumo:<id>](http://<box-host>/images/<id>.<ext>)`) instead of inline base64: the box persists the bytes under its temp dir and serves them at `GET /images/<file>`, so the link opens as a picture in a browser and stays a few tokens in the conversation history. `data-url` keeps the inline base64 markdown for clients that render images straight from the text.

The `lumo:<id>` alt text is the Proton image id: when the client sends that assistant message back, the proxy replays it like the web client (a `<lumo-image source="assistant">` marker plus the encrypted bytes), so a later `edit_image` / `describe_image` can find it.

The stored conversation keeps only the marker, not the bytes.

[Back to README](../README.md)
