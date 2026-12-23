# Request Pacing

To be gentle on Proton's servers, lumo-box spaces out every outgoing completion (chat, title, bounces) with human-like timing instead of firing them back-to-back. All knobs live under `server.pacing`:

```yaml
server:
  pacing:
    enabled: true # master switch for all pacing behaviour
    minIntervalMs: 750 # minimum gap between the dispatch of two consecutive requests (ms)
    minReplyDelayMs: 400 # hard floor from "reply/tool result arrived" to the next dispatch (ms); 0 = off
    userTurnGapMs: 2000 # minimum gap between the user's own messages (prompt, queued message)
    minJitterMs: 250 # minimum random extra delay for human/aux requests (ms); machine turns skip jitter
    maxJitterMs: 1500 # upper bound of that delay (ms)
    jitterSkew: 1.6 # > 1 biases the jitter toward the minimum: mostly short waits, occasional longer ones
    longPauseChance: 0.02 # chance of a rare long pause
    longPauseMinMs: 3000 # lower bound of that pause (ms)
    longPauseMaxMs: 8000 # upper bound of that pause (ms)
    readingPause:
      enabled: true # wait as if skimming the previous reply first
      charsPerSec: 150 # simulated reading speed (chars per second)
      maxMs: 1500 # cap on the reading wait (ms)
    typingPause:
      enabled: true # wait as if typing the outgoing message first
      charsPerSec: 200 # simulated typing speed (chars per second)
      maxMs: 1500 # cap on the typing wait (ms)
    processingPause:
      enabled: true # short random pause for machine-fed turns (bounces, tool-result continuations); replaces jitter + typing pause
      minMs: 300 # lower bound of that pause (ms)
      maxMs: 600 # upper bound of that pause (ms)
    burst:
      enabled: true # quicker replies mid-conversation, longer after idle
      gapMs: 180000 # idle time that ends a burst (ms)
      activeIntervalMs: 600 # minimum interval between requests inside a burst (ms)
      resumeDelayMs: 1500 # extra wait when a burst resumes after idle (ms)
    retry:
      maxAttempts: 3 # retries with exponential backoff on 429/5xx answers
      initialDelayMs: 1000 # first backoff delay, doubles per attempt (ms)
      maxDelayMs: 30000 # cap on the doubled delay (ms)
      jitterFraction: 0.25 # +- jitter applied to each backoff delay
    noise:
      speedJitterFraction: 0.4 # +- variation on the simulated reading/typing speed
      skipReadingChance: 0.2 # chance the reading pause is skipped (a glance, not a read)
      skipTypingChance: 0.1 # chance the typing pause is skipped (a paste, not typed text)
      sigma: 0.12 # multiplicative wobble on the total computed wait
      intervalJitterFraction: 0.35 # +- variation on the enforced minimum interval itself
```

The pieces stack: skewed jitter keeps most waits short with occasional dawdles, a small chance of a long distraction pause, a reading wait that scales with the previous reply, a typing wait that scales with the outgoing message, burst-aware spacing that mirrors a real back-and-forth. When Proton still answers with 429 or a 5xx error, the request is retried with exponential backoff instead of failing straight through, so an agent loop cannot hammer the API with immediate re-dispatches. A noise layer randomizes every otherwise-fixed component — reading and typing speed, occasional skipped pauses, even the enforced minimum interval — so observed timings neither correlate perfectly with message sizes nor repeat across sessions.

Who pays what: agent-driven turns (tool-result continuations, bounces) pay the processing pause plus the burst/interval and reply floors — no jitter, no typing pause. The user's own turns (a prompt, a queued message) pay `userTurnGapMs` between the user's messages plus jitter, the simulated reading/typing pauses and the rare long pause. Title requests pay jitter only. The very first dispatch on a lane (new chat, box start) waits nothing at all.

Like `log`, `conversations` and `commands`, pacing can be overridden per mode with `server.pacing:` / `cli.pacing:` in config.yaml.

[Back to README](../README.md)
