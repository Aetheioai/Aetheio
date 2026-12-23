/**
 * Last-mile persistence of the files an Agent turn creates.
 *
 * A tool's own attachment envelope is covered beside that tool. This file owns
 * what happens when the assistant message is actually saved: `trimPersistedToolCalls` must keep the
 * workspace-backed AgentFile intact through a JSON round-trip (that is what
 * Supabase/ localStorage store), cap oversized tool output, strip dead blob:
 * URLs from legacy user attachments, and never mutate the live message.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  readWorkspaceFileBytes,
  setWorkspaceDriverForTests,
  writeWorkspaceFileBytes,
} from '../services/workspace/workspaceService';
import { MemoryWorkspaceDriver } from '../test/memoryWorkspaceDriver';
import { Sender, type AgentFile, type ChatMessage } from '../types';
import { trimPersistedToolCalls } from './useChatExecution';

const SESSION = 'persistence-chat';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PATH = 'persist/quarterly résumé.docx';

/** The envelope a workspace-backed attachment is persisted with. */
async function createWorkspaceAttachment(): Promise<AgentFile> {
  const bytes = new TextEncoder().encode('quarterly résumé — café');
  const written = await writeWorkspaceFileBytes(SESSION, PATH, bytes);
  expect(written.size).toBe(bytes.byteLength);
  return {
    name: 'quarterly résumé.docx',
    type: DOCX_MIME,
    dataUrl: '',
    size: written.size,
    workspace: { sessionId: SESSION, path: written.path },
  };
}

/** A message shaped like the one the chat loop persists after a file turn. */
function assistantMessage(attachment: AgentFile): ChatMessage {
  return {
    id: 'msg-1',
    sender: Sender.AI,
    text: 'I created the report.',
    timestamp: 1_760_000_000_000,
    agentFiles: [attachment],
    toolCalls: [
      {
        id: 'call-large',
        name: 'run_python',
        status: 'completed',
        step: 1,
        args: { code: 'build the docx' },
        output: 'L'.repeat(40_000),
      },
      {
        id: 'call-boundary',
        name: 'read_skill',
        status: 'completed',
        step: 2,
        args: { skill: 'math_diagrams' },
        output: 'B'.repeat(32_768),
      },
      {
        id: 'call-short',
        name: 'list_files',
        status: 'completed',
        step: 3,
        output: 'persist/quarterly résumé.docx',
      },
    ],
  };
}

describe('persisting a workspace-backed Agent attachment', () => {
  let driver: MemoryWorkspaceDriver;

  beforeEach(() => {
    driver = new MemoryWorkspaceDriver();
    setWorkspaceDriverForTests(driver);
  });

  afterEach(() => {
    setWorkspaceDriverForTests(null);
  });

  it('keeps the created AgentFile byte-for-byte through trim and JSON round-trip', async () => {
    const attachment = await createWorkspaceAttachment();
    const stored = await readWorkspaceFileBytes(SESSION, attachment.workspace!.path);
    expect(stored).toBeTruthy();
    expect(attachment.size).toBe(stored!.byteLength);
    expect(stored!.byteLength).toBeGreaterThan(0);
    expect(driver.visiblePaths(SESSION)).toEqual([PATH]);

    const message = assistantMessage(attachment);
    const snapshot = structuredClone(message);

    const trimmed = trimPersistedToolCalls(message);
    expect(trimmed).not.toBe(message);
    expect(trimmed.agentFiles).toEqual([attachment]);

    // Persistence stores JSON text; the attachment must be exactly what comes
    // back, with no dropped or coerced fields (size stays a number, path a
    // string, dataUrl empty rather than a byte payload).
    const persisted = JSON.parse(JSON.stringify(trimmed)) as ChatMessage;
    const restored = persisted.agentFiles![0];
    expect(JSON.stringify(restored)).toBe(JSON.stringify(attachment));
    expect(restored).toEqual(attachment);
    expect(restored.name).toBe('quarterly résumé.docx');
    expect(restored.type).toBe(DOCX_MIME);
    expect(restored.size).toBe(stored!.byteLength);
    expect(restored.dataUrl).toBe('');
    expect(restored.workspace).toEqual({ sessionId: SESSION, path: PATH });
    expect(Object.keys(restored).sort()).toEqual(['dataUrl', 'name', 'size', 'type', 'workspace']);
    for (const value of Object.values(restored)) {
      expect(['string', 'number', 'object']).toContain(typeof value);
    }

    // The path still resolves after the JSON round-trip; the card downloads
    // from storage rather than carrying an inlined payload.
    const after = await readWorkspaceFileBytes(restored.workspace!.sessionId, restored.workspace!.path);
    expect(after).toEqual(stored);

    // The live message is untouched: trimming only returns a new object.
    expect(message).toEqual(snapshot);
    expect(message.agentFiles![0]).toBe(attachment);
    expect(message.toolCalls![0].output!.length).toBe(40_000);

    // Oversized tool output is capped at 32k; boundary and short output stay.
    expect(trimmed.toolCalls).toHaveLength(3);
    expect(trimmed.toolCalls![0].output).toHaveLength(32_768);
    expect(trimmed.toolCalls![0].output).toBe(snapshot.toolCalls![0].output!.slice(0, 32_768));
    expect(trimmed.toolCalls![1].output).toHaveLength(32_768);
    expect(trimmed.toolCalls![1].output).toBe(message.toolCalls![1].output);
    expect(trimmed.toolCalls![2].output).toBe('persist/quarterly résumé.docx');
    expect(trimmed.toolCalls![0]).toMatchObject({
      id: 'call-large',
      name: 'run_python',
      status: 'completed',
      step: 1,
      args: { code: 'build the docx' },
    });
  }, 30_000);

  it('strips dead blob URLs from legacy file/additionalFiles but keeps agentFiles', () => {
    // Legacy user attachments carried blob: object URLs. Those die on reload,
    // so persistence strips them while retaining base64 (the rebuild source).
    const blobFile = {
      name: 'legacy-photo.png',
      type: 'image/png',
      url: 'blob:https://app.local/dead-1',
      base64: 'iVBORw0KGgo=',
      width: 10,
      height: 20,
    };
    const blobAdditional = {
      name: 'notes.txt',
      type: 'text/plain',
      url: 'blob:https://app.local/dead-2',
      textContent: 'attached notes',
    };
    const liveAdditional = {
      name: 'live.png',
      type: 'image/png',
      url: 'data:image/png;base64,BBBB',
    };
    const agentFiles: AgentFile[] = [
      {
        name: 'chart.png',
        type: 'image/png',
        dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
        size: 8,
      },
      {
        name: 'report.docx',
        type: DOCX_MIME,
        dataUrl: '',
        size: 1_024,
        workspace: { sessionId: SESSION, path: 'persist/report.docx' },
      },
    ];
    const message: ChatMessage = {
      id: 'msg-legacy',
      sender: Sender.USER,
      text: 'Here are the attachments.',
      timestamp: 1,
      file: blobFile,
      additionalFiles: [blobAdditional, liveAdditional],
      agentFiles,
    };
    const snapshot = structuredClone(message);

    const trimmed = trimPersistedToolCalls(message);

    expect(trimmed.file).not.toBe(blobFile);
    expect('url' in trimmed.file!).toBe(false);
    expect(trimmed.file).toEqual({
      name: 'legacy-photo.png',
      type: 'image/png',
      base64: 'iVBORw0KGgo=',
      width: 10,
      height: 20,
    });
    expect(trimmed.additionalFiles).toHaveLength(2);
    expect('url' in trimmed.additionalFiles![0]).toBe(false);
    expect(trimmed.additionalFiles![0]).toMatchObject({
      name: 'notes.txt',
      type: 'text/plain',
      textContent: 'attached notes',
    });
    // Self-contained data: URLs are not dead and must survive.
    expect(trimmed.additionalFiles![1]).toEqual(liveAdditional);
    expect(trimmed.agentFiles).toEqual(agentFiles);

    const persisted = JSON.parse(JSON.stringify(trimmed)) as ChatMessage;
    expect(persisted.file).toEqual(trimmed.file);
    expect(persisted.additionalFiles).toEqual(trimmed.additionalFiles);
    expect(persisted.agentFiles).toEqual(agentFiles);
    expect(JSON.stringify(trimmed)).not.toContain('blob:');

    // Stripping returns a copy; the message still being displayed keeps its
    // live blob URLs until the turn is replaced.
    expect(message).toEqual(snapshot);
    expect(message.file!.url).toBe('blob:https://app.local/dead-1');
    expect(message.additionalFiles![0].url).toBe('blob:https://app.local/dead-2');
    expect(message.additionalFiles![1].url).toBe('data:image/png;base64,BBBB');
  });
});
