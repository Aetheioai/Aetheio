/**
 * Unified artifact card in chat.
 *
 * Every deliverable — HTML app, PDF, DOCX, XLSX, image, TypeScript, Python,
 * Markdown, audio, video, or inline artifact fence — renders as one clean,
 * clickable card that opens directly in the Side Panel's UnifiedArtifactViewer.
 */
import React, { useEffect, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  Download,
  FileCode2,
  FileSpreadsheet,
  FileText,
  Globe,
  Image as ImageIcon,
  Layers,
  Loader2,
  Music2,
  Video,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { useOverviewTabsStore, type InlineArtifactPayload } from '../../store/useOverviewTabsStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { workspaceArtifactKind } from '../../services/workspace/artifactKinds';
import { downloadWorkspaceFile } from '../../services/workspace/downloadWorkspaceFile';
import { workspaceBasename, workspaceExtension } from '../../services/workspace/paths';
import { listWorkspaceFiles } from '../../services/workspace/workspaceService';

const CODE_LABELS: Record<string, string> = {
  html: 'HTML',
  htm: 'HTML',
  css: 'CSS',
  js: 'JavaScript',
  mjs: 'JavaScript',
  cjs: 'JavaScript',
  jsx: 'React JSX',
  ts: 'TypeScript',
  tsx: 'React TSX',
  py: 'Python',
  rb: 'Ruby',
  go: 'Go',
  rs: 'Rust',
  java: 'Java',
  c: 'C',
  h: 'C',
  cpp: 'C++',
  hpp: 'C++',
  cs: 'C#',
  php: 'PHP',
  sh: 'Shell',
  bash: 'Shell',
  ps1: 'PowerShell',
  sql: 'SQL',
  json: 'JSON',
  yaml: 'YAML',
  yml: 'YAML',
  toml: 'TOML',
  xml: 'XML',
  md: 'Markdown',
  markdown: 'Markdown',
  csv: 'CSV',
  tsv: 'TSV',
  txt: 'Text',
  svg: 'SVG',
};

function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const listingInFlight = new Map<string, ReturnType<typeof listWorkspaceFiles>>();

function listWorkspaceOnce(sessionId: string) {
  const pending = listingInFlight.get(sessionId);
  if (pending) return pending;
  const request = listWorkspaceFiles(sessionId).finally(() => {
    if (listingInFlight.get(sessionId) === request) listingInFlight.delete(sessionId);
  });
  listingInFlight.set(sessionId, request);
  return request;
}

function useResolvedSize(sessionId?: string, path?: string, size?: number) {
  const [resolved, setResolved] = useState(size);
  useEffect(() => {
    if (typeof size === 'number' && size > 0) {
      setResolved(size);
      return;
    }
    if (!sessionId || !path) {
      setResolved(undefined);
      return;
    }
    let cancelled = false;
    void listWorkspaceOnce(sessionId)
      .then((files) => {
        if (!cancelled) setResolved(files.find((f) => f.path === path)?.size);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [path, sessionId, size]);
  return resolved;
}

function describeArtifact(path: string, mime = ''): {
  category: string;
  format: string;
  icon: React.ReactNode;
} {
  const kind = workspaceArtifactKind(path, mime);
  const ext = workspaceExtension(path);
  const cls = 'w-4 h-4 shrink-0';

  switch (kind) {
    case 'html':
      return { category: 'Artifact', format: 'HTML', icon: <Globe className={cls} strokeWidth={1.8} /> };
    case 'pdf':
      return { category: 'Document', format: 'PDF', icon: <FileText className={cls} strokeWidth={1.8} /> };
    case 'docx':
      return { category: 'Document', format: 'DOCX', icon: <FileText className={cls} strokeWidth={1.8} /> };
    case 'xlsx':
      return { category: 'Spreadsheet', format: ext ? ext.toUpperCase() : 'XLSX', icon: <FileSpreadsheet className={cls} strokeWidth={1.8} /> };
    case 'image':
      return { category: 'Image', format: ext ? ext.toUpperCase() : 'IMG', icon: <ImageIcon className={cls} strokeWidth={1.8} /> };
    case 'audio':
      return { category: 'Audio', format: ext ? ext.toUpperCase() : 'AUDIO', icon: <Music2 className={cls} strokeWidth={1.8} /> };
    case 'video':
      return { category: 'Video', format: ext ? ext.toUpperCase() : 'VIDEO', icon: <Video className={cls} strokeWidth={1.8} /> };
    case 'text': {
      const label = CODE_LABELS[ext] || (ext ? ext.toUpperCase() : 'Text');
      return {
        category: ext === 'md' || ext === 'markdown' || ext === 'txt' ? 'Document' : 'Code',
        format: label,
        icon: <FileCode2 className={cls} strokeWidth={1.8} />,
      };
    }
    default:
      return {
        category: 'File',
        format: ext ? ext.toUpperCase() : 'Binary',
        icon: <FileText className={cls} strokeWidth={1.8} />,
      };
  }
}

export interface WorkspaceArtifactCardProps {
  sessionId: string;
  path: string;
  name?: string;
  type?: string;
  size?: number;
  label?: string;
}

export const ArtifactCard: React.FC<WorkspaceArtifactCardProps> = ({
  sessionId,
  path,
  name,
  type = '',
  size,
  label,
}) => {
  const [downloading, setDownloading] = useState(false);
  const [saved, setSaved] = useState(false);
  const resolvedSize = useResolvedSize(sessionId, path, size);
  const displayName = label?.trim() || name?.trim() || workspaceBasename(path) || path;
  const meta = describeArtifact(path, type);
  const sizeLabel = formatBytes(resolvedSize);
  const subtitle = [meta.category, meta.format, sizeLabel].filter(Boolean).join(' · ');

  const activeTabId = useOverviewTabsStore((s) => s.bySession[sessionId]?.activeTabId);
  const isPanelOpen = useWorkspaceStore((s) => s.panelOpen && s.activeSessionId === sessionId);
  const isActive = isPanelOpen && activeTabId === `file:${path}`;

  const handleOpen = () => {
    const ws = useWorkspaceStore.getState();
    ws.setActiveSession(sessionId);
    ws.setPanelOpen(true);
    useOverviewTabsStore.getState().openFileTab(sessionId, path, 'source');
    void ws.openFile(path);
  };

  const handleDownload = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (downloading) return;
    setDownloading(true);
    try {
      const ok = await downloadWorkspaceFile(sessionId, path, name || workspaceBasename(path) || path, type);
      if (ok) {
        setSaved(true);
        setTimeout(() => setSaved(false), 1800);
      }
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={handleOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleOpen();
        }
      }}
      title={`Open ${displayName} in side panel`}
      className={cn(
        'group my-1.5 flex w-full max-w-[420px] items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-all duration-150 cursor-pointer select-none',
        isActive
          ? 'border-[var(--color-brand-primary)]/45 bg-[var(--color-brand-primary)]/[0.06]'
          : 'border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] hover:border-[var(--color-border-strong)] hover:bg-[var(--color-bg-hover)]/60'
      )}
    >
      <span
        className={cn(
          'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg transition-colors',
          isActive
            ? 'bg-[var(--color-brand-primary)]/15 text-[var(--color-brand-primary)]'
            : 'bg-[var(--color-bg-secondary)] text-[var(--color-text-secondary)]'
        )}
      >
        {meta.icon}
      </span>

      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-[var(--color-text-primary)]">
          {displayName}
        </span>
        <span className="block truncate text-[11px] text-[var(--color-text-tertiary)]">
          {subtitle}
        </span>
      </span>

      <span className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={(e) => void handleDownload(e)}
          disabled={downloading}
          title={`Download ${displayName}`}
          aria-label={`Download ${displayName}`}
          className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] transition-colors cursor-pointer"
        >
          {saved ? <Check size={13} className="text-[var(--color-brand-primary)]" /> : <Download size={13} />}
        </button>
        <span className="flex h-7 w-7 items-center justify-center rounded-lg text-[var(--color-text-tertiary)] group-hover:text-[var(--color-text-primary)] transition-colors">
          <ArrowUpRight size={14} />
        </span>
      </span>
    </div>
  );
};

export const InlineArtifactCard: React.FC<{
  artifact: InlineArtifactPayload;
  isStreaming?: boolean;
}> = ({ artifact, isStreaming = false }) => {
  const sessionId = useWorkspaceStore((s) => s.activeSessionId) || '__inline__';
  const activeTabId = useOverviewTabsStore((s) => s.bySession[sessionId]?.activeTabId);
  const isPanelOpen = useWorkspaceStore((s) => s.panelOpen);
  const isActive = isPanelOpen && activeTabId === `artifact:${artifact.id}`;

  const handleOpen = () => {
    const ws = useWorkspaceStore.getState();
    const targetSession = ws.activeSessionId || '__inline__';
    ws.setActiveSession(targetSession);
    ws.setPanelOpen(true);
    useOverviewTabsStore.getState().openArtifactTab(targetSession, artifact);
  };

  const langLabel = artifact.language
    ? CODE_LABELS[artifact.language.toLowerCase()] || artifact.language.toUpperCase()
    : 'Artifact';

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={handleOpen}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          handleOpen();
        }
      }}
      className={cn(
        'group my-2 flex w-full max-w-[420px] items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-all duration-150 cursor-pointer select-none',
        isActive
          ? 'border-[var(--color-brand-primary)]/45 bg-[var(--color-brand-primary)]/[0.06]'
          : 'border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] hover:border-[var(--color-border-strong)] hover:bg-[var(--color-bg-hover)]/60'
      )}
    >
      <span
        className={cn(
          'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
          isActive
            ? 'bg-[var(--color-brand-primary)]/15 text-[var(--color-brand-primary)]'
            : 'bg-[var(--color-bg-secondary)] text-[var(--color-text-secondary)]'
        )}
      >
        {isStreaming ? <Loader2 size={16} className="animate-spin" /> : <Layers size={16} strokeWidth={1.8} />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-[var(--color-text-primary)]">
          {artifact.title}
        </span>
        <span className="block truncate text-[11px] text-[var(--color-text-tertiary)]">
          {isStreaming ? `Generating · ${langLabel}` : `Artifact · ${langLabel}`}
        </span>
      </span>
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--color-text-tertiary)] group-hover:text-[var(--color-text-primary)]">
        <ArrowUpRight size={14} />
      </span>
    </div>
  );
};
