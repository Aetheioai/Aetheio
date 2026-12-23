/**
 * Chat images: a solo figure, a compact cluster grid, and the gallery lightbox
 * they share.
 *
 * Two rules drive the layout. A loading image reserves its space before the
 * bytes arrive, so a paragraph never collapses and re-expands under the
 * reader; and several images written on one line become one grid with one
 * lightbox, which is what the prompt promises the model.
 */
import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ImageOff, RefreshCw, ZoomIn } from 'lucide-react';
import { ImageLightbox } from '../ui/ImageLightbox';
import { RenderContext } from '../RenderContext';
import { ArtifactCard } from '../message/ArtifactCard';
import { workspaceDirectivePath } from '../../services/workspace/workspaceDirectives';
import { withoutNode } from './props';

const ALLOWED_IMG_PROTOCOLS = /^(https?:\/\/|data:image\/(?:png|jpe?g|gif|webp|avif|bmp|ico);base64,)/i;
const WORKSPACE_SCHEME_RE = /^workspace:(?:\/\/)?/i;
const WORKSPACE_COLON_RE = /^workspace:/i;
const HTTP_URL_RE = /^https?:\/\//i;

const isSafeImageSrc = (src?: string): boolean => {
  if (!src || typeof src !== 'string') return false;
  const trimmed = src.trim();
  if (!trimmed) return false;
  if (WORKSPACE_SCHEME_RE.test(trimmed)) return true;
  if (trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) return true;
  return ALLOWED_IMG_PROTOCOLS.test(trimmed);
};

/** A badge is a status pill authored at pill size, never a figure. */
const isBadgeSrc = (src: string): boolean =>
  /^https?:\/\/(?:img\.shields\.io|shields\.io|badgen\.net|codecov\.io|coveralls\.io|travis-ci\.(?:org|com))\//i.test(src) ||
  /(?:^|[/.-])(?:badge|badges)(?:[/.-]|$)/i.test(src);

export const ChatImage = ({ src, alt, compact, onOpen, ...props }: any) => {
  const [status, setStatus] = useState<'loading' | 'loaded' | 'error'>('loading');
  const [naturalWidth, setNaturalWidth] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const { workspaceSessionId } = React.useContext(RenderContext);

  // Streaming re-uses this node position for the next image; a stale error or
  // intrinsic size would mislabel or mis-size a perfectly good image.
  useEffect(() => {
    setStatus('loading');
    setNaturalWidth(0);
    setAttempt(0);
  }, [src]);

  const workspacePath = workspaceDirectivePath(src);
  const invalidWorkspaceSrc = WORKSPACE_COLON_RE.test(String(src ?? '').trim());
  const safeSrc = !invalidWorkspaceSrc && isSafeImageSrc(src) ? String(src).trim() : null;
  const label = typeof alt === 'string' && alt.trim() ? alt.trim() : 'Image';

  // A cached image can finish before React attaches onLoad, which used to leave
  // the figure stuck on its placeholder forever. Check the settled state once
  // the element is in the DOM as well as relying on the event.
  useEffect(() => {
    const image = imgRef.current;
    if (!image || !safeSrc) return;
    if (image.getAttribute('src') !== safeSrc || !image.complete) return;
    if (image.naturalWidth > 0) {
      setNaturalWidth(image.naturalWidth);
      setStatus('loaded');
    } else {
      setStatus('error');
    }
  }, [safeSrc, attempt]);
  if (workspacePath) {
    if (workspaceSessionId) {
      return <ArtifactCard sessionId={workspaceSessionId} path={workspacePath} label={typeof alt === 'string' ? alt : undefined} />;
    }
    return (
      <span className="inline-flex items-center gap-2 rounded-lg bg-[var(--color-bg-secondary)] px-2.5 py-1.5 text-xs text-[var(--color-text-tertiary)]">
        <ImageOff size={14} className="opacity-50" />
        <span>{alt || workspacePath}</span>
        <span className="text-[10px] opacity-70">Open the Files panel to view it.</span>
      </span>
    );
  }

  // An invalid workspace path falls through to the unavailable card rather
  // than an <img> pointed at a scheme the browser cannot resolve.
  if (!safeSrc) {
    return (
      <span className="my-2 inline-flex items-center gap-2 rounded-xl bg-[var(--color-bg-secondary)] px-3 py-2 text-xs text-[var(--color-text-tertiary)]">
        <ImageOff size={15} className="opacity-50" />
        <span>Image unavailable ({label})</span>
      </span>
    );
  }

  if (isBadgeSrc(safeSrc)) {
    return (
      <img
        src={safeSrc}
        alt={label}
        loading="lazy"
        decoding="async"
        referrerPolicy="no-referrer"
        className="inline-block align-middle my-0.5 rounded-xs max-h-6"
        {...withoutNode(props)}
      />
    );
  }

  if (status === 'error') {
    return (
      <span className={`my-2 flex flex-col gap-2 rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]/60 px-3 py-2.5 ${compact ? '' : 'sm:max-w-md'}`}>
        <span className="flex items-center gap-2 text-xs text-[var(--color-text-secondary)]">
          <ImageOff size={15} className="shrink-0 opacity-60" />
          <span className="min-w-0 truncate">{label}</span>
        </span>
        <span className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => {
              setAttempt((value) => value + 1);
              setStatus('loading');
            }}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--color-border-subtle)] bg-[var(--color-bg-primary)] px-2.5 py-1 text-[11px] font-medium text-[var(--color-text-secondary)] transition-colors hover:bg-[var(--color-bg-hover)] hover:text-[var(--color-text-primary)] cursor-pointer"
          >
            <RefreshCw size={11} />
            Try again
          </button>
          {HTTP_URL_RE.test(safeSrc) && (
            <a
              href={safeSrc}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11px] font-medium text-[var(--color-text-tertiary)] underline decoration-[var(--color-border-strong)] underline-offset-[3px] transition-colors hover:text-[var(--color-text-primary)]"
            >
              Open source
            </a>
          )}
        </span>
      </span>
    );
  }

  // A genuinely small image (an icon, a 320px plot) is unreadable at its
  // intrinsic size. Larger ones are never upscaled: a 900px photo blown up to
  // 1440px is just blur. The lightbox covers anything still too small.
  const upscaledWidth =
    !compact && naturalWidth > 0 && naturalWidth < 400
      ? Math.min(720, Math.max(240, naturalWidth * 2))
      : undefined;

  const loaded = status === 'loaded';
  const open = () => (onOpen ? onOpen() : setLightboxOpen(true));

  // A tile fills its aspect-ratio box; a solo figure hugs its image once the
  // intrinsic width is known, so the hover chip sits on the picture's corner
  // rather than the far edge of the message column.
  const frameClass = compact
    ? 'group/img relative block aspect-[4/3] overflow-hidden rounded-xl border border-[var(--color-border-subtle)] bg-[var(--color-bg-secondary)]'
    : `group/img relative my-3 block max-w-full overflow-hidden rounded-2xl ${loaded ? 'w-fit' : 'w-full'}`;
  const buttonClass = compact
    ? `absolute inset-0 h-full w-full cursor-zoom-in text-left ${loaded ? '' : 'opacity-0'}`
    : loaded
      ? 'relative block w-full cursor-zoom-in text-left'
      : 'absolute inset-0 h-full w-full cursor-zoom-in opacity-0';

  return (
    <>
      <span className={frameClass}>
        {!loaded && (
          <span
            aria-hidden="true"
            className={`flex items-center justify-center rounded-xl bg-[var(--color-bg-secondary)] animate-pulse motion-reduce:animate-none ${compact ? 'absolute inset-0' : 'h-[220px] w-full sm:h-[260px]'}`}
          >
            <ImageOff size={18} className="text-[var(--color-text-tertiary)] opacity-40" />
          </span>
        )}
        <button
          type="button"
          onClick={open}
          aria-label={`Open image: ${label}`}
          title="Click to enlarge"
          className={buttonClass}
        >
          <img
            key={attempt}
            ref={imgRef}
            src={safeSrc}
            alt={label}
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            onError={() => setStatus('error')}
            onLoad={(event: React.SyntheticEvent<HTMLImageElement>) => {
              setNaturalWidth(event.currentTarget.naturalWidth);
              setStatus('loaded');
            }}
            style={upscaledWidth ? { width: upscaledWidth } : undefined}
            className={
              compact
                ? 'h-full w-full object-cover transition-transform duration-200 group-hover/img:scale-[1.03] motion-reduce:transform-none motion-reduce:transition-none'
                : loaded
                  ? 'h-auto max-h-[520px] w-auto max-w-full rounded-2xl object-contain transition-opacity duration-200 motion-reduce:transition-none'
                  : 'h-[220px] w-full object-contain opacity-0 sm:h-[260px]'
            }
            {...withoutNode(props)}
          />
          {loaded && (
            <span className="pointer-events-none absolute right-2 top-2 flex items-center gap-1 rounded-full bg-black/65 px-2 py-1 text-[10px] font-medium text-white opacity-100 backdrop-blur-sm transition-opacity duration-150 sm:opacity-0 sm:group-hover/img:opacity-100">
              <ZoomIn size={11} />
              Enlarge
            </span>
          )}
        </button>
      </span>
      {lightboxOpen && !onOpen && typeof document !== 'undefined' && createPortal(
        <ImageLightbox images={[safeSrc]} initialIndex={0} onClose={() => setLightboxOpen(false)} />,
        document.body
      )}
    </>
  );
};

/** react-markdown gives the paragraph its children as elements of this type. */
const isChatImageElement = (node: React.ReactNode): boolean =>
  React.isValidElement(node) && node.type === ChatImage;

/**
 * Several images on one line are a gallery, not a stack of figures: one grid,
 * one lightbox, arrow keys to move between them. Workspace files keep their
 * own full-width cards, so a cluster is only formed from plain image sources.
 */
export const ImageCluster = ({ images }: { images: React.ReactElement[] }) => {
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const sources = images.map((image) => String((image.props as any)?.src ?? '').trim());

  return (
    <span className="my-3 grid grid-cols-2 gap-2 sm:grid-cols-3">
      {images.map((image, index) => (
        <React.Fragment key={`${sources[index]}-${index}`}>
          {React.cloneElement(image, { compact: true, onOpen: () => setOpenIndex(index) } as any)}
        </React.Fragment>
      ))}
      {openIndex !== null && typeof document !== 'undefined' && createPortal(
        <ImageLightbox images={sources} initialIndex={openIndex} onClose={() => setOpenIndex(null)} />,
        document.body
      )}
    </span>
  );
};

/** True when a paragraph is nothing but two or more embeddable images. */
export function clusterFromChildren(children: React.ReactNode): React.ReactElement[] | null {
  const nodes = React.Children.toArray(children);
  const images: React.ReactElement[] = [];
  for (const node of nodes) {
    if (isChatImageElement(node)) {
      const src = String(((node as React.ReactElement).props as any)?.src ?? '');
      if (workspaceDirectivePath(src)) return null;
      // A badge row is inline status pills, not a gallery; clustering it would
      // turn two pills into grid tiles and drop the badge sizing.
      if (isBadgeSrc(src.trim())) return null;
      images.push(node as React.ReactElement);
      continue;
    }
    if (typeof node === 'string' && !node.trim()) continue;
    return null;
  }
  return images.length >= 2 ? images : null;
}