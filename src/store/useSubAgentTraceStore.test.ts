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
});
