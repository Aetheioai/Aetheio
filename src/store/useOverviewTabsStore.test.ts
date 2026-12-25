import { beforeEach, describe, expect, it } from 'vitest';
import { useOverviewTabsStore } from './useOverviewTabsStore';

describe('useOverviewTabsStore', () => {
  beforeEach(() => {
    useOverviewTabsStore.setState({ bySession: {} });
  });

  it('defaults to the overview tab for a new session', () => {
    const state = useOverviewTabsStore.getState().getSessionState('s1');
    expect(state.tabs).toHaveLength(1);
    expect(state.tabs[0].id).toBe('overview');
    expect(state.activeTabId).toBe('overview');
  });

  it('deduplicates file tabs by path and updates initialView', () => {
    const store = useOverviewTabsStore.getState();
    store.openFileTab('s1', 'src/App.tsx', 'source');
    store.openFileTab('s1', 'src/index.css', 'source');
    store.openFileTab('s1', 'src/App.tsx', 'diff');

    const state = useOverviewTabsStore.getState().getSessionState('s1');
    const fileTabs = state.tabs.filter((t) => t.kind === 'file');
    expect(fileTabs).toHaveLength(2);
    expect(state.activeTabId).toBe('file:src/App.tsx');
    expect(fileTabs.find((t) => t.path === 'src/App.tsx')?.initialView).toBe('diff');
  });

  it('selects an adjacent tab when closing the active tab and keeps overview pinned', () => {
    const store = useOverviewTabsStore.getState();
    store.openReviewTab('s1');
    store.openFilesTab('s1');
    store.closeTab('s1', 'files');

    let state = useOverviewTabsStore.getState().getSessionState('s1');
    expect(state.activeTabId).toBe('review');

    store.closeTab('s1', 'overview');
    state = useOverviewTabsStore.getState().getSessionState('s1');
    expect(state.tabs.some((t) => t.id === 'overview')).toBe(true);
  });

  it('isolates tabs across sessions', () => {
    const store = useOverviewTabsStore.getState();
    store.openReviewTab('s1');
    store.openTerminalTab('s2');

    expect(useOverviewTabsStore.getState().getSessionState('s1').activeTabId).toBe('review');
    expect(useOverviewTabsStore.getState().getSessionState('s2').activeTabId).toBe('terminal:main');
  });

  it('binds a spawned shell to the terminal tab without creating a new tab', () => {
    const store = useOverviewTabsStore.getState();
    store.openTerminalTab('s1');
    store.bindTerminalProcess('s1', 'terminal:main', 'term_abc123');

    const state = useOverviewTabsStore.getState().getSessionState('s1');
    expect(state.tabs.filter((t) => t.kind === 'terminal')).toHaveLength(1);
    expect(state.tabs.find((t) => t.id === 'terminal:main')?.processId).toBe('term_abc123');

    store.bindTerminalProcess('s1', 'overview', 'term_other');
    expect(
      useOverviewTabsStore.getState().getSessionState('s1').tabs.find((t) => t.id === 'overview')
        ?.processId
    ).toBeUndefined();
  });

  it('opens and deduplicates inline artifact and live preview tabs', () => {
    const store = useOverviewTabsStore.getState();
    store.openArtifactTab('s1', {
      id: 'blackhole',
      title: 'Black Hole',
      code: '<h1>Black Hole</h1>',
      language: 'html',
    });
    store.openPreviewTab('s1', 'http://localhost:5173');
    store.openArtifactTab('s1', {
      id: 'blackhole',
      title: 'Black Hole v2',
      code: '<h1>Black Hole v2</h1>',
      language: 'html',
    });

    const state = useOverviewTabsStore.getState().getSessionState('s1');
    expect(state.activeTabId).toBe('artifact:blackhole');
    expect(state.tabs.filter((t) => t.kind === 'artifact')).toHaveLength(1);
    expect(state.tabs.find((t) => t.kind === 'artifact')?.title).toBe('Black Hole v2');
    expect(state.tabs.filter((t) => t.kind === 'preview')).toHaveLength(1);
  });

  it('opens and deduplicates sub-agent tabs by batch and id', () => {
    const store = useOverviewTabsStore.getState();
    store.openSubAgentTab('s1', { batchId: 'b1', id: 'a1', title: 'Builder' });
    store.openSubAgentTab('s1', { batchId: 'b1', id: 'a2', title: 'Reviewer' });
    store.openSubAgentTab('s1', { batchId: 'b1', id: 'a1', title: 'Builder v2' });

    const state = useOverviewTabsStore.getState().getSessionState('s1');
    expect(state.activeTabId).toBe('subagent:b1:a1');
    const subTabs = state.tabs.filter((t) => t.kind === 'subagent');
    expect(subTabs).toHaveLength(2);
    expect(subTabs.find((t) => t.id === 'subagent:b1:a1')?.title).toBe('Builder v2');
  });

  it('deduplicates file tabs across backslashes and leading dot-slashes', () => {
    const store = useOverviewTabsStore.getState();
    store.openFileTab('s1', 'src\\App.tsx', 'source');
    store.openFileTab('s1', './src/App.tsx', 'diff');

    const state = useOverviewTabsStore.getState().getSessionState('s1');
    const fileTabs = state.tabs.filter((t) => t.kind === 'file');
    expect(fileTabs).toHaveLength(1);
    expect(fileTabs[0].title).toBe('App.tsx');
    expect(fileTabs[0].initialView).toBe('diff');
  });

  it('trims terminal process ids and ignores empty binds or unknown closeOtherTabs', () => {
    const store = useOverviewTabsStore.getState();
    store.openTerminalTab('s1', '   ');
    store.bindTerminalProcess('s1', 'terminal:main', '   ');
    store.closeOtherTabs('missing', 'overview');

    const state = useOverviewTabsStore.getState().getSessionState('s1');
    expect(state.tabs.find((t) => t.kind === 'terminal')?.id).toBe('terminal:main');
    expect(state.tabs.find((t) => t.kind === 'terminal')?.processId).toBeUndefined();
    expect('missing' in useOverviewTabsStore.getState().bySession).toBe(false);
  });
});
