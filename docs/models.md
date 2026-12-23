# Model Tiers and Thinking Mode

lumo-box maps standard OpenAI request fields to Lumo 2.0's model tier and answer mode:

- `model`: `lumo` (Proton auto-routes), `lumo-lite`, `lumo-max`, or `apertus-15`. `apertus` and `apertus-1.5` map to `apertus-15`. These are advertised on `/v1/models`; an unknown model returns HTTP 400.
- `reasoning_effort`: Lumo's wire protocol is binary — every model runs in fast or thinking mode. Send `none` (fast), `high` (thinking), or `default` (configured default); other OpenAI effort grades (`minimal`/`low`/`medium`/`xhigh`) are rejected with HTTP 400. Clients that cannot send an effort can request a `-thinking` model instead. In the Responses API, use `reasoning.effort` instead.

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
    # Applies to all tiers uniformly. Default none = fast; clients that
    # should always think use a -thinking model or send effort "high".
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

- Lumo's mode is binary (fast / thinking): `reasoning_effort` accepts only `none` / `high` / `default`; the legacy OpenAI effort grades are rejected with HTTP 400. Use a `-thinking` model or effort `high` for thinking.
- `"none"` is a lumo-box extension; standard OpenAI clients don't send it. Default is fast (no think). Base models default uniformly to the configured `server.reasoning.default`; send `reasoning_effort: "high"` or request a `-thinking` model to think.
- `reasoning_content` follows Deepseek's convention, not the OpenAI spec. It works with clients that support it (Cursor, Open WebUI with Deepseek config). With `server.reasoning.surfaceThinking: true`, the Responses API emits `reasoning_text` parts.
- **Completion token cap (server-side, per turn):** Proton ends a generation at 16384 completion tokens — a hard per-turn limit counting ALL output of the completion (reasoning tokens, visible text and tool-call arguments together). No request field can raise it (no `max_tokens` is sent on the wire, and none of Proton's own clients sends one). With thinking on, the reasoning block usually dominates the budget — a long-thinking reply can be cut before the visible answer starts (observed: 16384 completion tokens, 16331 of them reasoning, 0–162 chars of reply); without thinking, an overlong single answer hits the same cap. lumo-box detects the cap from the usage chunk, appends a `[Lumo-Box]` footer telling the model what ate the budget (thinking block when `reasoning_tokens` dominated, generic turn-too-long hint otherwise) and to answer again drastically shorter, and surfaces `finish_reason: "length"` so the agent knows the reply was cut. Prevention: terse replies (`server.terse.enabled`, `appliesTo: "always"` for agent traffic) trim the visible-answer share; `reasoning_effort: "none"` (the default) avoids the dominant consumer entirely — switch to a `-thinking` variant only where deep reasoning pays for itself.

## What's behind each tier (upstream models)

Proton does not publish an official tier↔model table; the mapping below rests
on Proton's own announcements and support roster (retrieved 2026-12-17):

| Tier         | Upstream model                                                | Notes                                                                                                                                                                                      |
| ------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `lumo-max`   | **GLM 5.3** (Z.ai/Zhipu)                                      | 753B-total/40B-active MoE. Announced ~2026-09-23 ("Lumo Max is now powered by GLM 5.3").                                                                                                   |
| `lumo-lite`  | **GLM 5.3 Flash**                                             | 320B-total/18B-active MoE, sparse+linear-attention hybrid, native image/video/file input, MIT license. Swapped in ~2026-12-16 (predecessor: Qwen 3.5 122B).                                |
| `apertus-15` | **Apertus 1.5** (Swiss AI Initiative: ETH Zürich, EPFL, CSCS) | Fully open (weights + data + recipes, Apache 2.0); released as 8B and 70B dense variants. Which variant Proton serves is not documented. Available to all Lumo users including free plans. |

**Context window:** what Proton reports per model on `GET /v1/models` is
what applies — 262144 for all tiers (the live value lumo-box advertises and
its fallback). The GLM models nominally support 1M upstream and Apertus
262k, but Proton does not serve the full 1M to users ("not yet ready", per
their own announcement); treat 256K as the effective window for every tier.

lumo-box talks to the same endpoints as Proton's first-party apps and sends
the same wire values their client code sends (`model` = the tier id,
`reasoning_effort` = `none` | `high`). Costs below are for orientation only:
**a lumo-box session draws on your subscription's message allowance, not on
API credits.**

For reference, Proton's official API pricing (announced 2026-12-10, USD per
1M tokens): `lumo-lite` $0.25 input / $0.03 cached / $1 output; `lumo-max`
$1.50 / $0.30 / $5.

## Choosing a tier

Benchmarks below are from Artificial Analysis (AA), vals.ai, and vendor
model cards, retrieved 2026-12-17. AA rescaled its Intelligence Index in
Nov 2026 (v4.3.2 → v5.0.x); scores from different index versions are not
comparable, and each figure names the version it came from.

- **`lumo-max` — depth, planning, hard coding.** AA-II v5.0.2: 32
  (#7 of 38 open-weights models >150B; Proton's announcement-era "45, #2 of
  114" cited the older v4.3.2 scale). GPQA-Diamond 91.7%, SWE-bench
  Verified 95.4% (vals.ai), Terminal-Bench 2.1 83.9%. Weaker on newer
  agentic evals (Terminal-Bench 4.1: 40.9%) and hallucinates more than
  its successor generation; slow and token-hungry per task.
- **`lumo-lite` — bounded, well-specified work at ~1/9 the cost.** AA-II
  v5.0.2: 28. Matches `lumo-max` on short-horizon agentic execution:
  Terminal-Bench 2.1 84.3%, Toolathlon Verified 78.4% (rank 1 at
  release, ahead of GLM 5.3), DeepSWE 63.4%, GPQA 91.2%. Collapses on
  long-horizon or open-ended work: Terminal-Bench 4.1 ~33%, Vibe Code
  Bench 19% vs 66%, IOI 52% vs 68%. The name is misleading on latency:
  at thinking effort it is the _verbose_ model (134k output tokens per
  AA task, ~1.7× the class median) — cheap, not fast.
- **`apertus-15` — light everyday tasks.** Strong instruction following,
  1000+ languages (incl. Romansh, Swiss German), translation and
  document/chart understanding. Nowhere near the open-weights frontier
  on reasoning or coding (70B: MMLU-Pro 56 vs Qwen 3.5-27B's 78;
  GPQA-Main 36 vs GLM tiers' 91) and no published AA/agentic evals at
  all. Route real work to the other tiers.

Rule of thumb: **horizon, not task type, decides lite vs max.** Up to a few
dozen tool rounds with a clear target schema, `lumo-lite` matches `lumo-max`;
beyond that, or for anything open-ended, use `lumo-max`. Pair `lumo-lite`
with terse-output settings — its verbosity otherwise eats the savings.

## Fast vs thinking, precisely

The toggle is real on the wire (verified against Proton's own client code
and their developer docs, launched 2026-12-10): fast = `reasoning_effort:
"none"`, thinking = `"high"`, and Proton's docs state `none` "always turns
reasoning off". What happens upstream is Proton's to answer — they
self-host all models in Switzerland/EU — but note the wider ecosystem: the
model vendor's own API forces thinking on for both GLM tiers (effort
low/high/max only), while the open weights support disabling it in
self-hosting since late 2026. Expect measurable differences in latency and
output volume between the two modes regardless; thinking blocks also eat
into the per-turn completion cap (see above).

> **Compatibility note:** Proton's public API reference (2026-12) lists
> `reasoning_effort: none | medium | high | max` with default `none`, but
> their first-party client sends only `none` | `high`, and that binary pair
> is the only combination exercised by real app traffic. lumo-box mirrors
> the client contract; per-model support for `medium`/`max` is not
> documented anywhere and is best treated as unverified.

## Upstream watch (not in Lumo today, may matter later)

Retrieved 2026-12-17; none of these ship in Lumo yet:

- **GLM 5.4** (Z.ai, Nov/Dec 2026): AA-II v5.0.2 of 42 (+10 over GLM 5.3),
  big hallucination reduction (39% → 12%), same price — but **closed
  weights**, and Proton serves open weights only, so a Lumo adoption would
  presumably wait for a weight release.
- **DeepSeek V4.1-Flash-1214** (2026-12-14, MIT): self-reported
  Terminal-Bench 4.1 of 61 — nearly double GLM 5.3 Flash's — at ~2× the
  output price. Proton has said it is testing models for Lumo Lite
  internally; if this lands behind `lumo-lite`, the tier's long-horizon
  weakness could disappear overnight.

[Back to README](../README.md)
