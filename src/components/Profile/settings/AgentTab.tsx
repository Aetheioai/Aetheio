import React, { useCallback, useEffect, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { Loader2, Pencil, Plus, Power, RefreshCw, Trash2 } from 'lucide-react';
import { cn } from '../../../lib/utils';
import { isTauriRuntime } from '../../../services/native/bridge';
import { useToast } from '../../ui/Toast';
import {
  ConfirmDialog,
  SettingsField,
  SettingsNote,
  SettingsPanel,
  SettingsSection,
  SettingsViewTitle,
  StatusPill,
  stAction,
  stActionDanger,
  stBtn,
  stBtnPrimary,
  stField,
  useConfirmation,
} from './SettingsShared';

interface DoctorCheck {
  name: string;
  passed: boolean;
  message: string;
  durationMs: number;
}

interface DoctorReport {
  ok: boolean;
  checks: DoctorCheck[];
}

type McpTransportType = 'stdio' | 'http';

interface McpStdioTransport {
  type: 'stdio';
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string | null;
}

interface McpHttpTransport {
  type: 'http';
  url: string;
  headers: Record<string, string>;
}

type McpTransportConfig = McpStdioTransport | McpHttpTransport;

interface McpServerConfig {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransportConfig;
}

const REDACTED_SENTINEL = '[REDACTED]';

interface McpServerSummary {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransportConfig;
  status: 'connected' | 'disconnected' | 'error';
  toolCount: number;
  error?: string | null;
}

interface MemoryNote {
  id: string;
  projectId: string;
  title: string;
  content: string;
  updatedAt?: number | string | null;
}

interface NoteFormState {
  editingId: string | null;
  projectId: string;
  title: string;
  content: string;
}

// Matches the "global" bucket the agent runner reads when no workspace is
// attached, so notes authored here actually reach the system prompt.
const DEFAULT_MEMORY_PROJECT_ID = 'global';

const EMPTY_NOTE_FORM: NoteFormState = {
  editingId: null,
  projectId: DEFAULT_MEMORY_PROJECT_ID,
  title: '',
  content: '',
};

interface ServerFormState {
  editingId: string | null;
  name: string;
  enabled: boolean;
  transportType: McpTransportType;
  command: string;
  args: string;
  cwd: string;
  envLines: string;
  url: string;
  headerLines: string;
  existingEnvKeys: string[];
  existingHeaderKeys: string[];
}

const EMPTY_FORM: ServerFormState = {
  editingId: null,
  name: '',
  enabled: true,
  transportType: 'stdio',
  command: '',
  args: '',
  cwd: '',
  envLines: '',
  url: '',
  headerLines: '',
  existingEnvKeys: [],
  existingHeaderKeys: [],
};

const DOCTOR_CHECK_LABELS: Record<string, string> = {
  crlf_lf_cr_stdout_roundtrip: 'Command line-ending handling',
  utf16_bom_decode: 'UTF-16 text file reading',
  utf8_bom_strip_on_read: 'UTF-8 BOM handling',
  run_command_timeout_partial_output: 'Timeout output capture',
  stderr_stdout_separation: 'Error output separation',
  manage_process_output_repeat_polling: 'Background process polling',
  external_path_containment: 'Workspace path boundary',
};

function formatCheckLabel(name: string): string {
  const mapped = DOCTOR_CHECK_LABELS[name];
  if (mapped) return mapped;
  const spaced = name.replace(/[_-]+/g, ' ').trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : 'Check';
}

function parseKeyValueLines(raw: string): { map: Record<string, string>; error?: string } {
  const map: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) {
      return { map: {}, error: `Line ${i + 1} must use KEY=value format.` };
    }
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1);
    if (!key) {
      return { map: {}, error: `Line ${i + 1} is missing a key name.` };
    }
    map[key] = value;
  }
  return { map };
}

function parseArgsInput(raw: string): string[] {
  const args: string[] = [];
  const regex = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    args.push(match[1] ?? match[2] ?? match[3]);
  }
  return args;
}

function formatArgsInput(args?: string[]): string {
  if (!args || args.length === 0) return '';
  return args
    .map((arg) => (/\s/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg))
    .join(' ');
}

function generateServerId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const suffix = Math.random().toString(36).slice(2, 7);
  return slug ? `${slug}-${suffix}` : `server-${suffix}`;
}

function getServerStatus(server: McpServerSummary): 'connected' | 'error' | 'disconnected' {
  if (server.status === 'connected' || server.status === 'error') return server.status;
  return 'disconnected';
}

function mergeWithPreservedSecrets(
  existingKeys: string[],
  updates: Record<string, string>
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const key of existingKeys) {
    merged[key] = REDACTED_SENTINEL;
  }
  for (const [key, value] of Object.entries(updates)) {
    merged[key] = value;
  }
  return merged;
}

function getErrorMessage(err: unknown, fallback: string): string {
  if (typeof err === 'string' && err.trim()) return err.trim();
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return fallback;
}

export const AgentTab: React.FC = () => {
  const isDesktop = isTauriRuntime();
  const { showToast } = useToast();
  const { confirmation, ask, close } = useConfirmation();

  const [doctorReport, setDoctorReport] = useState<DoctorReport | null>(null);
  const [isRunningDoctor, setIsRunningDoctor] = useState(false);
  const [doctorError, setDoctorError] = useState<string | null>(null);

  const [servers, setServers] = useState<McpServerSummary[]>([]);
  const [isLoadingServers, setIsLoadingServers] = useState(false);
  const [serversError, setServersError] = useState<string | null>(null);
  const [isReconnectingAll, setIsReconnectingAll] = useState(false);
  const [busyServerIds, setBusyServerIds] = useState<Record<string, boolean>>({});

  const [form, setForm] = useState<ServerFormState | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [isSavingServer, setIsSavingServer] = useState(false);

  const [notes, setNotes] = useState<MemoryNote[]>([]);
  const [isLoadingNotes, setIsLoadingNotes] = useState(false);
  const [notesError, setNotesError] = useState<string | null>(null);
  const [noteForm, setNoteForm] = useState<NoteFormState | null>(null);
  const [noteFormError, setNoteFormError] = useState<string | null>(null);
  const [isSavingNote, setIsSavingNote] = useState(false);
  const [busyNoteIds, setBusyNoteIds] = useState<Record<string, boolean>>({});

  const loadServers = useCallback(async () => {
    if (!isDesktop) return;
    setIsLoadingServers(true);
    setServersError(null);
    try {
      const list = await invoke<McpServerSummary[]>('mcp_list_servers');
      setServers(Array.isArray(list) ? list : []);
    } catch (err) {
      setServersError(getErrorMessage(err, 'Could not load MCP servers.'));
    } finally {
      setIsLoadingServers(false);
    }
  }, [isDesktop]);

  const loadNotes = useCallback(async () => {
    if (!isDesktop) return;
    setIsLoadingNotes(true);
    setNotesError(null);
    try {
      const list = await invoke<MemoryNote[]>('memory_list_notes', { projectId: null });
      setNotes(Array.isArray(list) ? list : []);
    } catch (err) {
      setNotesError(getErrorMessage(err, 'Could not load notes.'));
    } finally {
      setIsLoadingNotes(false);
    }
  }, [isDesktop]);

  useEffect(() => {
    void loadServers();
    void loadNotes();
  }, [loadServers, loadNotes]);

  const handleRunDoctor = async () => {
    if (!isDesktop || isRunningDoctor) return;
    setIsRunningDoctor(true);
    setDoctorError(null);
    try {
      const report = await invoke<DoctorReport>('agent_doctor');
      setDoctorReport(report);
    } catch (err) {
      setDoctorError(getErrorMessage(err, 'Self-check could not finish.'));
    } finally {
      setIsRunningDoctor(false);
    }
  };

  const openAddForm = () => {
    setForm({ ...EMPTY_FORM });
    setFormError(null);
  };

  const openEditForm = (server: McpServerSummary) => {
    if (server.transport.type === 'stdio') {
      setForm({
        editingId: server.id,
        name: server.name,
        enabled: server.enabled,
        transportType: 'stdio',
        command: server.transport.command,
        args: formatArgsInput(server.transport.args),
        cwd: server.transport.cwd ?? '',
        envLines: '',
        url: '',
        headerLines: '',
        existingEnvKeys: Object.keys(server.transport.env ?? {}),
        existingHeaderKeys: [],
      });
    } else {
      setForm({
        editingId: server.id,
        name: server.name,
        enabled: server.enabled,
        transportType: 'http',
        command: '',
        args: '',
        cwd: '',
        envLines: '',
        url: server.transport.url,
        headerLines: '',
        existingEnvKeys: [],
        existingHeaderKeys: Object.keys(server.transport.headers ?? {}),
      });
    }
    setFormError(null);
  };

  const closeForm = () => {
    setForm(null);
    setFormError(null);
  };

  const handleSaveServer = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!form || !isDesktop || isSavingServer) return;

    const name = form.name.trim();
    if (!name) {
      setFormError('Enter a server name.');
      return;
    }

    let transport: McpTransportConfig;
    if (form.transportType === 'stdio') {
      const command = form.command.trim();
      if (!command) {
        setFormError('Enter a command to launch this server.');
        return;
      }
      const parsedEnv = parseKeyValueLines(form.envLines);
      if (parsedEnv.error) {
        setFormError(`Environment variables: ${parsedEnv.error}`);
        return;
      }
      transport = {
        type: 'stdio',
        command,
        args: parseArgsInput(form.args),
        env: form.editingId
          ? mergeWithPreservedSecrets(form.existingEnvKeys, parsedEnv.map)
          : parsedEnv.map,
        cwd: form.cwd.trim() || null,
      };
    } else {
      const url = form.url.trim();
      if (!url) {
        setFormError('Enter a server URL.');
        return;
      }
      if (!/^https?:\/\//i.test(url)) {
        setFormError('Server URL must start with http:// or https://.');
        return;
      }
      const parsedHeaders = parseKeyValueLines(form.headerLines);
      if (parsedHeaders.error) {
        setFormError(`Headers: ${parsedHeaders.error}`);
        return;
      }
      transport = {
        type: 'http',
        url,
        headers: form.editingId
          ? mergeWithPreservedSecrets(form.existingHeaderKeys, parsedHeaders.map)
          : parsedHeaders.map,
      };
    }

    const config: McpServerConfig = {
      id: form.editingId ?? generateServerId(name),
      name,
      enabled: form.enabled,
      transport,
    };

    setIsSavingServer(true);
    setFormError(null);
    try {
      const saved = await invoke<McpServerSummary>('mcp_save_server', { config });
      setServers((prev) => {
        const idx = prev.findIndex((item) => item.id === saved.id);
        if (idx === -1) return [...prev, saved];
        const next = [...prev];
        next[idx] = saved;
        return next;
      });
      closeForm();
      showToast(form.editingId ? 'Server updated.' : 'Server added.', 'success');
    } catch (err) {
      setFormError(getErrorMessage(err, 'Could not save server.'));
    } finally {
      setIsSavingServer(false);
    }
  };

  const handleToggleConnection = async (server: McpServerSummary) => {
    if (!isDesktop || busyServerIds[server.id]) return;
    const isConnected = getServerStatus(server) === 'connected';
    setBusyServerIds((prev) => ({ ...prev, [server.id]: true }));
    const command = isConnected ? 'mcp_disconnect_server' : 'mcp_connect_server';
    try {
      const updated = await invoke<McpServerSummary>(command, { serverId: server.id });
      setServers((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
    } catch (err) {
      showToast(
        getErrorMessage(err, isConnected ? 'Could not disconnect server.' : 'Could not connect server.'),
        'error'
      );
      void loadServers();
    } finally {
      setBusyServerIds((prev) => ({ ...prev, [server.id]: false }));
    }
  };

  const handleReconnectAll = async () => {
    if (!isDesktop || isReconnectingAll) return;
    setIsReconnectingAll(true);
    setServersError(null);
    try {
      const updated = await invoke<McpServerSummary[]>('mcp_reconnect_all');
      const next = Array.isArray(updated) ? updated : [];
      setServers(next);
      const failedCount = next.filter((s) => s.enabled && (s.status === 'error' || Boolean(s.error))).length;
      if (failedCount > 0) {
        showToast(`Reconnected with ${failedCount} ${failedCount === 1 ? 'error' : 'errors'}.`, 'error');
      } else {
        showToast('Reconnected MCP servers.', 'success');
      }
    } catch (err) {
      showToast(getErrorMessage(err, 'Could not reconnect servers.'), 'error');
      void loadServers();
    } finally {
      setIsReconnectingAll(false);
    }
  };

  const openAddNoteForm = () => {
    setNoteForm({ ...EMPTY_NOTE_FORM });
    setNoteFormError(null);
  };

  const openEditNoteForm = (note: MemoryNote) => {
    setNoteForm({
      editingId: note.id,
      projectId: note.projectId || DEFAULT_MEMORY_PROJECT_ID,
      title: note.title,
      content: note.content,
    });
    setNoteFormError(null);
  };

  const closeNoteForm = () => {
    setNoteForm(null);
    setNoteFormError(null);
  };

  const handleSaveNote = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!noteForm || !isDesktop || isSavingNote) return;
    const title = noteForm.title.trim();
    const content = noteForm.content.trim();
    if (!title) {
      setNoteFormError('Enter a title for this note.');
      return;
    }
    if (!content) {
      setNoteFormError('Enter note content.');
      return;
    }
    setIsSavingNote(true);
    setNoteFormError(null);
    try {
      await invoke<MemoryNote>('memory_save_note', {
        projectId: noteForm.projectId || DEFAULT_MEMORY_PROJECT_ID,
        id: noteForm.editingId,
        title,
        content,
      });
      closeNoteForm();
      await loadNotes();
      showToast(noteForm.editingId ? 'Note updated.' : 'Note saved.', 'success');
    } catch (err) {
      setNoteFormError(getErrorMessage(err, 'Could not save note.'));
    } finally {
      setIsSavingNote(false);
    }
  };

  const handleDeleteNote = (note: MemoryNote) => {
    ask({
      title: `Delete "${note.title}"?`,
      message: 'This removes the saved note from this device.',
      type: 'danger',
      confirmText: 'Delete note',
      onConfirm: async () => {
        setBusyNoteIds((prev) => ({ ...prev, [note.id]: true }));
        try {
          await invoke('memory_delete_note', { id: note.id });
          setNotes((prev) => prev.filter((item) => item.id !== note.id));
          if (noteForm?.editingId === note.id) closeNoteForm();
          showToast('Note deleted.', 'success');
        } catch (err) {
          showToast(getErrorMessage(err, 'Could not delete note.'), 'error');
        } finally {
          setBusyNoteIds((prev) => ({ ...prev, [note.id]: false }));
        }
      },
    });
  };

  const handleDeleteServer = (server: McpServerSummary) => {
    ask({
      title: `Remove "${server.name}"?`,
      message: 'This disconnects the server and removes its saved configuration from this device.',
      type: 'danger',
      confirmText: 'Remove server',
      onConfirm: async () => {
        setBusyServerIds((prev) => ({ ...prev, [server.id]: true }));
        try {
          await invoke('mcp_delete_server', { serverId: server.id });
          setServers((prev) => prev.filter((item) => item.id !== server.id));
          if (form?.editingId === server.id) closeForm();
          showToast('Server removed.', 'success');
        } catch (err) {
          showToast(getErrorMessage(err, 'Could not remove server.'), 'error');
        } finally {
          setBusyServerIds((prev) => ({ ...prev, [server.id]: false }));
        }
      },
    });
  };

  const passedCount = doctorReport?.checks.filter((check) => check.passed).length ?? 0;
  const totalCount = doctorReport?.checks.length ?? 0;
  const totalDurationMs = doctorReport?.checks.reduce((sum, check) => sum + check.durationMs, 0) ?? 0;

  return (
    <div>
      <SettingsViewTitle
        title="Agent"
        detail="Run a quick self-check on local tools and manage connected MCP servers."
      />

      <div className="mt-7">
        <SettingsSection
          title="Self-check"
          description="Verify file reading, command output handling, and workspace boundaries."
          meta={
            isDesktop ? (
              <button
                type="button"
                onClick={() => void handleRunDoctor()}
                disabled={isRunningDoctor}
                className={stBtnPrimary}
              >
                {isRunningDoctor ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <RefreshCw size={13} />
                )}
                {isRunningDoctor ? 'Checking…' : 'Run self-check'}
              </button>
            ) : (
              <StatusPill>Desktop only</StatusPill>
            )
          }
        >
          {!isDesktop ? (
            <SettingsPanel>
              <p className="text-[13px] leading-[1.55] text-[var(--st-muted)]">
                Available in desktop app.
              </p>
            </SettingsPanel>
          ) : (
            <>
              {doctorError && (
                <SettingsPanel className="mb-3 border-[var(--st-neg)]/35">
                  <p className="text-[13px] leading-[1.55] text-[var(--st-neg-ink)]">{doctorError}</p>
                </SettingsPanel>
              )}

              <SettingsPanel flush>
                {!doctorReport ? (
                  <div className="px-5 py-4">
                    <p className="text-[13px] leading-[1.55] text-[var(--st-muted)]">
                      {isRunningDoctor
                        ? 'Running checks in a temporary workspace…'
                        : 'No results yet. Run a self-check whenever tools behave unexpectedly.'}
                    </p>
                  </div>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 px-5 py-3">
                      <div className="flex items-center gap-2">
                        <span
                          className={cn(
                            'h-2 w-2 rounded-full',
                            doctorReport.ok ? 'bg-[var(--st-pos)]' : 'bg-[var(--st-neg)]'
                          )}
                          aria-hidden="true"
                        />
                        <span className="st-num text-[13.5px] font-medium text-[var(--st-ink)]">
                          {passedCount}/{totalCount} passed
                        </span>
                      </div>
                      <span className="st-num text-[12px] text-[var(--st-muted)]">
                        {totalDurationMs} ms total
                      </span>
                    </div>

                    {doctorReport.checks.map((check) => (
                      <div
                        key={check.name}
                        className="border-t border-[var(--st-rule)] px-5 py-3"
                      >
                        <div className="flex items-center justify-between gap-3">
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span
                              className={cn(
                                'h-1.5 w-1.5 shrink-0 rounded-full',
                                check.passed ? 'bg-[var(--st-pos)]' : 'bg-[var(--st-neg)]'
                              )}
                              aria-hidden="true"
                            />
                            <span className="truncate text-[13.5px] text-[var(--st-ink)]">
                              {formatCheckLabel(check.name)}
                            </span>
                          </div>
                          <span className="st-num shrink-0 text-[12px] text-[var(--st-muted)]">
                            {check.durationMs} ms
                          </span>
                        </div>
                        {!check.passed && check.message && (
                          <p className="mt-1.5 pl-4 text-[12.5px] leading-[1.5] text-[var(--st-neg-ink)]">
                            {check.message}
                          </p>
                        )}
                      </div>
                    ))}
                  </>
                )}
              </SettingsPanel>
            </>
          )}
        </SettingsSection>

        <SettingsSection
          title="MCP servers"
          description="Connect external tools using local stdio processes or HTTP endpoints."
          meta={
            isDesktop && !form ? (
              <div className="flex items-center gap-2">
                {servers.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleReconnectAll()}
                    disabled={isReconnectingAll}
                    className={stBtn}
                  >
                    <RefreshCw size={13} className={cn(isReconnectingAll && 'animate-spin')} />
                    {isReconnectingAll ? 'Reconnecting…' : 'Reconnect all'}
                  </button>
                )}
                <button type="button" onClick={openAddForm} className={stBtn}>
                  <Plus size={13} />
                  Add server
                </button>
              </div>
            ) : !isDesktop ? (
              <StatusPill>Desktop only</StatusPill>
            ) : null
          }
        >
          {!isDesktop ? (
            <SettingsPanel>
              <p className="text-[13px] leading-[1.55] text-[var(--st-muted)]">
                Available in desktop app.
              </p>
            </SettingsPanel>
          ) : (
            <div className="space-y-4">
              {form && (
                <SettingsPanel>
                  <form onSubmit={(e) => void handleSaveServer(e)} className="space-y-4">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-[14px] font-medium text-[var(--st-ink)]">
                        {form.editingId ? 'Edit server' : 'Add server'}
                      </h3>
                      <div
                        role="radiogroup"
                        aria-label="Transport"
                        className="inline-flex rounded-lg border border-[var(--st-rule)] bg-[var(--st-sunken)] p-0.5"
                      >
                        {(['stdio', 'http'] as const).map((mode) => {
                          const active = form.transportType === mode;
                          return (
                            <button
                              key={mode}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              onClick={() => {
                                setForm((prev) => (prev ? { ...prev, transportType: mode } : prev));
                                setFormError(null);
                              }}
                              className={cn(
                                'rounded-md px-2.5 py-1 text-[12px] font-medium cursor-pointer transition-colors',
                                active
                                  ? 'bg-[var(--st-surface)] text-[var(--st-ink)]'
                                  : 'text-[var(--st-muted)] hover:text-[var(--st-ink)]'
                              )}
                            >
                              {mode === 'stdio' ? 'stdio' : 'HTTP'}
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    <SettingsField label="Name" htmlFor="mcp-server-name">
                      <input
                        id="mcp-server-name"
                        type="text"
                        value={form.name}
                        onChange={(e) => setForm((prev) => (prev ? { ...prev, name: e.target.value } : prev))}
                        placeholder="Filesystem tools"
                        className={cn(stField, 'h-9')}
                        autoFocus
                      />
                    </SettingsField>

                    {form.transportType === 'stdio' ? (
                      <>
                        <div className="grid gap-4 sm:grid-cols-2">
                          <SettingsField label="Command" htmlFor="mcp-server-command">
                            <input
                              id="mcp-server-command"
                              type="text"
                              value={form.command}
                              onChange={(e) =>
                                setForm((prev) => (prev ? { ...prev, command: e.target.value } : prev))
                              }
                              placeholder="npx"
                              className={cn(stField, 'h-9 font-mono text-[12.5px]')}
                              spellCheck={false}
                            />
                          </SettingsField>
                          <SettingsField label="Working directory" htmlFor="mcp-server-cwd">
                            <input
                              id="mcp-server-cwd"
                              type="text"
                              value={form.cwd}
                              onChange={(e) =>
                                setForm((prev) => (prev ? { ...prev, cwd: e.target.value } : prev))
                              }
                              placeholder="Optional"
                              className={cn(stField, 'h-9')}
                              spellCheck={false}
                            />
                          </SettingsField>
                        </div>

                        <SettingsField label="Arguments" htmlFor="mcp-server-args">
                          <input
                            id="mcp-server-args"
                            type="text"
                            value={form.args}
                            onChange={(e) =>
                              setForm((prev) => (prev ? { ...prev, args: e.target.value } : prev))
                            }
                            placeholder="-y @modelcontextprotocol/server-filesystem ."
                            className={cn(stField, 'h-9 font-mono text-[12.5px]')}
                            spellCheck={false}
                          />
                        </SettingsField>

                        <SettingsField
                          label="Environment variables"
                          htmlFor="mcp-server-env"
                          hint={
                            form.editingId && form.existingEnvKeys.length > 0
                              ? `Saved keys: ${form.existingEnvKeys.join(', ')}. Leave blank to keep existing values.`
                              : 'One KEY=value pair per line. Values are never shown in the server list.'
                          }
                        >
                          <textarea
                            id="mcp-server-env"
                            rows={3}
                            value={form.envLines}
                            onChange={(e) =>
                              setForm((prev) => (prev ? { ...prev, envLines: e.target.value } : prev))
                            }
                            placeholder="API_TOKEN=your_value"
                            className={cn(stField, 'resize-y py-2 font-mono text-[12.5px] leading-[1.5]')}
                            spellCheck={false}
                          />
                        </SettingsField>
                      </>
                    ) : (
                      <>
                        <SettingsField label="URL" htmlFor="mcp-server-url">
                          <input
                            id="mcp-server-url"
                            type="url"
                            value={form.url}
                            onChange={(e) =>
                              setForm((prev) => (prev ? { ...prev, url: e.target.value } : prev))
                            }
                            placeholder="https://example.com/mcp"
                            className={cn(stField, 'h-9')}
                            spellCheck={false}
                          />
                        </SettingsField>

                        <SettingsField
                          label="Headers"
                          htmlFor="mcp-server-headers"
                          hint={
                            form.editingId && form.existingHeaderKeys.length > 0
                              ? `Saved headers: ${form.existingHeaderKeys.join(', ')}. Leave blank to keep existing values.`
                              : 'One KEY=value pair per line. Values are never shown in the server list.'
                          }
                        >
                          <textarea
                            id="mcp-server-headers"
                            rows={3}
                            value={form.headerLines}
                            onChange={(e) =>
                              setForm((prev) => (prev ? { ...prev, headerLines: e.target.value } : prev))
                            }
                            placeholder="Authorization=Bearer your_token"
                            className={cn(stField, 'resize-y py-2 font-mono text-[12.5px] leading-[1.5]')}
                            spellCheck={false}
                          />
                        </SettingsField>
                      </>
                    )}

                    {formError && (
                      <p className="text-[12.5px] leading-[1.5] text-[var(--st-neg-ink)]">{formError}</p>
                    )}

                    <div className="flex items-center justify-end gap-2 border-t border-[var(--st-rule)] pt-4">
                      <button
                        type="button"
                        onClick={closeForm}
                        disabled={isSavingServer}
                        className={stBtn}
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={isSavingServer}
                        className={stBtnPrimary}
                      >
                        {isSavingServer && <Loader2 size={13} className="animate-spin" />}
                        {isSavingServer ? 'Saving…' : 'Save server'}
                      </button>
                    </div>
                  </form>
                </SettingsPanel>
              )}

              {serversError && (
                <SettingsPanel className="border-[var(--st-neg)]/35">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[13px] text-[var(--st-neg-ink)]">{serversError}</p>
                    <button type="button" onClick={() => void loadServers()} className={stAction}>
                      Retry
                    </button>
                  </div>
                </SettingsPanel>
              )}

              <SettingsPanel flush>
                {isLoadingServers && servers.length === 0 ? (
                  <div className="flex items-center gap-2 px-5 py-4 text-[13px] text-[var(--st-muted)]">
                    <Loader2 size={14} className="animate-spin" />
                    Loading servers…
                  </div>
                ) : servers.length === 0 ? (
                  <div className="px-5 py-4">
                    <p className="text-[13px] leading-[1.55] text-[var(--st-muted)]">
                      No MCP servers configured yet. Add a local stdio command or an HTTP endpoint to extend the agent.
                    </p>
                  </div>
                ) : (
                  servers.map((server) => {
                    const status = getServerStatus(server);
                    const hasError = status === 'error' || Boolean(server.error);
                    const isBusy = Boolean(busyServerIds[server.id]) || isReconnectingAll;
                    return (
                      <div
                        key={server.id}
                        className="border-t border-[var(--st-rule)] px-5 py-3.5 first:border-t-0"
                      >
                        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span
                                className={cn(
                                  'h-2 w-2 shrink-0 rounded-full',
                                  hasError && 'bg-[var(--st-neg)]',
                                  !hasError && status === 'connected' && 'bg-[var(--st-pos)]',
                                  !hasError && status === 'disconnected' && 'bg-[var(--st-line)]'
                                )}
                                aria-hidden="true"
                              />
                              <span className="truncate text-[14px] font-medium text-[var(--st-ink)]">
                                {server.name}
                              </span>
                              <StatusPill>
                                {server.transport.type === 'stdio' ? 'stdio' : 'HTTP'}
                              </StatusPill>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-3 pl-4 text-[12px] text-[var(--st-muted)]">
                              <span>
                                {hasError
                                  ? 'Error'
                                  : status === 'connected'
                                    ? 'Connected'
                                    : 'Disconnected'}
                              </span>
                              {status === 'connected' && (
                                <span className="st-num">
                                  {server.toolCount} {server.toolCount === 1 ? 'tool' : 'tools'}
                                </span>
                              )}
                            </div>
                            {server.error && (
                              <p className="mt-1.5 pl-4 text-[12px] leading-[1.5] text-[var(--st-neg-ink)]">
                                {server.error}
                              </p>
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-1 pl-4 sm:pl-0">
                            <button
                              type="button"
                              onClick={() => void handleToggleConnection(server)}
                              disabled={isBusy}
                              className={stAction}
                            >
                              {isBusy ? (
                                <Loader2 size={13} className="animate-spin" />
                              ) : (
                                <Power size={13} />
                              )}
                              {status === 'connected' ? 'Disconnect' : 'Connect'}
                            </button>
                            <button
                              type="button"
                              onClick={() => openEditForm(server)}
                              disabled={isBusy}
                              className={stAction}
                              aria-label={`Edit ${server.name}`}
                            >
                              <Pencil size={13} />
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteServer(server)}
                              disabled={isBusy}
                              className={stActionDanger}
                              aria-label={`Delete ${server.name}`}
                            >
                              <Trash2 size={13} />
                              Delete
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </SettingsPanel>

              <SettingsNote>
                Saved credentials stay on this device and are never displayed in the server list.
              </SettingsNote>
            </div>
          )}
        </SettingsSection>

        <SettingsSection
          title="Memory"
          description="Keep short local notes for preferences and project context. Stored on this device."
          meta={
            isDesktop && !noteForm ? (
              <button type="button" onClick={openAddNoteForm} className={stBtn}>
                <Plus size={13} />
                Add note
              </button>
            ) : !isDesktop ? (
              <StatusPill>Desktop only</StatusPill>
            ) : null
          }
        >
          {!isDesktop ? (
            <SettingsPanel>
              <p className="text-[13px] leading-[1.55] text-[var(--st-muted)]">
                Available in desktop app.
              </p>
            </SettingsPanel>
          ) : (
            <div className="space-y-4">
              {noteForm && (
                <SettingsPanel>
                  <form onSubmit={(e) => void handleSaveNote(e)} className="space-y-4">
                    <h3 className="text-[14px] font-medium text-[var(--st-ink)]">
                      {noteForm.editingId ? 'Edit note' : 'Add note'}
                    </h3>

                    <SettingsField label="Title" htmlFor="memory-note-title">
                      <input
                        id="memory-note-title"
                        type="text"
                        value={noteForm.title}
                        onChange={(e) =>
                          setNoteForm((prev) => (prev ? { ...prev, title: e.target.value } : prev))
                        }
                        placeholder="Preferred test command"
                        className={cn(stField, 'h-9')}
                        autoFocus
                      />
                    </SettingsField>

                    <SettingsField label="Content" htmlFor="memory-note-content">
                      <textarea
                        id="memory-note-content"
                        rows={4}
                        value={noteForm.content}
                        onChange={(e) =>
                          setNoteForm((prev) => (prev ? { ...prev, content: e.target.value } : prev))
                        }
                        placeholder="Write concise guidance or facts to keep handy."
                        className={cn(stField, 'resize-y py-2 text-[13px] leading-[1.55]')}
                      />
                    </SettingsField>

                    {noteFormError && (
                      <p className="text-[12.5px] leading-[1.5] text-[var(--st-neg-ink)]">
                        {noteFormError}
                      </p>
                    )}

                    <div className="flex items-center justify-end gap-2 border-t border-[var(--st-rule)] pt-4">
                      <button
                        type="button"
                        onClick={closeNoteForm}
                        disabled={isSavingNote}
                        className={stBtn}
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={isSavingNote}
                        className={stBtnPrimary}
                      >
                        {isSavingNote && <Loader2 size={13} className="animate-spin" />}
                        {isSavingNote ? 'Saving…' : 'Save note'}
                      </button>
                    </div>
                  </form>
                </SettingsPanel>
              )}

              {notesError && (
                <SettingsPanel className="border-[var(--st-neg)]/35">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-[13px] text-[var(--st-neg-ink)]">{notesError}</p>
                    <button type="button" onClick={() => void loadNotes()} className={stAction}>
                      Retry
                    </button>
                  </div>
                </SettingsPanel>
              )}

              <SettingsPanel flush>
                {isLoadingNotes && notes.length === 0 ? (
                  <div className="flex items-center gap-2 px-5 py-4 text-[13px] text-[var(--st-muted)]">
                    <Loader2 size={14} className="animate-spin" />
                    Loading notes…
                  </div>
                ) : notes.length === 0 ? (
                  <div className="px-5 py-4">
                    <p className="text-[13px] leading-[1.55] text-[var(--st-muted)]">
                      No notes saved yet. Add one to keep key instructions and project details local.
                    </p>
                  </div>
                ) : (
                  notes.map((note) => {
                    const isBusy = Boolean(busyNoteIds[note.id]);
                    return (
                      <div
                        key={note.id}
                        className="border-t border-[var(--st-rule)] px-5 py-3.5 first:border-t-0"
                      >
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                          <div className="min-w-0 flex-1">
                            <p className="truncate text-[14px] font-medium text-[var(--st-ink)]">
                              {note.title}
                            </p>
                            <p className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-[1.5] text-[var(--st-muted)] line-clamp-3">
                              {note.content}
                            </p>
                          </div>

                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => openEditNoteForm(note)}
                              disabled={isBusy}
                              className={stAction}
                              aria-label={`Edit ${note.title}`}
                            >
                              <Pencil size={13} />
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteNote(note)}
                              disabled={isBusy}
                              className={stActionDanger}
                              aria-label={`Delete ${note.title}`}
                            >
                              <Trash2 size={13} />
                              Delete
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })
                )}
              </SettingsPanel>
            </div>
          )}
        </SettingsSection>
      </div>

      <ConfirmDialog confirmation={confirmation} onClose={close} />
    </div>
  );
};
