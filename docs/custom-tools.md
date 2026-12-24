# Custom Tools (API)

This document covers custom tool integration for API clients (e.g., Home Assistant, Open WebUI, OpenCode).

For CLI local actions (file operations, code execution), see [local-actions.md](local-actions.md).

---

## Transport modes

`server.customTools.mode` selects how client `tools[]` travel to Lumo. It is a dropdown in the config editor (**Tools → Transport**); each mode gates its own settings there.

### `native` (default)

Client tools ride the chat request as real OpenAI function schemas (the upstream `clientTools` support), and Lumo answers with structured `tool_calls`. No protocol instructions are injected: the model sees clean tool definitions, and its native module prompts (`customTools.native.instructions.modules`) carry domain/workflow knowledge only. Flat tool shapes (`{type:"function", name, parameters}` without the nested `function` wrapper) are accepted and normalized at the request boundary.

Tool calls stream to the client in both transports: `delta.tool_calls` chunks on `/v1/chat/completions` and `response.function_call_arguments.*` events on `/v1/responses`.

Requires the Lumo backend to accept client function tools. If Proton changes the wire, flip back to `legacy`.

### `legacy` (rollback)

The JSON-code-block protocol described below: battle-tested, works everywhere, at the cost of a large injected prompt and text-detection heuristics. Existing configs behave byte-identical; recovery bounces, routing and the flat `customTools.modules` prompts belong to this world and are inert in native mode.

---

## How the legacy proxy works

The contract with Lumo: a custom tool is **text** — one JSON object, preferably in a ` ```json ` fence, name prefixed by `customTools.prefix`. Bounce is the same: if Lumo uses its native pipeline (or only announces an action in prose), ask it to emit that JSON again.

1. **In** — `tools[]`, `tool_calls`, `function_call_output` cannot go to Proton (400). Flatten them: past calls become the same fenced JSON Lumo is told to emit; results become `[Tool Result: name]`.
2. **Out** — locate a fence or a raw `{ "name":` blob, then extract `{name, arguments}` (strict JSON, jammed objects, then lenient strings). Prefix stripped for the client.

If a call is not executed, the log says `[tools] not executed` and why.

## Warning

This section applies to `legacy` mode. Native mode has no injected protocol and no text detection, so most of these failure modes disappear.

Custom tool support is experimental. Tool calls can fail because of:

- **Too many tools**: Lumo gets confused when the client provides many tools or (very) long instructions.
- **Misrouted calls**: Lumo routes custom tools through its native pipeline, which fails server-side. lumo-box bounces these back, but this adds latency and isn't always reliable.
- **Only-announced calls**: Lumo narrates an action ("I would edit the file...") without emitting the JSON block. The `recovery` bounces cover this.
- **Wrong tool/arguments**: Lumo sets the wrong tool name or arguments.
- **Detection failures**: JSON code blocks or mid-line `{"name":…}` objects are not properly detected or parsed. Example JSON that names a tool not in the request is left as text.

This requires trial and error. Experiment with `server.instructions` settings to improve results.

**Privacy note**: When Lumo misroutes a tool call, the tool name and arguments are sent to Proton's servers via the native tool pipeline. This data may be processed unencrypted server-side and could appear in Proton's logs. If your tools handle sensitive data, be aware of this risk. Tool results are not affected: they flow through the normal message pipeline with encryption.

---

## Quick Start

1. Native mode is the default: nothing to configure, the client's `tools[]` are forwarded as function schemas. Keep `customTools.enabled: true` (the default).
2. Configure your API client (Home Assistant, Open WebUI, etc.) to use tools as normal.
3. lumo-box returns Lumo's tool calls in OpenAI format for your client to execute.

In `legacy` mode, whatever `call_id` the client echoes (`toolname__synth__…`, `call_…`, `fc-…`), the result is rewritten to a user message (`[Tool Result: name]` plus the output) before it goes to Proton — sending the OpenAI tool protocol through would 400. In `native` mode the upstream wire carries tool results natively.

## Configuration

### Enable Custom Tools

```yaml
server:
  customTools:
    # Honor tools[] from the client. Default is true.
    enabled: true

    # Prefix added to custom tool names to distinguish from Lumo's native tools.
    # Applied to tool definitions sent to Lumo, stripped from tool calls returned to client.
    # Set to "" to disable prefixing. Default "user:".
    prefix: "user:"
```

### Tool Routing (`customTools.routing`)

How native Proton tools and client tools coexist. In native mode both families ride the same request (`[...serverTools, ...clientTools]`); in legacy mode the setting is inert.

```yaml
server:
  customTools:
    routing:
      nativeTools: "auto" # auto | always | never
```

- **auto** (default): native tools are advertised alongside client tools.
- **always**: same as auto today (kept for compatibility).
- **never**: never advertise native tools — deterministic custom-tool-only behavior.

### Desktop tool translation (`customTools.desktop`)

Native mode only. The Lumo Desktop advertises its connector tools namespaced as `<connector>__<tool>` (`bash__run`, `filesystem__fs_read`, `filesystem__fs_write`, `filesystem__fs_edit`, `filesystem__fs_search`) with the desktop's own parameters (`path`, `old_string`, …). Models trained on that surface recognize those names and shapes, so the box translates its wire tools to match — in both directions:

- `aliases: on`: client tools `shell`/`read`/`write`/`edit` are advertised as `bash__run`/`filesystem__fs_read`/`filesystem__fs_write`/`filesystem__fs_edit` with the desktop description and parameter names. Inbound calls under those names (also the desktop webclient's single-underscore reflex names `bash_run`, `filesystem_fs_read`, …) map back to the client tool name, and the desktop argument keys map onto the client tool's own property names (detected from its schema; e.g. `path` → `filePath`, `old_string` → `oldString`). Replayed history is rewritten the same way (tool name and argument keys) so history agrees with the advertised schemas. `off` (default) advertises the client's own names and schemas.
- `filesystem__fs_read` uses `offset`/`limit` (1-based line numbers), not the desktop's byte-range `start`/`end`: the proxy cannot convert byte offsets into the client's line numbers, and byte offsets advertised as line numbers would silently read the wrong lines.
- `filesystem__fs_search` is synthesized whenever the request carries both `glob` and `grep` while `aliases` is on (routing `mode: "name"` → `glob`, `"content"` → `grep`); there is no separate switch. A client that already sends a tool of that name keeps it untouched unless both targets are present.

Inbound translation is unaffected by `aliases: off`: a desktop reflex name still resolves to the client tool (and its argument keys) when that tool is part of the request.

### Reply Recovery (`customTools.recovery`) — legacy only

Lumo sometimes thinks about a tool call but never emits the JSON block: it ends a reply on a dangling colon, narrates the call in prose (`[Assistant tool call]: …`), or answers with no text at all (thinking-only loop). The recovery bounces send the reply back with a short correction so the model emits the fenced JSON:

```yaml
server:
  customTools:
    recovery:
      bounceDanglingColon: true # reply ends on a dangling colon after announcing an action
      bounceNarration: true # prose narration of a tool call
      bounceBlankReply: true # no message text at all
      danglingColonMaxLength: 2000 # max reply length still eligible
      danglingColonLastLineMaxLength: 500 # max last-line length still eligible
```

All bounces are on by default; the lengths cap how large a reply may be before a bounce is pointless (long prose would waste a roundtrip). The bounce text comes from `instructions.forAnnounceBounce`.

### Tool-round limit (`customTools.recovery.toolRoundLimit`) — native only

An agent that keeps calling tools without ever wording a status reply leaves a history that ends in tool rounds only. The round fuse watches that tail (consecutive tool-call/tool-result rounds with no text turn between them) and escalates in stages instead of cutting the session:

1. **3/4 of the limit**: an advisory status notice rides the request (what is done, what is still open, next step) and says a text turn resets the count. Nothing is blocked.
2. **One round before the limit**: the notice repeats with the stricter wording that the next silent round hits the limit.
3. **Above the limit**: the next requests are forwarded with **all tools withdrawn** (`tools: []`) and a status-report instruction, so the model answers in text. That text turn ends the trailing tool tail, so the next request starts fresh with tools.
4. **Backstop**: when the tool-free status rounds keep coming back unanswered as tool rounds (at most two wrap-up rounds per streak), the request is refused in plain prose that says how to continue.

A text turn between tool rounds (a progress line written alongside a call) resets the count, so a long working session can run as long as the model talks to the user now and then. `0` disables the cap. Default `40`.

### Instruction Modules (`customTools.modules`) — legacy

Optional instruction packs appended to `forTools` when enabled — extend the protocol without editing the base template. Native mode has its own world under `customTools.native.instructions.modules` (domain/workflow knowledge, no protocol boilerplate).

```yaml
server:
  customTools:
    modules:
      homeAssistant:
        enabled: false
        prompt: |
          # Home Assistant
          HA proxy tools (ha_call_read_tool, ha_call_write_tool, ha_call_delete_tool)
          have their own nested "name" and "arguments". ...
```

`{{prefix}}` is interpolated at runtime. The module prompt must not repeat the base protocol — it is appended to `forTools`. The Home Assistant module ships as the built-in example; the module fields surface on `/config` under **Prompts → General**.

The module toggle renders in the config editor with the other prompt fields (sorted below the base prompts regardless of YAML position).

### Instructions Template

The instructions sent to Lumo are assembled from a template (**legacy transport only** — in native mode no protocol template runs; see [Transport modes](#transport-modes)):

```yaml
server:
  instructions:
    # Template for assembling instructions. Handlebars-like syntax.
    # Available variables: tools, clientInstructions, forTools, fallback, prefix
    template: |
      {{#if tools}}
      {{forTools}}
      {{/if}}

      {{#if clientInstructions}}
      {{clientInstructions}}
      {{else}}
      {{fallback}}
      {{/if}}

      {{#if tools}}
      Below are all the custom tools you can use. Remember, all tools prefixed with `{{prefix}}` are custom tools and must be called by outputting the JSON to the user. Copy each "name" exactly as listed, including `{{prefix}}`. Do not shorten or invent names.

      {{tools}}
      {{/if}}

    # Fallback instructions when no system/developer message is provided
    fallback: |
      Always answer in plain text. Don't use tables, quote blocks, lists, etc. Be concise.

    # Instructions prepended when tools are provided in the request. Can use {{prefix}}.
    forTools: |
      === CUSTOM TOOL PROTOCOL ===
      The tools below are CUSTOM tools, prefixed with `{{prefix}}`.
      ...
      (full text: config.defaults.yaml)
```

The default `forTools` is long and evolves; treat `config.defaults.yaml` as the source of truth rather than a copy here. Its key points: custom tools are **text**, not built-in function calling; JSON goes into a ` ```json ` code block; emit it directly without narrating; results come back as `[Tool Result: name]`; isolated work should prefer the `task` tool (per its schema).

Follow-up turns use `forToolsCompact` instead of `forTools` (when there is more than one user message after flatten). Schemas are still sent in full; only the wrapper is shortened.

Other instruction hooks:

| Key                 | When injected                                                                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `forJsonFormat`     | client sends `response_format` json_object/json_schema (`{{schema}}` interpolated)                                        |
| `forToolRequired`   | `tool_choice: required`                                                                                                   |
| `forToolNamed`      | `tool_choice: {type: function, function: {name}}` (`{{name}}` interpolated)                                               |
| `forToolBounce`     | Lumo routed a call through the native pipeline (the actual call JSON is appended at runtime)                              |
| `forAnnounceBounce` | dangling colon / narration / blank reply bounce                                                                           |
| `injectInto`        | `first` or `last` user message — only applies when the request has **no** tools; with tools the proxy always injects last |

### Instruction Replace Patterns

Clean up client instructions that might confuse Lumo:

```yaml
server:
  instructions:
    # Search/replace patterns applied to client instructions (case-insensitive regex).
    # Each entry: { pattern: "regex", replacement: "text" } - omit replacement to strip.
    replacePatterns:
      - pattern: "(?<![\\w.:-])(?<!native\\s)(?<!custom\\s)(?<!internal\\s)(?<!external\\s)\\btools?\\b(?![\\w[(.])"
        replacement: "custom $&"
```

The default pattern rewrites standalone prose mentions of "tool(s)" to "custom tool(s)" so Lumo separates client tools from its native ones. Identifiers (`ha_call_read_tool`, `tools.browser.back`, `tool_name`) and qualified phrases (native/custom/internal/external tool) are left untouched.

In the default `native` mode none of this instruction machinery runs — the `instructions` section above is the **legacy** transport's protocol. In native mode `tool_choice` is limited to `none` (drops `tools[]` from the request); `auto` / `required` / named are passed as the OpenAI wire field, with no forced enforcement. In legacy mode, `tool_choice` (`auto` / `none` / `required` / named function) is honored via the instructions above; `none` drops `tools[]` from the request.

## Troubleshooting

**Tool calls not detected**

- Ensure `customTools.enabled: true`
- Check that Lumo emits JSON in a ```json code block (`{"name":"user:…","arguments":{…}}`)
- If the log says `name not in client tools[]`, Lumo shortened or invented the name. The prompt tells it to copy `name` from the list; a shorter name is not executed.
- The proxy locates a tool blob in the stream, then extracts `{name, arguments}`: strict JSON, jammed objects, then a lenient parse. If it still fails, the log says `[tools] not executed` with the reason.

**Only prose, no tool call** ("I would now edit the file…" and nothing happens)

- Covered by the recovery bounces: dangling colon, narration, blank reply. Check `customTools.recovery.*` are on (they are by default).
- If persistent, shorten instructions — very long system prompts make Lumo forget the protocol mid-reply.

**Wrong tool names**

- Check `customTools.prefix` — it's added to definitions and stripped from responses
- If prefix is causing issues, set to `""` to disable

**Lumo says "I don't have access to that tool"**

- This is a misrouted call being bounced — should resolve automatically
- If persistent, check logs for bounce failures

**OpenCode / Responses API: 400 loop after a tool call**

- Custom tools are detected from text, so the `call_id` is invented by lumo-box
- Results are flattened to user text (see above). If you still see 400s, check the log for the Proton error body, not just the client retry.

**Payloads containing triple backticks break the tool call**

- Fixed in this fork: fenced tool calls survive string content that itself contains ``` sequences (string-aware scanner in `streaming-tool-detector.ts`). Older ZeroTricks builds corrupted such payloads.

---

## Native Tools

Lumo has built-in tools executed server-side by Proton:

| Tool             | Description                                 |
| ---------------- | ------------------------------------------- |
| `proton_info`    | Proton product information (always enabled) |
| `web_search`     | Web search via Proton's backend             |
| `web_extract`    | Read a web page found by search             |
| `weather`        | Weather data                                |
| `stock`          | Stock prices                                |
| `cryptocurrency` | Cryptocurrency prices                       |

Image tools (`generate_image`, `describe_image`, `edit_image`) exist and are controlled by `server.enableImageTools` (on by default) — see [docs/images.md](images.md).

Web search ships ON for the API (`server.enableWebSearch: true`) and stays OFF for the CLI — turn it off if Lumo should not hit the open web:

```yaml
server:
  enableWebSearch: false
```

Native and custom tools work together per `customTools.routing.nativeTools` (see above).

---

## Skills (Server-Executed)

Your **Lumo skills** — the skill bundles behind the Lumo website's skills feature — can run on the lumo-box host through the API. A sync service pulls them from your Proton account (decrypting the same bundles the official clients sync), and the OpenAI routes gain three **server-executed** tools (upstream `skillTool.ts` contract):

| Tool                   | Description                                                                             |
| ---------------------- | --------------------------------------------------------------------------------------- |
| `use_skill`            | Load a skill's full instructions (`name` — as listed in the catalogue)                  |
| `read_skill_file`      | Read a bundled reference file (`skill`, `path`)                                         |
| `execute_skill_script` | Execute a bundled skill script (`skill`, `path`, `args[]` — through the bash connector) |

The model calls them like any client tool — but lumo-box executes them itself and feeds the result straight back to Lumo. The client never sees them, and nothing lands in the message history as text: the calls and results travel the same native wire roles (`tool_call` / `tool_result`) the official client uses. Skill names stay private — the schemas never list them; the model learns them from the skill catalogue injected into the encrypted system turn. In `legacy` mode skills are not offered at all (there is no structured channel for them there).

### Enable

```yaml
skills:
  enabled: true
  # How often the sync service polls Proton for skill changes (seconds).
  syncIntervalSec: 60
```

Skill tools ride every native-mode request that carries `tools[]` — plain chat (no client tools) never sees them, background traffic (title generation, compaction) sends no tools at all.

### Execution safety

- Skill scripts run through the **bash connector's policy and approval gate** — with `policy: "ask"` the web app dock prompts you per execution, exactly like the webapp's own skill bridge and the desktop app.
- The plaintext bundle cache is the desktop-parity `skills.rs` contract: size- and path-limited, account-bound, wiped on sign-out.
- Sync requires a signed-in session with `keyPassword` (conversation-sync-grade credentials); without it the sync service stays inert.
- Cloud **skill-picker calls are declined server-side**: when Lumo tries the website's skill_* picker channel instead of the `use_skill` family, lumo-box answers with a structured error bouncing it back to the proper tools (the picker assumes Proton's cloud skill runtime, which a self-hosted box does not run).

### Upstream provenance

- Decryption/serialization mirrors WebClients `applications/lumo/src/app/features/skills/skillSerialization.ts` (+ `skillRuntime.ts` revision) — see the header of `src/proton/skill-serialization.ts`.
- Runtime cache + execution mirror ProtonLumo/lumo-desktop `src-tauri/src/skills.rs` — see `src/skills/skill-cache.ts`.

---

## How Custom Tools Work (legacy transport)

> **Legacy transport only.** The default `native` mode needs none of this — the tools ride the wire as function schemas and the answers come back as structured `tool_calls`. This section documents the `legacy` JSON-fence protocol (rollback / offline debugging).

1. **Tool definitions are prefixed** with `customTools.prefix` (e.g., `get_weather` becomes `user:get_weather`)
2. **Instructions are assembled** from `instructions.template` with tool definitions as JSON, plus any enabled module prompts appended
3. **Instructions are prepended** to a user message as `[Project instructions: ...]`
   - With client tools the proxy always injects into the **last** user message (so long sessions do not drop the protocol).
   - `instructions.injectInto` only applies when the request has no tools (`first` or `last`).
4. **Lumo outputs tool calls** as JSON in a markdown `json` code block (the detector also accepts a raw line):

   ````
   I'll check the weather for you.
   ```json
   {"name": "user:get_weather", "arguments": {"city": "Paris"}}
   ```
   ````

   _If Lumo misroutes the call or only announces it, lumo-box bounces it — see [Misrouted Tool Calls](#misrouted-tool-calls)._

5. **lumo-box detects and extracts** tool calls, strips the prefix, and returns in OpenAI format
6. **Your client executes** the tool and sends results back

### Response Format

```json
{
  "choices": [{
    "message": {
      "role": "assistant",
      "content": "I'll check the weather for you.",
      "tool_calls": [{
        "id": "call_abc123",
        "type": "function",
        "function": {
          "name": "get_weather",
          "arguments": "{\"city\": \"Paris\"}"
        }
      }]
    }
  ]}
}
```

---

## Misrouted Tool Calls

Sometimes Lumo routes a custom tool through its native SSE pipeline instead of outputting JSON text. This always fails because Proton's backend doesn't know the tool.

### What Happens

1. lumo-box detects the misrouted call (tool name not in `KNOWN_NATIVE_TOOLS`: `proton_info`, `web_search`, `web_extract`, `weather`, `stock`, `cryptocurrency`, plus the image tools when `enableImageTools` is on)
2. Suppresses Lumo's error response ("I don't have access to that tool...")
3. Bounces the call back with `instructions.forToolBounce`
4. Lumo re-outputs the tool call as JSON text
5. Normal detection extracts the tool call

This is transparent to API clients — the bounce happens internally.
