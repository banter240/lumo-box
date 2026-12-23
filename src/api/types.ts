import { RequestQueue } from "./queue.js";
import { LumoClient } from "../lumo-client/index.js";
import type {
  ConversationStore,
  FallbackStore,
} from "../conversations/index.js";
import type { AuthManager } from "../auth/index.js";

export interface EndpointDependencies {
  queue: RequestQueue;
  lumoClient?: LumoClient;
  conversationStore?: ConversationStore | FallbackStore;
  syncInitialized?: boolean;
  authManager?: AuthManager;
  vaultPath?: string;
  sessionNotice?: string | null;
  /** Server-executed skill runtime (sync + cache); undefined = skills off. */
  skillRuntime?: import("../skills/runtime.js").SkillRuntime;
  /**
   * Quota failover (auth.multiAccount): switch to another stored account
   * after a quota-exhausted finish state (activate + re-boot + broadcast).
   * Returns the newly active account id, or null when no failover applies.
   */
  accountFailover?: () => Promise<string | null>;
  /**
   * Turn-end rebalance trigger: fired after every completed turn.
   * routing: bucket → per-pool rebalance using strategies.lite /
   * strategies.max (sequential = failback home, balanced = drain the
   * leader). routing: account → the single active pointer is sequential
   * by definition: proactive failback home once the default recovers,
   * otherwise no-op.
   */
  maybeRebalance?: (tier?: string) => void;
  /**
   * Pre-flight reservation-floor gate: checks the ledger of the account
   * that actually serves this tier for this conversation (affinity
   * binding first, then the bucket pointer; the active account under
   * account routing) against its per-bucket floors BEFORE the upstream
   * call. Returns "depleted" when the billed bucket is at/below the
   * floor — the caller then takes the same path as a real upstream
   * unavailable_limit_reached (failover retry, then 429), so agents
   * apply their standard backoff instead of hitting Proton and
   * burning reserved quota.
   */
  quotaFloorCheck?: (
    tier: string,
    conversationId: string | null | undefined,
  ) => Promise<{
    depleted: boolean;
    bucket: string;
    remaining: number | null;
  } | null>;
  /**
   * Per-tier routing resolution (auth.multiAccount.routing: "bucket"):
   * resolves the account AND client a request's tier must run on —
   * conversation-affinity first, then the bucket pointer. Undefined
   * under account routing: deps.lumoClient is the one and only client.
   */
  resolveRequestAccount?: (
    tier: string,
    conversationId: string | null | undefined,
  ) => Promise<RequestAccountResolution | null>;
}

/** Result of the per-tier routing resolution point. */
export interface RequestAccountResolution {
  accountId: string;
  client: LumoClient;
  /** Pacer lane for this account (per-identity pacing). */
  pacerLane: string;
}

// Chat Completions API types

// Tool result message (role: 'tool'), sent by the client after executing a tool
export interface ToolResultMessage {
  role: "tool";
  tool_call_id: string;
  content: string;
}

// Assistant message with tool_calls (no content, or null content)
export interface AssistantMessageWithToolCalls {
  role: "assistant";
  content?: string | null;
  tool_calls: OpenAIToolCall[];
}

// Standard message with role and content
export interface StandardChatMessage {
  role: "user" | "assistant" | "system";
  content: string | unknown;
}

export type OpenAIChatMessage =
  StandardChatMessage | AssistantMessageWithToolCalls | ToolResultMessage;

export interface OpenAITool {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export interface OpenAIToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface OpenAIChatRequest {
  model?: string;
  messages: OpenAIChatMessage[];
  stream?: boolean;
  temperature?: number;
  max_tokens?: number;
  max_completion_tokens?: number;
  // Thinking mode: 'none' = fast, 'high' = thinking (binary wire); other
  // OpenAI effort grades fail validation with HTTP 400. 'default' = configured.
  reasoning_effort?: "none" | "high" | "default" | null;
  tools?: OpenAITool[];
  tool_choice?:
    | "none"
    | "auto"
    | "required"
    | { type: "function"; function: { name: string } };
  user?: string;
  // Custom extension for conversation persistence
  conversation_id?: string;
  // OpenAI structured outputs (Mealie, HA automations). Not native on Lumo;
  // we inject an instruction and strip fences from the reply.
  response_format?: {
    type?: string;
    json_schema?: {
      name?: string;
      schema?: unknown;
      strict?: boolean;
      description?: string;
    };
    schema?: unknown;
  };
}

// Extended chat message with optional tool calls
export interface ChatMessageWithTools {
  role: "assistant";
  content: string | null;
  tool_calls?: OpenAIToolCall[];
  // Thinking/reasoning text (when surfaceThinking is enabled).
  reasoning_content?: string;
}

export interface OpenAIChatResponse {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    message: ChatMessageWithTools;
    finish_reason: string;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

// Streaming tool call delta
export interface StreamingToolCallDelta {
  index: number;
  id?: string;
  type?: "function";
  function?: {
    name?: string;
    arguments?: string;
  };
}

// Delta in streaming chunks - can have content OR tool_calls
export interface StreamingDelta {
  role?: "assistant";
  content?: string;
  // Thinking/reasoning text (when surfaceThinking is enabled).
  reasoning_content?: string;
  tool_calls?: StreamingToolCallDelta[];
}

export interface OpenAIStreamChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: StreamingDelta;
    finish_reason: string | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

// Responses API types
export interface FunctionCallOutput {
  type: "function_call_output";
  call_id: string;
  output: string;
}

/** Responses API content parts accepted on input messages (text + image input). */
export type OpenAIResponseContentPart =
  | { type: "input_text" | "output_text" | "text"; text: string }
  | {
      type: "input_image";
      image_url: string;
      detail?: "low" | "high" | "auto";
    };

export type OpenAIResponseMessage =
  | { role: string; content: string | OpenAIResponseContentPart[] }
  | FunctionCallOutput;

export interface OpenAIResponseRequest {
  model?: string;
  input?: string | Array<OpenAIResponseMessage>;
  instructions?: string;
  // Thinking mode (Responses API places effort under reasoning.effort).
  reasoning?: { effort?: "none" | "high" | "default" | null };
  stream?: boolean;
  temperature?: number;
  max_output_tokens?: number;
  // Compatibility alias accepted by some OpenAI-style clients.
  max_tokens?: number;
  store?: boolean;
  metadata?: Record<string, string>;
  tools?: any[];
  tool_choice?:
    | "none"
    | "auto"
    | "required"
    | { type: "function"; function: { name: string } };
  // Continuation from previous response (stateless mode)
  previous_response_id?: string;
  // Conversation identifier (per OpenAI spec: string ID or object)
  // Cannot be used with previous_response_id
  conversation?: string | { id: string };
  user?: string;
}

// Output item types for OpenAI Response
export type OutputItem =
  MessageOutputItem | FunctionCallOutputItem | ReasoningOutputItem;

export interface MessageOutputItem {
  type: "message";
  id: string;
  status: "completed" | "in_progress";
  role: "assistant";
  content: Array<{
    type: "output_text";
    text: string;
    annotations: any[];
  }>;
}

export interface ReasoningOutputItem {
  type: "reasoning";
  id: string;
  status: "completed" | "in_progress";
  content: Array<{
    type: "reasoning_text";
    text: string;
  }>;
}

export interface FunctionCallOutputItem {
  type: "function_call";
  id: string;
  call_id: string;
  status: "completed" | "in_progress";
  name: string;
  arguments: string;
}

export interface OpenAIResponse {
  id: string;
  object: "response";
  created_at: number;
  status:
    | "completed"
    | "failed"
    | "in_progress"
    | "cancelled"
    | "incomplete"
    | "queued";
  completed_at: number | null;
  error: { code: string; message: string } | null;
  incomplete_details: { reason: string } | null;
  instructions: string | null;
  max_output_tokens: number | null;
  model: string;
  output: OutputItem[];
  parallel_tool_calls: boolean;
  previous_response_id: string | null;
  reasoning: {
    effort: string | null;
    summary: string | null;
  };
  store: boolean;
  temperature: number;
  text: {
    format: {
      type: string;
    };
  };
  tool_choice: string;
  tools: any[];
  top_p: number;
  truncation: string;
  usage: {
    input_tokens: number;
    input_tokens_details: {
      cached_tokens: number;
    };
    output_tokens: number;
    output_tokens_details: {
      reasoning_tokens: number;
    };
    total_tokens: number;
  } | null;
  user: string | null;
  metadata: Record<string, string>;
}

// Streaming event types for Responses API
export type ResponseStreamEvent =
  | {
      type: "response.created";
      response: Partial<OpenAIResponse>;
      sequence_number: number;
    }
  | {
      type: "response.in_progress";
      response: Partial<OpenAIResponse>;
      sequence_number: number;
    }
  | {
      type: "response.completed";
      response: OpenAIResponse;
      sequence_number: number;
    }
  | {
      type: "response.failed";
      response: Partial<OpenAIResponse>;
      sequence_number: number;
    }
  | {
      type: "response.output_item.added";
      item: any;
      output_index: number;
      sequence_number: number;
    }
  | {
      type: "response.output_item.done";
      item: any;
      output_index: number;
      sequence_number: number;
    }
  | {
      type: "response.content_part.added";
      item_id: string;
      output_index: number;
      content_index: number;
      part: any;
      sequence_number: number;
    }
  | {
      type: "response.content_part.done";
      item_id: string;
      output_index: number;
      content_index: number;
      part: any;
      sequence_number: number;
    }
  | {
      type: "response.output_text.delta";
      item_id: string;
      output_index: number;
      content_index: number;
      delta: string;
      sequence_number: number;
    }
  | {
      type: "response.output_text.done";
      item_id: string;
      output_index: number;
      content_index: number;
      text: string;
      sequence_number: number;
    }
  | {
      type: "response.function_call_arguments.delta";
      item_id: string;
      output_index: number;
      delta: string;
      sequence_number: number;
    }
  | {
      type: "response.function_call_arguments.done";
      item_id: string;
      output_index: number;
      arguments: string;
      name: string;
      sequence_number: number;
    }
  | {
      type: "response.reasoning_text.delta";
      item_id: string;
      output_index: number;
      content_index: number;
      delta: string;
      sequence_number: number;
    }
  | {
      type: "response.reasoning_text.done";
      item_id: string;
      output_index: number;
      content_index: number;
      text: string;
      sequence_number: number;
    }
  | {
      type: "error";
      code: string;
      message: string;
      param: string | null;
      sequence_number: number;
    };
