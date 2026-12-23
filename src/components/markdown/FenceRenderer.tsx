/**
 * The fence dispatcher: routes a non-math fenced block to the widget that owns
 * it (chart, mermaid, options, steps, artifact), to the text
 * document card, or to a plain code block. CodeBlockRenderer is the react-
 * markdown `pre` entry point, including display-math handling.
 */
import React, { memo, lazy, Suspense } from 'react';
import { parseFenceInfo } from '../../markdown/fenceInfo';
import { canonicalWidgetTag, detectJsonWidget } from '../../markdown/repairs/widgets';
import { TEXT_BLOCK_LANGUAGES } from '../../markdown/repairs/fences';
import { isProseLikeCodeBlock } from '../../markdown/prose';
import { BlockMath } from '../LazyMath';
import { ErrorBoundary } from '../ErrorBoundary';
import { LazyChartRenderer } from '../LazyChartRenderer';
import { OptionsRenderer } from '../OptionsRenderer';
import { StepsRenderer } from '../StepsRenderer';
import { InlineArtifactCard } from '../message/ArtifactCard';
import { RenderContext } from '../RenderContext';
import { CompareRenderer, StatsRenderer, TimelineRenderer } from './AnswerBlocks';
import { CodeBlock, TextBlock } from './CodeBlock';

const MermaidRenderer = lazy(() =>
  import('../MermaidRenderer').then((m) => ({ default: m.MermaidRenderer }))
);

const SUBJECT_HEADER_RE = /^subject\s*:/im;
const ARTIFACT_TITLE_RE = /<title[^>]*>([^<]+)<\/title>/i;
const ARTIFACT_H1_RE = /<h1[^>]*>([^<]+)<\/h1>/i;

function InlineArtifactFence({ code, language, filename }: { code: string; language: string; filename?: string }) {
  const { isStreaming } = React.useContext(RenderContext);
  const titleMatch = ARTIFACT_TITLE_RE.exec(code);
  const h1Match = ARTIFACT_H1_RE.exec(code);
  const title = filename?.trim() || titleMatch?.[1]?.trim() || h1Match?.[1]?.trim() || 'Interactive Artifact';
  const id = `${title}:${code.slice(0, 48)}`;
  return (
    <InlineArtifactCard
      artifact={{ id, title, code, language }}
      isStreaming={isStreaming}
    />
  );
}

function FenceRendererImpl({ code, language }: { code: string; language: string }) {
  // The info string may be `chart title="..."` — dispatch on the language only.
  const fenceInfo = parseFenceInfo(language);
  const parsed = fenceInfo.language.toLowerCase().trim();
  // A misspelled tag (`merimaid`, `chrat`) or a chart config the model put
  // in a ```json fence is still the widget it meant. Recovery is body-checked,
  // so a typo holding prose does not become a timeline.
  const lang = canonicalWidgetTag(parsed, code) ?? detectJsonWidget(parsed, code) ?? parsed;
  const wrapWidget = (node: React.ReactNode) => (
    <ErrorBoundary name="WidgetRenderer" fallback={<CodeBlock code={code} language={language} />}>
      {node}
    </ErrorBoundary>
  );
  if (lang === 'chart') return wrapWidget(<LazyChartRenderer code={code} />);
  if (lang === 'mermaid') {
    return wrapWidget(
      <Suspense fallback={<div className="my-4 h-24 animate-pulse rounded-xl bg-[var(--color-bg-secondary)]/60" />}>
        <MermaidRenderer code={code} />
      </Suspense>
    );
  }
  // Conversational choice card, NOT an exam widget. The model asks a
  // question with tappable answers; picking one prefills the composer.
  if (lang === 'options' || lang === 'choices') return wrapWidget(<OptionsRenderer code={code} />);
  // Ordered procedures render as a numbered timeline instead of a wall of
  // bullets: a recipe, a setup guide, a debugging checklist.
  if (lang === 'steps' || lang === 'procedure') return wrapWidget(<StepsRenderer code={code} title={fenceInfo.filename} />);
  if (lang === 'compare') return wrapWidget(<CompareRenderer code={code} title={fenceInfo.filename} />);
  if (lang === 'stats') return wrapWidget(<StatsRenderer code={code} title={fenceInfo.filename} />);
  if (lang === 'timeline') return wrapWidget(<TimelineRenderer code={code} title={fenceInfo.filename} />);
  // Live previews are strictly opt-in: only a ```artifact fence activates the
  // ArtifactRenderer. ```html / ```css / ```svg / ```js (etc.) fences always
  // render as normal code blocks, so the model can freely show & explain code
  // without it being promoted into a preview workbench.
  if (lang === 'artifact') {
    return wrapWidget(<InlineArtifactFence code={code} language={language} filename={fenceInfo.filename} />);
  }
  // Dedicated text documents (emails, copy, letters) get the clean TextBlock,
  // never the code IDE. Mis-fenced email copy inside ```markdown is also routed here.
  if (TEXT_BLOCK_LANGUAGES.has(lang) || isProseLikeCodeBlock(code, language)) {
    const label = SUBJECT_HEADER_RE.test(code)
      ? 'Email'
      : lang === 'copy' || lang === 'copywriting'
        ? 'Copy'
        : lang === 'letter'
          ? 'Letter'
          : lang === 'message'
            ? 'Message'
            : 'Text';
    return wrapWidget(<TextBlock code={code} label={label} />);
  }
  return <CodeBlock code={code} language={language} />;
}

const FenceRenderer = memo(
  FenceRendererImpl,
  (previous, next) => previous.code === next.code && previous.language === next.language
);

function extractCodeBlockDetails(children: React.ReactNode): { content: string; language: string; isMath: boolean } {
  const childArray = React.Children.toArray(children);
  const first = childArray[0] as any;
  if (!first) return { content: '', language: '', isMath: false };

  if (typeof first === 'string' || typeof first === 'number') {
    const raw = childArray.map((c) => (typeof c === 'string' || typeof c === 'number' ? String(c) : '')).join('');
    return { content: raw.trim(), language: '', isMath: false };
  }

  const className = String(first.props?.className || '');
  const language = className.replace(/language-/, '');
  const isMath = className.includes('math-display') || className.includes('language-math');
  const innerChildren = first.props?.children;

  let content = '';
  if (Array.isArray(innerChildren)) {
    content = innerChildren.map((c) => (typeof c === 'string' || typeof c === 'number' ? String(c) : '')).join('');
  } else if (innerChildren !== undefined && innerChildren !== null) {
    content = String(innerChildren);
  }

  return { content: content.trim(), language, isMath };
}

export const CodeBlockRenderer = ({ children }: any) => {
  const { content, language, isMath } = extractCodeBlockDetails(children);

  // Display math ($$...$$) arrives as <pre><code class="language-math math-display">.
  if (isMath) {
    return (
      <ErrorBoundary name="WidgetRenderer" fallback={<CodeBlock code={content} language="math" />}>
        <BlockMath tex={content} />
      </ErrorBoundary>
    );
  }
  return <FenceRenderer code={content} language={language} />;
};
