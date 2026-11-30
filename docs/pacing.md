# Request Pacing

To be gentle on Proton's servers, lumo-box spaces out every outgoing completion (chat, title, bounces) with human-like timing instead of firing them back-to-back. All knobs live under `server.pacing`:

```yaml
server:
  pacing:
    enabled: true # master switch for all pacing behaviour
    minIntervalMs: 750 # minimum gap between the dispatch of two consecutive requests (ms)
    minJitterMs: 250 # minimum random extra delay (ms)
    maxJitterMs: 2000 # upper bound of that delay (ms)
    jitterSkew: 1.6 # > 1 biases the jitter toward the minimum: mostly short waits, occasional longer ones
    longPauseChance: 0.05 # chance of a rare long pause
    longPauseMinMs: 15000 # lower bound of that pause (ms)
    longPauseMaxMs: 60000 # upper bound of that pause (ms)
    readingPause:
      enabled: true # wait as if skimming the previous reply first
      charsPerSec: 120 # simulated reading speed (chars per second)
      maxMs: 8000 # cap on the reading wait (ms)
    circadian:
      enabled: true # slow down during quiet hours (local time)
      multiplier: 2.5 # wait multiplier during quiet hours
      startHour: 23 # quiet hours begin at this local hour
      endHour: 7 # quiet hours end at this local hour
    typingPause:
      enabled: true # wait as if typing the outgoing message first
      charsPerSec: 200 # simulated typing speed (chars per second)
      maxMs: 10000 # cap on the typing wait (ms)
    processingPause:
      enabled: true # short random pause for machine-fed turns (bounces, tool-result continuations)
      minMs: 500 # lower bound of that pause (ms)
      maxMs: 2500 # replaces the typing pause for machine-fed turns
    burst:
      enabled: true # quicker replies mid-conversation, longer after idle
      gapMs: 180000 # idle time that ends a burst (ms)
      activeIntervalMs: 400 # relaxed minimum interval inside a burst (ms)
      resumeDelayMs: 4000 # extra wait when a burst resumes after idle (ms)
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

The pieces stack: skewed jitter keeps most waits short with occasional dawdles, a small chance of a long distraction pause, a reading wait that scales with the previous reply, a typing wait that scales with the outgoing message, burst-aware spacing that mirrors a real back-and-forth, and a night-time multiplier. When Proton still answers with 429 or a 5xx error, the request is retried with exponential backoff instead of failing straight through, so an agent loop cannot hammer the API with immediate re-dispatches. A noise layer randomizes every otherwise-fixed component — reading and typing speed, occasional skipped pauses, even the enforced minimum interval — so observed timings neither correlate perfectly with message sizes nor repeat across sessions. The typing simulation only applies to genuine user input: bounces, title requests and tool-result continuations are machine-fed turns nobody types, so they get no typing pause at all.

Like `log`, `conversations` and `commands`, pacing can be overridden per mode with `server.pacing:` / `cli.pacing:` in config.yaml.

[Back to README](../README.md)
