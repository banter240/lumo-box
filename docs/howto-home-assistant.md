# How-to use Lumo as a Voice Assistant in Home Assistant

This guide walks you through setting up [Proton Lumo](https://lumo.proton.me/) as a voice assistant in Home Assistant using lumo-box.

> **Official API support [is coming](https://www.reddit.com/r/lumo/comments/1qsa8xq/comment/o304ez3/) to Lumo!**  
> lumo-box will be ported to use the new API when it becomes available, and obsolete parts will be stripped out (depending on API features such as OpenAI compatibility, tools, conversation support). If you can't wait, give lumo-box a go!

<img src="images/ha-lumo.png" alt="Lumo, Home Assistant's housecat" height="150px">

**What you'll get:** Lumo as your housecat: a [privacy-friendly](https://proton.me/support/lumo-privacy) AI assistant that can answer questions and control your smart home devices.

**Time:** 15-30 minutes

**You'll configure:**  
**[Part 1: lumo-box](#part-1-set-up-lumo-box)** - a proxy server that connects to Proton Lumo  
**[Part 2: Home Assistant](#part-2-configure-home-assistant)** - to use lumo-box as a voice assistant

**Skill level:** Moderate  
You should be comfortable with editing configuration files, running terminal commands, and basic Home Assistant administration.

**Prerequisites**

- Home Assistant installed and running
- A Proton account (free works, [Lumo Plus](https://lumo.proton.me/) gives unlimited daily chats and more)
- A computer or server to run lumo-box on the same private network or machine as Home Assistant

**Be aware:** The use of lumo-box may violate Proton's terms of service; use at your own risk. [Full Disclaimer](../README.md/#full-disclaimer)

---

## Part 1: Set up lumo-box

Choose your installation method for lumo-box. Docker is recommended if you're familiar with it.

| Method                        | Requirements                                |
| ----------------------------- | ------------------------------------------- |
| [Docker Setup](#docker-setup) | Docker, Git                                 |
| [Native Setup](#native-setup) | Node.js 18+ (22 recommended), Go 1.25+, Git |

---

### Docker Setup

#### Step 1: Install

```bash
git clone https://github.com/banter240/lumo-box.git
cd lumo-box
git checkout dev
# Create secret key to encrypt the token vault (or alternatively, use another secrets manager)
mkdir -p secrets && chmod 700 secrets
openssl rand -base64 32 > secrets/lumo-vault-key
chmod 600 secrets/lumo-vault-key
cp -n .env.example .env
# Compose bind-mounts this file. If it is missing, Docker creates a directory.
touch config.yaml
```

The container runs the GHCR tag in `.env` (`BOX_IMAGE`), not this git checkout. Default is `:latest` (main). Self-update: [Updates](updates.md).

#### Step 2: Configure

Create `config.yaml`:

```yaml
server:
  apiKey: "your-secret-api-key-here"
  customTools:
    enabled: true # default; needed for Assist device tools
  enableWebSearch: true # optional; Lumo's own web search (off in defaults)
  reasoning:
    default: high # HA omits effort; defaults file is none (compact)
```

If you customize `instructions.forTools` with Home Assistant nested `ha_call_*` / Hass* examples, copy the same nesting into `forToolsCompact`. Follow-up turns only send the compact protocol; tool schemas stay in full.

> **Security:** Keep your API key private and make sure lumo-box is only accessible from your local network, not the internet.

#### Step 3: Authenticate with Proton

```bash
docker compose up -d lumo_box
# open http://<host>:3003/auth
```

Type your Proton email, password, and 2FA if you use it. No extra container.

Optional: [web config](config.md) at `http://<host>:3003/config` (web search, reasoning, tools).

<details>
<summary><strong>I'm asked to enter a CAPTCHA</strong></summary>

Log in to Proton in a regular browser from the same IP first. This often clears the challenge. If you're still hit with a CAPTCHA challenge or Proton 2028 after, use the [Docker sidecar](authentication.md#headless--docker) (start, extract, then remove only `lumo-box-browser`).
</details>

<details>
<summary><strong>Why do I have to enter my password?</strong></summary>

Proton's security model doesn't allow for a simple OAuth authentication. Your credentials are not saved or logged, and security tokens are stored encrypted. [Read further](authentication.md#security) for more information or other authentication methods.

</details>
<br>

#### Step 4: Verify

```bash
curl http://localhost:3003/health # Should include "status":"ok"
docker compose logs -f lumo_box
```

**→ Continue to [Part 2: Configure Home Assistant](#part-2-configure-home-assistant)**

---

### Native Setup

#### Step 1: Install dependencies

**On Debian/Ubuntu:**

```bash
sudo apt install -y nodejs golang git
```

**On macOS (Homebrew):**

```bash
brew install node go git
```

**Verify:**

```bash
node --version   # Should show v18.x or higher
go version       # Should show go1.25 or higher
```

#### Step 2: Clone and build

```bash
git clone https://github.com/banter240/lumo-box.git
cd lumo-box
git checkout dev
npm install && npm run build:all
# Optionally install command `lumo_box` globally
# If you don't, replace "lumo_box" with "npx lumo-box" in all commands
npm link
```

#### Step 3: Configure

Create `config.yaml`:

```yaml
server:
  apiKey: "your-secret-api-key-here"
  customTools:
    enabled: true # default; needed for Assist device tools
  enableWebSearch: true # optional; Lumo's own web search (off in defaults)
  reasoning:
    default: high # HA omits effort; defaults file is none (compact)
```

If you customize `instructions.forTools` with Home Assistant nested `ha_call_*` / Hass* examples, copy the same nesting into `forToolsCompact`. Follow-up turns only send the compact protocol; tool schemas stay in full.

> **Security:** Keep your API key private and make sure lumo-box is only accessible from your local network, not the internet.

#### Step 4: Authenticate with Proton

```bash
lumo_box auth login
```

Enter your Proton email, password, and 2FA code (if enabled).

<details>
<summary><strong>I'm asked to enter a CAPTCHA</strong></summary>

Log in to Proton in a regular browser from the same IP first. This often clears the challenge. If you're still hit with a CAPTCHA challenge or Proton 2028 after, use the [Docker sidecar](authentication.md#headless--docker) (start, extract, then remove only `lumo-box-browser`).
</details>

<details>
<summary><strong>Why do I have to enter my password?</strong></summary>

Proton's security model doesn't allow for a simple OAuth authentication. Your credentials are not saved or logged, and security tokens are stored encrypted. [Read further](authentication.md#security) for more information or other authentication methods.
</details>

<details>
<summary><strong>I get an error saying no secure key storage is available.</strong></summary>

By default, lumo-box will encrypt fetched tokens with a password saved to your OS keychain. If this is unavailable (for example on headless environments), you can alternatively create a keyfile and guard it with your life:

```bash
openssl rand -base64 32 > /path/to/your/lumo-vault-key
chmod 600 /path/to/your/lumo-vault-key
```

And add to `config.yaml`:

```yaml
auth:
  vault:
    keyFilePath: "/path/to/your/lumo-vault-key"
```

</details>

#### Step 5: Start the server

```bash
lumo_box server
```

#### Step 6: Verify

In a new terminal:

```bash
curl http://localhost:3003/health
# JSON includes "status":"ok" (plus queue and auth)
```

**→ Continue to [Part 2: Configure Home Assistant](#part-2-configure-home-assistant)**

---

## Part 2: Configure Home Assistant

lumo-box acts as an OpenAI compatible server, so we'll use an OpenAI integration in Home Assistant to connect to it. There are two options: the standard [OpenAI](https://www.home-assistant.io/integrations/openai_conversation/) integration, and the [Extended OpenAI Conversation](https://github.com/jekalmin/extended_openai_conversation). Which one you'll need depends on your Home Assistant installation:

| Installation      | Method                                                                          |
| ----------------- | ------------------------------------------------------------------------------- |
| Docker / Core     | [Configure OpenAI using an environment variable](#standard-openai-conversation) |
| Home Assistant OS | [Configure the native LiteLLM integration](#litellm-integration)                |

> **Note:** Home Assistant OS doesn't support setting environment variables for the standard OpenAI integration. Use the native **LiteLLM** integration, which takes a custom base URL and needs no custom component or HACS. [Extended OpenAI Conversation](#extended-openai-conversation) remains an alternative if you already have it or need its `ai_task.generate_data` support.

---

### LiteLLM integration

Home Assistant ships the **LiteLLM** integration, which accepts any OpenAI-compatible base URL — no HACS, no custom component.

#### Step 1: Add the integration

1. Go to **Settings** > **Devices & Services**
2. Click **Add Integration** and select **LiteLLM**
3. Configure:
   - **URL:** `http://YOUR_SERVER_IP:3003` (the integration appends `/v1`; use `:3004` if Home Assistant rejects the self-signed cert on 3003)
   - **API Key:** Your lumo-box API key
4. Click **Submit** — the box's model names (`lumo`, `lumo-max`, ...) appear in the model lists.

#### Step 2: Add the conversation agent

On the LiteLLM integration page, add a **Conversation agent** subentry with model `lumo` (or `lumo-max`) and device control **Assist**. Optionally add a **Speech-to-text** subentry (the box's `/v1/audio/transcriptions` — see [speech-to-text.md](speech-to-text.md)) and an **AI task evaluation** subentry. Text-to-speech stays with Home Assistant's own engine (e.g. Piper); the box has no TTS endpoint.

The LiteLLM AI task covers `ai_task.evaluate` (typed questions). For `ai_task.generate_data` (the "Suggest" button, structured data in automations), use Extended OpenAI Conversation below.

![OpenAI integrations in Home Assistant](images/ha-openai-integrations.png)

---

### Standard OpenAI integration

#### Step 1: Set the OpenAI base URL

Set this environment variable for Home Assistant:

```
OPENAI_BASE_URL=http://YOUR_SERVER_IP:3003/v1
```

- **Docker:** Add `-e OPENAI_BASE_URL=http://YOUR_SERVER_IP:3003/v1` to your docker run command or compose file
- **Core:** Export the variable before starting Home Assistant

#### Step 2: Add the OpenAI integration

1. Go to **Settings** > **Devices & Services**
2. Click **Add Integration**
3. Select **OpenAI**
4. Enter your lumo-box API key
5. Set the model to `lumo` or `lumo-max` (other names such as `gpt-4o` return HTTP 400)
6. Click **Submit**

If you see an error, check that:

- lumo-box is running
- `OPENAI_BASE_URL` is correct
- The API key matches `config.yaml`

**→ Continue to [Create a voice assistant](#create-a-voice-assistant)**

---

### Extended OpenAI Conversation

An alternative to LiteLLM: [Extended OpenAI Conversation](https://github.com/jekalmin/extended_openai_conversation) is a HACS custom component with a custom base URL, and it provides `ai_task.generate_data`.

#### Step 1: Install HACS (if not already installed)

Follow the [HACS installation guide](https://hacs.xyz/docs/setup/download).

#### Step 2: Install Extended OpenAI Conversation

1. Open HACS in Home Assistant
2. Go to **Integrations**
3. Click **+ Explore & Download Repositories**
4. Search for "Extended OpenAI Conversation" and install it
5. Restart Home Assistant

#### Step 3: Add the integration

1. Go to **Settings** > **Devices & Services**
2. Click **Add Integration**
3. Select **Extended OpenAI Conversation**
4. Configure:
   - **Name:** Lumo (or whatever you like)
   - **API Key:** Your lumo-box API key
   - **Base URL:** `http://YOUR_SERVER_IP:3003/v1`
   - **Model:** `lumo` or `lumo-max` (not `gpt-4o`)
   - Leave other fields empty
5. Click **Submit**, then **Skip** on the next popup

![Extended OpenAI integration configuration](images/ha-extended-openai-integration.png)

---

### Create a voice assistant

1. Go to **Settings** > **Voice Assistants**
2. Click **Add Assistant**
3. Configure:
   - **Name:** "Lumo" (or whatever you like)
   - **Language:** Your preferred language
   - **Conversation agent:** Select the OpenAI integration you just added
   - **Model:** `lumo` or `lumo-max` if the agent lets you pick one
   - **Prefer handling commands locally:** choose your preference
4. Click the **Gear Icon** next to your agent:
   - For standard OpenAI: Make sure **Assist** is checked
   - For Extended OpenAI Conversation, default options should be fine
   - Optionally, in **Instructions / Prompt template**, change personality instructions
   - Click **Submit** to save advanced settings
5. Click **Create** to add your new assistant

<table>
  <tr>
    <td width="30%"><img alt="Voice assistant settings" src="images/ha-voice-assistant.png" width="100%"></td>
    <td width="30%"><img alt="Voice assistant OpenAI settings" src="images/ha-voice-assistant-openai.png" width="100%"></td>
    <td width="30%"><img alt="Voice assistant Extended OpenAI settings" src="images/ha-voice-assistant-extended-openai.png" width="100%"></td>
  </tr>
</table>

### Expose entities

1. Go to **Settings** > **Voice Assistants** > **Expose** tab
2. Select which entities Lumo can access

> **Note:** This guide predates the native tool transport and describes settings relevant to `legacy` mode (the JSON-code-block protocol). `native` mode is the default now and needs none of the protocol tuning — but HA together with native mode has not been extensively tested yet; if device calls misbehave, set `server.customTools.mode: "legacy"` as the proven fallback.

> **Tip:** Start with a few entities to test, add more later. Custom tool support is experimental, see [Custom Tools](custom-tools.md) for troubleshooting.

---

## Test Your Setup

### Start a conversation

1. Open Assist (top bar or mobile app)
2. Try: "What can you help me with?"

### Test device control

Try:

- "Turn on the living room light"
- "What's the temperature in the bedroom?"
- "Is the front door locked?"

> **Tip:** If you have Home Assistant's built-in intent recognition enabled, simple commands may be handled locally without reaching Lumo. To test Lumo specifically, try something conversational like "Hey Lumo, what lights are on right now?" or "Tell me about my home."

<table>
  <tr>
    <td width="30%"><img alt="Chat, what can you do" src="images/ha-chat-1.png" width="100%"></td>
    <td width="30%"><img alt="Chat, toggle lights" src="images/ha-chat-2.png" width="100%"></td>
    <td width="30%"><img alt="Chat, query todo list" src="images/ha-chat-3.png" width="100%"></td>
  </tr>
</table>

---

## Troubleshooting

### Slow responses

Lumo taking a few seconds to answer is to be expected. If you encounter larger response times when calling tools:

- Reduce the number of exposed entities.
- Enable Home Assistant's built-in intent recognition to handle simple commands locally.
- Lumo might [misroute](custom-tools.md#misrouted-tool-calls) tool calls, which lumo-box needs to redirect, adding to the latency. Enable debug logging for lumo-box (`server.log.level: debug`), look for "misrouted tool calls" and experiment with settings `server.instructions` to get better results.

### Home Assistant reports an unknown model / HTTP 400

The conversation agent model must be `lumo`, `lumo-lite`, `lumo-max`, or `apertus-15`. Stock OpenAI names are rejected.

### Device control not working or Lumo saying "I can't do that"

This usually indicates Lumo has trouble understanding the exposed entities and tools.

- Ask Lumo "What devices do you know about?" or "What Home Assistant tools can you use?" to see what it can access.
- Ensure `customTools.enabled: true` in config.yaml
- Check that entities are exposed in HA (**Settings** > **Voice Assistants** > **Expose**) and reduce the number of aliases per entity.
- Enable debug logging for lumo-box (`server.log.level: debug`) and check logs for errors

### Home Assistant still shows "OpenAI" in some messages

This is expected. The integrations refer to OpenAI here and there (e.g., "Error talking to OpenAI"), while they're actually talking to Lumo through lumo-box.

### The Lumo (web) app shows many duplicated chats from Home Assistant

If you enabled syncing your conversations with the Lumo app, set `conversations.deriveIdFromUser: true` to properly group messages per conversation:

```yaml
conversations:
  enableSync: true
  deriveIdFromUser: true
```

---

## Further Reading

- [lumo-box README](../README.md)
- [lumo-box Authentication](authentication.md)
- [lumo-box Custom Tools](custom-tools.md)
- [Home Assistant OpenAI integration](https://www.home-assistant.io/integrations/openai_conversation/)
- [Home Assistant Extended OpenAI Conversation](https://github.com/jekalmin/extended_openai_conversation)
