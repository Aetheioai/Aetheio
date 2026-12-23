import React, { useMemo, useState, useContext } from 'react';
import { Check, Keyboard, CornerDownLeft } from 'lucide-react';
import { cn } from '../lib/utils';
import { RenderContext } from './RenderContext';

/** Interactive multiple-choice card rendered from ```options fences; tapping prefills/sends via event. */
interface ParsedOptions {
  question: string;
  options: Array<{ label: string; description?: string }>;
}

function parseOptionsFence(code: string): ParsedOptions | null {
  const lines = code.split('\n').map((l) => l.trim()).filter(Boolean);
  let question = '';
  const options: ParsedOptions['options'] = [];

  for (const line of lines) {
    const qMatch = line.match(/^question\s*:\s*(.+)$/i);
    if (qMatch) {
      question = qMatch[1].trim();
      continue;
    }
    const optMatch = line.match(/^[-*•]\s+(.+)$/);
    if (optMatch) {
      const raw = optMatch[1].trim();
      const colonIdx = raw.indexOf(':');
      if (colonIdx > 0 && colonIdx < raw.length - 1) {
        options.push({
          label: raw.slice(0, colonIdx).trim(),
          description: raw.slice(colonIdx + 1).trim(),
        });
      } else {
        options.push({ label: raw.replace(/:\s*$/, '').trim() });
      }
    }
  }

  if (options.length < 2 || options.length > 8) return null;
  return { question, options };
}

const OPTIONS_PICK_EVENT = 'aetheio-options-pick';

function dispatchOptionPick(text: string) {
  window.dispatchEvent(new CustomEvent(OPTIONS_PICK_EVENT, { detail: { text } }));
}

const OPTIONS_ANSWERED_KEY = 'aetheio_options_answered';

function getAnsweredMap(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(OPTIONS_ANSWERED_KEY) || '{}');
  } catch {
    return {};
  }
}

const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'];

export const OptionsRenderer: React.FC<{ code: string }> = ({ code }) => {
  const { isStreaming, messageId } = useContext(RenderContext);
  const parsed = useMemo(() => parseOptionsFence(code), [code]);
  const [picked, setPicked] = useState<string | null>(null);
  const answeredMap = useMemo(getAnsweredMap, [messageId]);

  if (!parsed) {
    return (
      <pre className="whitespace-pre-wrap text-[13px] text-[var(--color-text-secondary)] my-2 font-mono">
        {code}
      </pre>
    );
  }

  const previousAnswer = messageId ? answeredMap[messageId] : undefined;

  const handlePick = (label: string) => {
    if (isStreaming || picked || previousAnswer) return;
    setPicked(label);
    if (messageId) {
      try {
        const map = getAnsweredMap();
        map[messageId] = label;
        localStorage.setItem(OPTIONS_ANSWERED_KEY, JSON.stringify(map));
      } catch { /* storage full/unavailable — pick still works this session */ }
    }
    dispatchOptionPick(label);
  };

  const disabled = Boolean(isStreaming || picked || previousAnswer);
  const shownPicked = picked || previousAnswer;

  return (
    <div
      className="my-3 rounded-2xl bg-[var(--color-bg-secondary)]/55 overflow-hidden select-none"
      role="group"
      aria-label={parsed.question || 'Choose an option'}
    >
      {parsed.question && (
        <div className="px-4 pt-3 pb-2 text-[13.5px] font-semibold text-[var(--color-text-primary)] flex items-start gap-2">
          <span className="mt-0.5 w-1.5 h-1.5 rounded-full bg-[var(--color-brand-primary)] shrink-0" aria-hidden />
          <span>{parsed.question}</span>
        </div>
      )}

      <div className="px-2.5 pb-2.5 flex flex-col gap-1.5" role="listbox" aria-label="Options">
        {parsed.options.map((opt, i) => {
          const isPicked = shownPicked === opt.label;
          return (
            <button
              key={i}
              type="button"
              role="option"
              aria-selected={isPicked}
              disabled={disabled && !isPicked}
              onClick={() => handlePick(opt.label)}
              className={cn(
                'group flex items-start gap-2.5 w-full text-left rounded-xl px-3 py-2.5 min-h-[44px] transition-all cursor-pointer',
                'border',
                isPicked
                  ? 'border-[var(--color-brand-primary)]/50 bg-[var(--color-brand-primary)]/10'
                  : 'border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)] hover:bg-[var(--color-bg-hover)] active:scale-[0.99]',
                disabled && !isPicked && 'opacity-50 cursor-default'
              )}
            >
              <span
                className={cn(
                  'shrink-0 mt-0.5 w-5 h-5 rounded-md grid place-items-center text-[10px] font-bold transition-colors',
                  isPicked
                    ? 'bg-[var(--color-brand-primary)] text-[var(--color-bg-primary)]'
                    : 'bg-[var(--color-bg-secondary)] text-[var(--color-text-tertiary)] group-hover:text-[var(--color-text-secondary)]'
                )}
                aria-hidden
              >
                {isPicked ? <Check size={12} strokeWidth={3} /> : OPTION_LETTERS[i]}
              </span>
              <span className="min-w-0 flex flex-col gap-0.5">
                <span className={cn(
                  'text-[13.5px] leading-snug',
                  isPicked ? 'font-semibold text-[var(--color-text-primary)]' : 'font-medium text-[var(--color-text-primary)]'
                )}>
                  {opt.label}
                </span>
                {opt.description && (
                  <span className="text-[12px] leading-snug text-[var(--color-text-secondary)]">
                    {opt.description}
                  </span>
                )}
              </span>
            </button>
          );
        })}

        <button
          type="button"
          disabled={disabled}
          onClick={() => dispatchOptionPick('')}
          className="group flex items-center gap-2.5 w-full text-left rounded-xl px-3 py-2 min-h-[40px] transition-all cursor-pointer text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] active:scale-[0.99]"
        >
          <span className="shrink-0 w-5 h-5 grid place-items-center" aria-hidden>
            <Keyboard size={14} />
          </span>
          <span className="text-[13px]">Type your own answer…</span>
          <CornerDownLeft size={12} className="ml-auto opacity-0 group-hover:opacity-60 transition-opacity" aria-hidden />
        </button>
      </div>
    </div>
  );
};
