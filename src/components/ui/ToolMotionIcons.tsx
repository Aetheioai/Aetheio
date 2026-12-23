import React from 'react';
import { cn } from '../../lib/utils';
import { SpinningGlobe } from './SpinningGlobe';

export type ToolIconKind =
  | 'thinking'
  | 'search'
  | 'web_search'
  | 'web_fetch'
  | 'image_search'
  | 'python'
  | 'shell'
  | 'codemode'
  | 'read_file'
  | 'write_file'
  | 'edit_file'
  | 'delete_file'
  | 'files'
  | 'tree'
  | 'preview'
  | 'skill'
  | 'project_file'
  | 'memory'
  | 'calendar'
  | 'notes'
  | 'history'
  | 'diagnostics'
  | 'pdf'
  | 'doc'
  | 'spreadsheet'
  | 'slides'
  | 'spark'
  | 'math'
  | 'generic'
  | 'error';

interface MotionIconProps {
  size?: number;
  live?: boolean;
  className?: string;
}

const baseSvgProps = (size: number, className?: string, live?: boolean) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.75,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  'aria-hidden': true as const,
  'data-live': live ? 'true' : 'false',
  className: cn('tm-icon shrink-0 overflow-visible', live && 'tm-live', className),
});

export const ThinkingMotionIcon: React.FC<MotionIconProps> = ({
  size = 15,
  live = true,
  className,
}) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="thinking">
    <circle
      cx="5.5"
      cy="12"
      r="1.9"
      fill="currentColor"
      stroke="none"
      className={live ? 'tm-dot-1' : undefined}
    />
    <circle
      cx="12"
      cy="12"
      r="1.9"
      fill="currentColor"
      stroke="none"
      className={live ? 'tm-dot-2' : undefined}
    />
    <circle
      cx="18.5"
      cy="12"
      r="1.9"
      fill="currentColor"
      stroke="none"
      className={live ? 'tm-dot-3' : undefined}
    />
  </svg>
);

const SearchIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="search">
    <circle cx="10.5" cy="10.5" r="6.2" strokeOpacity="0.85" />
    {live && (
      <path
        d="M7.5 7.5a4.2 4.2 0 0 1 6 0"
        strokeOpacity="0.55"
        className="tm-think-arc"
      />
    )}
    <path d="M15.2 15.2L20 20" className={live ? 'tm-lens-pulse' : undefined} />
  </svg>
);

const WebFetchIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="web_fetch">
    <path d="M4.5 15.5v2.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2.5" strokeOpacity="0.75" />
    <g className={live ? 'tm-fetch-drop' : undefined}>
      <path d="M12 4v10.5" />
      <path d="M8.5 11.2L12 14.8l3.5-3.6" />
    </g>
  </svg>
);

const ImageSearchIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="image_search">
    <path d="M4.5 8.5V6.2a1.8 1.8 0 0 1 1.8-1.8h2.2" strokeOpacity="0.75" />
    <path d="M15.5 4.4h2.2a1.8 1.8 0 0 1 1.8 1.8v2.3" strokeOpacity="0.75" />
    <path d="M19.5 15.5v2.2a1.8 1.8 0 0 1-1.8 1.8h-2.2" strokeOpacity="0.75" />
    <path d="M8.5 19.5H6.3a1.8 1.8 0 0 1-1.8-1.8v-2.2" strokeOpacity="0.75" />
    <circle cx="12" cy="12" r="3" className={live ? 'tm-lens-pulse' : undefined} />
  </svg>
);

const PythonIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="python">
    <path d="M8.2 7.2L3.5 12l4.7 4.8" />
    <path d="M15.8 7.2L20.5 12l-4.7 4.8" />
    <path d="M13.8 5.2L10.2 18.8" className={live ? 'tm-code-slash' : undefined} />
  </svg>
);

const ShellIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="shell">
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.5" strokeOpacity="0.5" />
    <path d="M7.5 9.5L10.5 12l-3 2.5" />
    <path d="M12.5 14.5h4" className={live ? 'tm-cursor-blink' : undefined} />
  </svg>
);

const CodemodeIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="codemode">
    <path d="M8.5 5.5C6.8 5.5 6.5 6.5 6.5 8v2c0 1.2-.8 2-1.8 2 1 0 1.8.8 1.8 2v2c0 1.5.3 2.5 2 2.5" />
    <path d="M15.5 5.5c1.7 0 2 1 2 2.5v2c0 1.2.8 2 1.8 2-1 0-1.8.8-1.8 2v2c0 1.5-.3 2.5-2 2.5" />
    <path d="M10.5 12h3" className={live ? 'tm-code-slash' : undefined} />
  </svg>
);

const ReadFileIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="read_file">
    <path d="M6.5 3.5h7.8L18.5 7.7V19a1.5 1.5 0 0 1-1.5 1.5h-10.5A1.5 1.5 0 0 1 5 19V5a1.5 1.5 0 0 1 1.5-1.5Z" strokeOpacity="0.65" />
    <path d="M8.5 10h7" strokeOpacity="0.45" />
    <path d="M8.5 13.5h5.2" strokeOpacity="0.45" />
    <path d="M8.5 17h6" strokeOpacity="0.45" />
    {live && <path d="M7 9h10" className="tm-scan-beam" />}
  </svg>
);

const WriteFileIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="write_file">
    <path d="M4.5 19.5h15" strokeOpacity="0.35" />
    <path d="M4.5 19.5h15" className={live ? 'tm-ink-line' : undefined} strokeDasharray="16" />
    <path d="M14.2 5.2l4.6 4.6-8.6 8.6-4.9.9.9-4.9 8-9.2Z" />
  </svg>
);

const EditFileIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="edit_file">
    <path d="M11.5 4.5H6a1.8 1.8 0 0 0-1.8 1.8v11.7A1.8 1.8 0 0 0 6 19.8h11.7a1.8 1.8 0 0 0 1.8-1.8v-5.5" strokeOpacity="0.6" />
    <path
      d="M17.2 4.2a2.1 2.1 0 0 1 3 3l-8.4 8.4-3.7.8.8-3.7 8.3-8.5Z"
      className={live ? 'tm-code-slash' : undefined}
    />
  </svg>
);

const DeleteFileIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="delete_file">
    <path d="M4.5 7h15" />
    <path d="M9.5 7V5a1 1 0 0 1 1-1h3a1 1 0 0 1 1 1v2" />
    <path d="M6.8 7l.8 11.6a1.6 1.6 0 0 0 1.6 1.4h5.6a1.6 1.6 0 0 0 1.6-1.4L17.2 7" strokeOpacity="0.75" />
    <path d="M10.2 11v5M13.8 11v5" strokeOpacity="0.55" className={live ? 'tm-code-slash' : undefined} />
  </svg>
);

const FilesIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="files">
    <path d="M3.5 7.5A1.8 1.8 0 0 1 5.3 5.7h4l1.8 2h7.6a1.8 1.8 0 0 1 1.8 1.8v8.2a1.8 1.8 0 0 1-1.8 1.8H5.3a1.8 1.8 0 0 1-1.8-1.8V7.5Z" strokeOpacity="0.7" />
    <path d="M8 13.5h8" className={live ? 'tm-wave-1' : undefined} />
    <path d="M8 16.5h5" className={live ? 'tm-wave-2' : undefined} />
  </svg>
);

const TreeIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="tree">
    <path d="M6.5 4.5v13a1.5 1.5 0 0 0 1.5 1.5h3" strokeOpacity="0.55" />
    <path d="M6.5 10.5h4.5" strokeOpacity="0.55" />
    <rect x="4.2" y="3" width="4.6" height="3.2" rx="0.9" className={live ? 'tm-wave-1' : undefined} />
    <rect x="11.5" y="8.9" width="7.8" height="3.2" rx="0.9" className={live ? 'tm-wave-2' : undefined} />
    <rect x="11.5" y="17.2" width="6.2" height="3.2" rx="0.9" className={live ? 'tm-wave-3' : undefined} />
  </svg>
);

const PreviewIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="preview">
    <rect x="3.5" y="4.5" width="17" height="15" rx="2.4" strokeOpacity="0.55" />
    <path d="M3.5 8.5h17" strokeOpacity="0.35" />
    <path
      d="M10.4 11.4l4.6 2.6-4.6 2.6v-5.2Z"
      fill="currentColor"
      fillOpacity="0.22"
      className={live ? 'tm-lens-pulse' : undefined}
    />
  </svg>
);

const SkillIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="skill">
    <path d="M3.5 6.2a2 2 0 0 1 2-1.7h4.2A2.3 2.3 0 0 1 12 6.8v12.4a1.8 1.8 0 0 0-1.8-1.6H5.5a2 2 0 0 1-2-2V6.2Z" strokeOpacity="0.7" />
    <path d="M20.5 6.2a2 2 0 0 0-2-1.7h-4.2A2.3 2.3 0 0 0 12 6.8v12.4a1.8 1.8 0 0 1 1.8-1.6h4.7a2 2 0 0 0 2-2V6.2Z" strokeOpacity="0.7" />
    <path d="M12 6.8c2.2-1.8 5.2-1.8 6.5-1.2" className={live ? 'tm-wave-1' : undefined} />
  </svg>
);

const MemoryIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="memory">
    <path d="M12 5.4L6.2 15.8h11.6L12 5.4Z" strokeOpacity="0.38" />
    <circle cx="12" cy="5.4" r="2" className={live ? 'tm-wave-1' : undefined} />
    <circle cx="6.2" cy="16.2" r="2" className={live ? 'tm-wave-2' : undefined} />
    <circle cx="17.8" cy="16.2" r="2" className={live ? 'tm-wave-3' : undefined} />
  </svg>
);

const CalendarIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="calendar">
    <rect x="3.5" y="5" width="17" height="15.5" rx="2.2" strokeOpacity="0.65" />
    <path d="M8 3.2v3.2M16 3.2v3.2M3.5 9.8h17" strokeOpacity="0.65" />
    <rect x="8.8" y="13" width="6.4" height="3.8" rx="1" className={live ? 'tm-lens-pulse' : undefined} />
  </svg>
);

const NotesIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="notes">
    <path d="M5.5 3.8h13a1.5 1.5 0 0 1 1.5 1.5v9.8L15.1 20H5.5A1.5 1.5 0 0 1 4 18.5V5.3a1.5 1.5 0 0 1 1.5-1.5Z" strokeOpacity="0.65" />
    <path d="M15 20v-4.2a.8.8 0 0 1 .8-.8H20" strokeOpacity="0.55" />
    <path d="M8 9.2h8" className={live ? 'tm-wave-1' : undefined} />
    <path d="M8 13h5.5" className={live ? 'tm-wave-2' : undefined} />
  </svg>
);

const HistoryIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="history">
    <path d="M4.2 12a7.8 7.8 0 1 0 2.1-5.4L4.2 8.8" strokeOpacity="0.72" />
    <path d="M4.2 4.8v4h4" strokeOpacity="0.72" />
    <path d="M12 8v4.2l2.8 1.8" className={live ? 'tm-clock-sweep' : undefined} />
  </svg>
);

const DiagnosticsIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="diagnostics">
    <path
      d="M2.5 12h4.2l2.1-5.5 3.6 11 2.4-7.5 1.9 2h4.8"
      className={live ? 'tm-ecg-trace' : undefined}
      strokeDasharray={live ? '36' : undefined}
    />
  </svg>
);

const SpreadsheetIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="spreadsheet">
    <rect x="4" y="4" width="16" height="16" rx="2" strokeOpacity="0.65" />
    <path d="M4 9.5h16M10 9.5V20" strokeOpacity="0.45" />
    <path d="M13 13.2h4.2" className={live ? 'tm-wave-1' : undefined} />
    <path d="M13 16.6h3" className={live ? 'tm-wave-2' : undefined} />
  </svg>
);

const SlidesIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="slides">
    <rect x="3" y="4.5" width="18" height="12" rx="2" strokeOpacity="0.65" />
    <path d="M12 16.5V20M8.5 20h7" strokeOpacity="0.55" />
    <path d="M7.5 12.2l2.6-2.5 2.4 2 3.8-3.4" className={live ? 'tm-wave-1' : undefined} />
  </svg>
);

const SparkIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="spark">
    <path d="M4 8h10M18 8h2M4 16h4M12 16h8" strokeOpacity="0.7" />
    <circle cx="16" cy="8" r="2" className={live ? 'tm-wave-1' : undefined} />
    <circle cx="10" cy="16" r="2" className={live ? 'tm-wave-2' : undefined} />
  </svg>
);

const MathIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="math">
    <path
      d="M18 5.5H6.8l5.6 6.5-5.6 6.5H18"
      className={live ? 'tm-ecg-trace' : undefined}
      strokeDasharray={live ? '44' : undefined}
    />
  </svg>
);

const GenericToolIcon: React.FC<MotionIconProps> = ({ size = 14, live, className }) => (
  <svg {...baseSvgProps(size, className, live)} data-icon="generic">
    <polygon
      points="12 3.5 19.4 7.8 19.4 16.2 12 20.5 4.6 16.2 4.6 7.8"
      strokeOpacity="0.55"
    />
    <circle cx="12" cy="12" r="2.2" className={live ? 'tm-lens-pulse' : undefined} />
  </svg>
);

const ErrorIcon: React.FC<MotionIconProps> = ({ size = 14, className }) => (
  <svg {...baseSvgProps(size, className, false)} data-icon="error">
    <circle cx="12" cy="12" r="9" />
    <path d="M12 8.2v4.6" />
    <circle cx="12" cy="16" r="0.8" fill="currentColor" stroke="none" />
  </svg>
);

const EXACT_TOOL_ICONS: Record<string, ToolIconKind> = {
  web_search: 'web_search',
  web_fetch: 'web_fetch',
  image_search: 'image_search',
  run_python: 'python',
  run_shell: 'shell',
  run_file: 'shell',
  run_command: 'shell',
  manage_process: 'shell',
  codemode: 'codemode',
  delete_file: 'delete_file',
  delete: 'delete_file',
  remove: 'delete_file',
  list_files: 'files',
  ls: 'files',
  list: 'files',
  glob: 'search',
  workspace_tree: 'tree',
  tree: 'tree',
  list_dir: 'tree',
  grep: 'search',
  search: 'search',
  preview_app: 'preview',
  preview_file: 'preview',
  read_skill: 'skill',
  read_project_file: 'project_file',
  memory: 'memory',
  calendar: 'calendar',
  notes: 'notes',
  search_chats: 'history',
  read_diagnostics: 'diagnostics',
  create_pdf: 'pdf',
  create_docx: 'doc',
  create_document: 'doc',
  write_docx: 'doc',
  create_xlsx: 'spreadsheet',
  create_spreadsheet: 'spreadsheet',
  write_xlsx: 'spreadsheet',
  create_pptx: 'slides',
  create_slides: 'slides',
  write_pptx: 'slides',
  prompt_enhancer: 'spark',
  math_solver: 'math',
  edit_file: 'edit_file',
  edit: 'edit_file',
  patch: 'edit_file',
  apply_patch: 'edit_file',
};

function iconKindForSubjectExt(subject: string, fallback: 'read_file' | 'write_file'): ToolIconKind {
  const ext = subject.split('?')[0].split('.').pop()?.toLowerCase() || '';
  if (ext === 'xls' || ext === 'xlsx' || ext === 'csv' || ext === 'tsv') return 'spreadsheet';
  if (ext === 'ppt' || ext === 'pptx' || ext === 'key') return 'slides';
  return fallback;
}

export function resolveToolIconKind(toolName: string, subject = ''): ToolIconKind {
  const name = (toolName || '').toLowerCase();
  if (name === 'manage_file') return subject.toLowerCase().startsWith('delete') ? 'delete_file' : 'files';
  if (name === 'read_file' || name === 'read') return iconKindForSubjectExt(subject, 'read_file');
  if (name === 'write_file' || name === 'write') return iconKindForSubjectExt(subject, 'write_file');
  return EXACT_TOOL_ICONS[name] ?? 'generic';
}

export const ToolMotionIcon: React.FC<{
  kind: ToolIconKind;
  size?: number;
  live?: boolean;
  className?: string;
}> = ({ kind, size = 14, live = false, className }) => {
  switch (kind) {
    case 'thinking':
      return <ThinkingMotionIcon size={size} live={live} className={className} />;
    case 'search':
      return <SearchIcon size={size} live={live} className={className} />;
    case 'web_search':
      return <SpinningGlobe size={size} spinning={live} className={className} />;
    case 'web_fetch':
      return <WebFetchIcon size={size} live={live} className={className} />;
    case 'image_search':
      return <ImageSearchIcon size={size} live={live} className={className} />;
    case 'python':
      return <PythonIcon size={size} live={live} className={className} />;
    case 'shell':
      return <ShellIcon size={size} live={live} className={className} />;
    case 'codemode':
      return <CodemodeIcon size={size} live={live} className={className} />;
    case 'read_file':
    case 'project_file':
    case 'pdf':
      return <ReadFileIcon size={size} live={live} className={className} />;
    case 'write_file':
    case 'doc':
      return <WriteFileIcon size={size} live={live} className={className} />;
    case 'edit_file':
      return <EditFileIcon size={size} live={live} className={className} />;
    case 'delete_file':
      return <DeleteFileIcon size={size} live={live} className={className} />;
    case 'files':
      return <FilesIcon size={size} live={live} className={className} />;
    case 'tree':
      return <TreeIcon size={size} live={live} className={className} />;
    case 'preview':
      return <PreviewIcon size={size} live={live} className={className} />;
    case 'skill':
      return <SkillIcon size={size} live={live} className={className} />;
    case 'memory':
      return <MemoryIcon size={size} live={live} className={className} />;
    case 'calendar':
      return <CalendarIcon size={size} live={live} className={className} />;
    case 'notes':
      return <NotesIcon size={size} live={live} className={className} />;
    case 'history':
      return <HistoryIcon size={size} live={live} className={className} />;
    case 'diagnostics':
      return <DiagnosticsIcon size={size} live={live} className={className} />;
    case 'spreadsheet':
      return <SpreadsheetIcon size={size} live={live} className={className} />;
    case 'slides':
      return <SlidesIcon size={size} live={live} className={className} />;
    case 'spark':
      return <SparkIcon size={size} live={live} className={className} />;
    case 'math':
      return <MathIcon size={size} live={live} className={className} />;
    case 'error':
      return <ErrorIcon size={size} className={className} />;
    default:
      return <GenericToolIcon size={size} live={live} className={className} />;
  }
};
