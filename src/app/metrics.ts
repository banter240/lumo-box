// Metrics service using prom-client
// Provides Prometheus-compatible metrics for monitoring
import {
  Registry,
  Counter,
  Histogram,
  Gauge,
  collectDefaultMetrics,
} from "prom-client";

export interface MetricsConfig {
  enabled: boolean;
  collectDefaultMetrics: boolean;
  prefix: string;
}

export class MetricsService {
  private registry: Registry;

  // HTTP metrics
  readonly httpRequestsTotal: Counter;
  readonly httpRequestDuration: Histogram;

  // Message metrics
  readonly messagesTotal: Counter;

  // Conversation metrics
  readonly conversationsCreatedTotal: Counter;

  // Tool call metrics
  readonly toolCallsTotal: Counter;

  // Legacy-mode bounce funnel: fired, recovered (call came back) or
  // exhausted (depth cap reached, honest give-up). result=recovered used to
  // be invisible — a second misroute ended the turn silently.
  readonly toolBouncesTotal: Counter;

  // Error/warning metrics
  readonly errorsTotal: Counter;
  readonly warningsTotal: Counter;

  // Continuation metrics
  readonly invalidContinuationsTotal: Counter;
  /** Stage-B repairs applied: continuation failed, store-authoritative
   * history was substituted instead of trusting the incoming (client)
   * history. Labelled by the repair strategy used. */
  readonly historyRepairsTotal: Counter;

  // Queue metrics
  readonly requestQueueSize: Gauge;

  // Sync metrics
  readonly syncOperationsTotal: Counter;
  readonly syncDuration: Histogram;

  // Auth metrics
  readonly authFailuresTotal: Counter;

  // Lumo completion metrics
  readonly lumoCompletionsTotal: Counter;

  // Proton API metrics
  readonly protonApiRequestsTotal: Counter;
  readonly protonApiRequestDuration: Histogram;

  // Pacing metrics
  readonly pacingWaitsTotal: Counter;
  readonly pacingWaitMs: Histogram;
  readonly backoffRetriesTotal: Counter;

  // Wire-protocol anomaly metrics: rate-limit hits classified by the known
  // upstream code vs. only by message shape (code likely renamed), and
  // error events carrying an unclassified code (possible schema shift).
  readonly wireAnomaliesTotal: Counter;

  // Quota-failover metrics: which account ran dry (from) and which one
  // the box switched to (to). Same prefix as every other metric ("lumo_").
  readonly accountFailoversTotal: Counter;

  // Turns measured by their terminal finish state. Proton bills every
  // assistant response as a message; finish_state="stop" counts a full
  // turn (the client-visible answer), other states are intermediate
  // messages (tool calls) or failures. Measuring only — the batching
  // instructions in the injected protocol aim to shrink the stop/tool_use
  // split; this counter shows whether they pay off.
  readonly turnsTotal: Counter;

  // Allowance metrics (from the final usage SSE chunk)
  readonly lumoRemainingLimits: Gauge;
  readonly lumoAppliedLimitCategory: Gauge;

  // Repeat telemetry (observation only — no advice or gate changes ride on
  // these): how often the repeat-guard detects streaks, at what history
  // size, and what happened afterwards (advisory warned, breaker fired,
  // or detection stayed silent).
  readonly repeatStreaksTotal: Counter;
  readonly repeatStreakTurns: Counter;

  // Round fuse: trailing tool-round streaks by stage reached (warn/final
  // ramp, wrapup = one tool-free status round forwarded, refusal = the
  // hard backstop after ROUND_FUSE_MAX_WRAPUPS unanswered status rounds).
  readonly roundFuseTotal: Counter;

  // Compaction observation: how many tool results got stubbed per request
  // and how many chars that saved — the suspected loop driver on long
  // sessions (answers disappear, calls stay).
  readonly compactionStubsTotal: Counter;

  constructor(config: MetricsConfig) {
    this.registry = new Registry();
    const prefix = config.prefix;

    if (config.collectDefaultMetrics) {
      collectDefaultMetrics({ register: this.registry, prefix });
    }

    // HTTP metrics
    this.httpRequestsTotal = new Counter({
      name: `${prefix}http_requests_total`,
      help: "Total HTTP requests",
      labelNames: ["endpoint", "method", "status", "streaming"],
      registers: [this.registry],
    });

    this.httpRequestDuration = new Histogram({
      name: `${prefix}http_request_duration_seconds`,
      help: "HTTP request duration in seconds",
      labelNames: ["endpoint", "method"],
      buckets: [0.1, 0.5, 1, 2, 5, 10, 30, 60],
      registers: [this.registry],
    });

    // Message metrics
    this.messagesTotal = new Counter({
      name: `${prefix}messages_total`,
      help: "Total new messages (deduplicated)",
      labelNames: ["role"],
      registers: [this.registry],
    });

    // Conversation metrics
    this.conversationsCreatedTotal = new Counter({
      name: `${prefix}conversations_created_total`,
      help: "Total conversations created",
      registers: [this.registry],
    });

    // Tool call metrics
    this.toolCallsTotal = new Counter({
      name: `${prefix}tool_calls_total`,
      help: "Total tool calls",
      labelNames: ["type", "status", "tool_name"],
      registers: [this.registry],
    });

    // Legacy-mode bounce funnel: fired, recovered (call came back) or
    // exhausted (depth cap reached, honest give-up). result=recovered used to
    // be invisible — a second misroute ended the turn silently.
    this.toolBouncesTotal = new Counter({
      name: `${prefix}tool_bounces_total`,
      help: "Corrective bounces by kind and outcome",
      labelNames: ["kind", "result"],
      registers: [this.registry],
    });

    // Error/warning metrics
    this.errorsTotal = new Counter({
      name: `${prefix}errors_total`,
      help: "Total errors logged",
      labelNames: ["type"],
      registers: [this.registry],
    });

    this.warningsTotal = new Counter({
      name: `${prefix}warnings_total`,
      help: "Total warnings logged",
      labelNames: ["type"],
      registers: [this.registry],
    });

    // Continuation metrics
    this.invalidContinuationsTotal = new Counter({
      name: `${prefix}invalid_continuations_total`,
      help: "Invalid conversation continuations",
      registers: [this.registry],
    });
    this.historyRepairsTotal = new Counter({
      name: `${prefix}history_repairs_total`,
      help: "Store-authoritative history repairs applied (by strategy)",
      labelNames: ["strategy"],
      registers: [this.registry],
    });

    // Queue metrics
    this.requestQueueSize = new Gauge({
      name: `${prefix}request_queue_size`,
      help: "Current request queue size",
      registers: [this.registry],
    });

    // Sync metrics
    this.syncOperationsTotal = new Counter({
      name: `${prefix}sync_operations_total`,
      help: "Sync operations by status",
      labelNames: ["status"],
      registers: [this.registry],
    });

    this.syncDuration = new Histogram({
      name: `${prefix}sync_duration_seconds`,
      help: "Sync operation duration in seconds",
      buckets: [0.1, 0.5, 1, 2, 5, 10, 30],
      registers: [this.registry],
    });

    // Auth metrics
    this.authFailuresTotal = new Counter({
      name: `${prefix}auth_failures_total`,
      help: "Authentication failures",
      registers: [this.registry],
    });

    this.lumoCompletionsTotal = new Counter({
      name: `${prefix}lumo_completions_total`,
      help: "Lumo completions by billed tier and whether thinking was on",
      labelNames: ["tier", "reasoning"],
      registers: [this.registry],
    });

    // Proton API metrics
    this.protonApiRequestsTotal = new Counter({
      name: `${prefix}proton_api_requests_total`,
      help: "Total Proton API requests",
      labelNames: ["endpoint", "method", "status"],
      registers: [this.registry],
    });

    this.protonApiRequestDuration = new Histogram({
      name: `${prefix}proton_api_request_duration_seconds`,
      help: "Proton API request duration in seconds",
      labelNames: ["endpoint", "method"],
      buckets: [0.1, 0.5, 1, 2, 5, 10, 30, 60],
      registers: [this.registry],
    });

    // Pacing metrics
    this.pacingWaitsTotal = new Counter({
      name: `${prefix}pacing_waits_total`,
      help: "Outgoing requests by whether pacing delayed them",
      labelNames: ["outcome"],
      registers: [this.registry],
    });

    this.pacingWaitMs = new Histogram({
      name: `${prefix}pacing_wait_ms`,
      help: "Delay applied before an outgoing Proton request, in milliseconds",
      buckets: [10, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000, 60000],
      registers: [this.registry],
    });

    this.backoffRetriesTotal = new Counter({
      name: `${prefix}backoff_retries_total`,
      help: "Retries after retryable Proton API errors (429/5xx)",
      labelNames: ["reason"],
      registers: [this.registry],
    });

    this.wireAnomaliesTotal = new Counter({
      name: `${prefix}wire_anomalies_total`,
      help: "Upstream SSE events that needed fallback matching or carried an unclassified error code — a rise suggests Proton renamed a wire constant",
      labelNames: ["kind"],
      registers: [this.registry],
    });

    this.accountFailoversTotal = new Counter({
      name: `${prefix}account_failovers_total`,
      help: "Quota-failover account switches (from the exhausted account to the activated one)",
      labelNames: ["from", "to", "reason"],
      registers: [this.registry],
    });

    this.turnsTotal = new Counter({
      name: `${prefix}turns_total`,
      help: "Assistant responses by terminal finish state (stop = full turn; others are tool-call intermediates or failures)",
      labelNames: ["finish_state"],
      registers: [this.registry],
    });

    // Allowance metrics (from the final usage SSE chunk)
    this.lumoRemainingLimits = new Gauge({
      name: `${prefix}lumo_remaining_limits`,
      help: "Remaining Lumo allowance per bucket (lite/max/images), null on unlimited plans",
      labelNames: ["bucket"],
      registers: [this.registry],
    });
    this.lumoAppliedLimitCategory = new Gauge({
      name: `${prefix}lumo_applied_limit_category`,
      help: "Which bucket the last completion was billed against (1 = lite, 2 = max, 3 = images, 0 = other)",
      registers: [this.registry],
    });

    // Repeat telemetry (observation only — no advice or gate changes ride on
    // these).
    this.repeatStreaksTotal = new Counter({
      name: `${prefix}repeat_streaks_total`,
      help: "Repeat-guard streak detections by kind, streak length, and what happened (warned = advisory fired, broken = breaker fired, silent = detection only)",
      labelNames: ["kind", "count", "outcome"],
      registers: [this.registry],
    });
    this.repeatStreakTurns = new Counter({
      name: `${prefix}repeat_streak_turns_total`,
      help: "History size in turns at repeat-streak detection, bucketed (proxy for context-length degradation)",
      labelNames: ["turns_bucket"],
      registers: [this.registry],
    });
    this.compactionStubsTotal = new Counter({
      name: `${prefix}compaction_stubs_total`,
      help: "Tool results stubbed by compaction per request, by mode and saved-chars bucket (suspected loop driver on long sessions)",
      labelNames: ["mode", "chars_bucket"],
      registers: [this.registry],
    });
    this.roundFuseTotal = new Counter({
      name: `${prefix}round_fuse_total`,
      help: "Round-fuse stages reached: warn/final (advisory ramp), wrapup (tool-free status round forwarded), refusal (backstop after unanswered status rounds)",
      labelNames: ["stage"],
      registers: [this.registry],
    });
  }

  async getMetrics(): Promise<string> {
    return this.registry.metrics();
  }

  getContentType(): string {
    return this.registry.contentType;
  }
}

// Singleton instance
let metricsInstance: MetricsService | null = null;

export function initMetrics(config: MetricsConfig): MetricsService {
  if (!config.enabled) {
    return null as unknown as MetricsService;
  }
  metricsInstance = new MetricsService(config);
  return metricsInstance;
}

export function getMetrics(): MetricsService | null {
  return metricsInstance;
}

/**
 * Set the metrics instance directly (for testing)
 */
export function setMetrics(metrics: MetricsService | null): void {
  metricsInstance = metrics;
}
