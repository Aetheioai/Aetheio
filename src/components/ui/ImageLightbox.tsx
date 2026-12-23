import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Maximize, X, ZoomIn, ZoomOut } from 'lucide-react';
import { motion } from 'motion/react';
import { createPortal } from 'react-dom';

interface ImageLightboxProps {
  images: string[];
  initialIndex: number;
  onClose: () => void;
}

const MIN_ZOOM = 1;
const MAX_ZOOM = 8;

export const ImageLightbox: React.FC<ImageLightboxProps> = ({ images, initialIndex, onClose }) => {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [index, setIndex] = useState(() => Math.min(Math.max(initialIndex, 0), Math.max(images.length - 1, 0)));
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const viewportRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null);

  const src = images[index] ?? images[0];
  const hasGallery = images.length > 1;

  // A new image starts fitted: carrying the previous zoom and pan would open
  // the next picture already cropped to whatever the reader was looking at.
  const step = useCallback((delta: number) => {
    if (images.length < 2) return;
    setIndex((current) => (current + delta + images.length) % images.length);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [images.length]);

  useEffect(() => {
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = '';
    };
  }, []);

  const applyZoom = useCallback((next: number) => {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, next));
    setZoom(clamped);
    if (clamped <= MIN_ZOOM) setPan({ x: 0, y: 0 });
  }, []);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === '+' || e.key === '=') applyZoom(zoomRef.current * 1.4);
      else if (e.key === '-' || e.key === '_') applyZoom(zoomRef.current / 1.4);
      else if (e.key === '0') applyZoom(1);
      else if (e.key === 'ArrowRight') step(1);
      else if (e.key === 'ArrowLeft') step(-1);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose, applyZoom, step]);

  // React's synthetic wheel handler is passive at the root, so preventDefault
  // there does nothing and the page scrolls behind the overlay.
  useEffect(() => {
    const node = viewportRef.current;
    if (!node) return;
    const handleWheel = (e: WheelEvent) => {
      e.preventDefault();
      applyZoom(zoomRef.current * Math.exp(-e.deltaY / 400));
    };
    node.addEventListener('wheel', handleWheel, { passive: false });
    return () => node.removeEventListener('wheel', handleWheel);
  }, [applyZoom]);

  if (!images || images.length === 0) return null;

  const handlePointerDown = (e: React.PointerEvent<HTMLImageElement>) => {
    if (zoomRef.current <= MIN_ZOOM) return;
    dragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: pan.x,
      originY: pan.y,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLImageElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    setPan({
      x: drag.originX + (e.clientX - drag.startX),
      y: drag.originY + (e.clientY - drag.startY),
    });
  };

  const endDrag = (e: React.PointerEvent<HTMLImageElement>) => {
    if (dragRef.current?.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
  };

  const buttonClass =
    'flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 active:scale-90 transition-all cursor-pointer disabled:opacity-35 disabled:cursor-default';

  return createPortal(
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.15 }}
      onClick={onClose}
      className="fixed inset-0 z-[99999] flex flex-col bg-black/95 select-none"
    >
      <button
        onClick={onClose}
        className="absolute top-4 right-4 z-10 rounded-full bg-white/10 p-2 text-white shadow-lg transition-all hover:bg-white/20 active:scale-90 cursor-pointer sm:top-6 sm:right-6"
        aria-label="Close preview"
      >
        <X size={24} />
      </button>

      {hasGallery && (
        <>
          <button
            onClick={(e) => { e.stopPropagation(); step(-1); }}
            className="absolute left-2 top-1/2 z-10 -translate-y-1/2 rounded-full bg-white/10 p-2 text-white transition-all hover:bg-white/20 active:scale-90 cursor-pointer sm:left-5 sm:p-2.5"
            aria-label="Previous image"
            title="Previous (←)"
          >
            <ChevronLeft size={22} />
          </button>
          <button
            onClick={(e) => { e.stopPropagation(); step(1); }}
            className="absolute right-2 top-1/2 z-10 -translate-y-1/2 rounded-full bg-white/10 p-2 text-white transition-all hover:bg-white/20 active:scale-90 cursor-pointer sm:right-5 sm:p-2.5"
            aria-label="Next image"
            title="Next (→)"
          >
            <ChevronRight size={22} />
          </button>
          <span
            onClick={(e) => e.stopPropagation()}
            className="absolute left-4 top-5 z-10 rounded-full bg-white/10 px-2.5 py-1 text-xs font-medium tabular-nums text-white/85 sm:left-6 sm:top-7"
          >
            {index + 1} / {images.length}
          </span>
        </>
      )}

      <div ref={viewportRef} className="relative min-h-0 flex-1 overflow-hidden p-3 sm:p-8">
        <img
          src={src}
          alt="Full preview"
          draggable={false}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => {
            e.stopPropagation();
            applyZoom(zoom > MIN_ZOOM ? 1 : 2.5);
          }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          style={{
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
            cursor: zoom > MIN_ZOOM ? 'grab' : 'zoom-in',
            touchAction: zoom > MIN_ZOOM ? 'none' : 'pan-y',
          }}
          className="h-full w-full object-contain will-change-transform"
        />
      </div>

      <div
        onClick={(e) => e.stopPropagation()}
        className="mx-auto mb-[max(0.75rem,env(safe-area-inset-bottom))] flex items-center gap-1 rounded-full bg-white/10 px-1.5 py-1 backdrop-blur-sm"
      >
        <button
          type="button"
          onClick={() => applyZoom(zoom / 1.4)}
          disabled={zoom <= MIN_ZOOM}
          className={buttonClass}
          title="Zoom out"
          aria-label="Zoom out"
        >
          <ZoomOut size={17} />
        </button>
        <span className="min-w-12 text-center text-xs font-medium tabular-nums text-white/80">
          {Math.round(zoom * 100)}%
        </span>
        <button
          type="button"
          onClick={() => applyZoom(zoom * 1.4)}
          disabled={zoom >= MAX_ZOOM}
          className={buttonClass}
          title="Zoom in"
          aria-label="Zoom in"
        >
          <ZoomIn size={17} />
        </button>
        <button
          type="button"
          onClick={() => applyZoom(1)}
          disabled={zoom <= MIN_ZOOM && pan.x === 0 && pan.y === 0}
          className={buttonClass}
          title="Fit to screen (0)"
          aria-label="Fit to screen"
        >
          <Maximize size={16} />
        </button>
      </div>
    </motion.div>,
    document.body
  );
};
