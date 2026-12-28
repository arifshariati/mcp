import { toCallToolResult, toReadResourceResult } from '../lib/utils/results.util.js';

describe('toCallToolResult', () => {
  it('reads an empty content beside other keys as the data it is', () => {
    const value = { name: 'inbox', content: [] };
    expect(toCallToolResult(value, false)).toEqual({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  });

  it.each([
    [{ content: [] }],
    [{ content: [], isError: true }],
    [{ content: [], structuredContent: { total: 0 } }],
    [{ content: [], _meta: { source: 'cache' } }],
  ])('keeps an empty result as it is: %j', (value) => {
    expect(toCallToolResult(value, false)).toBe(value);
  });

  it.each([false, true])('keeps a task handle as it is, with an output schema: %s', (structured) => {
    const handle = {
      resultType: 'task',
      taskId: 'task-1',
      status: 'working',
      createdAt: '2026-12-28T12:00:00.000Z',
      lastUpdatedAt: '2026-12-28T12:00:00.000Z',
      ttlMs: null,
    };
    expect(toCallToolResult(handle, structured)).toBe(handle);
  });

  it('reads a value that shares some keys with a task handle as the data it is', () => {
    const value = { resultType: 'task', taskId: 'T-1', title: 'Water the plants' };
    expect(toCallToolResult(value, false)).toEqual({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  });
});

describe('toReadResourceResult', () => {
  const uri = new URL('notes://inbox');

  it('reads an empty contents beside other keys as the data it is', () => {
    const value = { name: 'inbox', contents: [] };
    expect(toReadResourceResult(value, uri, 'application/json')).toEqual({
      contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(value) }],
    });
  });

  it.each([
    [{ contents: [] }],
    [{ contents: [], _meta: { source: 'cache' } }],
    [{ contents: [], ttlMs: 1000, cacheScope: 'private' }],
  ])('keeps an empty result as it is: %j', (value) => {
    expect(toReadResourceResult(value, uri, undefined)).toBe(value);
  });

  it('converts Uint8Array, ArrayBuffer, and DataView into a binary blob result', () => {
    const bytes = new Uint8Array([0, 1, 2, 255]);
    const expected = {
      contents: [{ uri: uri.href, mimeType: 'application/octet-stream', blob: 'AAEC/w==' }],
    };

    expect(toReadResourceResult(bytes, uri, undefined)).toEqual(expected);
    expect(toReadResourceResult(bytes.buffer, uri, undefined)).toEqual(expected);

    const view = new DataView(bytes.buffer, 1, 2);
    expect(toReadResourceResult(view, uri, 'application/custom')).toEqual({
      contents: [{ uri: uri.href, mimeType: 'application/custom', blob: 'AQI=' }],
    });
  });
});
