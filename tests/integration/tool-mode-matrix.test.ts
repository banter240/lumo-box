/**
 * Mode matrix: legacy vs native customTools mode through the SAME request flow.
 *
 * Both modes must deliver the same tool-execution outcome to the client:
 *
 *   legacy mode:  tools taught as a JSON-in-text protocol in the prompt; Lumo
 *                 echoes the tool call as text; StreamingToolDetector parses it
 *                 back out and the route emits function_call output items.
 *   native mode:  tools ride the request as function schemas; Lumo answers
 *                 with structured tool_calls on the tool_call SSE target;
 *                 NativeToolCallProcessor collects them and the route emits
 *                 function_call output items after the stream.
 *
 * Whatever evolves in either world, a client sending tools[] and receiving
 * function_call responses must keep working in BOTH modes. These tests pin
 * that invariant; removing the legacy path later means deleting the legacy
 * half of this file — nothing else.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  createTestServer,
  parseSSEEvents,
  type TestServer,
} from "../helpers/test-server.js";
import { getCustomToolsConfig } from "../../src/app/config.js";

const dummyTools = [
  {
    type: "function",
    function: { name: "GetLiveContext", parameters: {} },
  },
];

function postResponses(
  ts: TestServer,
  body: Record<string, unknown>,
): Promise<Response> {
  return fetch(`${ts.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function setMode(mode: "legacy" | "native"): void {
  (getCustomToolsConfig() as any).mode = mode;
}

/** Shared assertions: a client tools[] request yields a function_call. */
function expectFunctionCallInOutput(body: any): void {
  expect(body.status).toBe("completed");
  const functionCall = body.output.find((o: any) => o.type === "function_call");
  expect(functionCall).toBeDefined();
  expect(functionCall.name).toBe("GetLiveContext");
  expect(functionCall.status).toBe("completed");
}

/** Shared assertions: a streaming tools[] request emits function_call events. */
function expectFunctionCallEvents(
  events: ReturnType<typeof parseSSEEvents>,
): void {
  const functionCallAdded = events.find((e) => {
    const data = e.data as any;
    return (
      data?.type === "response.output_item.added" &&
      data?.item?.type === "function_call"
    );
  });
  expect(functionCallAdded).toBeDefined();
  expect((functionCallAdded!.data as any).item.name).toBe("GetLiveContext");
  expect(
    events.some((e) => (e.data as any)?.type === "response.completed"),
  ).toBe(true);
}

describe("tool mode matrix (legacy vs native)", () => {
  for (const mode of ["legacy", "native"] as const) {
    describe(`mode: ${mode}`, () => {
      let ts: TestServer;

      beforeAll(async () => {
        ts = await createTestServer(
          mode === "legacy" ? "misroutedToolCall" : "nativeClientToolCall",
        );
        setMode(mode);
      });
      afterAll(async () => {
        setMode("native");
        await ts.close();
      });

      it("non-streaming: tools[] request returns a function_call output item", async () => {
        const res = await postResponses(ts, {
          input: "Hello",
          stream: false,
          tools: dummyTools,
        });
        expect(res.status).toBe(200);
        expectFunctionCallInOutput(await res.json());
      });

      it("streaming: tools[] request emits function_call events + completed", async () => {
        const res = await postResponses(ts, {
          input: "Hello",
          stream: true,
          tools: dummyTools,
        });
        expect(res.status).toBe(200);
        expectFunctionCallEvents(parseSSEEvents(await res.text()));
      });
    });
  }
});
