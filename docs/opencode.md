# OpenCode configuration

Use **`lumo-max`** for coding (GLM). Thinking is on by default for that model. Keep `server.customTools.enabled: true` (the default) so OpenCode tools are forwarded — they travel as real function calls (native transport, the default) and come back as `delta.tool_calls` on the stream. The `legacy` transport (JSON code blocks, `forAnnounceBounce` colon-bounce) remains available as a config rollback.

`build` / `plan` use lumo-max. Isolated jobs can use OpenCode `task` (`lite` / `explore` / `general`). In `legacy` mode a short reply that ends with a colon and no tool JSON is bounced once (`forAnnounceBounce`); native mode needs no bounce.

Lumo's window is **256.0K tokens** by default (the in-app meter; live per-model values come from `/v1/models` and may differ). Sane integer defaults: `limit.context` **262144**, `limit.output` **26214** (25.6K reserved to keep chatting) — check `/v1/models` for the exact live values of the model you use. The proxy does not expose that meter; without these limits OpenCode auto-compaction never runs. Details: [README: Context window](../README.md#context-window).

The default `server.models.allowedModels` are `lumo`, `lumo-lite`, `lumo-max`, and `apertus-15` (Apertus 1.5). With `server.reasoning.autoVariants: true` (the default), `/v1/models` additionally advertises a pinned `-thinking` variant for each (`lumo-thinking`, `lumo-max-thinking`, …) — each one thinks even when a client sends `reasoning_effort: "none"`, which is exactly what OpenCode's thinking switcher (declared as `capabilities.reasoning.toggle`) sends. Aliases: `apertus` / `apertus-1.5` → `apertus-15`.

Add Lumo to `provider` in your OpenCode `opencode.json` / `opencode.jsonc`:

```json
{
  "provider": {
    "lumo-box": {
      "models": {
        "lumo": {
          "name": "Lumo",
          "limit": { "context": 262144, "output": 26214 },
          "attachment": true,
          "modalities": { "input": ["text", "image"], "output": ["text"] }
        },
        "lumo-lite": {
          "name": "lumo-lite",
          "limit": { "context": 262144, "output": 26214 },
          "attachment": true,
          "modalities": { "input": ["text", "image"], "output": ["text"] }
        },
        "lumo-max": {
          "name": "lumo-max",
          "limit": { "context": 262144, "output": 26214 },
          "attachment": true,
          "modalities": { "input": ["text", "image"], "output": ["text"] }
        },
        "apertus-15": {
          "name": "Apertus 1.5",
          "limit": { "context": 262144, "output": 26214 }
        },
        "lumo-max-thinking": {
          "name": "lumo-max (always thinking)",
          "limit": { "context": 262144, "output": 26214 },
          "attachment": true,
          "modalities": { "input": ["text", "image"], "output": ["text"] }
        }
      },
      "name": "Lumo (local)",
      "npm": "@ai-sdk/openai-compatible",
      "options": {
        "baseURL": "http://localhost:3003/v1",
        "apiKey": "your-secret-api-key-here"
      }
    }
  }
}
```

## API key

> **Change the default key immediately.** The API key grants **full access to your lumo-box** — every conversation, every completion — and through the box to your **Lumo account**. It ALSO unlocks the web UI from other devices: anyone on your network who knows the key can open the box's pages (config, auth, logs) at `/ui-login` without sitting at your machine.
>
> The built-in default (`your-secret-api-key-here`) is public knowledge (it ships in this repository). Anyone who can reach the port and knows the default can use your Lumo AND unlock the UI remotely. Generate your own:
>
> ```bash
> openssl rand -hex 32   # → server.apiKey in config.yaml + apiKey in every client
> ```

> **The `apiKey` must match the server's `server.apiKey`.**
>
> - No custom config? The server runs on the default from `config.defaults.yaml`:
>   **`your-secret-api-key-here`** — the value above works out of the box, but see the warning above: change it.
> - Changed `server.apiKey`? You can edit it comfortably in the **web UI** at `http://127.0.0.1:3003/config` (the editor applies the change and hot-reloads the server), or manually in your `.local/config.yaml` — put **that exact value** into `apiKey` here too. A mismatch is rejected with `401 invalid api key`.

## Session vault scope — treat it like your Proton account

After login, the box stores your Proton **session** in an encrypted vault
(`vault.enc`, unlocked by `vault-key`). That session is a live credential for
your Proton account — losing both files together is equivalent to handing
someone your logged-in browser.

- Keep `vault-key` and `vault.enc` private; never commit them, never paste them anywhere.
- Deleting `.local/` (or logging out) revokes the local session.
- **Scope caveat:** we don't guarantee what this session can and cannot reach
  beyond Lumo (e.g. Proton Mail, Proton Pass). Assume broad account access —
  protect the vault accordingly. If you know the exact scope, please document
  it here.

**Images (vision):** to let OpenCode attach images/screenshots, add `"attachment": true` and `"modalities": { "input": ["text", "image"], "output": ["text"] }` to each Lumo model, `server.bodyLimit` (default `"10mb"`) covers the base64-encoded images out of the box. See [README: Images](../README.md#images) for inbound vision and outbound generation. Images are U2L-encrypted before they leave the proxy. To let Lumo create and edit images, set `server.enableImageTools: true`; generated images come back as markdown data-URL images in the reply, and asking to change "the previous image" makes Lumo call `edit_image` on it.

The proxy reports live `context_window` and `max_tokens` in each `/v1/models` entry (per-model, fetched from Proton; 262144/26214 as fallback), but keep the explicit `limit` block — OpenCode does not reliably auto-discover them. `reasoning_effort` accepts `none / high / default`; other OpenAI effort grades are rejected with HTTP 400. Lumo's mode is binary (fast / thinking) — model `capabilities.reasoning.toggle` in the OpenCode provider config gives you the clean none/thinking switcher instead. Your `server.reasoning.default` applies when the request sends none or `default`.

## Skills for agents

With `skills.enabled: true` on the box, OpenCode agents can load and run your Lumo skills — server-side, no client setup. The tools (`use_skill`, `read_skill_file`, `execute_skill_script`) ride the same native transport as OpenCode's own function calls; lumo-box executes a skill script itself (bash approval gate applies) and returns the result inside the same completion. Nothing to add in `opencode.json`.

- The `general` / `explore` subagents inherit the same tools; an `execute_skill_script` there still prompts for approval in the web app dock when bash policy is `ask`.

Details: [docs/custom-tools.md](custom-tools.md#skills-server-executed).
