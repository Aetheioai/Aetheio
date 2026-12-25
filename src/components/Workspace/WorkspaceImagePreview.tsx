import React, { useCallback, useEffect, useState } from 'react';
import { Maximize2, Minus, Plus, RotateCw } from 'lucide-react';
import { cn } from '../../lib/utils';
import { readWorkspaceFileBytes } from '../../services/workspace/workspaceService';
import { workspaceImageMime } from '../../services/workspace/previewKinds';

const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4];

const CHECKERBOARD_STYLE: React.CSSProperties = {
  backgroundImage:
    'linear-gradient(45deg, color-mix(in srgb, var(--color-text-tertiary) 12%, transparent) 25%, transparent 25%), ' +
    'linear-gradient(-45deg, color-mix(in srgb, var(--color-text-tertiary) 12%, transparent) 25%, transparent 25%), ' +
    'linear-gradient(45deg, transparent 75%, color-mix(in srgb, var(--color-text-tertiary) 12%, transparent) 75%), ' +
    'linear-gradient(-45deg, transparent 75%, color-mix(in srgb, var(--color-text-tertiary) 12%, transparent) 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0',
};

export const WorkspaceImagePreview: React.FC<{ sessionId: string; path: string; version?: number }> = ({
  sessionId,
  path,
  version = 0,
}) => {
  const [url, setUrl] = useState<string | null>(null);
  const [dimensions, setDimensions] = useState<{ width: number; height: number } | null>(null);
  const [bytes, setBytes] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [brokenImage, setBrokenImage] = useState(false);
  const [zoomMode, setZoomMode] = useState<'fit' | 'scale'>('fit');
  const [scale, setScale] = useState(1);
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    setZoomMode('fit');
    setScale(1);
  }, [sessionId, path]);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | null = null;
    setUrl(null);
    setDimensions(null);
    setBytes(null);
    setError(null);
    setBrokenImage(false);

    void (async () => {
      try {
        const data = await readWorkspaceFileBytes(sessionId, path);
        if (cancelled) return;
        if (!data) throw new Error('The file is no longer in this workspace.');
        // Object URL keeps SVG inert since <img> never runs scripts or loads remote resources.
        objectUrl = URL.createObjectURL(new Blob([data], { type: workspaceImageMime(path) }));
        setBytes(data.byteLength);
        setUrl(objectUrl);
      } catch (caught) {
        if (cancelled) return;
        setError(caught instanceof Error ? caught.message : 'Could not load this image.');
      }
    })();

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [sessionId, path, version, retryKey]);

  const handleZoomIn = useCallback(() => {
    const current = zoomMode === 'fit' ? 1 : scale;
    const next = ZOOM_STEPS.find((step) => step > current + 0.01) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
    setZoomMode('scale');
    setScale(next);
  }, [zoomMode, scale]);

  const handleZoomOut = useCallback(() => {
    const current = zoomMode === 'fit' ? 1 : scale;
    const next = [...ZOOM_STEPS].reverse().find((step) => step < current - 0.01) ?? ZOOM_STEPS[0];
    setZoomMode('scale');
    setScale(next);
  }, [zoomMode, scale]);

  const handleToggleFit = useCallback(() => {
    if (zoomMode === 'fit') {
      setZoomMode('scale');
      setScale(1);
    } else {
      setZoomMode('fit');
    }
  }, [zoomMode]);

  const handleRetry = useCallback(() => {
    setRetryKey((k) => k + 1);
  }, []);

  if (error || brokenImage) {
    return (
      <div className="flex-1 flex flex-col items-center justify-center gap-2 px-6 text-center">
        <p className="text-[12.5px] font-medium text-[var(--color-text-primary)]">
          Could not display image
        </p>
        <p className="text-[11px] leading-relaxed text-[var(--color-text-tertiary)] max-w-[260px]">
          {brokenImage ? 'The image data could not be decoded.' : error}
        </p>
        <button
          type="button"
          onClick={handleRetry}
          className="mt-2 inline-flex items-center gap-1.5 rounded-md border border-[var(--color-border-subtle)] bg-[var(--color-bg-elevated)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
        >
          <RotateCw size={11.5} strokeWidth={1.8} />
          Retry
        </button>
      </div>
    );
  }

  if (!url) {
    return (
      <div className="flex-1 flex items-center justify-center gap-2 text-[11px] text-[var(--color-text-tertiary)]">
        <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />
        Loading image…
      </div>
    );
  }

  const hasNaturalSize = Boolean(dimensions && dimensions.width > 0 && dimensions.height > 0);
  const imageStyle: React.CSSProperties | undefined =
    zoomMode === 'scale' && hasNaturalSize && dimensions
      ? {
          width: Math.max(1, Math.round(dimensions.width * scale)),
          height: Math.max(1, Math.round(dimensions.height * scale)),
          maxWidth: 'none',
          maxHeight: 'none',
        }
      : zoomMode === 'scale'
        ? {
            transform: `scale(${scale})`,
            transformOrigin: 'center center',
            maxWidth: 'none',
          }
        : undefined;

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className="flex-1 min-h-0 overflow-auto custom-scrollbar flex items-center justify-center p-4 bg-[var(--color-bg-secondary)]/35">
        <div
          style={CHECKERBOARD_STYLE}
          className="inline-flex items-center justify-center border border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)] shrink-0"
        >
          <img
            src={url}
            alt={path.split(/[\\/]/).pop() ?? path}
            draggable={false}
            style={imageStyle}
            onDoubleClick={handleToggleFit}
            onError={() => setBrokenImage(true)}
            onLoad={(event) => {
              const width = event.currentTarget.naturalWidth;
              const height = event.currentTarget.naturalHeight;
              setDimensions(width > 0 && height > 0 ? { width, height } : null);
            }}
            className={cn(
              'block select-none',
              zoomMode === 'fit' ? 'max-w-full max-h-[70vh] object-contain' : 'object-contain',
              zoomMode === 'fit' ? 'cursor-zoom-in' : 'cursor-zoom-out'
            )}
          />
        </div>
      </div>

      <div className="shrink-0 flex items-center justify-between gap-2 border-t border-[var(--color-border-subtle)] px-3 py-1 text-[10.5px] text-[var(--color-text-tertiary)] bg-[var(--color-bg-primary)]">
        <div className="flex items-center gap-2 min-w-0">
          <span className="truncate tabular-nums">
            {dimensions ? `${dimensions.width} × ${dimensions.height}` : 'Image'}
          </span>
          {bytes !== null && (
            <span className="tabular-nums shrink-0 text-[var(--color-text-tertiary)]/80">
              {formatBytes(bytes)}
            </span>
          )}
        </div>

        <div className="flex items-center gap-0.5 shrink-0">
          <button
            type="button"
            onClick={handleZoomOut}
            disabled={zoomMode === 'scale' && scale <= ZOOM_STEPS[0]}
            title="Zoom out"
            aria-label="Zoom out"
            className="w-5 h-5 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] disabled:opacity-35 disabled:pointer-events-none cursor-pointer transition-colors"
          >
            <Minus size={11} />
          </button>
          <button
            type="button"
            onClick={handleToggleFit}
            title={zoomMode === 'fit' ? 'Switch to 100%' : 'Fit to view'}
            className="min-w-[40px] px-1.5 py-0.5 rounded text-[10px] font-mono tabular-nums text-[var(--color-text-secondary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors"
          >
            {zoomMode === 'fit' ? 'Fit' : `${Math.round(scale * 100)}%`}
          </button>
          <button
            type="button"
            onClick={handleZoomIn}
            disabled={zoomMode === 'scale' && scale >= ZOOM_STEPS[ZOOM_STEPS.length - 1]}
            title="Zoom in"
            aria-label="Zoom in"
            className="w-5 h-5 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] disabled:opacity-35 disabled:pointer-events-none cursor-pointer transition-colors"
          >
            <Plus size={11} />
          </button>
          {zoomMode !== 'fit' && (
            <button
              type="button"
              onClick={() => setZoomMode('fit')}
              title="Fit to view"
              aria-label="Fit to view"
              className="w-5 h-5 flex items-center justify-center rounded text-[var(--color-text-tertiary)] hover:text-[var(--color-text-primary)] hover:bg-[var(--color-bg-hover)] cursor-pointer transition-colors ml-0.5"
            >
              <Maximize2 size={10} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

function formatBytes(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}
