/**
 * useWorkspaceStore.test.ts — the store is the only bridge between the
 * filesystem and the Files panel, so these tests pin its load, refresh,
 * isolation and error contracts.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useWorkspaceStore } from './useWorkspaceStore';
import { useOverviewTabsStore } from './useOverviewTabsStore';
import { setWorkspaceDriverForTests } from '../services/workspace/workspaceService';
import type {
  WorkspaceDriver,
  WorkspaceDriverEntry,
} from '../services/workspace/types';

class MemoryDriver implements WorkspaceDriver {
  readonly sessions = new Map<string, Map<string, { bytes: Uint8Array; modifiedAt: number }>>();
  /** Optional gate so a test can hold a list() call open. */
  listGate: Promise<void> | null = null;
  listCalls = 0;

  private files(sessionId: string) {
    let map = this.sessions.get(sessionId);
    if (!map) {
      map = new Map();
      this.sessions.set(sessionId, map);
    }
    return map;
  }

  async init() {}

  async list(sessionId: string): Promise<WorkspaceDriverEntry[]> {
    this.listCalls++;
    if (this.listGate) await this.listGate;
    return Array.from(this.files(sessionId).entries()).map(([path, value]) => ({
      path,
      size: value.bytes.byteLength,
      modifiedAt: value.modifiedAt,
    }));
  }

  async read(sessionId: string, path: string) {
    const value = this.files(sessionId).get(path);
    if (!value) return null;
    return { path, size: value.bytes.byteLength, modifiedAt: value.modifiedAt, bytes: value.bytes };
  }

  async write(sessionId: string, path: string, bytes: Uint8Array) {
    this.files(sessionId).set(path, { bytes, modifiedAt: Date.now() });
  }

  async remove(sessionId: string, path: string) {
    this.files(sessionId).delete(path);
  }

  async deleteWorkspace(sessionId: string) {
    this.sessions.delete(sessionId);
  }
}

/**
 * Extends the in-memory driver with deterministic, manually resolved list/read
 * calls so overlapping operations can be interleaved without timers. Results
 * are snapshotted when the call is made, exactly like a real storage read.
 */
class RaceDriver extends MemoryDriver {
  deferLists = false;
  deferReads = false;
  readonly pendingLists: Array<{
    sessionId: string;
    entries: WorkspaceDriverEntry[];
    resolve: () => void;
  }> = [];
  readonly pendingReads: Array<{ sessionId: string; path: string; resolve: () => void }> = [];

  async list(sessionId: string) {
    const entries = await super.list(sessionId);
    if (!this.deferLists) return entries;
    return new Promise<WorkspaceDriverEntry[]>((resolve) => {
      this.pendingLists.push({ sessionId, entries, resolve: () => resolve(entries) });
    });
  }

  async read(sessionId: string, path: string) {
    const value = await super.read(sessionId, path);
    if (!this.deferReads) return value;
    return new Promise<typeof value>((resolve) => {
      this.pendingReads.push({ sessionId, path, resolve: () => resolve(value) });
    });
  }
}

const encoder = new TextEncoder();
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

let driver: MemoryDriver;

beforeEach(() => {
  driver = new MemoryDriver();
  setWorkspaceDriverForTests(driver);
  useWorkspaceStore.getState().reset();
  useWorkspaceStore.setState({
    activeSessionId: null,
    panelOpen: false,
    isLoading: false,
    error: null,
  });
});

afterEach(() => {
  setWorkspaceDriverForTests(null);
});

describe('workspace store loading', () => {
  it('loads the new chat’s files as soon as the panel opens', async () => {
    await driver.write('s1', 'index.html', encoder.encode('<p>hi</p>'));

    useWorkspaceStore.getState().setActiveSession('s1');
    useWorkspaceStore.getState().setPanelOpen(true);
    await flush();

    const state = useWorkspaceStore.getState();
    expect(state.activeSessionId).toBe('s1');
    expect(state.files.map((file) => file.path)).toEqual(['index.html']);
    expect(state.isLoading).toBe(false);
    expect(state.error).toBeNull();
  });

  it('refreshes after a file-writing tool completes', async () => {
    useWorkspaceStore.getState().setActiveSession('s1');
    useWorkspaceStore.getState().setPanelOpen(true);
    await flush();
    expect(useWorkspaceStore.getState().files).toHaveLength(0);

    await driver.write('s1', 'app.js', encoder.encode('console.log(1)'));
    useWorkspaceStore.getState().handleToolActivity('s1', 'write_file', 'completed', { path: 'app.js' });
    await flush();

    expect(useWorkspaceStore.getState().files.map((file) => file.path)).toEqual(['app.js']);
  });

  it('does not run a tool refresh for executing calls, other chats or non-workspace tools', async () => {
    useWorkspaceStore.getState().setActiveSession('s1');
    useWorkspaceStore.getState().setPanelOpen(true);
    await flush();
    await driver.write('s2', 'other.txt', encoder.encode('x'));

    useWorkspaceStore.getState().handleToolActivity('s1', 'write_file', 'executing', { path: 'app.js' });
    useWorkspaceStore.getState().handleToolActivity('s2', 'write_file', 'completed', { path: 'other.txt' });
    useWorkspaceStore.getState().handleToolActivity('s1', 'web_search', 'completed', {});
    await flush();

    expect(useWorkspaceStore.getState().files).toHaveLength(0);
  });

  it('keeps the previous chat’s files out when the chat changes mid-flight', async () => {
    await driver.write('s1', 'stale.txt', encoder.encode('stale'));
    await driver.write('s2', 'fresh.txt', encoder.encode('fresh'));

    let release!: () => void;
    driver.listGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    useWorkspaceStore.getState().setActiveSession('s1');
    useWorkspaceStore.getState().setPanelOpen(true);

    // Switch chats before s1's list call can resolve.
    useWorkspaceStore.getState().setActiveSession('s2');
    driver.listGate = null;
    release();
    await flush();

    // Opening the panel for s2 is what triggers its own load.
    useWorkspaceStore.getState().setPanelOpen(true);
    await flush();

    const state = useWorkspaceStore.getState();
    expect(state.files.map((file) => file.path)).toEqual(['fresh.txt']);
    expect(state.isLoading).toBe(false);
  });

  it('surfaces a refresh failure and clears it on the next successful load', async () => {
    useWorkspaceStore.getState().setActiveSession('s1');
    useWorkspaceStore.getState().setPanelOpen(true);
    await flush();
    expect(useWorkspaceStore.getState().error).toBeNull();

    // A failure after the first successful load must still be visible.
    const originalList = driver.list.bind(driver);
    driver.list = async () => {
      throw new Error('storage offline');
    };
    useWorkspaceStore.getState().handleToolActivity('s1', 'write_file', 'completed', { path: 'a.txt' });
    await flush();
    expect(useWorkspaceStore.getState().error).toContain('storage offline');

    driver.list = originalList;
    useWorkspaceStore.getState().setPanelOpen(true);
    await flush();
    expect(useWorkspaceStore.getState().error).toBeNull();
  });
});

const activatePanel = async (sessionId = 's1') => {
  useWorkspaceStore.getState().setActiveSession(sessionId);
  useWorkspaceStore.getState().setPanelOpen(true);
  await flush();
};

describe('workspace store file viewing', () => {
  it('opens a text file and rejects a binary one without crashing', async () => {
    await driver.write('s1', 'note.txt', encoder.encode('hello'));
    await driver.write('s1', 'plot.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00]));
    useWorkspaceStore.getState().setActiveSession('s1');
    useWorkspaceStore.getState().setPanelOpen(true);
    await flush();

    await useWorkspaceStore.getState().openFile('note.txt');
    expect(useWorkspaceStore.getState().selectedContent).toBe('hello');

    await useWorkspaceStore.getState().openFile('plot.png');
    expect(useWorkspaceStore.getState().selectedIsBinary).toBe(true);
    expect(useWorkspaceStore.getState().selectedContent).toBeNull();
  });

  it('drops the selected file when a refresh shows it was deleted', async () => {
    await driver.write('s1', 'gone.txt', encoder.encode('bye'));
    useWorkspaceStore.getState().setActiveSession('s1');
    useWorkspaceStore.getState().setPanelOpen(true);
    await flush();
    await useWorkspaceStore.getState().openFile('gone.txt');
    expect(useWorkspaceStore.getState().selectedPath).toBe('gone.txt');

    await driver.remove('s1', 'gone.txt');
    await useWorkspaceStore.getState().refresh();
    await flush();

    expect(useWorkspaceStore.getState().selectedPath).toBeNull();
    expect(useWorkspaceStore.getState().selectedContent).toBeNull();
  });
});

describe('workspace store preview requests', () => {
  it('opens a preview from preview_app and targets the requested entry', () => {
    useWorkspaceStore.getState().setActiveSession('s1');
    useWorkspaceStore.getState().handleToolActivity('s1', 'preview_app', 'completed', { entry: 'demo/index.html' });
    const preview = useWorkspaceStore.getState().preview;
    expect(preview?.sessionId).toBe('s1');
    expect(preview?.entry).toBe('demo/index.html');
  });

  it('ignores preview_app for a chat that is no longer active', () => {
    useWorkspaceStore.getState().setActiveSession('s2');
    useWorkspaceStore.getState().handleToolActivity('s1', 'preview_app', 'completed', { entry: 'index.html' });
    expect(useWorkspaceStore.getState().preview).toBeNull();
  });

  it('clears the preview and file cache when switching chats', () => {
    useWorkspaceStore.getState().setActiveSession('s1');
    useWorkspaceStore.getState().openPreview('index.html');
    useWorkspaceStore.getState().setActiveSession('s2');
    expect(useWorkspaceStore.getState().preview).toBeNull();
    expect(useWorkspaceStore.getState().files).toEqual([]);
  });
});

describe('workspace store stale content', () => {
  it('re-reads the open file after an agent edit so the panel is not stale', async () => {
    await driver.write('s1', 'main.js', encoder.encode('const a = 1;'));
    useWorkspaceStore.getState().setActiveSession('s1');
    useWorkspaceStore.getState().setPanelOpen(true);
    await flush();
    await useWorkspaceStore.getState().openFile('main.js');
    expect(useWorkspaceStore.getState().selectedContent).toBe('const a = 1;');

    await driver.write('s1', 'main.js', encoder.encode('const a = 2; // edited by the agent'));
    useWorkspaceStore.getState().handleToolActivity('s1', 'edit_file', 'completed', { path: 'main.js' });
    await flush();

    expect(useWorkspaceStore.getState().selectedContent).toBe('const a = 2; // edited by the agent');
  });
});

describe('workspace store races', () => {
  const useRaceDriver = () => {
    const race = new RaceDriver();
    driver = race;
    setWorkspaceDriverForTests(race);
    return race;
  };

  it('discards a refresh that resolves after another chat has loaded', async () => {
    const race = useRaceDriver();
    await race.write('s1', 'stale.txt', encoder.encode('stale'));
    await race.write('s2', 'fresh.txt', encoder.encode('fresh'));
    race.deferLists = true;

    useWorkspaceStore.getState().setActiveSession('s1');
    useWorkspaceStore.getState().setPanelOpen(true);
    await flush();
    expect(race.pendingLists).toHaveLength(1);

    // Retarget while s1's list call is still in flight; s2 starts its own load.
    useWorkspaceStore.getState().setActiveSession('s2');
    await flush();
    expect(race.pendingLists).toHaveLength(2);

    // Newer chat resolves first, then the abandoned s1 call resolves last.
    race.pendingLists[1].resolve();
    await flush();
    expect(useWorkspaceStore.getState().files.map((file) => file.path)).toEqual(['fresh.txt']);

    race.pendingLists[0].resolve();
    await flush();
    const state = useWorkspaceStore.getState();
    expect(state.activeSessionId).toBe('s2');
    expect(state.files.map((file) => file.path)).toEqual(['fresh.txt']);
    expect(state.isLoading).toBe(false);
  });

  it('keeps the newest snapshot when two refreshes overlap a write', async () => {
    const race = useRaceDriver();
    await race.write('s1', 'a.txt', encoder.encode('a'));
    await activatePanel();
    race.deferLists = true;

    const first = useWorkspaceStore.getState().refresh();
    await flush();
    await race.write('s1', 'b.txt', encoder.encode('b'));
    const second = useWorkspaceStore.getState().refresh();
    await flush();
    expect(race.pendingLists.map((call) => call.entries.map((file) => file.path))).toEqual([
      ['a.txt'],
      ['a.txt', 'b.txt'],
    ]);

    // The refresh that saw the write resolves first; the older snapshot last.
    race.pendingLists[1].resolve();
    await flush();
    expect(useWorkspaceStore.getState().files.map((file) => file.path)).toEqual(['a.txt', 'b.txt']);

    race.pendingLists[0].resolve();
    await flush();
    const state = useWorkspaceStore.getState();
    expect(state.files.map((file) => file.path)).toEqual(['a.txt', 'b.txt']);
    expect(state.isLoading).toBe(false);
    await Promise.all([first, second]);
  });

  it('clears the open file when a manual refresh no longer lists it', async () => {
    await driver.write('s1', 'gone.txt', encoder.encode('bye'));
    await activatePanel();
    await useWorkspaceStore.getState().openFile('gone.txt');
    expect(useWorkspaceStore.getState().selectedContent).toBe('bye');

    await driver.remove('s1', 'gone.txt');
    await useWorkspaceStore.getState().refresh();
    await flush();

    const state = useWorkspaceStore.getState();
    expect(state.selectedPath).toBeNull();
    expect(state.selectedContent).toBeNull();
    expect(state.selectedIsBinary).toBe(false);
  });

  it('cannot leak file bytes when the chat changes during an openFile read', async () => {
    const race = useRaceDriver();
    await race.write('s1', 'secret.txt', encoder.encode('private bytes'));
    await activatePanel();
    race.deferReads = true;

    const opening = useWorkspaceStore.getState().openFile('secret.txt');
    await flush();
    expect(race.pendingReads).toHaveLength(1);

    useWorkspaceStore.getState().setActiveSession('s2');
    await flush();
    race.pendingReads[0].resolve();
    await flush();

    const state = useWorkspaceStore.getState();
    expect(state.activeSessionId).toBe('s2');
    expect(state.selectedPath).toBeNull();
    expect(state.selectedContent).toBeNull();
    expect(state.isFileLoading).toBe(false);
    await opening;
  });

  it('reloads the open file after a refresh without letting the older read win', async () => {
    const race = useRaceDriver();
    await race.write('s1', 'main.js', encoder.encode('const a = 1;'));
    await activatePanel();
    race.deferReads = true;

    const opening = useWorkspaceStore.getState().openFile('main.js');
    await flush();
    expect(race.pendingReads).toHaveLength(1);

    // The agent edits the file while the original read is still outstanding.
    await race.write('s1', 'main.js', encoder.encode('const a = 2;'));
    const refresh = useWorkspaceStore.getState().refresh();
    await flush();
    expect(race.pendingReads).toHaveLength(2);

    // Refresh's re-read lands first; the old openFile read lands last and must
    // not overwrite the fresh content.
    race.pendingReads[1].resolve();
    await flush();
    expect(useWorkspaceStore.getState().selectedContent).toBe('const a = 2;');

    race.pendingReads[0].resolve();
    await flush();
    const state = useWorkspaceStore.getState();
    expect(state.selectedPath).toBe('main.js');
    expect(state.selectedContent).toBe('const a = 2;');
    expect(state.isFileLoading).toBe(false);
    await Promise.all([opening, refresh]);
  });

  it('retargets an open panel to the new chat and drops the previous selection', async () => {
    await driver.write('s1', 'one.txt', encoder.encode('one'));
    await driver.write('s2', 'two.txt', encoder.encode('two'));
    await activatePanel('s1');
    await useWorkspaceStore.getState().openFile('one.txt');
    expect(useWorkspaceStore.getState().selectedContent).toBe('one');

    useWorkspaceStore.getState().setActiveSession('s2');
    await flush();

    const state = useWorkspaceStore.getState();
    expect(state.activeSessionId).toBe('s2');
    expect(state.files.map((file) => file.path)).toEqual(['two.txt']);
    expect(state.selectedPath).toBeNull();
    expect(state.selectedContent).toBeNull();
    expect(state.isLoading).toBe(false);
  });

  it('opens the preview modal for preview_file only on HTML files or localhost URLs', () => {
    useWorkspaceStore.getState().setActiveSession('s1');

    useWorkspaceStore.getState().handleToolActivity('s1', 'preview_file', 'completed', { target: 'notes.md' });
    expect(useWorkspaceStore.getState().preview).toBeNull();

    useWorkspaceStore.getState().handleToolActivity('s1', 'preview_file', 'completed', { target: 'dist/index.html' });
    expect(useWorkspaceStore.getState().preview?.entry).toBe('dist/index.html');

    useWorkspaceStore.getState().handleToolActivity('s1', 'preview_file', 'completed', { target: 'http://localhost:5173' });
    expect(useWorkspaceStore.getState().preview?.entry).toBe('http://localhost:5173');
  });

  it('increments filesVersion on every completed refresh so HTML previews rebuild after edits', async () => {
    await driver.write('s1', 'index.html', encoder.encode('<h1>v1</h1>'));
    await activatePanel('s1');
    const v1 = useWorkspaceStore.getState().filesVersion;

    await driver.write('s1', 'index.html', encoder.encode('<h1>v2</h1>'));
    await useWorkspaceStore.getState().refresh();
    expect(useWorkspaceStore.getState().filesVersion).toBe(v1 + 1);

    useWorkspaceStore.getState().setActiveSession('s2');
    expect(useWorkspaceStore.getState().filesVersion).toBe(0);
  });

  it('invalidates an in-flight openFile read when closeFile is called', async () => {
    const race = useRaceDriver();
    await race.write('s1', 'secret.txt', encoder.encode('late bytes'));
    await activatePanel('s1');
    race.deferReads = true;

    const opening = useWorkspaceStore.getState().openFile('secret.txt');
    await flush();
    useWorkspaceStore.getState().closeFile();

    race.pendingReads[0].resolve();
    await flush();
    await opening;

    const state = useWorkspaceStore.getState();
    expect(state.selectedPath).toBeNull();
    expect(state.selectedContent).toBeNull();
    expect(state.isFileLoading).toBe(false);
  });

  it('invalidates an in-flight openFile read when refresh drops a deleted file', async () => {
    const race = useRaceDriver();
    await race.write('s1', 'gone.txt', encoder.encode('ghost'));
    await activatePanel('s1');
    race.deferReads = true;

    const opening = useWorkspaceStore.getState().openFile('gone.txt');
    await flush();
    await race.remove('s1', 'gone.txt');
    await useWorkspaceStore.getState().refresh();

    race.pendingReads[0].resolve();
    await flush();
    await opening;

    const state = useWorkspaceStore.getState();
    expect(state.selectedPath).toBeNull();
    expect(state.selectedContent).toBeNull();
    expect(state.isFileLoading).toBe(false);
  });

  it('normalizes openFile paths so refresh keeps the selected file', async () => {
    await driver.write('s1', 'src/app.ts', encoder.encode('export const x = 1;'));
    await activatePanel('s1');
    await useWorkspaceStore.getState().openFile('./src\\app.ts');
    await useWorkspaceStore.getState().refresh();
    await flush();

    expect(useWorkspaceStore.getState().selectedPath).toBe('src/app.ts');
    expect(useWorkspaceStore.getState().selectedContent).toBe('export const x = 1;');
  });

  it('ignores a superseded openPreview refresh', async () => {
    const race = useRaceDriver();
    await race.write('s1', 'a.html', encoder.encode('<h1>A</h1>'));
    await race.write('s1', 'b.html', encoder.encode('<h1>B</h1>'));
    useOverviewTabsStore.setState({ bySession: {} });
    useWorkspaceStore.getState().setActiveSession('s1');
    race.deferLists = true;

    useWorkspaceStore.getState().openPreview('a.html');
    await flush();
    useWorkspaceStore.getState().openPreview('b.html');
    await flush();

    race.pendingLists[1].resolve();
    await flush();
    race.pendingLists[0].resolve();
    await flush();

    expect(useOverviewTabsStore.getState().getSessionState('s1').activeTabId).toBe('file:b.html');
  });

  it('clears overview tabs when a session is deleted', () => {
    useOverviewTabsStore.getState().openReviewTab('s1');
    useWorkspaceStore.getState().handleSessionDeleted('s1');
    expect('s1' in useOverviewTabsStore.getState().bySession).toBe(false);
  });
});
