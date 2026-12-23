/**
 * The fenced-code card: syntax highlighting, wrap/download/copy controls, and
 * the clean document card used for prose that a model fenced as ```text.
 */
import React, { useState, useMemo, useRef, useEffect, memo } from 'react';
import { WrapText, Download, Check, Copy, FileCode2, ChevronDown } from 'lucide-react';
import { parseFenceInfo } from '../../markdown/fenceInfo';
import { isProseLikeCodeBlock } from '../../markdown/prose';
import { useTranslation } from '../../lib/translations';
import { useAppearance } from '../../lib/appearance';
import type { DiffMarkers } from '../../lib/appearance';
import { copyText } from '../../utils/clipboard';

const C = (varName: string, fallback: string) => `var(${varName}, ${fallback})`;

const HTML_TOKEN_RE = /(<!--[\s\S]*?-->)|(<[\/]?([a-zA-Z0-9:-]+)([^>]*)>)/g;
const HTML_ATTR_RE = /\s*([a-zA-Z0-9:-]+)(?:=("[^"]*"|'[^']*'|{[^}]+}))?/g;

function highlightHTML(code: string): React.ReactNode[] {
  HTML_TOKEN_RE.lastIndex = 0;
  let lastIndex = 0;
  const nodes: React.ReactNode[] = [];
  let match;
  let key = 0;

  while ((match = HTML_TOKEN_RE.exec(code)) !== null) {
    const textBefore = code.slice(lastIndex, match.index);
    if (textBefore) {
      nodes.push(<span key={`text-${key++}`} style={{ color: C('--code-text', '#1c1c1e') }}>{textBefore}</span>);
    }

    const [, comment, tag, tagName, tagAttrs] = match;
    if (comment) {
      nodes.push(<span key={`comment-${key++}`} style={{ color: C('--code-comment', '#8e8e93'), fontStyle: 'italic' }}>{comment}</span>);
    } else if (tag) {
      const tagContent: React.ReactNode[] = [];
      let tagKey = 0;

      const isClosing = tag.startsWith('</');
      const isSelfClosing = tag.endsWith('/>');

      tagContent.push(<span key={`br-${tagKey++}`} style={{ color: C('--code-comment', '#8e8e93') }}>{isClosing ? '</' : '<'}</span>);
      tagContent.push(<span key={`name-${tagKey++}`} style={{ color: C('--code-function', '#1c1c1e'), fontWeight: '600' }}>{tagName}</span>);

      if (tagAttrs) {
        HTML_ATTR_RE.lastIndex = 0;
        let attrMatch;
        let lastAttrIndex = 0;

        while ((attrMatch = HTML_ATTR_RE.exec(tagAttrs)) !== null) {
          const spaceBefore = tagAttrs.slice(lastAttrIndex, attrMatch.index);
          if (spaceBefore) {
            tagContent.push(<span key={`attr-space-${tagKey++}`} style={{ color: C('--code-comment', '#8e8e93') }}>{spaceBefore}</span>);
          }

          const [, attrName, attrVal] = attrMatch;
          tagContent.push(<span key={`attr-name-${tagKey++}`} style={{ color: C('--code-keyword', '#000000') }}>{attrName}</span>);

          if (attrVal) {
            tagContent.push(<span key={`attr-eq-${tagKey++}`} style={{ color: C('--code-comment', '#8e8e93') }}>=</span>);
            tagContent.push(<span key={`attr-val-${tagKey++}`} style={{ color: C('--code-string', '#3a3a3c') }}>{attrVal}</span>);
          }

          lastAttrIndex = HTML_ATTR_RE.lastIndex;
        }

        const remainingAttrs = tagAttrs.slice(lastAttrIndex);
        if (remainingAttrs) {
          tagContent.push(<span key={`attr-rem-${tagKey++}`} style={{ color: C('--code-comment', '#8e8e93') }}>{remainingAttrs}</span>);
        }
      }

      tagContent.push(<span key={`br-close-${tagKey++}`} style={{ color: C('--code-comment', '#8e8e93') }}>{isSelfClosing ? '/>' : '>'}</span>);
      nodes.push(<span key={`tag-${key++}`}>{tagContent}</span>);
    }

    lastIndex = HTML_TOKEN_RE.lastIndex;
  }

  const textAfter = code.slice(lastIndex);
  if (textAfter) {
    nodes.push(<span key={`text-end-${key++}`} style={{ color: C('--code-text', '#1c1c1e') }}>{textAfter}</span>);
  }

  return nodes;
}

function highlightDiff(code: string, markers: DiffMarkers): React.ReactNode[] {
  const lines = code.split('\n');
  return lines.map((line, idx) => {
    const isAdd = line.startsWith('+') && !line.startsWith('+++');
    const isRemove = line.startsWith('-') && !line.startsWith('---');
    const isHeader = line.startsWith('@@') || line.startsWith('diff --git') || line.startsWith('index ');

    let style = { color: C('--code-text', '#1c1c1e') };
    let bgClass = '';

    if (markers === 'color') {
      if (isAdd) {
        style = { color: '#10b981' };
        bgClass = 'bg-emerald-500/10 dark:bg-emerald-950/30';
      } else if (isRemove) {
        style = { color: '#f43f5e' };
        bgClass = 'bg-rose-500/10 dark:bg-rose-950/30';
      } else if (isHeader) {
        style = { color: '#38bdf8' };
        bgClass = 'font-semibold opacity-90';
      }
    } else if (isHeader) {
      bgClass = 'font-semibold opacity-90';
    }

    return (
      <div key={idx} className={`block px-1 -mx-1 rounded-xs ${bgClass}`} style={style}>
        {line || ' '}
      </div>
    );
  });
}

/**
 * Tokenising the same snippet again on every parent render is pure waste: the
 * output is a pure function of (code, language) and React elements are
 * immutable, so the node array can be reused verbatim.
 */
const HIGHLIGHT_CACHE = new Map<string, React.ReactNode>();
const HIGHLIGHT_CACHE_MAX = 200;

export function highlightCode(code: string, language: string, diffMarkers: DiffMarkers = 'color'): React.ReactNode {
  if (typeof code !== 'string') return String(code);

  const key = `${(language || '').toLowerCase()}\u0000${diffMarkers}\u0000${code}`;
  const cached = HIGHLIGHT_CACHE.get(key);
  if (cached !== undefined) return cached;

  const result = computeHighlight(code, language, diffMarkers);

  if (HIGHLIGHT_CACHE.size >= HIGHLIGHT_CACHE_MAX) {
    const oldest = HIGHLIGHT_CACHE.keys().next().value;
    if (oldest !== undefined) HIGHLIGHT_CACHE.delete(oldest);
  }
  HIGHLIGHT_CACHE.set(key, result);
  return result;
}

const JSON_TOKEN_RE = /(\/\/.*|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*")\s*(?=:)|("(?:\\.|[^"\\])*")|\b(true|false|null)\b|\b(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g;

function highlightJSON(code: string): React.ReactNode[] {
  JSON_TOKEN_RE.lastIndex = 0;
  let lastIndex = 0;
  const nodes: React.ReactNode[] = [];
  let match;
  let key = 0;

  while ((match = JSON_TOKEN_RE.exec(code)) !== null) {
    const textBefore = code.slice(lastIndex, match.index);
    if (textBefore) {
      nodes.push(<span key={`text-${key++}`} style={{ color: C('--code-text', '#1c1c1e') }}>{textBefore}</span>);
    }
    const [, comment, propKey, strVal, boolNull, numVal] = match;
    if (comment) {
      nodes.push(<span key={`comment-${key++}`} style={{ color: C('--code-comment', '#8e8e93'), fontStyle: 'italic' }}>{comment}</span>);
    } else if (propKey) {
      nodes.push(<span key={`key-${key++}`} style={{ color: C('--code-keyword', '#000000'), fontWeight: '600' }}>{propKey}</span>);
    } else if (strVal) {
      nodes.push(<span key={`str-${key++}`} style={{ color: C('--code-string', '#3a3a3c') }}>{strVal}</span>);
    } else if (boolNull) {
      nodes.push(<span key={`kw-${key++}`} style={{ color: C('--code-type', '#3a3a3c'), fontWeight: '600' }}>{boolNull}</span>);
    } else if (numVal) {
      nodes.push(<span key={`num-${key++}`} style={{ color: C('--code-number', '#3a3a3c') }}>{numVal}</span>);
    }
    lastIndex = JSON_TOKEN_RE.lastIndex;
  }

  const textAfter = code.slice(lastIndex);
  if (textAfter) {
    nodes.push(<span key={`text-end-${key++}`} style={{ color: C('--code-text', '#1c1c1e') }}>{textAfter}</span>);
  }
  return nodes;
}

const HASH_COMMENT_LANGS = new Set([
  'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'fish', 'yaml', 'yml',
  'toml', 'rb', 'ruby', 'r', 'perl', 'pl', 'make', 'makefile', 'dockerfile',
  'docker', 'conf', 'ini', 'env', 'awk', 'ps1', 'powershell', 'coffee',
]);

const DASH_COMMENT_LANGS = new Set([
  'sql', 'postgresql', 'postgres', 'mysql', 'sqlite', 'lua', 'hs', 'haskell', 'ada', 'elm', 'vhdl',
]);

// Scope comment markers to the language family so `i--` / `#privateField` in
// JS/TS/Rust/C/CSS are never falsely highlighted as italic comments.
const SHARED_CODE_BODY_PATTERN =
  '("""[\\s\\S]*?"""|\'\'\'[\\s\\S]*?\'\'\'|"(?:\\\\.|[^"\\\\])*"|\'(?:\\\\.|[^\'\\\\])*\'|`(?:\\\\.|[^`\\\\])*`)' +
  '|\\b(const|let|var|function|def|fn|pub|struct|enum|impl|trait|class|interface|type|extends|implements|new|this|super|return|yield|if|elif|else|match|case|switch|for|while|loop|do|break|continue|export|import|from|as|default|async|await|try|catch|except|finally|throw|raise|debugger|public|private|protected|readonly|static|final|abstract|override|mut|ref|unsafe|where|select|insert|update|delete|join|on|group|by|having|order|limit|union|into|values|table|view|index|drop|alter|create|null|nil|true|false|True|False|None|self|Some|None|Ok|Err|and|or|not|is|in|assert|with|lambda|pass|global|nonlocal)\\b' +
  '|\\b([a-zA-Z_$][a-zA-Z0-9_$]*)(?=\\s*\\()' +
  '|\\b(\\d+(?:\\.\\d+)?(?:[eE][+-]?\\d+)?)\\b' +
  '|\\b(string|number|boolean|bool|int|i32|i64|u32|u64|usize|f32|f64|float|double|char|void|never|unknown|any|React|useState|useEffect|useMemo|useCallback|useRef|Array|Object|String|Number|Boolean|Function|Promise|Error|Map|Set|Console|console|Vec|Option|Result)\\b';

const HASH_CODE_RE = new RegExp(`(#.*)|${SHARED_CODE_BODY_PATTERN}`, 'g');
const DASH_CODE_RE = new RegExp(`(--.*|\\/\\*[\\s\\S]*?\\*\\/)|${SHARED_CODE_BODY_PATTERN}`, 'g');
const SLASH_CODE_RE = new RegExp(`(\\/\\/.*|\\/\\*[\\s\\S]*?\\*\\/)|${SHARED_CODE_BODY_PATTERN}`, 'g');

function computeHighlight(code: string, language: string, diffMarkers: DiffMarkers): React.ReactNode {
  const lowerLang = (language || '').toLowerCase().trim();

  if (lowerLang === 'html' || lowerLang === 'xml' || lowerLang === 'svg') {
    return <>{highlightHTML(code)}</>;
  }

  if (lowerLang === 'diff') {
    return <>{highlightDiff(code, diffMarkers)}</>;
  }

  if (lowerLang === 'json' || lowerLang === 'jsonc') {
    return <>{highlightJSON(code)}</>;
  }

  const regex = HASH_COMMENT_LANGS.has(lowerLang)
    ? HASH_CODE_RE
    : DASH_COMMENT_LANGS.has(lowerLang)
      ? DASH_CODE_RE
      : SLASH_CODE_RE;
  regex.lastIndex = 0;

  let lastIndex = 0;
  const nodes: React.ReactNode[] = [];
  let match;
  let key = 0;

  while ((match = regex.exec(code)) !== null) {
    const textBefore = code.slice(lastIndex, match.index);
    if (textBefore) {
      nodes.push(<span key={`text-${key++}`} style={{ color: C('--code-text', '#1c1c1e') }}>{textBefore}</span>);
    }

    const [, comment, stringVal, keyword, funcName, numberVal, typeVal] = match;

    if (comment) {
      nodes.push(<span key={`comment-${key++}`} style={{ color: C('--code-comment', '#8e8e93'), fontStyle: 'italic' }}>{comment}</span>);
    } else if (stringVal) {
      nodes.push(<span key={`string-${key++}`} style={{ color: C('--code-string', '#3a3a3c') }}>{stringVal}</span>);
    } else if (keyword) {
      nodes.push(<span key={`keyword-${key++}`} style={{ color: C('--code-keyword', '#000000'), fontWeight: '600' }}>{keyword}</span>);
    } else if (funcName) {
      nodes.push(<span key={`func-${key++}`} style={{ color: C('--code-function', '#1c1c1e') }}>{funcName}</span>);
    } else if (numberVal) {
      nodes.push(<span key={`number-${key++}`} style={{ color: C('--code-number', '#3a3a3c') }}>{numberVal}</span>);
    } else if (typeVal) {
      nodes.push(<span key={`type-${key++}`} style={{ color: C('--code-type', '#3a3a3c') }}>{typeVal}</span>);
    }

    lastIndex = regex.lastIndex;
  }

  const textAfter = code.slice(lastIndex);
  if (textAfter) {
    nodes.push(<span key={`text-end-${key++}`} style={{ color: C('--code-text', '#1c1c1e') }}>{textAfter}</span>);
  }

  return <>{nodes}</>;
}

interface CodeBlockProps {
  code: string;
  language?: string;
}

const SUBJECT_LINE_RE = /^subject\s*:\s*(.+)$/is;
const LIST_ITEM_RE = /^([*\-•]|\d+[.)]|👉|👍|✅|📌)\s?/;
const LIST_BULLET_PREFIX_RE = /^([*\-•]\s+|\d+[.)]\s+|[👉👍✅📌]\s*)/;

/**
 * Plain document card for emails, copy, letters, and messages.
 */
export const TextBlock = ({ code, label }: { code: string; label?: string }) => {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);
  const handleCopy = async () => {
    const copied = await copyText((code || '').trim());
    setCopyState(copied ? 'copied' : 'failed');
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopyState('idle'), 2000);
  };

  const blocks = useMemo(() => {
    const raw = (code || '').replace(/\r\n/g, '\n').trim();
    return raw.split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  }, [code]);

  const renderBlock = (block: string, idx: number) => {
    const subjectMatch = block.match(SUBJECT_LINE_RE);
    if (subjectMatch && idx === 0) {
      return (
        <div key={idx} className="pb-3 mb-3">
          <div className="text-[11px] font-semibold text-[var(--color-text-tertiary)] mb-1 font-sans">Subject</div>
          <div className="text-[15px] font-semibold leading-relaxed text-[var(--color-text-primary)] font-sans">{subjectMatch[1].trim()}</div>
        </div>
      );
    }
    const lines = block.split('\n').map((l) => l.trim()).filter(Boolean);
    const isList = lines.length > 0 && lines.every((l) => LIST_ITEM_RE.test(l));
    if (isList) {
      return (
        <ul key={idx} className="m-0 mb-3 pl-5 space-y-1 list-disc font-sans text-sm sm:text-[15px] leading-relaxed text-[var(--color-text-primary)]">
          {lines.map((l, li) => (
            <li key={li} className="pl-1">{l.replace(LIST_BULLET_PREFIX_RE, '')}</li>
          ))}
        </ul>
      );
    }
    return (
      <p key={idx} className="m-0 mb-3 last:mb-0 font-sans text-sm sm:text-[15px] leading-[1.75] text-[var(--color-text-primary)] whitespace-pre-wrap break-words">
        {block}
      </p>
    );
  };

  return (
    <div className="group/textblock relative my-4 rounded-xl bg-[var(--color-bg-secondary)]/45 px-5 py-4 text-left">
      <div className="flex items-center justify-between gap-2 mb-1">
        <span className="text-[11px] font-medium text-[var(--color-text-tertiary)] font-sans select-none">
          {label || 'Text'}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          title={copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Copy failed' : 'Copy text'}
          aria-label="Copy text"
          className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium font-sans text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] transition-colors cursor-pointer sm:opacity-0 sm:group-hover/textblock:opacity-100 focus-visible:opacity-100"
        >
          {copyState === 'copied'
            ? <Check size={12} className="text-emerald-500" />
            : <Copy size={12} className={copyState === 'failed' ? 'text-red-500' : undefined} />}
          <span className={copyState === 'failed' ? 'text-red-500' : undefined}>
            {copyState === 'copied' ? 'Copied' : copyState === 'failed' ? 'Copy failed' : 'Copy'}
          </span>
        </button>
      </div>
      <div>{blocks.map(renderBlock)}</div>
    </div>
  );
};

const PLAIN_CODE_LANGUAGES = new Set(['markdown', 'md', 'text', 'txt', 'plain', 'plaintext', 'code', '']);
const GENERIC_CODE_LANGUAGES = new Set(['', 'text', 'txt', 'plain', 'plaintext', 'code']);
const COLLAPSE_AFTER_LINES = 45;
const PREVIEW_LINES = 30;
const SUBJECT_HEADER_RE = /^subject\s*:/im;

function codeDownloadName(info: string, language: string): string {
  const { filename, language: inferred } = parseFenceInfo(info);
  if (filename) return filename.split('/').pop() || filename;
  const ext = language && language.length <= 6 ? language : (inferred || 'txt');
  return `snippet.${ext.replace(/[^a-z0-9]/gi, '') || 'txt'}`;
}

const CodeBlockImpl = ({ code, language = '' }: CodeBlockProps) => {
  const { t } = useTranslation();
  const { diffMarkers } = useAppearance();
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);
  const [wrapLines, setWrapLines] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const { language: fenceLang, filename } = parseFenceInfo(language);
  const normalizedLang = fenceLang.toLowerCase().trim();
  const displayLanguage = GENERIC_CODE_LANGUAGES.has(normalizedLang) ? 'code' : (fenceLang || language);

  const lineCount = useMemo(() => {
    return code ? code.split('\n').length : 1;
  }, [code]);

  // Long listings are collapsed to a preview so one 300-line file never
  // buries the explanation around it. The user opts back in with one click.
  const isCollapsible = lineCount > COLLAPSE_AFTER_LINES;
  const visibleCode = useMemo(() => {
    if (!isCollapsible || expanded) return code;
    return code.split('\n').slice(0, PREVIEW_LINES).join('\n');
  }, [code, isCollapsible, expanded]);

  // Emails / copy / prose fenced as text must never look like code. This sits
  // below every hook: a fence can flip between prose and code while it
  // streams, and an early return above them would change the hook order.
  if (isProseLikeCodeBlock(code, language)) {
    const label = SUBJECT_HEADER_RE.test(code) ? 'Email' : 'Text';
    return <TextBlock code={code} label={label} />;
  }

  const downloadName = codeDownloadName(language, displayLanguage);

  const handleCopy = async () => {
    const copied = await copyText(code);
    setCopyState(copied ? 'copied' : 'failed');
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopyState('idle'), 2000);
  };

  const handleDownload = () => {
    try {
      const blob = new Blob([code], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = downloadName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      console.warn('[MarkdownRenderers] Code download failed:', err);
    }
  };

  return (
    <div
      className="relative my-3.5 sm:my-4 rounded-2xl overflow-hidden select-text text-left group/code"
      style={{
        backgroundColor: C('--code-bg', '#ffffff'),
      }}
    >
      <div
        className="flex items-center justify-between gap-2 px-3.5 py-1.5 select-none"
        style={{
          backgroundColor: C('--code-header-bg', '#f5f5f5'),
        }}
      >
        <div className="flex min-w-0 items-center gap-2">
          {filename ? (
            <span className="flex min-w-0 items-center gap-1.5" title={filename}>
              <FileCode2 size={12} className="shrink-0 opacity-60" style={{ color: C('--code-comment', '#8e8e93') }} />
              <span className="truncate text-[11px] font-semibold tracking-wide font-mono" style={{ color: C('--code-comment', '#8e8e93') }}>
                {filename}
              </span>
            </span>
          ) : (
            <span className="truncate text-[11px] font-semibold lowercase tracking-wider font-sans" style={{ color: C('--code-comment', '#8e8e93') }}>
              {displayLanguage}
            </span>
          )}
          {lineCount > 3 && (
            <span className="shrink-0 text-[10px] font-medium opacity-50 font-sans" style={{ color: C('--code-comment', '#8e8e93') }}>
              · {lineCount} lines
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setWrapLines(prev => !prev)}
            className={`flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium font-sans transition-colors cursor-pointer ${
              wrapLines ? 'bg-[var(--color-bg-hover)] text-[var(--color-text-primary)]' : 'text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)]'
            }`}
            title={wrapLines ? 'Disable line wrap' : 'Enable line wrap'}
            aria-label="Toggle line wrap"
          >
            <WrapText size={12} className={wrapLines ? 'text-[var(--color-brand-primary)]' : ''} />
            <span className="hidden sm:inline">{wrapLines ? 'Wrapped' : 'Wrap'}</span>
          </button>

          <button
            type="button"
            onClick={handleDownload}
            className="flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium font-sans text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] transition-colors cursor-pointer"
            title={`Download ${downloadName}`}
            aria-label="Download code"
          >
            <Download size={12} className="shrink-0" />
            <span className="hidden sm:inline">Save</span>
          </button>

          <button
            type="button"
            onClick={handleCopy}
            className="flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium font-sans text-[var(--color-text-tertiary)] hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] transition-colors cursor-pointer"
            title={t('md.copyCode')}
            aria-label={t('md.copyCode')}
          >
            {copyState === 'copied' ? (
              <>
                <Check size={12} className="shrink-0 text-emerald-500" />
                <span className="text-emerald-500 font-semibold">{t('md.copied')}</span>
              </>
            ) : copyState === 'failed' ? (
              <>
                <Copy size={12} className="shrink-0 text-red-500" />
                <span className="text-red-500 font-semibold">{t('md.copyFailed')}</span>
              </>
            ) : (
              <>
                <Copy size={12} className="shrink-0" />
                <span>{t('chat.copy')}</span>
              </>
            )}
          </button>
        </div>
      </div>
      <div className="px-4 py-3 overflow-x-auto custom-scrollbar touch-scroll-x leading-relaxed">
        <pre className={`m-0 p-0 border-none overflow-visible ${wrapLines ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'}`} style={{ background: 'transparent', border: 'none', padding: 0, margin: 0 }}>
          <code
            className={`block select-text m-0 p-0 font-mono text-[length:var(--code-font-size,14px)] leading-[1.7] ${wrapLines ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'}`}
            style={{ color: C('--code-text', '#1c1c1e'), background: 'transparent', border: 'none', padding: 0, margin: 0 }}
          >
            {PLAIN_CODE_LANGUAGES.has(normalizedLang) ? (
              <span style={{ color: C('--code-text', '#1c1c1e') }}>{visibleCode}</span>
            ) : (
              highlightCode(visibleCode, displayLanguage, diffMarkers)
            )}
          </code>
        </pre>
        {isCollapsible && !expanded && (
          <div className="relative mt-2">
            <div
              className="pointer-events-none absolute -top-10 left-0 right-0 h-10"
              style={{ background: `linear-gradient(to bottom, transparent, ${C('--code-bg', '#ffffff')})` }}
            />
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="relative z-10 flex items-center gap-1.5 mx-auto px-3 py-1.5 rounded-lg text-[11px] font-semibold font-sans text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] bg-[var(--color-bg-secondary)]/70 hover:bg-[var(--color-bg-hover)] transition-colors cursor-pointer"
            >
              <ChevronDown size={12} />
              Show all {lineCount} lines
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

/**
 * A completed code block is a pure function of (code, language). Memoizing it
 * means a parent re-render no longer re-tokenises every snippet on the page.
 */
export const CodeBlock = memo(
  CodeBlockImpl,
  (previous, next) => previous.code === next.code && previous.language === next.language
);
