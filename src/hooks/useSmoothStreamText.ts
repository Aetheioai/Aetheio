import { useEffect, useRef, useState } from 'react';
import { getDeviceTier } from '../utils/devicePerformance';

function shouldSmooth(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
  } catch { /* matchMedia unavailable */ }
  return getDeviceTier() !== 'low';
}

const BASE_CHARS_PER_SEC = 220;
const CATCHUP_FACTOR = 6;
// ~30fps halves ReactMarkdown re-parse cost on mid-range phones.
const MIN_UPDATE_MS = 32;

export function useSmoothStreamText(rawText: string, isStreaming: boolean): string {
  const [displayed, setDisplayed] = useState(rawText);

  const targetRef = useRef(rawText);
  const shownLenRef = useRef(rawText.length);
  const rafRef = useRef(0);
  const lastFrameRef = useRef(0);
  const lastShownAtRef = useRef(0);
  const streamingRef = useRef(isStreaming);
  streamingRef.current = isStreaming;

  useEffect(() => {
    targetRef.current = rawText;

    if (!shouldSmooth() || rawText.length < shownLenRef.current || !streamingRef.current) {
      shownLenRef.current = rawText.length;
      setDisplayed(rawText);
      return;
    }

    const step = (now: number) => {
      const target = targetRef.current;
      const shown = shownLenRef.current;

      if (shown >= target.length) {
        rafRef.current = 0;
        lastFrameRef.current = 0;
        lastShownAtRef.current = 0;
        return;
      }

      const dt = lastFrameRef.current ? Math.min((now - lastFrameRef.current) / 1000, 0.25) : 1 / 60;
      lastFrameRef.current = now;

      const backlog = target.length - shown;
      const rate = BASE_CHARS_PER_SEC + backlog * CATCHUP_FACTOR;
      const advance = Math.max(1, Math.min(Math.round(rate * dt), backlog));

      // Throttle to ~30fps, but flush the tail immediately so the end never stalls.
      const due = now - lastShownAtRef.current >= MIN_UPDATE_MS;
      if (due || advance >= backlog) {
        lastShownAtRef.current = now;
        const nextLen = Math.min(target.length, shown + advance);
        shownLenRef.current = nextLen;
        setDisplayed(target.slice(0, nextLen));
      }

      rafRef.current = requestAnimationFrame(step);
    };

    if (!rafRef.current) {
      lastFrameRef.current = 0;
      lastShownAtRef.current = 0;
      rafRef.current = requestAnimationFrame(step);
    }

    return () => {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, [rawText]);

  useEffect(() => {
    if (!isStreaming && displayed !== rawText) {
      if (rafRef.current) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      shownLenRef.current = rawText.length;
      setDisplayed(rawText);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isStreaming, rawText]);

  // While streaming, reveal at the smoothed pace. Once streaming ends the
  // target is returned directly: the snap effect above runs one render late,
  // and a settled flag paired with a stale prefix would parse a truncated
  // fence as a finished block (mounting a visual frame with half its source).
  return isStreaming ? displayed : rawText;
}
