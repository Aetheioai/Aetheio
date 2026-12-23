import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { hexToHsv, hsvToHex, normalizeHex } from '../../../lib/appearance';
import { stField } from './SettingsShared';
import { cn } from '../../../lib/utils';

const WIDTH = 232;
const SV_HEIGHT = 150;
const MARGIN = 8;

const clamp01 = (n: number) => Math.max(0, Math.min(1, n));

interface ColorPickerPopoverProps {
  value: string;
  anchor: HTMLElement;
  label: string;
  onChange: (hex: string) => void;
  onClose: () => void;
}

export const ColorPickerPopover: React.FC<ColorPickerPopoverProps> = ({
  value, anchor, label, onChange, onClose,
}) => {
  const initial = normalizeHex(value) ?? '#FFFFFF';
  const [hsv, setHsv] = useState(() => hexToHsv(initial));
  const [hexDraft, setHexDraft] = useState(initial);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  const lastEmitted = useRef<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const svRef = useRef<HTMLDivElement>(null);
  const hueRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const norm = normalizeHex(value);
    if (norm && norm !== lastEmitted.current) {
      setHsv(hexToHsv(norm));
      setHexDraft(norm);
    }
  }, [value]);

  useLayoutEffect(() => {
    const rect = anchor.getBoundingClientRect();
    const height = panelRef.current?.offsetHeight ?? 260;
    const fitsBelow = rect.bottom + MARGIN + height <= window.innerHeight - MARGIN;
    const top = fitsBelow
      ? rect.bottom + MARGIN
      : Math.max(MARGIN, rect.top - MARGIN - height);
    const left = Math.min(
      Math.max(MARGIN, rect.right - WIDTH),
      window.innerWidth - WIDTH - MARGIN
    );
    setPosition({ top, left });
  }, [anchor]);

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (panelRef.current?.contains(target) || anchor.contains(target)) return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onClose();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('resize', onClose);
    };
  }, [anchor, onClose]);

  const emit = (next: { h: number; s: number; v: number }) => {
    setHsv(next);
    const hex = hsvToHex(next.h, next.s, next.v);
    lastEmitted.current = hex;
    setHexDraft(hex);
    onChange(hex);
  };

  const dragSv = (event: React.PointerEvent) => {
    const rect = svRef.current?.getBoundingClientRect();
    if (!rect) return;
    emit({
      ...hsv,
      s: clamp01((event.clientX - rect.left) / rect.width),
      v: 1 - clamp01((event.clientY - rect.top) / rect.height),
    });
  };

  const dragHue = (event: React.PointerEvent) => {
    const rect = hueRef.current?.getBoundingClientRect();
    if (!rect) return;
    emit({ ...hsv, h: clamp01((event.clientX - rect.left) / rect.width) * 360 });
  };

  const commitHex = (raw: string) => {
    setHexDraft(raw);
    const norm = normalizeHex(raw);
    if (!norm) return;
    lastEmitted.current = norm;
    setHsv(hexToHsv(norm));
    onChange(norm);
  };

  const hueColor = `hsl(${Math.round(hsv.h)} 100% 50%)`;

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={`${label} color picker`}
      className="settings-screen fixed z-[570] rounded-xl border border-[var(--st-border)] bg-[var(--st-surface)] p-2 shadow-2xl"
      style={{ top: position?.top ?? 0, left: position?.left ?? 0, width: WIDTH, visibility: position ? 'visible' : 'hidden' }}
    >
      <div
        ref={svRef}
        role="slider"
        tabIndex={0}
        aria-label={`${label} saturation and brightness`}
        aria-valuetext={hexDraft}
        className="relative cursor-crosshair touch-none rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-[var(--st-accent)]"
        style={{
          height: SV_HEIGHT,
          background: `linear-gradient(to top, #000000, transparent), linear-gradient(to right, #FFFFFF, ${hueColor})`,
        }}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          dragSv(event);
        }}
        onPointerMove={(event) => { if (event.buttons & 1) dragSv(event); }}
        onKeyDown={(event) => {
          const step = 0.02;
          if (event.key === 'ArrowLeft') emit({ ...hsv, s: clamp01(hsv.s - step) });
          else if (event.key === 'ArrowRight') emit({ ...hsv, s: clamp01(hsv.s + step) });
          else if (event.key === 'ArrowUp') emit({ ...hsv, v: clamp01(hsv.v + step) });
          else if (event.key === 'ArrowDown') emit({ ...hsv, v: clamp01(hsv.v - step) });
          else return;
          event.preventDefault();
        }}
      >
        <span
          className="pointer-events-none absolute h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.35)]"
          style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, background: hexDraft }}
        />
      </div>

      <div
        ref={hueRef}
        role="slider"
        tabIndex={0}
        aria-label={`${label} hue`}
        aria-valuemin={0}
        aria-valuemax={360}
        aria-valuenow={Math.round(hsv.h)}
        className="relative mt-2 h-3.5 cursor-pointer touch-none rounded-full outline-none focus-visible:ring-2 focus-visible:ring-[var(--st-accent)]"
        style={{
          background: 'linear-gradient(to right, #FF0000, #FFFF00, #00FF00, #00FFFF, #0000FF, #FF00FF, #FF0000)',
        }}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          dragHue(event);
        }}
        onPointerMove={(event) => { if (event.buttons & 1) dragHue(event); }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft') emit({ ...hsv, h: (hsv.h + 355) % 360 });
          else if (event.key === 'ArrowRight') emit({ ...hsv, h: (hsv.h + 5) % 360 });
          else return;
          event.preventDefault();
        }}
      >
        <span
          className="pointer-events-none absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white shadow-[0_0_0_1px_rgba(0,0,0,0.35)]"
          style={{ left: `${(hsv.h / 360) * 100}%`, background: hueColor }}
        />
      </div>

      <input
        type="text"
        value={hexDraft}
        onChange={(event) => commitHex(event.target.value)}
        onBlur={() => setHexDraft(normalizeHex(hexDraft) ?? hsvToHex(hsv.h, hsv.s, hsv.v))}
        aria-label={`${label} hex value`}
        spellCheck={false}
        className={cn(stField, 'mt-2 h-8 font-mono text-[12px] uppercase tracking-wide')}
      />
    </div>,
    document.body
  );
};