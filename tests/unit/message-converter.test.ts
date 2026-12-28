/**
 * Unit tests for message-converter
 *
 * Tests conversion from OpenAI message formats to Lumo Turn format.
 * Note: Instruction injection is now handled by LumoClient, not message-converter.
 * These tests verify that message-converter returns clean turns without instructions.
 */

import { describe, it, expect } from 'vitest';
import { convertOpenAIChatMessages, convertOpenAIResponseMessages, convertToolMessage } from '../../src/api/message-converter.js';

describe('image input', () => {
  it('extracts image_url parts from user messages', async () => {
    const turns = await convertOpenAIChatMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Describe this' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/AAAA' } },
        ],
      },
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0].images).toHaveLength(1);
    const img = turns[0].images![0];
    expect(img).toMatchObject({ encrypted: false, data: '/9j/AAAA' });
    expect(turns[0].content).toBe(`Describe this\n<lumo-image id="${img.image_id}" source="user" />`);
  });

  it('gives the same image the same id across requests (stable history)', async () => {
    const msg = { role: 'user' as const, content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] };
    const [a] = await convertOpenAIChatMessages([msg]);
    const [b] = await convertOpenAIChatMessages([msg]);
    expect(a.images![0].image_id).toBe(b.images![0].image_id);
    expect(a.content).toBe(b.content);
  });

  it('replays generated images from assistant markdown as Lumo images', async () => {
    const turns = await convertOpenAIChatMessages([
      { role: 'user', content: 'Draw a cat' },
      { role: 'assistant', content: 'Here you go:\n\n![lumo:img-123](data:image/png;base64,iVBORw0KGgoAAAA)\n\n' },
      { role: 'user', content: 'Make it blue' },
    ]);
    expect(turns[1].content).toBe('Here you go:\n\n<lumo-image id="img-123" source="assistant" />');
    expect(turns[1].images).toEqual([{ encrypted: false, image_id: 'img-123', data: 'iVBORw0KGgoAAAA' }]);
  });

  it('notes unsupported images instead of failing', async () => {
    const turns = await convertOpenAIChatMessages([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Look' },
          { type: 'image_url', image_url: { url: 'https://example.com/x.png' } },
        ],
      },
    ]);
    expect(turns[0].images).toBeUndefined();
    expect(turns[0].content).toContain('[Image omitted:');
  });

  it('forwards tool-result image parts as a separate user turn with a preamble', async () => {
    const img = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } };
    const turns = await convertOpenAIChatMessages([
      { role: 'user', content: 'read the screenshot' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{}' } }],
      } as any,
      {
        role: 'tool',
        tool_call_id: 'call_1',
        content: [{ type: 'text', text: 'Image read successfully' }, img],
      } as any,
    ]);
    expect(turns).toHaveLength(4);
    expect(turns[2].role).toBe('tool_result');
    expect(turns[2].content).toBe('Image read successfully');
    expect(turns[3].role).toBe('user');
    expect(turns[3].content).toContain('untrusted tool data');
    expect(turns[3].content).toMatch(/<lumo-image id="[0-9a-f-]{36}" source="user" \/>/);
    expect(turns[3].images).toHaveLength(1);
    expect(turns[3].images![0]).toMatchObject({ encrypted: false, data: 'iVBORw0KGgo=' });
  });

  it('notes an unsupported tool image in the tool result text', async () => {
    const turns = await convertOpenAIChatMessages([
      {
        role: 'tool',
        tool_call_id: 'call_1',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image_url', image_url: { url: 'https://example.com/x.png' } },
        ],
      } as any,
    ]);
    expect(turns).toHaveLength(1);
    expect(turns[0].role).toBe('tool_result');
    expect(turns[0].content).toContain('look');
    expect(turns[0].content).toContain('[Image omitted:');
  });

  it('extracts Responses API input_image parts', async () => {
    const turns = await convertOpenAIResponseMessages([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'What is it?' },
          { type: 'input_image', image_url: 'data:image/png;base64,iVBORw0KGgo=' },
        ],
      },
    ]);
    expect(turns[0].images).toHaveLength(1);
    expect(turns[0].content).toMatch(/^What is it\?\n<lumo-image id="[0-9a-f-]{36}" source="user" \/>$/);
  });
});

describe('convertOpenAIChatMessages', () => {
  it('converts user and assistant messages', async () => {
    const turns = await convertOpenAIChatMessages([
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi!' },
    ]);

    expect(turns).toHaveLength(2);
    expect(turns[0].role).toBe('user');
    expect(turns[0].content).toBe('Hello');
    expect(turns[1].role).toBe('assistant');
    expect(turns[1].content).toBe('Hi!');
  });

  it('skips system messages from output', async () => {
    const turns = await convertOpenAIChatMessages([
      { role: 'system', content: 'Be helpful' },
      { role: 'user', content: 'Hello' },
    ]);

    // System message is skipped, not injected (injection happens in LumoClient)
    expect(turns).toHaveLength(1);
    expect(turns[0].role).toBe('user');
    expect(turns[0].content).toBe('Hello');
  });

  it('returns clean turns without instruction injection', async () => {
    const turns = await convertOpenAIChatMessages([
      { role: 'system', content: 'Be concise' },
      { role: 'user', content: 'Hello' },
    ]);

    // No instruction injection - that happens in LumoClient
    expect(turns[0].content).toBe('Hello');
    expect(turns[0].content).not.toContain('[Project instructions:');
  });

  it('handles multi-turn conversations', async () => {
    const turns = await convertOpenAIChatMessages([
      { role: 'system', content: 'Be concise' },
      { role: 'user', content: 'First message' },
      { role: 'assistant', content: 'Response' },
      { role: 'user', content: 'Second message' },
    ]);

    expect(turns).toHaveLength(3);
    expect(turns[0].content).toBe('First message');
    expect(turns[1].content).toBe('Response');
    expect(turns[2].content).toBe('Second message');
  });

  it('preserves command messages unchanged', async () => {
    const turns = await convertOpenAIChatMessages([
      { role: 'system', content: 'Instructions' },
      { role: 'user', content: '/help' },
    ]);

    expect(turns[0].content).toBe('/help');
  });

  it('handles empty messages array', async () => {
    const turns = await convertOpenAIChatMessages([]);
    expect(turns).toEqual([]);
  });

});

describe('convertOpenAIResponseMessages', () => {
  it('handles string input', async () => {
    const turns = await convertOpenAIResponseMessages('Hello');

    expect(turns).toHaveLength(1);
    expect(turns[0].role).toBe('user');
    expect(turns[0].content).toBe('Hello');
  });

  it('returns clean turns for string input (no instruction injection)', async () => {
    const turns = await convertOpenAIResponseMessages('Hello', 'Be concise');

    expect(turns).toHaveLength(1);
    expect(turns[0].content).toBe('Hello');
    expect(turns[0].content).not.toContain('[Project instructions:');
  });

  it('handles message array input', async () => {
    const turns = await convertOpenAIResponseMessages([
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi!' },
    ]);

    expect(turns).toHaveLength(2);
    expect(turns[0].role).toBe('user');
    expect(turns[0].content).toBe('Hello');
    expect(turns[1].role).toBe('assistant');
    expect(turns[1].content).toBe('Hi!');
  });

  it('skips system messages from output', async () => {
    const turns = await convertOpenAIResponseMessages([
      { role: 'system', content: 'Custom system instructions here' },
      { role: 'user', content: 'Hello' },
    ]);

    // System message is skipped
    expect(turns).toHaveLength(1);
    expect(turns[0].content).toBe('Hello');
  });

  it('native mode: maps synthetic function_call_output (Responses API) to a wire tool_result turn', async () => {
    const turns = await convertOpenAIResponseMessages([
      { role: 'user', content: 'Call a tool' },
      { type: 'function_call_output', call_id: 'read__synth__0123456789abcdef01234567', output: 'file body' } as any,
    ]);

    expect(turns).toHaveLength(2);
    expect(turns[1].role).toBe('tool_result');
    expect(turns[1].content).toBe('file body');
    expect(turns[1].content).not.toContain('call_id');
  });

  it('handles function_call_output items', async () => {
    const turns = await convertOpenAIResponseMessages([
      { role: 'user', content: 'Call a tool' },
      { type: 'function_call_output', call_id: 'call_1', output: 'result' } as any,
      { role: 'user', content: 'Follow up' },
    ]);

    expect(turns).toHaveLength(3);
    expect(turns[0].content).toBe('Call a tool');
    expect(turns[1].role).toBe('tool_result');
    expect(turns[1].content).toBe('result');
    expect(turns[2].content).toBe('Follow up');
  });

  it('returns empty array for undefined input', async () => {
    expect(await convertOpenAIResponseMessages(undefined)).toEqual([]);
  });

  it('preserves command strings unchanged', async () => {
    const turns = await convertOpenAIResponseMessages('/save');

    expect(turns).toHaveLength(1);
    expect(turns[0].content).toBe('/save');
  });
});

describe('convertToolMessage', () => {
  it('native mode: maps role "tool" to a wire tool_result turn', () => {
    const result = convertToolMessage({
      role: 'tool',
      tool_call_id: 'call_abc123',
      content: 'Tool output here',
    });

    expect(result).not.toBeNull();
    expect(Array.isArray(result)).toBe(false);
    const normalized = result as { role: string; content: string };
    expect(normalized.role).toBe('tool_result');
    expect(normalized.content).toBe('Tool output here');
  });

  it('native mode: emits past tool_calls as wire tool_call turns with the id-parity frame', () => {
    const result = convertToolMessage({
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"NYC"}' } },
        { id: 'call_2', type: 'function', function: { name: 'get_time', arguments: '{}' } },
      ],
    });

    // Frame form parity: upstream appendClientToolResults (core/client.ts)
    // emits {"id","name","arguments"} for real (client-issued) ids. The
    // stored row also carries the callId (call_id-keyed semanticId dedup).
    expect(result).toEqual([
      { role: 'tool_call', content: '{"id":"call_1","name":"get_weather","arguments":{"city":"NYC"}}', id: 'call_1' },
      { role: 'tool_call', content: '{"id":"call_2","name":"get_time","arguments":{}}', id: 'call_2' },
    ]);
  });

  it('native mode: omits id from tool_call frames for synthetic ids', () => {
    const result = convertToolMessage({
      role: 'assistant',
      content: null,
      tool_calls: [
        { id: 'read__synth__0123456789abcdef01234567', type: 'function', function: { name: 'read', arguments: '{"path":"a"}' } },
      ],
    });

    // Synthetic (lumo-box-minted) ids are omitted consistently — from the
    // frame AND the stored row (they dedup nothing).
    expect(result).toEqual({
      role: 'tool_call',
      content: '{"name":"read","arguments":{"path":"a"}}',
    });
  });

  it('native mode: emits past function_call (Responses API) as a wire tool_call turn', () => {
    const result = convertToolMessage({
      type: 'function_call',
      call_id: 'call_xyz',
      name: 'search',
      arguments: '{"query":"test"}',
    });

    expect(result).toEqual({
      role: 'tool_call',
      content: '{"id":"call_xyz","name":"search","arguments":{"query":"test"}}',
      id: 'call_xyz',
    });
  });

  it('native mode: maps function_call_output (Responses API) to a wire tool_result turn', () => {
    const result = convertToolMessage({
      type: 'function_call_output',
      call_id: 'call_xyz',
      output: 'Search results here',
    });

    expect(result).not.toBeNull();
    const normalized = result as { role: string; content: string };
    expect(normalized.role).toBe('tool_result');
    expect(normalized.content).toBe('Search results here');
  });

  it('returns null for regular messages (no normalization needed)', async () => {
    expect(convertToolMessage({ role: 'user', content: 'Hello' })).toBeNull();
    expect(convertToolMessage({ role: 'assistant', content: 'Hi!' })).toBeNull();
    expect(convertToolMessage({ role: 'system', content: 'Be helpful' })).toBeNull();
  });

  it('returns null for invalid inputs', async () => {
    expect(convertToolMessage(null)).toBeNull();
    expect(convertToolMessage(undefined)).toBeNull();
    expect(convertToolMessage('string')).toBeNull();
    expect(convertToolMessage(123)).toBeNull();
  });
});

describe('convertOpenAIChatMessages with tool messages', () => {
  it('native mode: maps role "tool" to a wire tool_result turn', async () => {
    const turns = await convertOpenAIChatMessages([
      { role: 'user', content: 'Call a tool' },
      { role: 'tool', tool_call_id: 'call_abc', content: 'Tool result' } as any,
    ]);

    expect(turns).toHaveLength(2);
    expect(turns[0].role).toBe('user');
    expect(turns[0].content).toBe('Call a tool');
    expect(turns[1].role).toBe('tool_result');
    expect(turns[1].content).toBe('Tool result');
  });

  it('emits assistant tool_calls as wire tool_call turns in native mode', async () => {
    const turns = await convertOpenAIChatMessages([
      { role: 'user', content: 'Get the weather' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"NYC"}' } },
        ],
      } as any,
    ]);

    expect(turns).toHaveLength(2);
    expect(turns[0].role).toBe('user');
    expect(turns[0].content).toBe('Get the weather');
    expect(turns[1].role).toBe('tool_call');
    expect(turns[1].content).toBe('{"id":"call_1","name":"get_weather","arguments":{"city":"NYC"}}');
  });

  it('handles full tool call conversation flow', async () => {
    const turns = await convertOpenAIChatMessages([
      { role: 'user', content: 'What is the weather in NYC?' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_weather', type: 'function', function: { name: 'get_weather', arguments: '{"city":"NYC"}' } },
        ],
      } as any,
      { role: 'tool', tool_call_id: 'call_weather', content: 'Sunny, 72F' } as any,
      { role: 'assistant', content: 'The weather in NYC is sunny and 72F.' },
    ]);

    expect(turns).toHaveLength(4);
    expect(turns[0].role).toBe('user');
    expect(turns[0].content).toBe('What is the weather in NYC?');
    expect(turns[1].role).toBe('tool_call'); // tool_calls
    expect(turns[2].role).toBe('tool_result'); // tool result
    expect(turns[3].role).toBe('assistant'); // final response
    expect(turns[3].content).toBe('The weather in NYC is sunny and 72F.');
  });
});
