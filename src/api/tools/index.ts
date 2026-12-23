/**
 * Tool-related utilities
 *
 * Re-exports for clean imports from other modules.
 */

export {
  applyToolPrefix,
  stripToolPrefix,
  applyToolNamePrefix,
  extractClientToolNames,
} from "./prefix.js";

export { isToolCallJson, type ParsedToolCall } from "./types.js";

export {
  StreamingToolDetector,
  type ProcessResult,
} from "./streaming-tool-detector.js";

export { JsonBraceTracker } from "./json-brace-tracker.js";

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

export {
  createStreamingToolProcessor,
  createAccumulatingToolProcessor,
  type StreamingToolEmitter,
  type StreamingToolProcessor,
  type AccumulatingToolProcessor,
} from "./streaming-processor.js";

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
