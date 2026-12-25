import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ChevronRight,
  Code2,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Folder,
  Globe,
  Maximize2,
  Minimize2,
  Monitor,
  MoreHorizontal,
  Music2,
  RefreshCw,
  RotateCw,
  Smartphone,
  WrapText,
} from 'lucide-react';
import { cn, isDarkTheme } from '../../lib/utils';
import type { InlineArtifactPayload } from '../../store/useOverviewTabsStore';
import { prepareWorkspacePreview } from '../../services/workspace/previewBuilder';
import {
  workspaceArtifactKind,
  type WorkspaceArtifactKind,
} from '../../services/workspace/artifactKinds';
import {
  workspaceCodeLanguage,
  workspaceDocumentKind,
  workspaceFileFormatLabel,
  workspaceFilePreviewKind,
} from '../../services/workspace/previewKinds';
import { downloadWorkspaceFile, mimeForWorkspacePath } from '../../services/workspace/downloadWorkspaceFile';
import { readWorkspaceFileBytes } from '../../services/workspace/workspaceService';
import { workspaceExtension } from '../../services/workspace/paths';
import { copyText } from '../../utils/clipboard';
import { PdfDocumentPreview } from './PdfDocumentPreview';
import { DocxDocumentPreview } from './DocxDocumentPreview';
import { XlsxWorkbookPreview } from './XlsxWorkbookPreview';
import { WorkspaceImagePreview } from './WorkspaceImagePreview';
import { WorkspaceMarkdownPreview } from './WorkspaceMarkdownPreview';
import { WorkspaceCodePreview } from './WorkspaceCodePreview';
import { WorkspaceDiffViewer } from './WorkspaceDiffViewer';
import { changeKindLabel, countTextLines, FileIcon, type UnifiedChangeItem } from './workspaceHelpers';

type ViewMode = 'preview' | 'code' | 'diff';

const DOCTYPE_RE = /<!doctype\s+html/i;
const HTML_TAG_RE = /<html[\s>]/i;
const SVG_START_RE = /^\s*<svg[\s>]/i;
const HEAD_CLOSE_RE = /<\/head>/i;
const BODY_CLOSE_RE = /<\/body>/i;

interface PreviewRuntimeMessage {
  source?: string;
  type?: string;
  message?: string;
}

function buildInlineSrcDoc(code: string, isDark: boolean): string {
  const trimmed = (code || '').trim();
  const isCompleteDoc = DOCTYPE_RE.test(trimmed) || HTML_TAG_RE.test(trimmed);
  const errorTrapScript = `
    <script>
      window.onerror = function(msg, _url, lineNo) {
        try {
          // srcDoc iframes have an opaque 'null' origin; parent validates event.source & payload shape.
          window.parent.postMessage({
            source: 'aetheio-preview',
            type: 'error',
            message: String(msg || 'Execution error') + (lineNo ? ' (line ' + lineNo + ')' : '')
          }, '*');
        } catch {}
        return false;
      };
    </script>
  `;

  if (isCompleteDoc) {
    if (HEAD_CLOSE_RE.test(trimmed)) return trimmed.replace(HEAD_CLOSE_RE, `${errorTrapScript}</head>`);
    if (BODY_CLOSE_RE.test(trimmed)) return trimmed.replace(BODY_CLOSE_RE, `${errorTrapScript}</body>`);
    return trimmed + errorTrapScript;
  }

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <style>
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 16px;
      font-family: Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background-color: ${isDark ? '#0f0f0f' : '#ffffff'};
      color: ${isDark ? '#ffffff' : '#0c1b14'};
      line-height: 1.5;
    }
  </style>
  ${errorTrapScript}
</head>
<body>${trimmed}</body>
</html>`;
}

function useWorkspaceBinaryBytes(
  sessionId: string,
  path: string | null,
  enabled: boolean,
  version = 0
): {
  bytes: Uint8Array | null;
  url: string | null;
  loading: boolean;
  error: string | null;
  retry: () => void;
} {
  const [bytes, setBytes] = useState<Uint8Array | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    if (!enabled || !sessionId || !path) {
      setBytes(null);
      setUrl(null);
      setLoading(false);
      setError(null);
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    setLoading(true);
    setError(null);
    setBytes(null);
    setUrl(null);

    void readWorkspaceFileBytes(sessionId, path)
      .then((data) => {
        if (cancelled) return;
        if (!data) {
          setError('The file is no longer in this workspace.');
          setLoading(false);
          return;
        }
        objectUrl = URL.createObjectURL(new Blob([data], { type: mimeForWorkspacePath(path) }));
        setBytes(data);
        setUrl(objectUrl);
        setLoading(false);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setError(caught instanceof Error ? caught.message : 'Could not load this file.');
        setLoading(false);
      });

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [enabled, path, sessionId, version, retryKey]);

  const retry = useCallback(() => setRetryKey((k) => k + 1), []);

  return { bytes, url, loading, error, retry };
}

function SandboxedHtmlFrame({
  src,
  srcDoc,
  title,
  viewport,
  reloadKey,
  allowSameOrigin = false,
}: {
  src?: string;
  srcDoc?: string;
  title: string;
  viewport: 'desktop' | 'mobile';
  reloadKey: number;
  allowSameOrigin?: boolean;
}) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [runtimeNotes, setRuntimeNotes] = useState<string[]>([]);

  useEffect(() => {
    setRuntimeNotes([]);
  }, [src, srcDoc, reloadKey]);

  useEffect(() => {
    const onMessage = (event: MessageEvent<PreviewRuntimeMessage>) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data;
      if (!data || typeof data !== 'object' || data.source !== 'aetheio-preview') return;
      if (data.type !== 'error' && data.type !== 'console') return;
      if (typeof data.message !== 'string') return;
      const message = data.message.trim().slice(0, 300);
      if (!message) return;
      const label = data.type === 'console' ? `console.error: ${message}` : message;
      setRuntimeNotes((notes) => (notes.includes(label) ? notes : [...notes, label].slice(-4)));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  return (
    <div className="relative flex-1 min-h-0 flex flex-col bg-[var(--color-bg-secondary)]/40">
      <div className="flex-1 min-h-0 flex items-stretch justify-center overflow-auto">
        <div
          className={cn(
            'h-full bg-white transition-all duration-200',
            viewport === 'mobile'
              ? 'w-[390px] max-w-full my-3 rounded-xl border border-[var(--color-border-subtle)] shadow-sm overflow-hidden'
              : 'w-full'
          )}
        >
          <iframe
            key={reloadKey}
            ref={iframeRef}
            title={title}
            src={src}
            srcDoc={srcDoc}
            sandbox={
              allowSameOrigin
                ? 'allow-scripts allow-same-origin allow-forms'
                : 'allow-scripts allow-forms'
            }
            className="w-full h-full border-0 block bg-white"
          />
        </div>
      </div>
      {runtimeNotes.length > 0 && (
        <div className="shrink-0 border-t border-amber-500/20 bg-amber-500/5 px-3 py-1.5 text-[11px] text-amber-600 dark:text-amber-300 font-mono truncate">
          {runtimeNotes[runtimeNotes.length - 1]}
        </div>
      )}
    </div>
  );
}

interface UnifiedFileViewerProps {
  sessionId: string;
  path: string;
  content: string | null;
  isBinary: boolean;
  isLoading: boolean;
  previewVersion?: number;
  initialView?: 'source' | 'diff';
  fileChange?: UnifiedChangeItem | null;
  isDiffLoading?: boolean;
  onRequestDiff?: (path: string) => void;
  activeFolderLabel: string;
  isAttachedFolder: boolean;
  isDesktop: boolean;
  onReportError: (msg: string) => void;
  onNavigateToFolder?: (folderPath: string) => void;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
  onRefresh?: () => void;
}

export const UnifiedFileViewer: React.FC<UnifiedFileViewerProps> = ({
  sessionId,
  path,
  content,
  isBinary,
  isLoading,
  previewVersion = 0,
  initialView,
  fileChange,
  isDiffLoading = false,
  onRequestDiff,
  activeFolderLabel,
  isAttachedFolder,
  isDesktop,
  onReportError,
  onNavigateToFolder,
  isFullscreen = false,
  onToggleFullscreen,
  onRefresh,
}) => {
  const artifactKind: WorkspaceArtifactKind = workspaceArtifactKind(path);
  const previewKind = workspaceFilePreviewKind(path);
  const documentKind = workspaceDocumentKind(path);
  const ext = workspaceExtension(path);
  const isHtml = artifactKind === 'html';
  const isSvg = ext === 'svg';
  const isMarkdown = previewKind === 'markdown';
  const supportsPreviewAndCode = isHtml || isSvg || isMarkdown;

  const [mode, setMode] = useState<ViewMode>(() => {
    if (initialView === 'diff' && fileChange) return 'diff';
    if (supportsPreviewAndCode) return 'preview';
    return 'code';
  });
  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [wrapLines, setWrapLines] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [copiedPath, setCopiedPath] = useState(false);
  const [copiedContent, setCopiedContent] = useState(false);
  const copiedPathTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedContentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copiedPathTimerRef.current) clearTimeout(copiedPathTimerRef.current);
    if (copiedContentTimerRef.current) clearTimeout(copiedContentTimerRef.current);
  }, []);
  const [pathMenuOpen, setPathMenuOpen] = useState(false);
  const pathMenuRef = useRef<HTMLDivElement>(null);
  const appliedInitialDiffKeyRef = useRef<string | null>(null);
  const [htmlBundle, setHtmlBundle] = useState<{
    key: string;
    html: string | null;
    loading: boolean;
    error: string | null;
  }>({
    key: '',
    html: null,
    loading: false,
    error: null,
  });

  useEffect(() => {
    setPathMenuOpen(false);
  }, [path]);

  useEffect(() => {
    if (!pathMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (pathMenuRef.current && !pathMenuRef.current.contains(e.target as Node)) {
        setPathMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPathMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, [pathMenuOpen]);

  useEffect(() => {
    appliedInitialDiffKeyRef.current = null;
    if (initialView === 'diff' && fileChange) {
      appliedInitialDiffKeyRef.current = `${path}:${initialView}`;
      setMode('diff');
    } else if (supportsPreviewAndCode) {
      setMode('preview');
    } else {
      setMode('code');
    }
    setViewport('desktop');
    setReloadKey(0);
  }, [path, initialView, supportsPreviewAndCode]);

  // Apply deferred initialView="diff" once when fileChange loads, without snapping back after user toggles mode.
  useEffect(() => {
    if (initialView !== 'diff' || !fileChange) return;
    const key = `${path}:${initialView}`;
    if (appliedInitialDiffKeyRef.current === key) return;
    appliedInitialDiffKeyRef.current = key;
    setMode('diff');
  }, [path, initialView, fileChange]);

  useEffect(() => {
    if (mode === 'diff' && fileChange?.source === 'git' && !fileChange.diffText) {
      onRequestDiff?.(path);
    }
  }, [mode, fileChange?.source, fileChange?.diffText, path, onRequestDiff]);

  const bundleKey = `${sessionId}:${path}`;
  useEffect(() => {
    if (!isHtml || mode !== 'preview') return;
    let cancelled = false;
    setHtmlBundle((prev) =>
      prev.key === bundleKey
        ? { ...prev, loading: prev.html === null, error: null }
        : { key: bundleKey, html: null, loading: true, error: null }
    );
    void prepareWorkspacePreview(sessionId, path)
      .then((result) => {
        if (!cancelled) setHtmlBundle({ key: bundleKey, html: result.html, loading: false, error: null });
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setHtmlBundle({
            key: bundleKey,
            html: null,
            loading: false,
            error: err instanceof Error ? err.message : 'Could not build HTML preview.',
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [bundleKey, isHtml, mode, path, sessionId, reloadKey, previewVersion]);

  const isCurrentBundle = htmlBundle.key === bundleKey;
  const currentHtmlLoading = isCurrentBundle ? htmlBundle.loading : isHtml && mode === 'preview';
  const currentHtmlError = isCurrentBundle ? htmlBundle.error : null;
  const currentHtml = isCurrentBundle ? htmlBundle.html : null;

  const needsBinaryBytes =
    Boolean(documentKind) || artifactKind === 'audio' || artifactKind === 'video';
  const binary = useWorkspaceBinaryBytes(
    sessionId,
    path,
    needsBinaryBytes,
    reloadKey + previewVersion
  );

  const handleCopyPath = async () => {
    if (await copyText(path)) {
      setCopiedPath(true);
      if (copiedPathTimerRef.current) clearTimeout(copiedPathTimerRef.current);
      copiedPathTimerRef.current = setTimeout(() => setCopiedPath(false), 1600);
    }
  };

  const handleCopyContent = async () => {
    if (content == null) return;
    if (await copyText(content)) {
      setCopiedContent(true);
      if (copiedContentTimerRef.current) clearTimeout(copiedContentTimerRef.current);
      copiedContentTimerRef.current = setTimeout(() => setCopiedContent(false), 1600);
    }
  };

  const handleDownload = async () => {
    try {
      const ok = await downloadWorkspaceFile(sessionId, path);
      if (!ok) onReportError(`"${path}" is no longer in this workspace.`);
    } catch (err) {
      onReportError(err instanceof Error ? err.message : 'Could not download this file.');
    }
  };

  const handleRevealInExplorer = () => {
    void import('../../services/native/bridge').then(({ nativeBridge }) => {
      const bridge = nativeBridge();
      if (bridge?.revealPath) void bridge.revealPath(sessionId, path).catch(() => undefined);
    });
  };

  const showModeToggle = supportsPreviewAndCode || Boolean(fileChange);
  const segments = useMemo(() => path.replace(/\\/g, '/').split('/').filter(Boolean), [path]);
  const dirSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1] ?? path;
  const rootLabel = isAttachedFolder ? activeFolderLabel : 'workspace';
  const parentFolderPath = dirSegments.join('/');
  const showCodeMeta =
    mode === 'code' &&
    !isBinary &&
    !isLoading &&
    !documentKind &&
    artifactKind !== 'audio' &&
    artifactKind !== 'video';
  const codeLanguage = showCodeMeta ? workspaceCodeLanguage(path) : '';
  const codeLineCount = useMemo(
    () => (showCodeMeta && content ? countTextLines(content) : 0),
    [showCodeMeta, content]
  );

  return (
    <div className="flex-1 min-h-0 flex flex-col anim-tab-panel">
      {/* Unified File Toolbar */}
      <div className="shrink-0 flex items-center gap-1.5 px-2.5 h-9 border-b border-[var(--color-border-subtle)]">
        <div className="relative flex-1 min-w-0 flex items-center gap-1" ref={pathMenuRef}>
          <nav
            aria-label="File location"
            title={path}
            className="min-w-0 flex items-center gap-0.5 font-mono text-[11px]"
          >
            {dirSegments.length === 0 ? (
              <button
                type="button"
                onClick={() => onNavigateToFolder?.('')}
                className="shrink-0 rounded px-1 py-0.5 text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
                title={`Browse ${rootLabel}`}
              >
                {rootLabel}
              </button>
            ) : dirSegments.length === 1 ? (
              <>
                <button
                  type="button"
                  onClick={() => onNavigateToFolder?.('')}
                  className="shrink-0 rounded px-1 py-0.5 text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
                  title={`Browse ${rootLabel}`}
                >
                  {rootLabel}
                </button>
                <ChevronRight size={10} strokeWidth={2} className="shrink-0 text-[var(--color-text-tertiary)]/55" />
                <button
                  type="button"
                  onClick={() => onNavigateToFolder?.(dirSegments[0])}
                  className="max-w-[110px] truncate rounded px-1 py-0.5 text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
                  title={`Open folder ${dirSegments[0]}`}
                >
                  {dirSegments[0]}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => setPathMenuOpen((v) => !v)}
                  aria-expanded={pathMenuOpen}
                  aria-label="Show full folder path"
                  title={`Full path: ${path}`}
                  className="shrink-0 w-5 h-5 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
                >
                  <MoreHorizontal size={12} />
                </button>
                <ChevronRight size={10} strokeWidth={2} className="shrink-0 text-[var(--color-text-tertiary)]/55" />
                <button
                  type="button"
                  onClick={() => onNavigateToFolder?.(parentFolderPath)}
                  className="max-w-[120px] truncate rounded px-1 py-0.5 text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
                  title={`Open folder ${parentFolderPath}`}
                >
                  {dirSegments[dirSegments.length - 1]}
                </button>
              </>
            )}
            <ChevronRight size={10} strokeWidth={2} className="shrink-0 text-[var(--color-text-tertiary)]/55" />
            <span className="truncate font-medium text-[var(--color-text-primary)] px-0.5">
              {fileName}
            </span>
          </nav>

          <button
            type="button"
            onClick={() => void handleCopyPath()}
            title={copiedPath ? 'Path copied' : `Copy path (${path})`}
            aria-label="Copy file path"
            className="shrink-0 w-5 h-5 flex items-center justify-center rounded text-[var(--color-text-tertiary)]/75 hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
          >
            {copiedPath ? (
              <Check size={11} className="text-[var(--color-brand-primary)]" />
            ) : (
              <Copy size={10.5} strokeWidth={1.8} />
            )}
          </button>

          {pathMenuOpen && dirSegments.length >= 2 && (
            <div className="absolute left-0 top-full mt-1 z-30 min-w-[200px] max-w-[280px] rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] py-1 shadow-md">
              <button
                type="button"
                onClick={() => {
                  setPathMenuOpen(false);
                  onNavigateToFolder?.('');
                }}
                className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-[11px] font-mono text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
              >
                <Folder size={12} className="shrink-0 text-[var(--color-text-tertiary)]" />
                <span className="truncate">{rootLabel}</span>
              </button>
              {dirSegments.map((seg, idx) => {
                const folderTarget = dirSegments.slice(0, idx + 1).join('/');
                return (
                  <button
                    key={folderTarget}
                    type="button"
                    onClick={() => {
                      setPathMenuOpen(false);
                      onNavigateToFolder?.(folderTarget);
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 text-left text-[11px] font-mono text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
                    style={{ paddingLeft: 10 + Math.min(idx + 1, 5) * 8 }}
                    title={folderTarget}
                  >
                    <Folder size={12} className="shrink-0 text-[var(--color-text-tertiary)]" />
                    <span className="truncate">{seg}</span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {showModeToggle && (
          <div className="shrink-0 inline-flex items-center rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] p-0.5 text-[10.5px]">
            {supportsPreviewAndCode && (
              <button
                type="button"
                onClick={() => setMode('preview')}
                className={cn(
                  'inline-flex items-center gap-1 rounded px-1.5 py-0.5 cursor-pointer transition-colors',
                  mode === 'preview'
                    ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-primary)] font-medium'
                    : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)]'
                )}
              >
                <Eye size={10.5} />
                Preview
              </button>
            )}
            <button
              type="button"
              onClick={() => setMode('code')}
              className={cn(
                'inline-flex items-center gap-1 rounded px-1.5 py-0.5 cursor-pointer transition-colors',
                mode === 'code'
                  ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-primary)] font-medium'
                  : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)]'
              )}
            >
              <Code2 size={10.5} />
              {isMarkdown ? 'Raw' : supportsPreviewAndCode ? 'Code' : 'Source'}
            </button>
            {fileChange && (
              <button
                type="button"
                onClick={() => setMode('diff')}
                className={cn(
                  'rounded px-1.5 py-0.5 cursor-pointer transition-colors',
                  mode === 'diff'
                    ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-primary)] font-medium'
                    : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)]'
                )}
              >
                Diff
              </button>
            )}
          </div>
        )}

        {isHtml && mode === 'preview' && (
          <>
            <div className="hidden sm:inline-flex items-center rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] p-0.5">
              <button
                type="button"
                onClick={() => setViewport('desktop')}
                title="Desktop viewport"
                aria-label="Desktop viewport"
                className={cn(
                  'p-1 rounded cursor-pointer transition-colors',
                  viewport === 'desktop'
                    ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-primary)]'
                    : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)]'
                )}
              >
                <Monitor size={11} />
              </button>
              <button
                type="button"
                onClick={() => setViewport('mobile')}
                title="Mobile viewport"
                aria-label="Mobile viewport"
                className={cn(
                  'p-1 rounded cursor-pointer transition-colors',
                  viewport === 'mobile'
                    ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-primary)]'
                    : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)]'
                )}
              >
                <Smartphone size={11} />
              </button>
            </div>
            <button
              type="button"
              onClick={() => setReloadKey((k) => k + 1)}
              title="Reload preview"
              aria-label="Reload preview"
              className="w-6 h-6 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer shrink-0"
            >
              <RefreshCw size={12} className={cn(currentHtmlLoading && 'animate-spin')} />
            </button>
          </>
        )}

        {showCodeMeta && (
          <>
            <span className="hidden md:inline font-mono text-[10px] text-[var(--color-text-tertiary)] tabular-nums shrink-0 mr-0.5">
              {codeLanguage} · {codeLineCount.toLocaleString()}L
            </span>
            <button
              type="button"
              onClick={() => setWrapLines((v) => !v)}
              title={wrapLines ? 'Disable word wrap' : 'Enable word wrap'}
              aria-label={wrapLines ? 'Disable word wrap' : 'Enable word wrap'}
              aria-pressed={wrapLines}
              className={cn(
                'w-6 h-6 flex items-center justify-center rounded cursor-pointer shrink-0 transition-colors',
                wrapLines
                  ? 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)]'
                  : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)]'
              )}
            >
              <WrapText size={12} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              onClick={() => void handleCopyContent()}
              disabled={content == null}
              title={copiedContent ? 'Copied' : 'Copy file contents'}
              aria-label="Copy file contents"
              className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] disabled:opacity-35 disabled:pointer-events-none cursor-pointer shrink-0 transition-colors"
            >
              {copiedContent ? (
                <Check size={11.5} className="text-[var(--color-brand-primary)]" />
              ) : (
                <Copy size={11.5} strokeWidth={1.8} />
              )}
              <span className="hidden sm:inline">{copiedContent ? 'Copied' : 'Copy'}</span>
            </button>
          </>
        )}
        {onRefresh && !(isHtml && mode === 'preview') && (
          <button
            type="button"
            onClick={() => {
              setReloadKey((k) => k + 1);
              onRefresh();
            }}
            title="Refresh file"
            aria-label="Refresh file"
            className="w-6 h-6 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer shrink-0 transition-colors"
          >
            <RefreshCw size={12} strokeWidth={1.8} className={cn(isLoading && 'animate-spin')} />
          </button>
        )}
        {isDesktop && (
          <button
            type="button"
            onClick={handleRevealInExplorer}
            title="Reveal in File Explorer"
            aria-label="Reveal in File Explorer"
            className="w-6 h-6 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer shrink-0"
          >
            <ExternalLink size={12} strokeWidth={1.8} />
          </button>
        )}
        <button
          type="button"
          onClick={() => void handleDownload()}
          title="Download file"
          aria-label="Download file"
          className="w-6 h-6 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer shrink-0"
        >
          <Download size={12.5} strokeWidth={1.8} />
        </button>
        {onToggleFullscreen && (
          <button
            type="button"
            onClick={onToggleFullscreen}
            title={isFullscreen ? 'Exit full screen (Esc)' : 'Full screen'}
            aria-label={isFullscreen ? 'Exit full screen' : 'Full screen'}
            className="w-6 h-6 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer shrink-0"
          >
            {isFullscreen ? <Minimize2 size={12.5} strokeWidth={1.8} /> : <Maximize2 size={12.5} strokeWidth={1.8} />}
          </button>
        )}
      </div>

      {/* Body */}
      {mode === 'diff' && fileChange ? (
        isDiffLoading && !fileChange.diffText ? (
          <div className="flex-1 flex items-center justify-center gap-2 text-[11.5px] text-[var(--color-text-tertiary)]">
            <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
            Loading diff…
          </div>
        ) : (
          <WorkspaceDiffViewer
            path={path}
            diffText={fileChange.diffText}
            statusLabel={changeKindLabel(fileChange.kind)}
            additions={fileChange.additions}
            deletions={fileChange.deletions}
            onOpenSource={() => setMode(supportsPreviewAndCode ? 'preview' : 'code')}
          />
        )
      ) : isHtml && mode === 'preview' ? (
        currentHtmlLoading ? (
          <div className="flex-1 flex items-center justify-center gap-2 text-[11.5px] text-[var(--color-text-tertiary)]">
            <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
            Building preview…
          </div>
        ) : currentHtmlError ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 px-6 text-center">
            <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">Preview unavailable</p>
            <p className="text-[11px] text-[var(--color-text-tertiary)] max-w-xs">{currentHtmlError}</p>
            <button
              type="button"
              onClick={() => setReloadKey((k) => k + 1)}
              className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
            >
              <RotateCw size={11.5} strokeWidth={1.8} />
              Retry
            </button>
          </div>
        ) : (
          <SandboxedHtmlFrame
            srcDoc={currentHtml ?? ''}
            title={path}
            viewport={viewport}
            reloadKey={reloadKey}
          />
        )
      ) : isSvg && mode === 'preview' ? (
        <WorkspaceImagePreview sessionId={sessionId} path={path} version={reloadKey + previewVersion} />
      ) : documentKind ? (
        <div className="flex-1 min-h-0 overflow-auto bg-[var(--color-bg-secondary)]/50 custom-scrollbar">
          {binary.loading ? (
            <div className="flex h-full items-center justify-center gap-2 text-[11.5px] text-[var(--color-text-tertiary)]">
              <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
              Opening {documentKind.toUpperCase()}…
            </div>
          ) : binary.error ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
              <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">Could not open document</p>
              <p className="text-[11px] text-[var(--color-text-tertiary)] max-w-xs">{binary.error}</p>
              <button
                type="button"
                onClick={binary.retry}
                className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
              >
                <RotateCw size={11.5} strokeWidth={1.8} />
                Retry
              </button>
            </div>
          ) : binary.bytes ? (
            documentKind === 'pdf' ? (
              <PdfDocumentPreview bytes={binary.bytes} />
            ) : documentKind === 'docx' ? (
              <DocxDocumentPreview bytes={binary.bytes} />
            ) : (
              <XlsxWorkbookPreview bytes={binary.bytes} />
            )
          ) : null}
        </div>
      ) : artifactKind === 'audio' || artifactKind === 'video' ? (
        <div className="flex-1 min-h-0 flex flex-col items-center justify-center p-6">
          {binary.loading ? (
            <div className="flex items-center gap-2 text-[11.5px] text-[var(--color-text-tertiary)]">
              <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
              Loading media…
            </div>
          ) : binary.error || !binary.url ? (
            <div className="flex flex-col items-center gap-2 text-center">
              <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">Media unavailable</p>
              <p className="text-[11px] text-[var(--color-text-tertiary)] max-w-xs">
                {binary.error || 'Could not load this media file.'}
              </p>
              <button
                type="button"
                onClick={binary.retry}
                className="mt-1 inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
              >
                <RotateCw size={11.5} strokeWidth={1.8} />
                Retry
              </button>
            </div>
          ) : artifactKind === 'audio' ? (
            <div className="w-full max-w-sm rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]/50 p-4 flex flex-col gap-3">
              <div className="flex items-center gap-2.5 text-[12px] font-medium text-[var(--color-text-primary)]">
                <Music2 size={16} className="text-[var(--color-brand-primary)] shrink-0" />
                <span className="truncate">{path.split(/[\\/]/).pop()}</span>
              </div>
              <audio src={binary.url} controls className="w-full h-9" preload="metadata" />
            </div>
          ) : (
            <video
              src={binary.url}
              controls
              className="max-w-full max-h-full rounded-lg border border-[var(--color-border-subtle)] bg-black"
              preload="metadata"
            />
          )}
        </div>
      ) : isLoading ? (
        <div className="flex-1 flex items-center justify-center gap-2 text-[11.5px] text-[var(--color-text-tertiary)]">
          <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
          Opening file…
        </div>
      ) : isBinary ? (
        previewKind === 'image' ? (
          <WorkspaceImagePreview sessionId={sessionId} path={path} version={reloadKey + previewVersion} />
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center px-8 text-center">
            <div className="w-12 h-12 rounded-2xl flex items-center justify-center border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] mb-4">
              <FileIcon path={path} className="w-5 h-5" />
            </div>
            <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">
              {workspaceFileFormatLabel(path)}
            </p>
            <p className="text-[11px] text-[var(--color-text-tertiary)] mt-1.5 leading-relaxed max-w-[240px]">
              Binary file — download to open it locally.
            </p>
            <div className="mt-4 flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleDownload()}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-3 py-1.5 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
              >
                <Download size={13} strokeWidth={1.8} />
                Download
              </button>
              {isDesktop && (
                <button
                  type="button"
                  onClick={handleRevealInExplorer}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-3 py-1.5 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
                >
                  <ExternalLink size={12.5} strokeWidth={1.8} />
                  Reveal
                </button>
              )}
            </div>
          </div>
        )
      ) : content === null ? (
        <div className="flex-1 flex flex-col items-center justify-center gap-2 px-6 text-center">
          <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">
            File unavailable
          </p>
          <p className="text-[11px] text-[var(--color-text-tertiary)] max-w-[260px] leading-relaxed">
            This file could not be read or may have been moved or deleted.
          </p>
          <div className="mt-2 flex items-center gap-2">
            {onRefresh && (
              <button
                type="button"
                onClick={onRefresh}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
              >
                <RotateCw size={11.5} strokeWidth={1.8} />
                Retry
              </button>
            )}
            {isDesktop && (
              <button
                type="button"
                onClick={handleRevealInExplorer}
                className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
              >
                <ExternalLink size={11.5} strokeWidth={1.8} />
                Reveal
              </button>
            )}
          </div>
        </div>
      ) : isMarkdown && mode === 'preview' ? (
        <WorkspaceMarkdownPreview sessionId={sessionId} content={content} path={path} />
      ) : (
        <WorkspaceCodePreview content={content} path={path} hideHeader wrapLines={wrapLines} />
      )}
    </div>
  );
};

export const UnifiedInlineArtifactViewer: React.FC<{
  artifact: InlineArtifactPayload;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
}> = ({
  artifact,
  isFullscreen = false,
  onToggleFullscreen,
}) => {
  const code = artifact.code ?? '';
  const lang = (artifact.language || '').toLowerCase().trim();
  const isSvg = lang === 'svg' || SVG_START_RE.test(code);
  const isHtml =
    lang === 'html' ||
    lang === 'htm' ||
    lang === 'artifact' ||
    DOCTYPE_RE.test(code) ||
    HTML_TAG_RE.test(code);
  const isMarkdown = lang === 'md' || lang === 'markdown';
  const isImageData = Boolean(artifact.dataUrl && (!code || artifact.mimeType?.startsWith('image/')));
  const canPreview = isHtml || isSvg || isMarkdown;

  const [mode, setMode] = useState<'preview' | 'code'>(canPreview ? 'preview' : 'code');
  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [wrapLines, setWrapLines] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [copied, setCopied] = useState(false);
  const [svgUrl, setSvgUrl] = useState<string | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [isDark, setIsDark] = useState(() => isDarkTheme());

  useEffect(() => {
    setMode(canPreview ? 'preview' : 'code');
    setViewport('desktop');
    setWrapLines(false);
    setReloadKey(0);
  }, [artifact.id, canPreview]);

  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  useEffect(() => {
    const syncTheme = () => setIsDark(isDarkTheme());
    window.addEventListener('theme-change', syncTheme);
    const observer = typeof MutationObserver !== 'undefined'
      ? new MutationObserver(syncTheme)
      : null;
    observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => {
      window.removeEventListener('theme-change', syncTheme);
      observer?.disconnect();
    };
  }, []);

  const srcDoc = useMemo(() => (isHtml ? buildInlineSrcDoc(code, isDark) : ''), [code, isDark, isHtml]);

  useEffect(() => {
    if (!isSvg || !code) {
      setSvgUrl(null);
      return;
    }
    const nextUrl = URL.createObjectURL(new Blob([code], { type: 'image/svg+xml' }));
    setSvgUrl(nextUrl);
    return () => {
      URL.revokeObjectURL(nextUrl);
    };
  }, [code, isSvg]);

  const handleCopy = async () => {
    if (!code) return;
    if (await copyText(code)) {
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
    }
  };

  const handleDownload = () => {
    if (artifact.dataUrl) {
      const link = document.createElement('a');
      link.href = artifact.dataUrl;
      link.download = artifact.title || 'artifact';
      link.click();
      return;
    }
    const ext = isSvg ? 'svg' : isHtml ? 'html' : isMarkdown ? 'md' : lang || 'txt';
    const blob = new Blob([code], { type: isHtml ? 'text/html' : 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const base = artifact.title.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-|-$/g, '') || 'artifact';
    link.download = base.includes('.') ? base : `${base}.${ext}`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  if (isImageData && artifact.dataUrl) {
    return (
      <div className="flex-1 min-h-0 flex flex-col anim-tab-panel">
        <div className="shrink-0 flex items-center justify-between gap-2 px-3 py-1.5 border-b border-[var(--color-border-subtle)]">
          <span className="text-[11.5px] font-medium text-[var(--color-text-primary)] truncate">
            {artifact.title}
          </span>
          <div className="flex items-center gap-1 shrink-0">
            <button
              type="button"
              onClick={handleDownload}
              className="inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border-subtle)] px-2 py-1 text-[11px] font-medium text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
            >
              <Download size={12} />
              Export
            </button>
            {onToggleFullscreen && (
              <button
                type="button"
                onClick={onToggleFullscreen}
                title={isFullscreen ? 'Exit full screen (Esc)' : 'Full screen'}
                aria-label={isFullscreen ? 'Exit full screen' : 'Full screen'}
                className="w-6 h-6 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
              >
                {isFullscreen ? <Minimize2 size={12.5} /> : <Maximize2 size={12.5} />}
              </button>
            )}
          </div>
        </div>
        <div className="flex-1 min-h-0 overflow-auto flex items-center justify-center p-4 bg-[var(--color-bg-secondary)]/30">
          <img
            src={artifact.dataUrl}
            alt={artifact.title}
            className="max-w-full max-h-full object-contain rounded-lg border border-[var(--color-border-subtle)]"
          />
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex flex-col anim-tab-panel">
      <div className="shrink-0 flex items-center gap-1.5 px-2.5 py-1.5 border-b border-[var(--color-border-subtle)]">
        <span className="flex-1 min-w-0 truncate text-[11.5px] font-medium text-[var(--color-text-primary)]">
          {artifact.title}
        </span>

        {canPreview && (
          <div className="shrink-0 inline-flex items-center rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] p-0.5 text-[10.5px]">
            <button
              type="button"
              onClick={() => setMode('preview')}
              className={cn(
                'inline-flex items-center gap-1 rounded px-1.5 py-0.5 cursor-pointer transition-colors',
                mode === 'preview'
                  ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-primary)] font-medium'
                  : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)]'
              )}
            >
              <Eye size={10.5} />
              Preview
            </button>
            <button
              type="button"
              onClick={() => setMode('code')}
              className={cn(
                'inline-flex items-center gap-1 rounded px-1.5 py-0.5 cursor-pointer transition-colors',
                mode === 'code'
                  ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-primary)] font-medium'
                  : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)]'
              )}
            >
              <Code2 size={10.5} />
              {isMarkdown ? 'Raw' : 'Code'}
            </button>
          </div>
        )}

        {isHtml && mode === 'preview' && (
          <>
            <div className="hidden sm:inline-flex items-center rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] p-0.5">
              <button
                type="button"
                onClick={() => setViewport('desktop')}
                title="Desktop viewport"
                className={cn(
                  'p-1 rounded cursor-pointer',
                  viewport === 'desktop'
                    ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-primary)]'
                    : 'text-[var(--color-text-tertiary)]'
                )}
              >
                <Monitor size={11} />
              </button>
              <button
                type="button"
                onClick={() => setViewport('mobile')}
                title="Mobile viewport"
                className={cn(
                  'p-1 rounded cursor-pointer',
                  viewport === 'mobile'
                    ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-primary)]'
                    : 'text-[var(--color-text-tertiary)]'
                )}
              >
                <Smartphone size={11} />
              </button>
            </div>
            <button
              type="button"
              onClick={() => setReloadKey((k) => k + 1)}
              title="Reload preview"
              className="w-6 h-6 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
            >
              <RefreshCw size={12} />
            </button>
          </>
        )}

        {mode === 'code' && (
          <button
            type="button"
            onClick={() => setWrapLines((v) => !v)}
            title={wrapLines ? 'Disable word wrap' : 'Enable word wrap'}
            aria-label={wrapLines ? 'Disable word wrap' : 'Enable word wrap'}
            aria-pressed={wrapLines}
            className={cn(
              'w-6 h-6 flex items-center justify-center rounded cursor-pointer transition-colors',
              wrapLines
                ? 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)]'
                : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)]'
            )}
          >
            <WrapText size={12} strokeWidth={1.8} />
          </button>
        )}

        <button
          type="button"
          onClick={() => void handleCopy()}
          title={copied ? 'Copied' : 'Copy code'}
          className="w-6 h-6 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
        >
          {copied ? <Check size={12} className="text-[var(--color-brand-primary)]" /> : <Copy size={12} />}
        </button>
        <button
          type="button"
          onClick={handleDownload}
          title="Export artifact"
          className="w-6 h-6 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
        >
          <Download size={12.5} />
        </button>
        {onToggleFullscreen && (
          <button
            type="button"
            onClick={onToggleFullscreen}
            title={isFullscreen ? 'Exit full screen (Esc)' : 'Full screen'}
            aria-label={isFullscreen ? 'Exit full screen' : 'Full screen'}
            className="w-6 h-6 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
          >
            {isFullscreen ? <Minimize2 size={12.5} /> : <Maximize2 size={12.5} />}
          </button>
        )}
      </div>

      {mode === 'preview' && isHtml ? (
        <SandboxedHtmlFrame
          srcDoc={srcDoc}
          title={artifact.title}
          viewport={viewport}
          reloadKey={reloadKey}
        />
      ) : mode === 'preview' && isSvg && svgUrl ? (
        <div className="flex-1 min-h-0 overflow-auto flex items-center justify-center p-4">
          <img
            src={svgUrl}
            alt={artifact.title}
            className="max-w-full max-h-full object-contain"
          />
        </div>
      ) : mode === 'preview' && isMarkdown ? (
        <WorkspaceMarkdownPreview content={code} path={artifact.title} />
      ) : (
        <WorkspaceCodePreview
          content={code}
          path={isHtml ? 'artifact.html' : isSvg ? 'artifact.svg' : `artifact.${lang || 'txt'}`}
          hideHeader
          wrapLines={wrapLines}
        />
      )}
    </div>
  );
};

function isHttpPreviewUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function isLocalhostPreviewUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]')
    );
  } catch {
    return false;
  }
}

export const UnifiedLivePreviewViewer: React.FC<{
  url: string;
  isFullscreen?: boolean;
  onToggleFullscreen?: () => void;
}> = ({ url, isFullscreen = false, onToggleFullscreen }) => {
  const [viewport, setViewport] = useState<'desktop' | 'mobile'>('desktop');
  const [reloadKey, setReloadKey] = useState(0);
  const safeUrl = isHttpPreviewUrl(url);

  return (
    <div className="flex-1 min-h-0 flex flex-col anim-tab-panel">
      <div className="shrink-0 flex items-center gap-1.5 px-2.5 py-1.5 border-b border-[var(--color-border-subtle)]">
        <Globe size={12} className="text-[var(--color-text-tertiary)] shrink-0" />
        <span className="flex-1 min-w-0 truncate font-mono text-[11px] text-[var(--color-text-secondary)]">
          {url}
        </span>
        <div className="hidden sm:inline-flex items-center rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)] p-0.5">
          <button
            type="button"
            onClick={() => setViewport('desktop')}
            title="Desktop viewport"
            className={cn(
              'p-1 rounded cursor-pointer',
              viewport === 'desktop'
                ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-primary)]'
                : 'text-[var(--color-text-tertiary)]'
            )}
          >
            <Monitor size={11} />
          </button>
          <button
            type="button"
            onClick={() => setViewport('mobile')}
            title="Mobile viewport"
            className={cn(
              'p-1 rounded cursor-pointer',
              viewport === 'mobile'
                ? 'bg-[var(--color-bg-primary)] text-[var(--color-text-primary)]'
                : 'text-[var(--color-text-tertiary)]'
            )}
          >
            <Smartphone size={11} />
          </button>
        </div>
        <button
          type="button"
          onClick={() => setReloadKey((k) => k + 1)}
          title="Reload page"
          className="w-6 h-6 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
        >
          <RefreshCw size={12} />
        </button>
        {safeUrl && (
          <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            title="Open in browser"
            className="w-6 h-6 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
          >
            <ExternalLink size={12} />
          </a>
        )}
        {onToggleFullscreen && (
          <button
            type="button"
            onClick={onToggleFullscreen}
            title={isFullscreen ? 'Exit full screen (Esc)' : 'Full screen'}
            aria-label={isFullscreen ? 'Exit full screen' : 'Full screen'}
            className="w-6 h-6 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer"
          >
            {isFullscreen ? <Minimize2 size={12.5} /> : <Maximize2 size={12.5} />}
          </button>
        )}
      </div>
      {safeUrl ? (
        <SandboxedHtmlFrame
          src={url}
          title={url}
          viewport={viewport}
          reloadKey={reloadKey}
          allowSameOrigin={isLocalhostPreviewUrl(url)}
        />
      ) : (
        <div className="flex-1 flex flex-col items-center justify-center gap-2 px-6 text-center">
          <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">
            Preview unavailable
          </p>
          <p className="text-[11px] text-[var(--color-text-tertiary)] max-w-xs">
            Only HTTP and HTTPS preview URLs can be opened here.
          </p>
        </div>
      )}
    </div>
  );
};
