/**
 * Tool-related utilities
 *
 * Re-exports for clean imports from other modules.
 */

// Prefix helpers
export {
  applyToolPrefix,
  stripToolPrefix,
  applyToolNamePrefix,
  extractClientToolNames,
} from "./prefix.js";

// Tool call types
export { isToolCallJson, type ParsedToolCall } from "./types.js";

// Streaming detection
export {
  StreamingToolDetector,
  type ProcessResult,
} from "./streaming-tool-detector.js";

// JSON brace tracking
export { JsonBraceTracker } from "./json-brace-tracker.js";

// Call ID utilities
export {
  generateCallId,
  isSyntheticCallId,
  extractToolNameFromCallId,
  formatSyntheticToolResult,
  flattenClientToolItems,
  flattenAndTrackClientTools,
  trackCustomToolCompletion,
  addToolNameToFunctionOutput,
} from "./call-id.js";

// Streaming processor
export {
  createStreamingToolProcessor,
  createAccumulatingToolProcessor,
  type StreamingToolEmitter,
  type StreamingToolProcessor,
  type AccumulatingToolProcessor,
} from "./streaming-processor.js";

// Native tool call processing (Lumo SSE tool_call/tool_result)
export {
  NativeToolCallProcessor,
  type NativeToolCallResult,
} from "./native-tool-call-processor.js";

// Inbound wire translation (SSOT for wire→client name/arg resolution)
export {
  createToolWireTranslation,
  resolveWireToolCall,
  type ToolWireTranslation,
  type ResolvedToolCall,
} from "./wire-translation.js";

export {
  isAnnounceWithoutToolCall,
  endsWithDanglingColon,
} from "./announce.js";
