import { beforeEach, describe, expect, it } from 'vitest';
import { subAgentTraceKey, useSubAgentTraceStore } from './useSubAgentTraceStore';

describe('useSubAgentTraceStore', () => {
  beforeEach(() => {
    useSubAgentTraceStore.setState({ entries: {} });
  });

  it('keeps thoughts, text, and tool events in chronological order and merges consecutive deltas', () => {
    const store = useSubAgentTraceStore.getState();
    store.applyEvent('s1', 'b1', 'a1', { kind: 'thought', content: 'Plan ' }, 10);
    store.applyEvent('s1', 'b1', 'a1', { kind: 'thought', content: 'step 1' }, 20);
    store.applyEvent(
      's1',
      'b1',
      'a1',
      { kind: 'tool', toolId: 't1', name: 'read_file', args: { path: 'a.ts' }, output: '', status: 'executing', step: 1 },
      30
    );
    store.applyEvent(
      's1',
      'b1',
      'a1',
      { kind: 'tool', toolId: 't1', name: 'read_file', args: { path: 'a.ts' }, output: 'ok', status: 'completed', step: 1 },
      40
    );
    store.applyEvent('s1', 'b1', 'a1', { kind: 'text', content: 'Done.' }, 50);

    const entry = useSubAgentTraceStore.getState().entries[subAgentTraceKey('s1', 'b1', 'a1')];
    expect(entry.items).toHaveLength(3);
    expect(entry.items[0]).toMatchObject({ kind: 'thought', text: 'Plan step 1' });
    expect(entry.items[1]).toMatchObject({ kind: 'tool', tool: { id: 't1', status: 'completed', output: 'ok', startedAt: 30, endedAt: 40 } });
    expect(entry.items[2]).toMatchObject({ kind: 'text', text: 'Done.' });
  });

  it('rolls back text and thought tails by UTF-16 length', () => {
    const store = useSubAgentTraceStore.getState();
    store.applyEvent('s1', 'b1', 'a1', { kind: 'thought', content: 'kept🚀' }, 1);
    store.applyEvent('s1', 'b1', 'a1', { kind: 'text', content: 'bad' }, 2);
    store.applyEvent('s1', 'b1', 'a1', { kind: 'rollback', textLength: 3, thoughtLength: 2 }, 3);

    const entry = useSubAgentTraceStore.getState().entries[subAgentTraceKey('s1', 'b1', 'a1')];
    expect(entry.items).toHaveLength(1);
    expect(entry.items[0]).toMatchObject({ kind: 'thought', text: 'kept' });
  });

  it('settles running sub-agent metadata and executing tools on turn end', () => {
    const store = useSubAgentTraceStore.getState();
    store.setMeta('s1', {
      batchId: 'b1',
      id: 'a1',
      kind: 'general',
      label: 'Builder',
      task: 'Build it',
      status: 'running',
      steps: 1,
      toolCalls: 1,
      batchTotal: 1,
      startedAt: 10,
    });
    store.applyEvent(
      's1',
      'b1',
      'a1',
      { kind: 'tool', toolId: 't1', name: 'run_command', output: '', status: 'executing', step: 1 },
      20
    );

    store.settleSession('s1', 'cancelled', 50);

    const entry = useSubAgentTraceStore.getState().entries[subAgentTraceKey('s1', 'b1', 'a1')];
    expect(entry.meta?.status).toBe('cancelled');
    expect(entry.meta?.endedAt).toBe(50);
    expect(entry.items[0]).toMatchObject({ kind: 'tool', tool: { status: 'error', endedAt: 50 } });
  });

  it('does not let stale running metadata reopen a settled sub-agent or regress counts', () => {
    const store = useSubAgentTraceStore.getState();
    store.setMeta('s1', {
      batchId: 'b1',
      id: 'a1',
      kind: 'explorer',
      label: 'Explorer',
      task: 'Read files',
      status: 'completed',
      report: 'Final summary',
      steps: 4,
      toolCalls: 6,
      batchTotal: 2,
      startedAt: 100,
      endedAt: 200,
    });

    store.setMeta('s1', {
      batchId: 'b1',
      id: 'a1',
      kind: 'explorer',
      label: '',
      task: '',
      status: 'running',
      activity: 'Thinking',
      steps: 1,
      toolCalls: 2,
      batchTotal: 1,
      startedAt: 100,
    });

    const entry = useSubAgentTraceStore.getState().entries[subAgentTraceKey('s1', 'b1', 'a1')];
    expect(entry.meta).toMatchObject({
      status: 'completed',
      label: 'Explorer',
      task: 'Read files',
      activity: undefined,
      report: 'Final summary',
      steps: 4,
      toolCalls: 6,
      batchTotal: 2,
      startedAt: 100,
      endedAt: 200,
    });
  });

  it('ignores out-of-order executing tool events after tool or sub-agent settlement', () => {
    const store = useSubAgentTraceStore.getState();
    store.setMeta('s1', {
      batchId: 'b1',
      id: 'a1',
      kind: 'general',
      label: 'Worker',
      task: 'Work',
      status: 'running',
      steps: 1,
      toolCalls: 1,
      batchTotal: 1,
      startedAt: 10,
    });
    store.applyEvent(
      's1',
      'b1',
      'a1',
      { kind: 'tool', toolId: 't1', name: 'read_file', output: '', status: 'executing', step: 1 },
      20
    );
    store.applyEvent(
      's1',
      'b1',
      'a1',
      { kind: 'tool', toolId: 't1', name: 'read_file', output: 'body', status: 'success', step: 1 },
      35
    );
    store.applyEvent(
      's1',
      'b1',
      'a1',
      { kind: 'tool', toolId: 't1', name: 'read_file', output: '', status: 'executing', step: 1 },
      40
    );
    store.applyEvent(
      's1',
      'b1',
      'a1',
      { kind: 'tool', toolId: 't1', name: 'read_file', output: '', status: 'completed', step: 1 },
      50
    );

    store.settleSession('s1', 'cancelled', 60);
    store.applyEvent(
      's1',
      'b1',
      'a1',
      { kind: 'tool', toolId: 't2', name: 'run_command', output: '', status: 'executing', step: 2 },
      70
    );

    const entry = useSubAgentTraceStore.getState().entries[subAgentTraceKey('s1', 'b1', 'a1')];
    expect(entry.items).toHaveLength(1);
    expect(entry.items[0]).toMatchObject({
      kind: 'tool',
      tool: { id: 't1', status: 'completed', output: 'body', startedAt: 20, endedAt: 35 },
    });
  });

  it('keeps unique item ids within the same millisecond after item capping', () => {
    const store = useSubAgentTraceStore.getState();
    for (let i = 0; i < 205; i++) {
      store.applyEvent(
        's1',
        'b1',
        'a1',
        i % 2 === 0
          ? { kind: 'text', content: `m${i}` }
          : { kind: 'thought', content: `t${i}` },
        1000
      );
    }

    const entry = useSubAgentTraceStore.getState().entries[subAgentTraceKey('s1', 'b1', 'a1')];
    expect(entry.items).toHaveLength(200);
    const ids = new Set(entry.items.map((item) => item.id));
    expect(ids.size).toBe(200);
  });

  it('skips phantom entries on rollback and clamps settled timestamps against clock skew', () => {
    const store = useSubAgentTraceStore.getState();
    store.applyEvent('s1', 'b1', 'missing', { kind: 'rollback', textLength: 5, thoughtLength: 5 }, 10);
    expect(useSubAgentTraceStore.getState().entries[subAgentTraceKey('s1', 'b1', 'missing')]).toBeUndefined();

    store.setMeta('s1', {
      batchId: 'b1',
      id: 'a1',
      kind: 'explorer',
      label: 'Skewed',
      task: 'Test',
      status: 'running',
      steps: 1,
      toolCalls: 0,
      batchTotal: 1,
      startedAt: 500,
    });
    store.settleSession('s1', 'failed', 100);
    const entry = useSubAgentTraceStore.getState().entries[subAgentTraceKey('s1', 'b1', 'a1')];
    expect(entry.meta?.endedAt).toBe(500);
  });

  it('evicts oldest settled entries past the cap while keeping running entries', () => {
    const store = useSubAgentTraceStore.getState();
    store.setMeta('s-live', {
      batchId: 'b0',
      id: 'live',
      kind: 'general',
      label: 'Live',
      task: 'Stay alive',
      status: 'running',
      steps: 1,
      toolCalls: 0,
      batchTotal: 1,
      startedAt: 1,
    });
    for (let i = 0; i < 105; i++) {
      store.setMeta(`s-${i}`, {
        batchId: 'b1',
        id: `a-${i}`,
        kind: 'explorer',
        label: `Agent ${i}`,
        task: 'Done task',
        status: 'completed',
        steps: 1,
        toolCalls: 0,
        batchTotal: 1,
        startedAt: i + 1,
        endedAt: i + 2,
      });
    }

    const entries = useSubAgentTraceStore.getState().entries;
    expect(Object.keys(entries).length).toBeLessThanOrEqual(100);
    expect(entries[subAgentTraceKey('s-live', 'b0', 'live')]).toBeDefined();
    store.clearSession('s-live');
    expect(useSubAgentTraceStore.getState().entries[subAgentTraceKey('s-live', 'b0', 'live')]).toBeUndefined();
    store.clearAll();
    expect(Object.keys(useSubAgentTraceStore.getState().entries)).toHaveLength(0);
  });
});
