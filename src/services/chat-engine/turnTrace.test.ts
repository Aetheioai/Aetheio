/**
 * The Agent turn trace must be useful without ever recording user content.
 *
 * These assertions are the privacy contract: tool arguments are reduced to
 * their key names and size, and no message text, tool output or key material
 * reaches a snapshot. The ring buffer is bounded so a long session cannot grow
 * memory without limit.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { clearTurnTraces, createTurnTrace, describeArgs, getRecentTurnTraces } from './turnTrace';

function makeTrace(sessionId = 'trace-chat') {
  return createTurnTrace({ sessionId, provider: 'openai', model: 'gpt-eval' });
}

describe('Agent turn trace', () => {
  beforeEach(() => {
    clearTurnTraces();
  });

  it('records counts, tools and usage without any payload', () => {
    const trace = makeTrace();
    trace.observe({ type: 'text', content: 'hello' });
    trace.observe({ type: 'thought', content: 'thinking' });
    trace.observe({
      type: 'tool',
      id: 'call-1',
      name: 'read_file',
      status: 'executing',
      step: 1,
      args: { path: 'notes/a.txt', apiKey: 'sk-do-not-store-this' },
    });
    trace.observe({ type: 'tool', id: 'call-1', name: 'read_file', status: 'completed', step: 1, output: 'file body' });
    trace.observe({ type: 'usage', promptTokens: 100, completionTokens: 20, cachedTokens: 5 });

    const snapshot = trace.finish('done');

    expect(snapshot.outcome).toBe('done');
    expect(snapshot.chunks).toMatchObject({ text: 1, thought: 1, tool: 2, usage: 1 });
    expect(snapshot.textChars).toBe(5);
    expect(snapshot.usage).toEqual({ promptTokens: 100, completionTokens: 20, cachedTokens: 5 });
    expect(snapshot.tools).toHaveLength(1);
    expect(snapshot.tools[0]).toMatchObject({
      name: 'read_file',
      status: 'completed',
      step: 1,
      argsKeys: ['apiKey', 'path'],
    });

    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain('sk-do-not-store-this');
    expect(serialized).not.toContain('notes/a.txt');
    expect(serialized).not.toContain('file body');
    expect(serialized).not.toContain('hello');
  });

  it('keeps only the twenty newest traces', () => {
    for (let index = 0; index < 25; index++) {
      makeTrace(`trace-${index}`).finish('done');
    }
    const traces = getRecentTurnTraces();
    expect(traces).toHaveLength(20);
    expect(traces[traces.length - 1].sessionId).toBe('trace-24');
    expect(traces[0].sessionId).toBe('trace-5');
  });

  it('records an error name but not its message', () => {
    const trace = makeTrace();
    const error = new Error('provider said: Authorization Bearer sk-secret');
    error.name = 'ProviderError';
    const snapshot = trace.finish('error', error);
    expect(snapshot.outcome).toBe('error');
    expect(snapshot.errorName).toBe('ProviderError');
    expect(JSON.stringify(snapshot)).not.toContain('sk-secret');
  });

  it('describes arguments by shape only', () => {
    expect(describeArgs({ b: 1, a: 'text' })).toEqual({ argsBytes: 18, argsKeys: ['a', 'b'] });
    expect(describeArgs('plain string')).toEqual({ argsBytes: 12, argsKeys: [] });
    expect(describeArgs(null)).toEqual({ argsBytes: 0, argsKeys: [] });
    // Same byte count as the full JSON form, without building it.
    const large = { path: 'big.txt', content: 'x'.repeat(100_000) };
    expect(describeArgs(large)).toEqual({
      argsBytes: JSON.stringify(large).length,
      argsKeys: ['content', 'path'],
    });
  });

  it('deduplicates repeated executing tool events and ignores sub_agent_event chunks', () => {
    const trace = makeTrace();
    trace.observe({
      type: 'sub_agent_event',
      batchId: 'b1',
      id: 'a1',
      event: { kind: 'tool', toolId: 'sub-t1', name: 'read_file', output: '', status: 'executing', step: 1 },
    });
    trace.observe({
      type: 'tool',
      id: 'call-1',
      name: 'read_file',
      status: 'executing',
      step: 1,
      args: { path: 'a.ts' },
    });
    trace.observe({
      type: 'tool',
      id: 'call-1',
      name: 'read_file',
      status: 'executing',
      step: 1,
      args: { path: 'a.ts', start: 1 },
    });
    trace.observe({ type: 'tool', id: 'call-1', name: 'read_file', status: 'completed', step: 1 });
    trace.observe({ type: 'tool', name: 'list_dir', status: 'executing', step: 2 });
    trace.observe({ type: 'tool', name: 'search', status: 'completed', step: 2 });

    const snapshot = trace.finish('done');
    expect(snapshot.tools).toHaveLength(3);
    expect(snapshot.tools[0]).toMatchObject({
      name: 'read_file',
      status: 'completed',
      argsKeys: ['path', 'start'],
    });
    expect(snapshot.tools[1]).toMatchObject({ name: 'list_dir', status: 'executing' });
    expect(snapshot.tools[2]).toMatchObject({ name: 'search', status: 'completed' });
  });
});
