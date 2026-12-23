import { Response } from 'express';
import { randomUUID } from 'crypto';
import { ResponseStreamEvent, OpenAIResponse } from '../../types.js';
import { sseWrite, streamDebug } from '../../../app/stream-debug.js';

export class ResponseEventEmitter {
  private res: Response;
  private label = 'responses';
  private sequenceNumber: number = 0;

  constructor(res: Response) {
    this.res = res;
  }

  setDebugLabel(label: string): void {
    this.label = label;
  }

  private emit(event: ResponseStreamEvent): void {
    sseWrite(this.res, this.label, `event: ${event.type}\n`);
    sseWrite(this.res, this.label, `data: ${JSON.stringify(event)}\n\n`);
  }

  private baseResponseObject(responseId: string, createdAt: number, model: string): Partial<OpenAIResponse> {
    return {
      id: responseId,
      object: 'response',
      status: 'in_progress',
      created_at: createdAt,
      model,
      output: [],
      error: null,
      incomplete_details: null,
      instructions: null,
      metadata: {},
      parallel_tool_calls: false,
      temperature: 1.0,
      tool_choice: 'none',
      tools: [],
      top_p: 1.0,
    };
  }

  emitResponseCreated(responseId: string, createdAt: number, model: string): void {
    this.emit({
      type: 'response.created',
      response: this.baseResponseObject(responseId, createdAt, model),
      sequence_number: this.sequenceNumber++,
    });
  }

  emitResponseInProgress(responseId: string, createdAt: number, model: string): void {
    this.emit({
      type: 'response.in_progress',
      response: this.baseResponseObject(responseId, createdAt, model),
      sequence_number: this.sequenceNumber++,
    });
  }

  emitOutputItemAdded(item: any, outputIndex: number): void {
    this.emit({
      type: 'response.output_item.added',
      item,
      output_index: outputIndex,
      sequence_number: this.sequenceNumber++,
    });
  }

  emitContentPartAdded(itemId: string, outputIndex: number, contentIndex: number): void {
    this.emit({
      type: 'response.content_part.added',
      item_id: itemId,
      output_index: outputIndex,
      content_index: contentIndex,
      part: {
        type: 'output_text',
        text: '',
        annotations: [],
      },
      sequence_number: this.sequenceNumber++,
    });
  }

  emitOutputTextDelta(itemId: string, outputIndex: number, contentIndex: number, delta: string): void {
    this.emit({
      type: 'response.output_text.delta',
      item_id: itemId,
      output_index: outputIndex,
      content_index: contentIndex,
      delta,
      sequence_number: this.sequenceNumber++,
    });
  }

  emitOutputTextDone(itemId: string, outputIndex: number, contentIndex: number, text: string): void {
    this.emit({
      type: 'response.output_text.done',
      item_id: itemId,
      output_index: outputIndex,
      content_index: contentIndex,
      text,
      sequence_number: this.sequenceNumber++,
    });
  }

  emitContentPartDone(itemId: string, outputIndex: number, contentIndex: number, text: string): void {
    this.emit({
      type: 'response.content_part.done',
      item_id: itemId,
      output_index: outputIndex,
      content_index: contentIndex,
      part: {
        type: 'output_text',
        text,
        annotations: [],
      },
      sequence_number: this.sequenceNumber++,
    });
  }

  emitReasoningPartAdded(itemId: string, outputIndex: number, contentIndex: number): void {
    this.emit({
      type: 'response.content_part.added',
      item_id: itemId,
      output_index: outputIndex,
      content_index: contentIndex,
      part: { type: 'reasoning_text', text: '' },
      sequence_number: this.sequenceNumber++,
    });
  }

  emitReasoningTextDelta(itemId: string, outputIndex: number, contentIndex: number, delta: string): void {
    if (!delta) return;
    this.emit({
      type: 'response.reasoning_text.delta',
      item_id: itemId,
      output_index: outputIndex,
      content_index: contentIndex,
      delta,
      sequence_number: this.sequenceNumber++,
    });
  }

  emitReasoningTextDone(itemId: string, outputIndex: number, contentIndex: number, text: string): void {
    this.emit({
      type: 'response.reasoning_text.done',
      item_id: itemId,
      output_index: outputIndex,
      content_index: contentIndex,
      text,
      sequence_number: this.sequenceNumber++,
    });
  }

  emitReasoningPartDone(itemId: string, outputIndex: number, contentIndex: number, text: string): void {
    this.emit({
      type: 'response.content_part.done',
      item_id: itemId,
      output_index: outputIndex,
      content_index: contentIndex,
      part: { type: 'reasoning_text', text },
      sequence_number: this.sequenceNumber++,
    });
  }

  emitOutputItemDone(item: any, outputIndex: number): void {
    this.emit({
      type: 'response.output_item.done',
      item,
      output_index: outputIndex,
      sequence_number: this.sequenceNumber++,
    });
  }

  emitFunctionCallEvents(fcId: string, callId: string, name: string, args: string, outputIndex: number): void {
    // Event: response.output_item.added (for function call)
    this.emit({
      type: 'response.output_item.added',
      item: {
        type: 'function_call',
        id: fcId,
        call_id: callId,
        status: 'in_progress',
        name,
        arguments: '',
      },
      output_index: outputIndex,
      sequence_number: this.sequenceNumber++,
    });

    // Event: response.function_call_arguments.delta
    this.emit({
      type: 'response.function_call_arguments.delta',
      item_id: fcId,
      output_index: outputIndex,
      delta: args,
      sequence_number: this.sequenceNumber++,
    });

    // Event: response.function_call_arguments.done
    this.emit({
      type: 'response.function_call_arguments.done',
      item_id: fcId,
      output_index: outputIndex,
      arguments: args,
      name,
      sequence_number: this.sequenceNumber++,
    });

    // Event: response.output_item.done
    this.emit({
      type: 'response.output_item.done',
      item: {
        type: 'function_call',
        id: fcId,
        call_id: callId,
        status: 'completed',
        name,
        arguments: args,
      },
      output_index: outputIndex,
      sequence_number: this.sequenceNumber++,
    });
  }

  emitResponseCompleted(response: OpenAIResponse): void {
    this.emit({
      type: 'response.completed',
      response,
      sequence_number: this.sequenceNumber++,
    });
  }

  emitError(error: Error): void {
    streamDebug(`${this.label}.emitError`, {
      message: error.message,
      name: error.name,
      stack: error.stack?.split('\n').slice(0, 4),
    });
    this.emit({
      type: 'error',
      code: 'server_error',
      message: error.message,
      param: null,
      sequence_number: this.sequenceNumber++,
    });
  }
}
