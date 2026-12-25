import React, { memo, useEffect, useRef, useState } from 'react';
import {
  ChevronRight,
  FileCode2,
  FileJson,
  FileSpreadsheet,
  FileText,
  FileType,
  Folder,
  FolderOpen,
  Image as ImageIcon,
} from 'lucide-react';
import { cn } from '../../lib/utils';
import { isHtmlWorkspacePath, workspaceExtension } from '../../services/workspace/paths';
import type { WorkspaceFileEntry } from '../../services/workspace/types';

export interface TreeNode {
  name: string;
  path: string;
  isDir: boolean;
  size?: number;
  fileCount?: number;
  children: TreeNode[];
}

export interface UnifiedChangeItem {
  path: string;
  kind: 'created' | 'modified' | 'deleted' | 'renamed';
  additions: number;
  deletions: number;
  diffText: string;
  source: 'session' | 'git';
}

const WINDOWS_PATH_RE = /^[a-zA-Z]:[\\/]/;

export function countTextLines(content: string): number {
  if (!content) return 0;
  let count = 1;
  for (let i = 0; i < content.length; i += 1) {
    const ch = content.charCodeAt(i);
    if (ch === 10) count += 1;
    else if (ch === 13) {
      count += 1;
      if (content.charCodeAt(i + 1) === 10) i += 1;
    }
  }
  return count;
}

export function normalizePathKey(rawPath: string, activeRoot?: string | null): string {
  const forward = rawPath.replace(/\\/g, '/').trim();
  const isWindows = Boolean(
    (activeRoot && WINDOWS_PATH_RE.test(activeRoot)) || WINDOWS_PATH_RE.test(forward)
  );
  let normalized = forward;
  if (activeRoot) {
    const cleanRoot = activeRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    if (cleanRoot && forward.toLowerCase().startsWith(`${cleanRoot.toLowerCase()}/`)) {
      normalized = forward.slice(cleanRoot.length + 1).replace(/^\/+/, '');
      return isWindows ? normalized.toLowerCase() : normalized;
    }
  }
  normalized = normalized.replace(/^\.\//, '').replace(/^\/+/, '');
  return isWindows ? normalized.toLowerCase() : normalized;
}

export function folderBasename(fullPath: string): string {
  const trimmed = fullPath.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || trimmed;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1_000) return `${Math.round(bytes)} B`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}

export function changeMarker(kind: UnifiedChangeItem['kind']): { letter: string; className: string } {
  switch (kind) {
    case 'created':
      return { letter: 'A', className: 'text-emerald-600 dark:text-emerald-400' };
    case 'deleted':
      return { letter: 'D', className: 'text-red-600 dark:text-red-400' };
    case 'renamed':
      return { letter: 'R', className: 'text-sky-600 dark:text-sky-400' };
    default:
      return { letter: 'M', className: 'text-amber-600 dark:text-amber-400' };
  }
}

export function changeKindLabel(kind: UnifiedChangeItem['kind']): string {
  switch (kind) {
    case 'created':
      return 'Added';
    case 'deleted':
      return 'Deleted';
    case 'renamed':
      return 'Renamed';
    default:
      return 'Modified';
  }
}

export function buildTree(files: WorkspaceFileEntry[], basePath = ''): TreeNode[] {
  const cleanBase = basePath.replace(/^\/+|\/+$/g, '');
  const prefix = cleanBase ? `${cleanBase}/` : '';
  const root: TreeNode = { name: '', path: cleanBase, isDir: true, children: [] };
  for (const file of files) {
    if (prefix && !file.path.startsWith(prefix)) continue;
    const relative = prefix ? file.path.slice(prefix.length) : file.path;
    const segments = relative.split('/').filter(Boolean);
    let node = root;
    segments.forEach((segment, index) => {
      const isFile = index === segments.length - 1;
      const subPath = segments.slice(0, index + 1).join('/');
      const path = prefix ? `${prefix}${subPath}` : subPath;
      let child = node.children.find((item) => item.name === segment && item.isDir !== isFile);
      if (!child) {
        child = {
          name: segment,
          path,
          isDir: !isFile,
          size: isFile ? file.size : undefined,
          children: [],
        };
        node.children.push(child);
      }
      node = child;
    });
  }

  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    nodes.forEach((node) => sort(node.children));
  };
  sort(root.children);
  const countFiles = (node: TreeNode): number => {
    if (!node.isDir) return 1;
    node.fileCount = node.children.reduce((sum, child) => sum + countFiles(child), 0);
    return node.fileCount;
  };
  root.children.forEach(countFiles);
  return root.children;
}

export function filterWorkspaceFiles(
  files: WorkspaceFileEntry[],
  query: string
): WorkspaceFileEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return files;
  return files.filter((file) => file.path.toLowerCase().includes(needle));
}

const CODE_EXTENSIONS = new Set([
  'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'css', 'py', 'sh', 'ps1',
  'yml', 'yaml', 'toml', 'rs', 'go', 'java', 'sql',
]);
const SPREADSHEET_EXTENSIONS = new Set(['xlsx', 'xlsm', 'xls', 'csv', 'tsv']);
const DOC_EXTENSIONS = new Set(['docx', 'doc']);
const IMAGE_EXTENSIONS = new Set(['svg', 'png', 'jpg', 'jpeg', 'gif', 'webp']);

export const FileIcon: React.FC<{ path: string; className?: string }> = ({ path, className }) => {
  const ext = workspaceExtension(path);
  const baseClass = cn('w-3.5 h-3.5 shrink-0 text-[var(--color-text-tertiary)]', className);
  if (isHtmlWorkspacePath(path) || CODE_EXTENSIONS.has(ext)) {
    return <FileCode2 className={baseClass} strokeWidth={1.8} />;
  }
  if (SPREADSHEET_EXTENSIONS.has(ext)) {
    return <FileSpreadsheet className={baseClass} strokeWidth={1.8} />;
  }
  if (DOC_EXTENSIONS.has(ext)) {
    return <FileType className={baseClass} strokeWidth={1.8} />;
  }
  if (ext === 'pdf') {
    return <FileText className={cn(baseClass, 'text-red-500/70')} strokeWidth={1.8} />;
  }
  if (ext === 'json') return <FileJson className={baseClass} strokeWidth={1.8} />;
  if (IMAGE_EXTENSIONS.has(ext)) {
    return <ImageIcon className={baseClass} strokeWidth={1.8} />;
  }
  return <FileText className={baseClass} strokeWidth={1.8} />;
};

export const TreeRow = memo<{
  node: TreeNode;
  depth: number;
  selectedPath: string | null;
  changesByPath: Map<string, UnifiedChangeItem>;
  activeRoot?: string | null;
  forceOpen?: boolean;
  expandSignal?: { expanded: boolean; nonce: number };
  onSelect: (path: string) => void;
}>(({ node, depth, selectedPath, changesByPath, activeRoot, forceOpen = false, expandSignal, onSelect }) => {
  const isAncestorOfSelected = Boolean(
    selectedPath && selectedPath.startsWith(`${node.path}/`)
  );
  const [open, setOpen] = useState(() => forceOpen || isAncestorOfSelected);
  const prevForceOpenRef = useRef(forceOpen);

  useEffect(() => {
    if (forceOpen) {
      setOpen(true);
    } else if (prevForceOpenRef.current) {
      setOpen(isAncestorOfSelected);
    }
    prevForceOpenRef.current = forceOpen;
  }, [forceOpen, isAncestorOfSelected]);

  useEffect(() => {
    if (isAncestorOfSelected) setOpen(true);
  }, [isAncestorOfSelected]);

  useEffect(() => {
    if (expandSignal && expandSignal.nonce > 0) {
      setOpen(expandSignal.expanded);
    }
  }, [expandSignal]);

  if (node.isDir) {
    return (
      <div>
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          title={node.path}
          className="w-full min-w-0 flex items-center gap-1.5 h-7 rounded-md text-left text-[11.5px] text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]/80 hover:text-[var(--color-text-primary)] cursor-pointer transition-colors duration-100"
          style={{ paddingLeft: 8 + depth * 13, paddingRight: 10 }}
        >
          <ChevronRight
            size={11}
            strokeWidth={2}
            className={cn(
              'shrink-0 text-[var(--color-text-tertiary)]/75 transition-transform duration-150',
              open && 'rotate-90'
            )}
          />
          {open ? (
            <FolderOpen size={13} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" />
          ) : (
            <Folder size={13} strokeWidth={1.75} className="shrink-0 text-[var(--color-text-tertiary)]" />
          )}
          <span className="truncate font-medium flex-1 min-w-0">{node.name}</span>
          {depth === 0 && node.fileCount !== undefined && node.fileCount > 0 && (
            <span
              className="text-[10px] text-[var(--color-text-tertiary)]/80 tabular-nums shrink-0"
              title={`${node.fileCount} file${node.fileCount === 1 ? '' : 's'} in ${node.path}`}
            >
              {node.fileCount}
            </span>
          )}
        </button>
        {open && (
          <div>
            {node.children.map((child) => (
              <TreeRow
                key={`${child.path}:${child.isDir}`}
                node={child}
                depth={depth + 1}
                selectedPath={selectedPath}
                changesByPath={changesByPath}
                activeRoot={activeRoot}
                forceOpen={forceOpen}
                expandSignal={expandSignal}
                onSelect={onSelect}
              />
            ))}
          </div>
        )}
      </div>
    );
  }

  const selected = selectedPath === node.path;
  const change = changesByPath.get(normalizePathKey(node.path, activeRoot));
  const marker = change ? changeMarker(change.kind) : null;

  return (
    <button
      type="button"
      onClick={() => onSelect(node.path)}
      aria-current={selected ? 'true' : undefined}
      className={cn(
        'w-full min-w-0 flex items-center gap-1.5 h-7 rounded-md text-left text-[11.5px] cursor-pointer transition-colors duration-100',
        selected
          ? 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)] font-medium'
          : 'text-[var(--color-text-secondary)] hover:bg-[var(--color-bg-hover)]/55 hover:text-[var(--color-text-primary)]'
      )}
      style={{ paddingLeft: 23 + depth * 13, paddingRight: 10 }}
      title={node.path}
    >
      <FileIcon path={node.path} />
      <span className="truncate flex-1 min-w-0">{node.name}</span>
      {marker && (
        <span
          className={cn('font-mono text-[9.5px] font-semibold shrink-0', marker.className)}
          title={changeKindLabel(change!.kind)}
        >
          {marker.letter}
        </span>
      )}
      {typeof node.size === 'number' && (
        <span className="text-[10px] text-[var(--color-text-tertiary)]/80 tabular-nums shrink-0">
          {formatBytes(node.size)}
        </span>
      )}
    </button>
  );
});
