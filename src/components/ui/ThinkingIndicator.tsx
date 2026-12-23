import React, { useEffect, useState } from 'react';
import { ThinkingMotionIcon } from './ToolMotionIcons';
import { formatElapsedSeconds } from '../../utils/timer';
import { useTurnStatusStore } from '../../store/useTurnStatusStore';

function useElapsedSeconds(startTime?: number): number {
  const [seconds, setSeconds] = useState(() => {
    const anchor = startTime && startTime > 0 ? startTime : Date.now();
    return Math.max(1, Math.round((Date.now() - anchor) / 1000));
  });

  useEffect(() => {
    const anchorAt = startTime && startTime > 0 ? startTime : Date.now();
    const update = () => setSeconds(Math.max(1, Math.round((Date.now() - anchorAt) / 1000)));
    update();
    const id = window.setInterval(update, 500);
    return () => window.clearInterval(id);
  }, [startTime]);

  return seconds;
}

export const ThinkingIndicator: React.FC<{
  startTime?: number;
  label?: string;
  sessionId?: string | null;
}> = ({ startTime, label = 'Thinking', sessionId }) => {
  const seconds = useElapsedSeconds(startTime);
  const status = useTurnStatusStore((state) =>
    sessionId ? state.sessions[sessionId] : undefined
  );

  const phaseLabel =
    status?.phase === 'waiting'
      ? status.detail
        ? `Waiting for ${status.detail}`
        : 'Waiting for model'
      : status?.phase === 'retrying'
      ? `Retrying${status.detail ? `: ${status.detail}` : ''}`
      : label;

  return (
    <div role="status" className="my-1.5 flex w-fit select-none items-center gap-2 py-1.5">
      <ThinkingMotionIcon
        size={15}
        live
        className="text-[var(--color-brand-primary)]"
      />
      <span className="thinking-shimmer-text text-[13px] font-medium tracking-[-0.01em]">{phaseLabel}</span>
      <span className="text-[11.5px] tabular-nums text-[var(--color-text-tertiary)]">
        {formatElapsedSeconds(seconds)}
      </span>
    </div>
  );
};
