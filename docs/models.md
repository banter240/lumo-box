# Model Tiers and Thinking Mode

lumo-box maps standard OpenAI request fields to Lumo 2.0's model tier and answer mode:

- `model`: `lumo` (Proton auto-routes), `lumo-lite`, `lumo-max`, or `apertus-15`. `apertus` and `apertus-1.5` map to `apertus-15`. These are advertised on `/v1/models`; an unknown model returns HTTP 400.
- `reasoning_effort`: accepts `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `default`. `high`/`xhigh` turn thinking on, `none`/`minimal` turn it off (aliases exist for client compatibility, e.g. OpenCode's per-model toggle), `default` uses the configured default. In the Responses API, use `reasoning.effort` instead.

**Context windows are live:** each `/v1/models` entry advertises `context_window` and `max_tokens` from Proton's own per-model `max_context_length` (262144/26214 as fallback if the fetch fails) — see [README: Context window](../README.md#context-window).

Defaults and surfacing are configurable:

```yaml
server:
  # Tier used when a request omits the model field: auto, lumo-lite, lumo-max, apertus-15
  defaultModelTier: "auto"
  # Models advertised on /v1/models and accepted in the model field
  allowedModels: ["lumo", "lumo-lite", "lumo-max", "apertus-15"]
  reasoning:
    # Used when a request omits reasoning_effort: "none" or "high".
    # Default none = compact/fast. lumo-max still thinks when effort is omitted.
    default: "none"
    # Forward Lumo's thinking tokens as delta.reasoning_content (streaming)
    # or message.reasoning_content (non-streaming). On by default; thinking
    # itself stays off (reasoning.default: "none").
    surfaceThinking: true
```

Add your own names that pick a real Lumo tier and a thinking default. They show up on `/v1/models`. A request `reasoning_effort` still wins, unless the entry sets `pinned: true` — pinned models force their mode and ignore the client's effort.

With `server.reasoning.autoVariants: true` (default), every allowed model also gets an automatically advertised `-thinking` twin that always thinks, even when a client sends `reasoning_effort: "none"`.

```yaml
server:
  extraModels:
    - id: lumo-lite-thinking
      model: lumo-lite
      reasoning: high
    - id: lumo-max-reasoning
      model: lumo-max
      reasoning: high
    - id: lumo-max-fast
      model: lumo-max
      reasoning: none
```

> **Note:** Availability of `lumo-max` and thinking mode depends on your Proton plan. Requests are end-to-end encrypted the same way as the rest of lumo-box.

## Known limitations

- `low`/`medium`/`high` effort values are equivalent: Lumo only has binary thinking on/off.
- `"none"` is a lumo-box extension; standard OpenAI clients don't send it. Default is compact (no think). `lumo-max` still thinks when effort is omitted; send `reasoning_effort: "none"` to turn that off.
- `reasoning_content` follows Deepseek's convention, not the OpenAI spec. It works with clients that support it (Cursor, Open WebUI with Deepseek config). With `server.reasoning.surfaceThinking: true`, the Responses API emits `reasoning_text` parts.
- **Completion token cap (server-side, per turn):** Proton ends a generation at 16384 completion tokens — a hard per-turn limit counting ALL output of the completion (reasoning tokens, visible text and tool-call arguments together). No request field can raise it (no `max_tokens` is sent on the wire, and none of Proton's own clients sends one). With thinking on, the reasoning block usually dominates the budget — a long-thinking reply can be cut before the visible answer starts (observed: 16384 completion tokens, 16331 of them reasoning, 0–162 chars of reply); without thinking, an overlong single answer hits the same cap. lumo-box detects the cap from the usage chunk, appends a `[System]` footer telling the model what ate the budget (thinking block when `reasoning_tokens` dominated, generic turn-too-long hint otherwise) and to answer again drastically shorter, and surfaces `finish_reason: "length"` so the agent knows the reply was cut. Prevention: terse replies (`server.terse.enabled`, `appliesTo: "always"` for agent traffic) trim the visible-answer share; `reasoning_effort: "none"` (the default) avoids the dominant consumer entirely — switch to a `-thinking` variant only where deep reasoning pays for itself.

[Back to README](../README.md)
