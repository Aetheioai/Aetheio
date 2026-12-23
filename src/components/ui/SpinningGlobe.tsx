import React from 'react';
import { cn } from '../../lib/utils';

/* Meridians animate scaleX in index.css (.globe-meridian) so the globe turns about its poles. */
export const SpinningGlobe: React.FC<{
  size?: number;
  className?: string;
  spinning?: boolean;
}> = ({ size = 15, className, spinning = true }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.75}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={cn('spinning-globe shrink-0', spinning && 'globe-live', className)}
    aria-hidden="true"
    data-spinning={spinning ? 'true' : 'false'}
  >
    <circle cx="12" cy="12" r="9" />
    <path d="M3 12h18" strokeOpacity="0.65" />
    {spinning ? (
      <>
        <ellipse className="globe-meridian" cx="12" cy="12" rx="9" ry="9" strokeOpacity="0.8" />
        <ellipse
          className="globe-meridian globe-meridian-b"
          cx="12"
          cy="12"
          rx="9"
          ry="9"
          strokeOpacity="0.8"
        />
      </>
    ) : (
      <ellipse cx="12" cy="12" rx="3.8" ry="9" strokeOpacity="0.75" />
    )}
  </svg>
);
