/**
 * GitHub-flavoured callouts: > [!NOTE], > [!TIP], > [!IMPORTANT], > [!WARNING],
 * > [!CAUTION], > [!DANGER], > [!INFO], > [!SUCCESS], > [!QUESTION], plus the
 * teaching set (ANSWER, SUMMARY, TLDR, EXAMPLE, DEFINITION) that lets a model
 * box a result instead of burying it in a paragraph.
 *
 * The config table is deliberately data-only: adding a callout is one entry,
 * not a new branch in the renderer.
 */
import React, { useMemo } from 'react';
import { Info, Lightbulb, AlertCircle, AlertTriangle, ShieldAlert, HelpCircle, CheckCircle2, BookOpen } from 'lucide-react';
import { withoutNode } from './props';
interface AlertConfig {
  icon: React.ComponentType<{ size?: number; className?: string }>;
  title: string;
  bgClass: string;
  textClass: string;
  iconClass: string;
}

/**
 * Hue is reserved for status. A note is ink, a tip is success, an important
 * box is a warning and a caution is destructive, so the palette a model can
 * reach stays inside the app's four statuses.
 */
const NEUTRAL = {
  bgClass: 'bg-[var(--color-bg-secondary)]/60',
  textClass: 'text-[var(--color-text-primary)]',
  iconClass: 'text-[var(--color-text-secondary)]',
};
const SUCCESS = {
  bgClass: 'bg-emerald-500/5 dark:bg-emerald-500/10',
  textClass: 'text-emerald-700 dark:text-emerald-300',
  iconClass: 'text-emerald-600 dark:text-emerald-400',
};
const WARNING = {
  bgClass: 'bg-amber-500/5 dark:bg-amber-500/10',
  textClass: 'text-amber-700 dark:text-amber-300',
  iconClass: 'text-amber-600 dark:text-amber-400',
};
const DANGER = {
  bgClass: 'bg-red-500/5 dark:bg-red-500/10',
  textClass: 'text-red-700 dark:text-red-300',
  iconClass: 'text-red-600 dark:text-red-400',
};

const ALERT_CONFIGS: Record<string, AlertConfig> = {
  note: { icon: Info, title: 'Note', ...NEUTRAL },
  info: { icon: Info, title: 'Info', ...NEUTRAL },
  tip: { icon: Lightbulb, title: 'Tip', ...SUCCESS },
  hint: { icon: Lightbulb, title: 'Hint', ...SUCCESS },
  success: { icon: CheckCircle2, title: 'Success', ...SUCCESS },
  important: { icon: AlertCircle, title: 'Important', ...WARNING },
  warning: { icon: AlertTriangle, title: 'Warning', ...WARNING },
  caution: { icon: ShieldAlert, title: 'Caution', ...DANGER },
  danger: { icon: ShieldAlert, title: 'Danger', ...DANGER },
  question: { icon: HelpCircle, title: 'Question', ...NEUTRAL },
  faq: { icon: HelpCircle, title: 'FAQ', ...NEUTRAL },
  answer: { icon: CheckCircle2, title: 'Answer', ...SUCCESS },
  summary: { icon: BookOpen, title: 'Summary', ...NEUTRAL },
  tldr: { icon: BookOpen, title: 'TL;DR', ...NEUTRAL },
  example: { icon: Lightbulb, title: 'Example', ...NEUTRAL },
  definition: { icon: BookOpen, title: 'Definition', ...NEUTRAL },
};

const ALERT_LINE_RE = /^\s*\[!(NOTE|TIP|HINT|IMPORTANT|WARNING|CAUTION|DANGER|INFO|SUCCESS|QUESTION|FAQ|ANSWER|SUMMARY|TLDR|EXAMPLE|DEFINITION)\](?:\s+(.*))?/i;

const extractAlertInfo = (children: React.ReactNode): { alertKey: string | null; customTitle: string | null; cleanedChildren: React.ReactNode } => {
  const childArray = React.Children.toArray(children);
  if (childArray.length === 0) return { alertKey: null, customTitle: null, cleanedChildren: children };

  let firstValidIndex = -1;
  for (let i = 0; i < childArray.length; i++) {
    const c = childArray[i];
    if (typeof c === 'string' && !c.trim()) continue;
    firstValidIndex = i;
    break;
  }

  if (firstValidIndex === -1) return { alertKey: null, customTitle: null, cleanedChildren: children };

  const firstChild = childArray[firstValidIndex];
  let firstText: string | null = null;
  let pChildren: React.ReactNode[] = [];
  let pFirstIndex = -1;
  let isFromParagraph = false;

  if (React.isValidElement(firstChild)) {
    const rawPChildren = (firstChild.props as any)?.children;
    pChildren = React.Children.toArray(rawPChildren);
    for (let i = 0; i < pChildren.length; i++) {
      const pc = pChildren[i];
      if (typeof pc === 'string' && !pc.trim()) continue;
      pFirstIndex = i;
      if (typeof pc === 'string') {
        firstText = pc;
        isFromParagraph = true;
      }
      break;
    }
  } else if (typeof firstChild === 'string') {
    firstText = firstChild;
  }

  if (!firstText) return { alertKey: null, customTitle: null, cleanedChildren: children };

  const lines = firstText.split(/\r?\n/);
  const firstLineMatch = lines[0].match(ALERT_LINE_RE);
  if (!firstLineMatch) return { alertKey: null, customTitle: null, cleanedChildren: children };

  const alertKey = firstLineMatch[1].toLowerCase();
  const titleFromFirstLine = firstLineMatch[2]?.trim() || null;

  let customTitle: string | null = null;
  let remainingText = '';

  if (lines.length > 1) {
    customTitle = titleFromFirstLine;
    remainingText = lines.slice(1).join('\n').trim();
  } else {
    customTitle = null;
    remainingText = titleFromFirstLine || '';
  }

  let cleanedChildren: React.ReactNode = children;

  if (isFromParagraph) {
    const newPChildren = [
      ...pChildren.slice(0, pFirstIndex),
      ...(remainingText ? [remainingText] : []),
      ...pChildren.slice(pFirstIndex + 1),
    ];

    let newFirstChild: React.ReactNode = null;
    if (newPChildren.length > 0) {
      newFirstChild = React.cloneElement(firstChild as React.ReactElement, {}, ...newPChildren);
    }

    cleanedChildren = [
      ...childArray.slice(0, firstValidIndex),
      ...(newFirstChild ? [newFirstChild] : []),
      ...childArray.slice(firstValidIndex + 1),
    ];
  } else {
    cleanedChildren = [
      ...childArray.slice(0, firstValidIndex),
      ...(remainingText ? [remainingText] : []),
      ...childArray.slice(firstValidIndex + 1),
    ];
  }

  return { alertKey, customTitle, cleanedChildren };
};

export const CalloutAlertRenderer = ({ children, ...props }: any) => {
  const { alertKey, customTitle, cleanedChildren } = useMemo(() => extractAlertInfo(children), [children]);

  if (alertKey && ALERT_CONFIGS[alertKey]) {
    const config = ALERT_CONFIGS[alertKey];
    const IconComp = config.icon;
    const titleText = customTitle || config.title;

    return (
      <div
        className={`my-3.5 rounded-xl ${config.bgClass} px-4 py-3 text-[var(--color-text-primary)]`}
      >
        <div className="flex items-center gap-2 mb-1.5 font-semibold text-xs sm:text-[13px] select-none">
          <IconComp size={14} className={`${config.iconClass} shrink-0`} />
          <span className={config.textClass}>{titleText}</span>
        </div>
        <div className="text-[14px] sm:text-[14.5px] leading-relaxed space-y-1.5 [&>p:last-child]:mb-0">
          {cleanedChildren}
        </div>
      </div>
    );
  }

  return (
    <blockquote
      className="rounded-xl bg-[var(--color-bg-secondary)]/40 px-4 py-2.5 my-3 text-[var(--color-text-secondary)] text-[14.5px] sm:text-[15px] leading-relaxed italic [&>p]:mb-1 [&>p:last-child]:mb-0"
      {...withoutNode(props)}
    >
      {children}
    </blockquote>
  );
};
