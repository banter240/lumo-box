# Getting Started — run your own lumo-box

This is the quickest way to run lumo-box locally: one command, one fixed
port, one instance. Perfect for trying it out or connecting a single client.

## Requirements

- [Node.js](https://nodejs.org) 20 or newer
- A free [Proton account](https://account.proton.me/signup) (Lumo works on the free tier)
- That's it — no database, no daemon, no container

## Start

**Linux / macOS:**

```bash
./examples/start-lumo-box.sh
```

**Windows:**

```bat
examples\start-lumo-box.bat
```

Both scripts self-heal your checkout: if `node_modules/` or `dist/` are
missing, they install and build automatically (first run takes a few minutes,
later starts are near-instant). A random local vault key is generated once
and reused afterwards — your session credentials stay on this machine.

## Log in

Once the server prints that it is listening, open:

```
http://127.0.0.1:3003/auth
```

Sign in with your Proton account in the browser. The box then uses your
session locally — prompts and responses go directly between you and Proton's
servers. Nothing is proxied through a third party.

## Use it

With the box running you can:

- Point any [OpenAI-compatible](./config.md) client at `http://127.0.0.1:3003/v1`
- Use it as the backend for AI coding agents (see [`docs/opencode.md`](../docs/opencode.md))
- Explore the [demo CLI chat](./demo-cli-chat.md)

Health check: `curl http://127.0.0.1:3003/health`

### API key (clients)

Clients authenticate with a Bearer key. Without a custom config the server
uses the built-in default:

```
your-secret-api-key-here
```

If you changed `server.apiKey` in your `.local/config.yaml`, use that value in
your client instead — a mismatch fails with `401 invalid api key`. Details:
[`docs/opencode.md`](../docs/opencode.md#api-key).

> **⚠ Change the default key before exposing this box to your network.** The
> key guards BOTH the API and the remote web UI (`/ui-login` unlocks
> config/auth/logs from other devices). The default ships in this repo, so
> it is public knowledge — anyone who can reach the port can use your Lumo
> account. Generate a real secret and mirror it in every client:
>
> ```bash
> openssl rand -hex 32   # → server.apiKey in .local/config.yaml + apiKey in every client
> ```
>
> Tip: the web UI at `http://127.0.0.1:3003/config` can change the key too
> (editor applies it and hot-reloads) — same rule: mirror it in every client.
>
> **Session vault scope — treat it like your Proton account.** After login, the
> box stores your Proton **session** in an encrypted vault (`vault.enc`, unlocked
> by `vault-key` in the same folder). That session is a live credential: whoever
> gets both files can act as you. Keep them private, never commit, never paste.
> Reset = delete `.local/` (revokes the session locally). Scope caveat: we cannot
> guarantee what the session reaches beyond Lumo (Proton Mail, Proton Pass, …) —
> assume broad access and protect it accordingly.

## Configuration

Copy `config.local.example.yaml` to `.local/config.yaml` and edit from there —
see [`docs/config.md`](./config.md) for every option (logging, custom tools,
port, etc.).

## Optional: sandbox the OpenCode client

AI coding agents run shell commands from model suggestions. If you want that
power **without** giving the agent write access to your machine, use
[`examples/sandbox-opencode.sh`](sandbox-opencode.sh) (Linux, needs
[bubblewrap](https://github.com/containers/bubblewrap)):

```bash
./examples/sandbox-opencode.sh /path/to/your/project
```

The agent sees the whole OS read-only (all tools work), one writable project
directory, and your real `$HOME` does not exist for it — so a misdirected
`rm -rf` or junk write physically cannot leave the project. Session data,
logins and formatter caches are re-bound so OpenCode works normally.

Note: this confines the **client**. The lumo-box server should run outside
the sandbox (it holds the Proton session vault). Also keep the server-side
`connectors` (bash/filesystem/browser) disabled if you enable unattended
agents — connectors execute with full server permissions and bypass this
sandbox by design.

## Notes

- The starter uses **port 3003 and the `.local/` folder inside the checkout**.
  If the port is taken, free it first — one lumo-box per machine is the
  intended setup for these scripts.
- To stop: press `Ctrl+C` in the terminal.
- To fully reset: delete the `.local/` folder (you will need to log in again).
