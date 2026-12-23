import React, { useEffect, useState } from 'react';
import { BarChart3, Layers } from 'lucide-react';
import { cn } from '../../lib/utils';

type Kind = 'diagram' | 'chart';

const META: Record<Kind, { title: string; Icon: typeof Layers; stages: string[] }> = {
  diagram: {
    title: 'Generating diagram',
    Icon: Layers,
    stages: ['reading graph', 'placing nodes', 'routing links', 'applying layout'],
  },
  chart: {
    title: 'Plotting chart',
    Icon: BarChart3,
    stages: ['reading config', 'binding series', 'scaling axes', 'drawing plot'],
  },
};

const NODES = [
  { x: 8, y: 16, w: 78, h: 34 },
  { x: 121, y: 54, w: 88, h: 34 },
  { x: 234, y: 10, w: 78, h: 34 },
  { x: 118, y: 112, w: 88, h: 32 },
];
const EDGES = [
  { d: 'M86 33 C104 33 104 62 121 62', delay: 0 },
  { d: 'M209 68 C228 68 222 27 234 27', delay: 260 },
  { d: 'M165 88 C165 100 162 102 162 112', delay: 520 },
  { d: 'M47 50 C47 100 90 128 118 128', delay: 780 },
];

const BARS = ['34%', '62%', '46%', '88%', '58%', '28%', '74%'];
const GRIDLINES = [0, 1, 2];

function DiagramBody() {
  return (
    <div className="relative flex h-[190px] items-center justify-center overflow-hidden rounded-xl">
      <svg viewBox="0 0 320 150" className="h-full w-full max-w-[420px]" aria-hidden>
        {EDGES.map((e) => (
          <path
            key={e.d}
            d={e.d}
            fill="none"
            stroke="var(--color-brand-primary)"
            strokeOpacity={0.5}
            strokeWidth={1.75}
            className="gen-draw"
            style={{ animationDelay: `${e.delay}ms` }}
          />
        ))}
        {NODES.map((n, i) => (
          <g key={i} className="gen-breathe" style={{ animationDelay: `${i * 180}ms` }}>
            <rect
              x={n.x} y={n.y} width={n.w} height={n.h} rx={9}
              fill="var(--color-border-strong)"
            fillOpacity={0.3}
            stroke="var(--color-border-strong)"
            strokeOpacity={0.55}
          />
            <rect x={n.x + 11} y={n.y + 11} width={n.w * 0.52} height={4} rx={2} fill="var(--color-text-tertiary)" fillOpacity={0.42} />
            <rect x={n.x + 11} y={n.y + 21} width={n.w * 0.34} height={4} rx={2} fill="var(--color-text-tertiary)" fillOpacity={0.26} />
          </g>
        ))}
      </svg>
    </div>
  );
}

function ChartBody() {
  return (
    <div className="relative flex h-[260px] items-end gap-2.5 overflow-hidden rounded-xl px-1 pb-2 sm:gap-3.5">
      <div aria-hidden className="absolute inset-x-0 top-0 flex h-full flex-col justify-between pb-2">
        {GRIDLINES.map((i) => (
          <div key={i} className="h-px w-full bg-[var(--color-border-subtle)]" />
        ))}
        <div className="h-px w-full bg-[var(--color-border-strong)]/70" />
      </div>
      {BARS.map((h, i) => (
        <div
          key={i}
          className="gen-bar relative w-full rounded-t-[5px]"
          style={{
            height: h,
            animationDelay: `${i * 130}ms`,
            background: `linear-gradient(180deg, var(--color-brand-primary) 0%, color-mix(in srgb, var(--color-brand-primary) 55%, transparent) 100%)`,
          }}
        />
      ))}
    </div>
  );
}

const BODIES: Record<Kind, () => React.ReactElement> = {
  diagram: DiagramBody,
  chart: ChartBody,
};

export function GeneratingCard({
  kind,
  className,
}: {
  kind: Kind;
  className?: string;
}) {
  const { title, Icon, stages } = META[kind];
  const Body = BODIES[kind];
  const [step, setStep] = useState(0);

  useEffect(() => {
    const id = setInterval(() => setStep((s) => (s + 1) % stages.length), 1700);
    return () => clearInterval(id);
  }, [stages.length]);

  return (
    <div
      role="status"
      aria-busy="true"
      aria-label={title}
      className={cn(
        'relative mx-auto w-full max-w-2xl select-none overflow-hidden rounded-2xl border border-[var(--color-border-strong)]/55 bg-[var(--color-bg-secondary)]/60 p-3.5 font-sans sm:p-4',
        className
      )}
    >
      <div aria-hidden className="absolute inset-x-0 top-0 h-[2px] overflow-hidden">
        <div className="gen-progress h-full w-1/3" />
      </div>

      <div className="mb-3.5 flex items-center gap-2.5">
        <div className="flex size-7 shrink-0 items-center justify-center rounded-lg border border-[var(--color-brand-primary)]/20 bg-[var(--color-brand-primary)]/10 text-[var(--color-brand-primary)]">
          <Icon size={14} strokeWidth={1.9} />
        </div>
        <span className="gen-breathe text-[12.5px] font-semibold tracking-tight text-[var(--color-text-primary)]">
          {title}
        </span>
        <span
          aria-hidden
          className="ml-auto font-mono text-[10.5px] tracking-tight text-[var(--color-text-tertiary)]"
        >
          {stages[step]}
        </span>
      </div>

      <div className="relative">
        <Body />
        <div aria-hidden className="gen-sheen pointer-events-none absolute inset-0" />
      </div>
    </div>
  );
}