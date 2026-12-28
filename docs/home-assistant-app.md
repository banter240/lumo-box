# Lumo-Box for Home Assistant

Thanks to [ansks](https://codeberg.org/denix)
([ha_app-lumo-tamer](https://codeberg.org/denix/ha_app-lumo-tamer)) for the idea
of a Home Assistant app and for the app icon.

The repository is a Home Assistant app repository. Add it as a custom
repository and install the **Lumo-Box** app from the store:

1. **Settings → Apps → Install app → ⋮ → Repositories**
2. Add the repository URL — pick the update track you want:

   | Track  | Repository URL                              | Image                        |
   | ------ | ------------------------------------------- | ---------------------------- |
   | Stable | `https://github.com/banter240/lumo-box`     | released `main` builds       |
   | Dev    | `https://github.com/banter240/lumo-box#dev` | `dev` prereleases (`-dev.N`) |

   Home Assistant app repositories are cloned from one branch; the branch
   after `#` decides which one, and with it the version the store offers and
   updates to. `main` has only stable releases, `dev` carries the prereleases.
   The released image tag matches the manifest version
   (`ghcr.io/banter240/lumo-box:<version>`), so updating the app pulls the
   build that belongs to the store entry.

3. Install **Lumo-Box** and start it.

The app runs the released lumo-box image for its own version with the glue it
needs on Home Assistant:

- **Sign-in and settings** live in the sidebar panel (account, settings, logs).
  Every box UI page is served under the ingress path by `ingress.mjs`; the API
  surface stays closed there. The panel is registered by the Supervisor when
  **Show in sidebar** is enabled on the app page (administrators only). Home
  Assistant takes only a Material Design Icons name for `panel_icon`, so the
  sidebar entry uses `mdi:cat`; the app icon itself is `icon.png`.
- **API**: `http://<home-assistant-host>:3004/v1` (plain HTTP) with the API key
  from the app options. Home Assistant integrations reject the self-signed
  certificate of the HTTPS port, so use port 3004. `https://<host>:3003` serves
  the same API for clients that accept it.
- **Prerequisites**: `amd64` or `aarch64` (multi-arch image), about 300 MB.

Updates come from the Supervisor: the app has **Updates** on its page like any
other app (and an update chip in the store), driven by the repository branch
above. The box's own GitHub/Docker self-update is off for an app install.

## Use it as a conversation agent and AI Task

Home Assistant ships the **LiteLLM** integration (Settings → Devices & services
→ Add integration → LiteLLM), which takes an arbitrary OpenAI-compatible base
URL. Point it at the box to get a native conversation agent and an AI Task
evaluation entity without any custom integration:

1. **Settings → Devices & services → Add integration → LiteLLM**
2. URL: `http://<home-assistant-host>:3004` (the integration appends `/v1`;
   plain HTTP, because Home Assistant rejects the self-signed cert on 3003).
   API key: the key from the app options.
3. On the integration page add a **Conversation agent** subentry (model
   `lumo` or `lumo-max`, device control `assist`), a **Speech-to-text**
   subentry (the box's `/v1/audio/transcriptions`, Proton's realtime
   transcription model — see [speech-to-text.md](speech-to-text.md)) and
   optionally an **AI task** evaluation subentry. Text-to-speech stays with
   Home Assistant's own engine (e.g. Piper); the box has no TTS endpoint.
4. Pick the agent and the speech-to-text engine under **Settings → Voice
   assistants** to use them in Assist.

The model list comes from the box's `/v1/models`, so every box model name is
selectable. LiteLLM's AI task covers typed evaluation questions
(`ai_task.evaluate`); the general `ai_task.generate_data` task ("Suggest"
button, structured data in automations) is not offered by LiteLLM. For that
task, or for a single conversation-only integration, HACS
[Extended OpenAI Conversation](https://github.com/jekalmin/extended_openai_conversation)
also works (its `response_format` JSON schema is supported on
`/v1/chat/completions`).

The stock **OpenAI** integration has no base-URL field, so it cannot point at
the box.

## Options

| Option   | Default | lumo-box setting           |
| -------- | ------- | -------------------------- |
| `apiKey` | —       | `server.apiKey` (required) |

The app's configuration page carries only the API key (Home Assistant's OpenAI
integration needs it). It is the only place to change the key in an app
install: the box's Settings page has no API key field there, and
`PUT /v1/config`, import and reset refuse the path. Every other setting —
model name, tier, reasoning, tools, web search, pacing, accounts — lives in
the box's own **Settings** page in the sidebar, the same UI as any other
lumo-box install.

Locked for an app install: `updates.enabled: false` (the Supervisor owns the
version), `webapp.enabled: false`, bash/filesystem connectors off, TLS on
(self-signed, port 3003), plain-HTTP API on port 3004, no proxy trust, and
the API key is owned by the app configuration. The list lives once in
`ha-addon/lumo-box/deployment-locks.json`, as flags (`no-updates`,
`no-webapp`, `no-shell`, `no-proxy-trust`, `ha-network`, `app-api-key`) that
the `ha-addon` deployment combines. `BOX_DEPLOYMENT` selects what applies — a
deployment name, a flag name, or a comma-separated list (`BOX_DEPLOYMENT=no-webapp,ha-network`).
The app entrypoint sets `BOX_DEPLOYMENT=ha-addon`, so the box loads the locked
values instead of the file's, hides the Updates, Web app and Connectors
sections (and the update chip) in its UI, and refuses them on `PUT /v1/config`,
import and `/v1/update`. A `config.yaml` entry for a locked setting is ignored,
so the Settings page and the app glue can never disagree about what is fixed.

The first start writes `lumo-box/config.yaml` in the Home Assistant config
folder (`/config/lumo-box/config.yaml` on the host, `/homeassistant/lumo-box/`
in the app); later starts keep the settings saved in the sidebar and only
re-apply the fixed values above plus the API key from the app options.
Restart the app after changing the key so new requests use it.

The app mounts the Home Assistant config folder, so `lumo-box/config.yaml` is
reachable from a file editor, Samba or a shell next to `configuration.yaml`.
The host-only settings that the Settings page marks read-only — update source,
browser/vault paths, log targets, connector roots and bash — are edited there;
the box reads the same file as `/data/config.yaml` through a symlink, so UI
edits and manual edits hit one file. Restart the app after editing it by hand.
The locked settings above are the exception: editing them in the file does
nothing while the app runs them. On every start the entrypoint cleans the file
the same way the box does: unknown keys (retired options, leftovers of old
shapes) and leaves whose value fails the config schema — plus the unlocked
keys of a section the deployment hides — are dropped, with the previous file
kept as `lumo-box/config.yaml.bak`. A typo in a hand edit therefore cannot
keep the app from booting; after a cleanup the app log names what was removed.

The Proton vault stays in `/data` (keep it in backups; its key is
`/data/vault-key`).

## Mapping and validation

`ha-addon/lumo-box/config-gen.mjs` translates the options to the box config and
is checked against the real config schema by `tests/unit/ha-addon.test.ts`. The
app manifest `ha-addon/lumo-box/config.yaml` carries the version; the release
script updates it together with `package.json`, and the app image is built from
`ghcr.io/banter240/lumo-box:<version>`.

Without the app, the Docker setup in
[howto-home-assistant.md](howto-home-assistant.md#docker-setup) does the same job
on any machine.
